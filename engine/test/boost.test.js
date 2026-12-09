// Boost topology: closed-form operating point, full review on demo/boost-12v-24v.csv, bench model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  boostPoint,
  analyzeBoost,
  runReview,
  parseParams,
  extractParamsFromText,
  resolveTopology,
  toMarkdown,
  toConfluenceStorage,
  runTestCheck,
} from '../src/index.js';

const close = (a, b, tol = 1e-3) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);
const bom = readFileSync(new URL('../demo/boost-12v-24v.csv', import.meta.url), 'utf8');
const params = (lines) => parseParams(extractParamsFromText(lines.join('\n'))).params;
const P = params(['Vin: 9-16 V', 'Vout: 24 V', 'Iout: 2 A', 'fsw: 300 kHz', 'Ambient max: 60 °C', 'Efficiency min: 90 %']);

test('boost operating point matches hand calculation (9 V -> 24 V, 2 A, 10 uH, 300 kHz)', () => {
  const c = boostPoint({ vin: 9, vout: 24, iout: 2, fsw: 300e3, L: 10e-6 });
  close(c.D, 0.625);
  close(c.iin, 2 / 0.375); // 5.333 A: input current, not output current, flows in L
  close(c.dI, (9 * 0.625) / (10e-6 * 300e3)); // 1.875 A
  close(c.iPk, 5.3333 + 0.9375);
  close(c.iDiodeAvg, 2);
  // Switch and rectifier share the inductor's mean square current.
  close(c.iSwRms ** 2 + c.iRectRms ** 2, c.iLrms ** 2);
  // Output cap RMS = sqrt((1-D)<iL²> - Iout²)
  close(c.iCoutRms, Math.sqrt(0.375 * (5.3333 ** 2 + 1.875 ** 2 / 12) - 4), 1e-3);
  close(c.iCinRms, 1.875 / (2 * Math.sqrt(3)));
});

test('topology: explicit names win, otherwise Vout > Vin(max) means boost', () => {
  assert.equal(resolveTopology({ topology: 'Boost converter' }), 'boost');
  assert.equal(resolveTopology({ topology: 'step-down' }), 'buck');
  assert.equal(resolveTopology({ vinMin: 9, vinMax: 16, vout: 24 }), 'boost');
  assert.equal(resolveTopology({ vinMin: 18, vinMax: 36, vout: 5 }, { Q_HS: [{}] }), 'buck');
  assert.equal(resolveTopology({ vinMin: 18, vinMax: 36, vout: 5 }), null);
});

test('analyzeBoost rejects Vout at or below Vin(max)', () => {
  const a = analyzeBoost({ vinMin: 9, vinMax: 30, vout: 24, iout: 2, fsw: 3e5, L: 1e-5 });
  assert.equal(a.ok, false);
  assert.match(a.errors[0], /Vout must be above Vin\(max\)/);
});

test('boost demo review: inductor sized for Iout saturates, 30 V switch on a 24 V rail is over-stressed', () => {
  const r = runReview({ bomCsv: bom, params: P });
  assert.equal(r.analysis.topology, 'boost');
  assert.equal(r.status, 'FAIL');
  const f = (ref, check) => r.findings.find((x) => x.ref === ref && x.check === check);
  assert.equal(f('L1', 'isat').severity, 'critical');
  close(f('L1', 'isat').stress, 6.27, 1e-2);
  assert.equal(f('Q1', 'voltage').severity, 'major');
  close(f('Q1', 'voltage').stress, 24 * 1.15); // switch node = Vout + overshoot
  assert.equal(f('D1', 'voltage').stress, f('Q1', 'voltage').stress);
  close(f('D1', 'current').stress, 2); // diode average current = Iout
  // At 300 kHz the MLCCs take most of the 2.6 A output ripple; the electrolytic stays within rating.
  assert.equal(f('C5', 'ripple').severity, 'pass');
  assert.ok(r.analysis.efficiencyMin > 0.9 && r.analysis.efficiencyMin < 0.99);
  assert.match(toMarkdown(r), /Boost 9–16 V → 24 V \/ 2 A/);
  const html = toConfluenceStorage(r, { issueKey: 'HW-2' });
  assert.match(html, /Ideal CCM boost equations/);
  assert.match(html, /above Vout/);
});

test('bench data on a boost compares against the boost loss model', () => {
  const csv = ['Vin,Iin,Vout,Iout,Ta', '9,5.80,24.0,2.0,25', '12,4.30,24.0,2.0,25', '16,3.22,24.0,2.0,25', '12,1.12,24.0,0.5,25'].join('\n');
  const r = runTestCheck({ measurementsCsv: csv, params: { ...P, efficiencyMinLoad: 0.5 }, bomCsv: bom });
  assert.ok(r.model, 'model comparison ran');
  assert.equal(r.model.points.length, 3, 'only points at ≥ 50 % load are compared');
  for (const p of r.model.points) assert.ok(p.model > p.measured, `model ${p.model} should exceed measured ${p.measured}`);
});
