// Real-world BOM exports (Altium / KiCad) without any rating columns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseBom, runReview, toConfluenceStorage, expandDesignators, detectPackage, enrichComponent, parseParams } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const altium = readFileSync(join(here, '..', 'demo', 'altium-export-revA.csv'), 'utf8');
const kicad = readFileSync(join(here, '..', 'demo', 'kicad-export-revA.csv'), 'utf8');
const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} !≈ ${b}`);

const params = [
  'Topology: buck',
  'Vin: 18-36 V',
  'Vout: 5 V',
  'Iout: 6 A',
  'fsw: 400 kHz',
  'Ambient max: 60 °C',
  'High-side FET: Q1',
  'Low-side FET: Q2',
  'Power inductor: L1',
  'Input caps: C1-C4',
  'Output caps: C5-C7',
  'Snubber C: C8',
  'Snubber R: R5',
].map((l) => l.split(/:\s*/));

test('expandDesignators and detectPackage', () => {
  assert.deepEqual(expandDesignators('C1-C4, R10 R11'), ['C1', 'C2', 'C3', 'C4', 'R10', 'R11']);
  assert.deepEqual(expandDesignators('C1-4'), ['C1', 'C2', 'C3', 'C4']);
  assert.equal(detectPackage('RESC1608X55N'), '0603');
  assert.equal(detectPackage('Resistor_SMD:R_0805_2012Metric'), '0805');
  assert.equal(detectPackage('CAPC3225X270N'), '1210');
  assert.equal(detectPackage('R0402'), '0402');
  assert.equal(detectPackage('SOD123'), null);
});

test('enrichComponent reads distributor-style descriptions', () => {
  const fet = enrichComponent({ kind: 'transistor', description: 'MOSFET N-CH 40V 30A 9mOhm 8TDSON' });
  assert.equal(fet.vRated, 40);
  assert.equal(fet.iRated, 30);
  close(fet.rdsOn, 0.009);
  const ind = enrichComponent({ kind: 'inductor', description: 'FIXED IND 6.8UH 7A 18 MOHM SMD' });
  assert.equal(ind.iSat, 7);
  assert.equal(ind.iRated, 7);
  close(ind.dcr, 0.018);
  assert.match(ind.inferred.iSat, /single current rating/);
  const ind2 = enrichComponent({ kind: 'inductor', description: 'Isat 7A Irms 8A DCR 18mOhm' });
  assert.equal(ind2.iSat, 7);
  assert.equal(ind2.iRated, 8);
  const r = enrichComponent({ kind: 'resistor', description: 'RES 2.2 OHM 1% 1/10W 0603' });
  close(r.pRated, 0.1);
  const r2 = enrichComponent({ kind: 'resistor', footprint: 'Resistor_SMD:R_1206_3216Metric' });
  close(r2.pRated, 0.25);
  assert.match(r2.inferred.pRated, /1206/);
  const cap = enrichComponent({ kind: 'capacitor', value: '100nF/50V' });
  assert.equal(cap.vRated, 50);
  // Explicit values are never overwritten
  const keep = enrichComponent({ kind: 'capacitor', vRated: 25, description: '50V' });
  assert.equal(keep.vRated, 25);
  assert.equal(keep.inferred.vRated, undefined);
  // ICs: "3.3V" is an operating point, not a rating
  assert.equal(enrichComponent({ kind: 'ic', description: 'LDO 3.3V 500mA' }).vRated, undefined);
});

test('Altium export parses: numbered supplier columns, Fitted column, grouped designators', () => {
  const { components, warnings } = parseBom(altium);
  assert.ok(warnings.some((w) => /1 BOM line\(s\) marked DNP/.test(w)));
  assert.ok(!components.some((c) => c.designator === 'R9'));
  const q1 = components.find((c) => c.designator === 'Q1');
  assert.equal(q1.partNumber, 'DS-N40-9M');
  assert.equal(q1.manufacturer, 'DemoSemi');
  const c7 = components.find((c) => c.designator === 'C7');
  assert.equal(c7.capTech, 'polymer');
  close(c7.esr, 0.015);
  const cin = components.find((c) => c.designator === 'C1, C2, C3');
  assert.deepEqual(cin.designators, ['C1', 'C2', 'C3']);
  close(cin.capacitance, 10e-6);
});

test('role assignments from parameters', () => {
  const { params: p } = parseParams(params);
  assert.deepEqual(p.roles.C_IN, ['C1', 'C2', 'C3', 'C4']);
  assert.deepEqual(p.roles.Q_HS, ['Q1']);
  // "Lout: 6.8 uH" is still the inductance, not a role
  const { params: p2 } = parseParams([['Lout', '6.8 uH']]);
  close(p2.L, 6.8e-6);
  assert.equal(p2.roles, undefined);
});

test('review of a raw Altium BOM finds the same key problems as the hand-annotated BOM', () => {
  const r = runReview({ bomCsv: altium, params });
  const find = (ref, check) => r.findings.find((f) => f.ref === ref && f.check === check);
  assert.equal(r.status, 'FAIL');
  assert.equal(find('Q1', 'voltage').severity, 'critical');
  assert.match(find('Q1', 'voltage').message, /Rating inferred from description "40V"/);
  assert.equal(find('C1, C2, C3', 'voltage').severity, 'major');
  assert.equal(find('L1', 'isat').severity, 'major');
  // Snubber dissipation is computed: 470 pF · 36² · 400 kHz ≈ 0.244 W in a 1/10 W resistor
  const r5 = find('R5', 'power');
  assert.equal(r5.severity, 'critical');
  close(r5.stress, 470e-12 * 36 * 36 * 400e3, 1e-6);
  assert.ok(r.warnings.some((w) => /inferred/.test(w)));
  // Inferred ratings are listed in the Confluence report
  assert.match(toConfluenceStorage(r), /Inferred ratings \(\d+\)/);
  // The snubber loss is part of the efficiency model now
  assert.ok(r.analysis.losses.byCorner[1].items.SNUBBER.pTotal > 0.2);
});

test('KiCad export: ranges, DNP, metric footprints, combined value text', () => {
  const { components, warnings } = parseBom(kicad);
  assert.ok(warnings.some((w) => /DNP/.test(w)));
  const cin = components.find((c) => c.designator === 'C1-C3');
  assert.equal(cin.quantity, 3);
  assert.deepEqual(cin.designators, ['C1', 'C2', 'C3']);
  close(cin.capacitance, 10e-6);
  assert.equal(cin.vRated, 50);
  const r5 = components.find((c) => c.designator === 'R5');
  close(r5.resistance, 2.2);
  close(r5.pRated, 0.1);
  const l1 = components.find((c) => c.designator === 'L1');
  assert.equal(l1.iSat, 7);
  assert.equal(l1.iRated, 8);
});
