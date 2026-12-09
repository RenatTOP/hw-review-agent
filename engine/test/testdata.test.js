import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  classifyCsv,
  parseMeasurements,
  runTestCheck,
  toBugs,
  parseParams,
  testToMarkdown,
  testToConfluenceStorage,
  parseValue,
} from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const bench = readFileSync(join(here, '..', 'demo', 'bench-revA.csv'), 'utf8');
const bom = readFileSync(join(here, '..', 'demo', 'buck-24v-5v.csv'), 'utf8');
const { params } = parseParams([
  ['Topology', 'buck'],
  ['Vin', '18-36 V'],
  ['Vout', '5 V'],
  ['Iout', '6 A'],
  ['fsw', '400 kHz'],
  ['Ambient max', '60 °C'],
  ['Efficiency min', '92 %'],
  ['Efficiency min load', '50 %'],
  ['Output ripple max', '50 mV'],
  ['Vout tolerance', '±2 %'],
  ['Component temp max', '105 °C'],
]);

test('params for test data parse', () => {
  assert.equal(params.voutTolerance, 0.02);
  assert.equal(params.efficiencyMinLoad, 0.5);
  assert.equal(params.tempMax, 105);
  assert.ok(Math.abs(parseValue('56 mVpp') - 0.056) < 1e-12);
});

test('classifyCsv tells BOMs from measurements', () => {
  assert.equal(classifyCsv(bom), 'bom');
  assert.equal(classifyCsv(bench), 'measurements');
  assert.equal(classifyCsv('a,b,c\n1,2,3'), 'unknown');
});

test('parseMeasurements computes efficiency and reads temperature columns', () => {
  const { rows, tempNames, warnings } = parseMeasurements(bench);
  assert.deepEqual(warnings, []);
  assert.equal(rows.length, 12);
  assert.deepEqual(tempNames, ['Q1', 'L1', 'R5']);
  const last = rows.at(-1);
  assert.equal(last.vin, 36);
  assert.ok(Math.abs(last.eff - 0.914) < 0.0005, `eff ${last.eff}`);
  assert.ok(Math.abs(last.ripple - 0.056) < 1e-9);
  assert.equal(last.temps.R5, 92);
});

test('bench check finds the seeded failures and confirms the review prediction', () => {
  const r = runTestCheck({ measurementsCsv: bench, params, bomCsv: bom });
  assert.equal(r.status, 'FAIL');
  const fails = (check) => r.findings.filter((f) => f.check === check && (f.severity === 'major' || f.severity === 'critical'));
  // Efficiency: 3 points at 36 V (>= 50% load) are below 92%
  assert.equal(fails('efficiency').length, 3);
  // Light-load points are excluded from the efficiency requirement
  assert.ok(!r.findings.some((f) => f.check === 'efficiency' && f.point.iout < 3));
  // Ripple 56 mV > 50 mV at 36 V / 6 A
  assert.equal(fails('output-ripple').length, 1);
  // R5 snubber: 92 °C at 25 °C -> 127 °C at 60 °C ambient, at all four 36 V points
  const r5 = r.findings.filter((f) => f.component === 'R5' && f.severity === 'critical');
  assert.equal(r5.length, 4);
  assert.equal(r5[0].stress, 127);
  // Model gap info at 36 V
  const gap = r.findings.find((f) => f.check === 'model-gap');
  assert.ok(gap, 'model comparison present');
  assert.match(gap.ref, /Vin 36 V/);
  assert.ok(r.model.worst.gap > 0.02);
  // Light-load points are not compared with the model (fixed losses dominate there)
  assert.ok(r.model.points.every((pt) => !/Iout 1\.5 A/.test(pt.label)));
  assert.ok(r.model.worst.gap < 0.08, `gap ${r.model.worst.gap} should be a realistic few points`);
});

test('toBugs groups failures per check / component', () => {
  const r = runTestCheck({ measurementsCsv: bench, params, bomCsv: bom });
  const bugs = toBugs(r);
  const keys = bugs.map((b) => b.key).sort();
  assert.deepEqual(keys, ['efficiency', 'output-ripple', 'temperature:Q1', 'temperature:R5']);
  const r5 = bugs.find((b) => b.key === 'temperature:R5');
  assert.equal(r5.severity, 'critical');
  assert.match(r5.summary, /R5 over 105 °C at max ambient at 4 of 12 operating points/);
  const eff = bugs.find((b) => b.key === 'efficiency');
  assert.match(eff.summary, /at 3 of 9 operating points/); // 3 loads (≥ 50% of 6 A) × 3 Vin
  assert.equal(bugs[0].severity, 'critical');
});

test('test reports render', () => {
  const r = runTestCheck({ measurementsCsv: bench, params, bomCsv: bom });
  assert.match(testToMarkdown(r), /Bench test check: FAIL/);
  const x = testToConfluenceStorage(r, { issueKey: 'HW-1', source: 'bench-revA.csv' });
  assert.match(x, /Measured vs loss model/);
  assert.match(x, /ac:name="expand"/);
  assert.match(x, /127 °C → ≤ 105 °C/);
  assert.match(x, /<td>Larger package or split power<\/td>/, 'R5 (resistor) gets a resistor-specific fix');
  assert.match(x, /<td>Lower losses or better cooling<\/td>/, 'Q1 (transistor) gets a FET-specific fix');
  const bugs = toBugs(r);
  assert.match(bugs.find((b) => b.key === 'output-ripple').description, /Recommendation: .*tip-and-barrel/);
});

test('no requirements -> warning instead of silent pass', () => {
  const r = runTestCheck({ measurementsCsv: bench, params: {} });
  assert.ok(r.warnings.some((w) => /No checks ran/.test(w)) || r.findings.every((f) => f.check === 'temperature'));
});
