// Design headroom: one-variable sweeps of the full review, first part to reach its derating limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyzeHeadroom, headroomToMarkdown, headroomToConfluenceStorage, parseParams, extractParamsFromText } from '../src/index.js';

const read = (f) => readFileSync(new URL(`../demo/${f}`, import.meta.url), 'utf8');
const close = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} ≉ ${b} (±${tol})`);
const P = (lines) => parseParams(extractParamsFromText(lines.join('\n'))).params;
const buck = P(['Topology: buck', 'Vin: 18-36 V', 'Vout: 5 V', 'Iout: 6 A', 'fsw: 400 kHz', 'Ambient max: 60 °C', 'Efficiency min: 92 %']);
const revB = read('buck-24v-5v-revB.csv');
const h = analyzeHeadroom({ bomCsv: revB, params: buck });
const v = (key, hh = h) => hh.variables.find((x) => x.key === key);

test('sweeps output current, Vin max, Vin min and ambient for a buck', () => {
  assert.deepEqual(h.variables.map((x) => x.key), ['iout', 'vinMax', 'vinMin', 'ta']);
  for (const x of h.variables) {
    assert.equal(x.points.length, x.series[0]?.values.length ?? x.points.length);
    assert.ok(x.points.some((p) => Math.abs(p - x.spec) < 1e-9), `${x.key} grid includes the spec point`);
  }
});

test('output current: L1 reaches 80 % of Isat at 4.81 A — matches the hand calculation', () => {
  // Ipk = Iout + ΔI/2; at 6 A the review gives 6.79 A, so ΔI/2 = 0.79 A (independent of Iout in CCM).
  // The Industrial Isat limit is 80 % of 7 A = 5.6 A  ->  Iout = 5.6 − 0.79 = 4.81 A.
  const i = v('iout');
  assert.equal(i.limitingRef, 'L1');
  assert.equal(i.limitingCheck, 'isat');
  close(i.limit, 4.81, 0.02);
  assert.equal(i.status, 'below-spec');
  assert.ok(i.margin < -0.19 && i.margin > -0.21);
});

test('Vin max: the input electrolytic sets the limit at 40 V (80 % of 50 V)', () => {
  const x = v('vinMax');
  assert.equal(x.limitingRef, 'C4');
  assert.equal(x.limitingCheck, 'voltage');
  close(x.limit, 40, 0.05);
  close(x.margin, 40 / 36 - 1, 0.005);
  assert.equal(x.status, 'ok');
});

test('ambient: the high-side FET junction sets the temperature limit; lower Vin does nothing in a buck', () => {
  const t = v('ta');
  assert.equal(t.limitingRef, 'Q1');
  assert.equal(t.limitingCheck, 'thermal');
  assert.ok(t.limit > 80 && t.limit < 110, `${t.limit}`);
  assert.ok(t.margin > 20, 'margin in °C above the 60 °C spec');
  assert.equal(v('vinMin').status, 'beyond-range');
  assert.equal(v('vinMin').limit, null);
});

test('parts already over the limit at the spec are listed apart and do not set the headroom', () => {
  assert.deepEqual([...h.overAtSpec].sort(), ['D1 voltage', 'L1 isat']);
  // D1 has a fixed 36 V operating value in the BOM: it never moves with the sweep.
  assert.ok(!h.variables.some((x) => x.limitingRef === 'D1'));
  assert.ok(h.warnings.some((w) => /D1.*operating values written in the BOM/.test(w)));
});

test('fixing L1 with the 10 A part turns the current headroom positive (+20 %)', () => {
  const fixed = revB.replace('DEMO-IND-6U8-7A,6.8uH,"Shielded power inductor 6.8 uH, Isat 7 A",L_OUT,,,8,7', 'DEMO-IND-6U8-10A,6.8uH,"Shielded power inductor 6.8 uH, Isat 10 A",L_OUT,,,9,10');
  const i = v('iout', analyzeHeadroom({ bomCsv: fixed, params: buck }));
  // 80 % of 10 A = 8 A peak -> Iout = 8 − 0.79 = 7.21 A; L1's RMS limit (80 % of 9 A = 7.2 A) is just below.
  assert.equal(i.limitingRef, 'L1');
  close(i.limit, 7.2, 0.05);
  assert.equal(i.status, 'ok');
  close(i.margin, 0.2, 0.01);
});

test('boost: low input voltage is the tightest condition', () => {
  const boost = analyzeHeadroom({ bomCsv: read('boost-12v-24v.csv'), params: P(['Vin: 9-16 V', 'Vout: 24 V', 'Iout: 2 A', 'fsw: 300 kHz', 'Ambient max: 60 °C']) });
  assert.equal(boost.topology, 'boost');
  const vmin = v('vinMin', boost);
  assert.equal(vmin.direction, 'down');
  assert.equal(vmin.limitingRef, 'L1');
  assert.ok(vmin.limit > 9, 'L1 Isat is reached above the 9 V minimum — the design is already past it');
  // The Vin max sweep stops below Vout: a boost cannot run with Vin ≥ Vout.
  assert.ok(v('vinMax', boost).range[1] < 24);
});

test('markdown and Confluence output read cleanly', () => {
  const md = headroomToMarkdown(h);
  assert.match(md, /\| Output current \| 6 A \| 4\.81 A \| L1 \(Isat\) \| −20 % \|/);
  // Nothing reaches a limit down to the end of the sweep: say so, and give the margin as a bound.
  assert.match(md, /\| Input voltage \(min\) \| 18 V \| none down to 5\.25 V \| — \| > \+71 % \|/);
  assert.match(md, /C4 voltage reaches its derating limit at 40 V — 11 % above the 36 V spec/);
  assert.doesNotMatch(md, /undefined|NaN|null/);
  assert.match(headroomToConfluenceStorage(h), /<h2>Design headroom<\/h2>/);
});

test('without a topology there is nothing to sweep, and it says why', () => {
  const none = analyzeHeadroom({ bomCsv: revB, params: { vout: 5 } });
  assert.equal(none.variables.length, 0);
  assert.match(headroomToMarkdown(none), /needs a supported topology/);
});
