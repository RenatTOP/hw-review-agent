// Company derating policy from a Confluence table, layered over the built-in profiles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  policyFromCsv,
  policyFromRows,
  policyFromStorage,
  applyPolicy,
  parseCsv,
  runReview,
  analyzeHeadroom,
  parseParams,
  extractParamsFromText,
  PROFILES,
} from '../src/index.js';

const read = (f) => readFileSync(new URL(`../demo/${f}`, import.meta.url), 'utf8');
const policy = { ...policyFromCsv(read('derating-policy.csv'), 'Derating policy'), source: 'Derating policy' };
const params = parseParams(
  extractParamsFromText(['Topology: buck', 'Vin: 18-36 V', 'Vout: 5 V', 'Iout: 6 A', 'fsw: 400 kHz', 'Ambient max: 60 °C'].join('\n')),
).params;
const revB = read('buck-24v-5v-revB.csv');

test('parses a column-per-profile table: percentages, °C margins, all three profiles', () => {
  assert.deepEqual(policy.warnings, []);
  assert.equal(policy.count, 30);
  assert.equal(policy.rules.industrial.polymer.voltage, 0.7);
  assert.equal(policy.rules['high-rel'].inductor.isat, 0.7);
  assert.equal(policy.rules.commercial.transistor.tjMarginC, 15);
  assert.equal(policy.rules.industrial.electrolytic.ripple, 0.7);
});

test('a single Limit column applies to every profile; specific rows beat generic ones', () => {
  const p = policyFromRows([
    ['Part type', 'Check', 'Limit (%)'],
    ['Ceramic capacitor', 'Voltage', '50'],
    ['Capacitor', 'Voltage', '0.65'],
  ]);
  assert.equal(p.rules['*'].ceramic.voltage, 0.5, 'the ceramic row wins although the generic row comes later');
  assert.equal(p.rules['*'].polymer.voltage, 0.65);
  assert.equal(applyPolicy('high-rel', p).rules.ceramic.voltage, 0.5);
});

test('bad rows are skipped with a reason, never silently', () => {
  const p = policyFromRows([
    ['Part type', 'Check', 'Limit'],
    ['Crystal oscillator', 'Voltage', '50 %'],
    ['Resistor', 'Isat', '50 %'],
    ['Inductor', 'Isat', '140 %'],
    ['Diode', 'Voltage', '70 %'],
  ]);
  assert.equal(p.count, 1);
  assert.equal(p.warnings.length, 3);
  assert.match(p.warnings.join('\n'), /row 2 — unknown part type "Crystal oscillator"/);
  assert.match(p.warnings.join('\n'), /row 3 — "Isat" is not a derating check for Resistor/);
  assert.match(p.warnings.join('\n'), /row 4 — limit "140 %" .* out of range/);
});

test('the same table on a Confluence page', () => {
  const rows = parseCsv(read('derating-policy.csv'));
  const tr = (cells, tag) => `<tr>${cells.map((c) => `<${tag}>${c}</${tag}>`).join('')}</tr>`;
  const html = `<p>Approved by the reliability board.</p><table><tbody>${tr(rows[0], 'th')}${rows.slice(1).map((r) => tr(r, 'td')).join('')}</tbody></table>`;
  assert.deepEqual(policyFromStorage(html).rules, policy.rules);
  assert.match(policyFromStorage('<p>no table</p>').warnings[0], /no table/);
});

test('applyPolicy keeps the built-in profile untouched and lists what changed', () => {
  const { rules, changes } = applyPolicy('industrial', policy);
  assert.equal(rules.polymer.voltage, 0.7);
  assert.equal(PROFILES.industrial.polymer.voltage, 0.8, 'built-in profile not mutated');
  assert.ok(changes.some((c) => c.key === 'inductor' && c.field === 'isat' && c.from === 0.8 && c.to === 0.75));
  assert.ok(!changes.some((c) => c.key === 'ceramic'), 'unchanged limits are not reported as changes');
});

test('review under the company policy: the 6.3 V polymer on 5 V becomes a major finding', () => {
  const plain = runReview({ bomCsv: revB, params });
  const withPolicy = runReview({ bomCsv: revB, params, policy });
  const c7 = (r) => r.findings.find((f) => f.ref === 'C7' && f.check === 'voltage');
  assert.equal(c7(plain).severity, 'minor');
  assert.equal(c7(withPolicy).severity, 'major');
  assert.equal(c7(withPolicy).limit, 0.7);
  assert.equal(withPolicy.counts.major, plain.counts.major + 1);
  assert.equal(withPolicy.profile.label, 'Industrial + Derating policy');
  assert.ok(withPolicy.warnings.some((w) => /Derating limits from Derating policy: .*polymer capacitor voltage 80 % → 70 %/.test(w)));
});

test('the policy flows into every sweep: L1 runs out of headroom earlier at 75 % of Isat', () => {
  const h = analyzeHeadroom({ bomCsv: revB, params, policy });
  const iout = h.variables.find((v) => v.key === 'iout');
  // 75 % of 7 A = 5.25 A peak, minus ΔI/2 = 0.79 A -> 4.46 A (4.81 A under the plain profile)
  assert.ok(Math.abs(iout.limit - 4.46) < 0.02, `${iout.limit}`);
});
