import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  parseValue,
  parseCsv,
  parseBom,
  buckPoint,
  analyzeBuck,
  fetLosses,
  traceWidth,
  traceTempRise,
  parseParams,
  runReview,
  toMarkdown,
  toConfluenceStorage,
  toSubtasks,
  splitRipple,
} from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const demoCsv = readFileSync(join(here, '..', 'demo', 'buck-24v-5v.csv'), 'utf8');
const demoParams = JSON.parse(readFileSync(join(here, '..', 'demo', 'params.json'), 'utf8'));
const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} !≈ ${b}`);

test('parseValue handles engineering notation', () => {
  close(parseValue('4.7uF'), 4.7e-6);
  close(parseValue('100n'), 100e-9);
  close(parseValue('10k'), 10e3);
  close(parseValue('4R7'), 4.7);
  close(parseValue('4k7'), 4700);
  close(parseValue('2u2'), 2.2e-6);
  close(parseValue('0.25W'), 0.25);
  close(parseValue('1/4W'), 0.25);
  close(parseValue('500 kHz'), 500e3);
  close(parseValue('12 V'), 12);
  close(parseValue('10mOhm'), 0.01);
  close(parseValue('10 mΩ'), 0.01);
  close(parseValue('1M'), 1e6);
  close(parseValue('1m'), 1e-3);
  close(parseValue('15nC'), 15e-9);
  close(parseValue('2,2'), 2.2);
  assert.equal(parseValue('X7R'), null);
  assert.equal(parseValue(''), null);
});

test('parseCsv handles quotes, embedded delimiters and semicolons', () => {
  const rows = parseCsv('A;B\n"x;y";"he said ""hi"""\n');
  assert.deepEqual(rows, [['A', 'B'], ['x;y', 'he said "hi"']]);
});

test('parseBom maps headers, units and classifies parts', () => {
  const { components, warnings } = parseBom(demoCsv);
  assert.deepEqual(warnings, []);
  const q1 = components.find((c) => c.designator === 'Q1');
  assert.equal(q1.kind, 'transistor');
  assert.equal(q1.role, 'Q_HS');
  close(q1.rdsOn, 9e-3);
  close(q1.qg, 15e-9);
  close(q1.tr, 8e-9);
  const cin = components.find((c) => c.designator === 'C1,C2,C3');
  assert.equal(cin.quantity, 3);
  assert.equal(cin.capTech, 'ceramic');
  close(cin.capacitance, 10e-6);
  close(cin.esr, 3e-3);
  const c4 = components.find((c) => c.designator === 'C4');
  assert.equal(c4.capTech, 'electrolytic');
  const r5 = components.find((c) => c.designator === 'R5');
  close(r5.resistance, 2.2);
  assert.equal(r5.pOp, null); // snubber dissipation is computed from the C_SNUB role, not hand-entered
  assert.equal(r5.role, 'R_SNUB');
});

test('buckPoint matches hand calculation', () => {
  const p = buckPoint({ vin: 36, vout: 5, iout: 6, fsw: 400e3, L: 6.8e-6 });
  close(p.D, 5 / 36);
  close(p.dI, ((36 - 5) * (5 / 36)) / (6.8e-6 * 400e3));
  close(p.iPk, 6 + p.dI / 2);
  assert.ok(p.ccm);
});

test('fetLosses converges and rises with Rds tempco', () => {
  const r = fetLosses({ irms: 5, fsw: 400e3, rdsOn: 0.01, rthJA: 40, ta: 25 });
  assert.ok(r.tj > 25 + 0.25 * 40, 'Tj above 25 °C-Rds estimate');
  assert.ok(!r.runaway);
  const hot = fetLosses({ irms: 30, fsw: 400e3, rdsOn: 0.05, rthJA: 60, ta: 85 });
  assert.ok(hot.runaway);
  const noTherm = fetLosses({ irms: 5, fsw: 1, rdsOn: 0.01 });
  assert.equal(noTherm.tj, null);
  close(noTherm.pCond, 0.25);
});

test('traceWidth is consistent with its inverse', () => {
  const w = traceWidth({ current: 5, deltaT: 10, copperOz: 1, layer: 'external' });
  assert.ok(w.widthMm > 1.5 && w.widthMm < 3, `5 A / 10 °C / 1 oz external ≈ 2 mm, got ${w.widthMm}`);
  close(traceTempRise({ current: 5, widthMm: w.widthMm, copperOz: 1 }), 10, 1e-6);
  const internal = traceWidth({ current: 5, deltaT: 10, copperOz: 1, layer: 'internal' });
  assert.ok(internal.widthMm > 2 * w.widthMm);
});

test('splitRipple sends most ripple to low-impedance ceramics', () => {
  const caps = [
    { designator: 'C1', quantity: 2, capTech: 'ceramic', capacitance: 10e-6 },
    { designator: 'C2', quantity: 1, capTech: 'electrolytic', capacitance: 47e-6, esr: 0.3 },
  ];
  const split = splitRipple(caps, 3, 400e3);
  assert.ok(split.C1 > 5 * split.C2);
  close(split.C1 * 2 + split.C2, 3, 1e-9);
});

test('parseParams handles units, ranges and percent', () => {
  const { params, unknown } = parseParams(demoParams);
  assert.deepEqual(unknown, []);
  assert.equal(params.vinMin, 18);
  assert.equal(params.vinMax, 36);
  assert.equal(params.vout, 5);
  close(params.fsw, 400e3);
  close(params.efficiencyMin, 0.92);
  close(params.rippleMax, 0.05);
  assert.equal(params.ta, 60);
  assert.equal(params.topology, 'buck');
  assert.equal(params.profile, 'industrial');
  const rows = parseParams([['Vin min', '9 V'], ['Vin max', '18'], ['Efficiency', '0.9']]);
  assert.equal(rows.params.vinMin, 9);
  close(rows.params.efficiencyMin, 0.9);
});

test('analyzeBuck rejects incomplete params', () => {
  const r = analyzeBuck({ vinMin: 12, vinMax: 24, vout: 5, iout: 2, fsw: 500e3 });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(), /L/);
});

test('demo review finds the seeded design flaws', () => {
  const r = runReview({ bomCsv: demoCsv, params: demoParams });
  assert.equal(r.status, 'FAIL');
  const find = (ref, check) => r.findings.find((f) => f.ref === ref && f.check === check);

  // 40 V high-side FET on a 36 V bus with 15% overshoot -> above absolute rating
  assert.equal(find('Q1', 'voltage').severity, 'critical');
  // Q2 60 V part is fine
  assert.equal(find('Q2', 'voltage').severity, 'pass');
  // Inductor peak ≈ 6.8 A vs Isat 7 A -> violates 80% derating
  assert.equal(find('L1', 'isat').severity, 'major');
  // 50 V X7R MLCC at 36 V = 72% > 60% industrial limit, plus DC-bias note
  assert.equal(find('C1,C2,C3', 'voltage').severity, 'major');
  assert.ok(find('C1,C2,C3', 'dc-bias'));
  // Polymer 6.3 V at 5 V = 79%, limit 80% -> close to limit
  assert.equal(find('C7', 'voltage').severity, 'minor');
  // Snubber resistor 0.24 W in a 0.1 W 0603 -> critical
  assert.equal(find('R5', 'power').severity, 'critical');
  // Electrolytic gets little ripple next to ceramics -> pass
  assert.equal(find('C4', 'ripple').severity, 'pass');
  // Thermal of Q1 computed and passing
  const th = find('Q1', 'thermal');
  assert.equal(th.severity, 'pass');
  assert.ok(th.stress > 60 && th.stress < 110);
  // System checks present
  assert.ok(find('SYSTEM', 'efficiency'));
  assert.ok(find('SYSTEM', 'output-ripple'));
  // Sorted: first finding is critical
  assert.equal(r.findings[0].severity, 'critical');
});

test('profiles change the verdict', () => {
  const commercial = runReview({ bomCsv: demoCsv, params: demoParams, profile: 'commercial' });
  const c1 = commercial.findings.find((f) => f.ref === 'C1,C2,C3' && f.check === 'voltage');
  assert.equal(c1.severity, 'pass'); // 72% vs 80% limit; "close" band starts above 0.9·80% = 72%
  const hirel = runReview({ bomCsv: demoCsv, params: demoParams, profile: 'high-rel' });
  assert.ok(hirel.counts.major + hirel.counts.critical > commercial.counts.major + commercial.counts.critical);
});

test('reports render', () => {
  const r = runReview({ bomCsv: demoCsv, params: demoParams });
  const md = toMarkdown(r);
  assert.match(md, /Design review: FAIL/);
  assert.match(md, /Q1/);
  const xhtml = toConfluenceStorage(r, { issueKey: 'HW-1' });
  assert.match(xhtml, /ac:structured-macro ac:name="status"/);
  assert.match(xhtml, /ac:name="expand"/, 'passed checks are collapsed');
  const header = xhtml.match(/<tr><th>Severity<\/th>.*?<\/tr>/)[0];
  assert.equal((header.match(/<th>/g) ?? []).length, 6, 'findings table has six columns');
  assert.match(xhtml, /41\.4 V → 40 V \(103%\)/);
  assert.match(xhtml, /<td>Exceeds absolute rating<\/td><td>Rated ≥ 51\.7 V<\/td>/, 'compact verdict and fix in the table');
  assert.ok(!/<script/i.test(xhtml));
  const subs = toSubtasks(r);
  assert.ok(subs.length >= 4);
  assert.ok(subs.every((s) => s.summary.length <= 250));
});

test('extractParamsFromText pulls known params from an issue description', async () => {
  const { extractParamsFromText } = await import('../src/index.js');
  const text = [
    'Goal: review the 24 V -> 5 V stage before layout',
    'Topology: buck',
    '- Vin: 18-36 V',
    'Vout = 5 V',
    '| Iout | 6 A |',
    'fsw: 400 kHz',
    'Ambient max: 60 °C',
    'Owner: Renat',
  ].join('\n');
  const rows = extractParamsFromText(text);
  assert.deepEqual(
    rows.map((r) => r[0]),
    ['Topology', 'Vin', 'Vout', 'Iout', 'fsw', 'Ambient max'],
  );
  const { params } = parseParams(rows);
  assert.equal(params.vinMax, 36);
  assert.equal(params.iout, 6);
});

test('BOM-only review (no topology) uses operating columns', () => {
  const csv = 'Designator,Value,P_rated (W),P_op (W),V_rated (V),V_op (V)\nR1,10k,0.1,0.09,,\nC1,1uF X7R,,,25,20\n';
  const r = runReview({ bomCsv: csv });
  assert.equal(r.analysis, null);
  assert.equal(r.findings.find((f) => f.ref === 'R1').severity, 'major');
  assert.equal(r.findings.find((f) => f.ref === 'C1' && f.check === 'voltage').severity, 'major');
});
