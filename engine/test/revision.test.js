// BOM revision comparison: rev A (demo/buck-24v-5v.csv) vs rev B (demo/buck-24v-5v-revB.csv).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  compareRevisions,
  diffBoms,
  parseBom,
  parseParams,
  extractParamsFromText,
  findingKeyFromSummary,
  closesSubtask,
  normRef,
  revisionToMarkdown,
  revisionToConfluenceStorage,
  toSubtasks,
  runReview,
} from '../src/index.js';

const read = (f) => readFileSync(new URL(`../demo/${f}`, import.meta.url), 'utf8');
const revA = read('buck-24v-5v.csv');
const revB = read('buck-24v-5v-revB.csv');
const { params } = parseParams(
  extractParamsFromText(['Topology: buck', 'Vin: 18-36 V', 'Vout: 5 V', 'Iout: 6 A', 'fsw: 400 kHz', 'Ambient max: 60 °C'].join('\n')),
);
const cmp = compareRevisions({ oldBomCsv: revA, newBomCsv: revB, params });
const byKey = Object.fromEntries(cmp.findings.map((f) => [f.key, f]));

test('designator lists normalise regardless of grouping and order', () => {
  assert.equal(normRef('C3, C1-C2'), 'C1,C2,C3');
  assert.equal(normRef('C1,C2,C3'), 'C1,C2,C3');
  assert.equal(normRef('R10,R9'), 'R9,R10');
});

test('BOM diff groups identical changes and finds added parts', () => {
  const bom = diffBoms(parseBom(revA).components, parseBom(revB).components);
  const caps = bom.changed.find((c) => c.ref === 'C1, C2, C3');
  assert.ok(caps, 'C1-C3 grouped into one change');
  assert.deepEqual(
    caps.fields.find((f) => f.field === 'vRated'),
    { field: 'vRated', from: '50 V', to: '100 V' },
  );
  assert.deepEqual(bom.added.map((a) => a.ref), ['C9']);
  assert.equal(bom.removed.length, 0);
  assert.deepEqual(bom.changed.map((c) => c.ref).sort(), ['C1, C2, C3', 'D1', 'Q1', 'R5']);
  // Unchanged lines (U1, Q2, L1, C4-C8, R1, R2) are not reported.
  assert.ok(!bom.changed.some((c) => /L1|Q2|U1/.test(c.ref)));
});

test('review diff: rev B resolves Q1, R5 and C1-C3, keeps L1 open, and the cost-down D1 is new', () => {
  assert.equal(byKey['Q1|voltage'].change, 'resolved');
  assert.equal(byKey['Q1|voltage'].from.severity, 'critical');
  assert.equal(byKey['R5|power'].change, 'resolved');
  assert.equal(byKey['C1,C2,C3|voltage'].change, 'resolved');
  assert.equal(byKey['L1|isat'].change, 'open');
  assert.equal(byKey['D1|voltage'].change, 'new');
  assert.equal(byKey['D1|voltage'].to.severity, 'major');
  assert.match(byKey['D1|voltage'].to.values, /36 V → 40 V/);
  assert.equal(cmp.verdict, 'REGRESSIONS');
  assert.deepEqual(cmp.tally, { resolved: 3, new: 1, regressed: 0, improved: 0, open: 3 });
  assert.equal(cmp.old.counts.critical, 2);
  assert.equal(cmp.new.counts.critical, 0);
  // Regressions and new findings are listed first.
  assert.equal(cmp.findings[0].change, 'new');
});

test('the same BOM twice has no changes and nothing resolved or new', () => {
  const same = compareRevisions({ oldBomCsv: revA, newBomCsv: revA, params });
  assert.equal(same.bom.changed.length + same.bom.added.length + same.bom.removed.length, 0);
  assert.equal(same.tally.resolved + same.tally.new + same.tally.regressed + same.tally.improved, 0);
  assert.equal(same.verdict, 'IMPROVED_STILL_OPEN');
});

test('sub-task summaries written by toSubtasks map back to finding keys', () => {
  const subs = toSubtasks(runReview({ bomCsv: revA, params }));
  const keys = subs.map((s) => findingKeyFromSummary(s.summary));
  assert.ok(keys.includes('Q1|voltage'));
  assert.ok(keys.includes('C1,C2,C3|voltage'));
  assert.ok(keys.every((k) => k && byKey[k]), 'every sub-task matches a compared finding');
  assert.equal(findingKeyFromSummary('[TEST CRITICAL] R5 over 105 °C'), null);
  assert.equal(findingKeyFromSummary('Fix the layout'), null);
});

test('revision reports render', () => {
  const md = revisionToMarkdown(cmp, { oldLabel: 'rev A', newLabel: 'rev B' });
  assert.match(md, /New or worse findings/);
  assert.match(md, /critical 2 → 0/);
  assert.match(md, /✅ 3 resolved · 🆕 1 new/);
  const html = revisionToConfluenceStorage(cmp, {
    issueKey: 'HW-1',
    subtasks: { 'Q1|voltage': { key: 'HW-11', status: 'To Do' } },
  });
  assert.match(html, /HW-11 \(To Do\) — can be closed/);
  assert.match(html, /DEMO-DIODE-40V-BOOT/);
  assert.match(html, /vRated: 100 V → 40 V/);
  assert.doesNotMatch(html, /undefined|NaN/);
});

test('a sub-task can be closed when its finding passes, disappears or drops below major', () => {
  const f = (change, to) => ({ change, to: to ? { severity: to } : null });
  assert.equal(closesSubtask(f('resolved', 'pass')), true);
  assert.equal(closesSubtask(f('resolved', null)), true, 'part removed from the BOM');
  // Q1 under the demo derating policy: critical (over its rating) in rev A, minor (69 % of 75 %) in rev B.
  assert.equal(closesSubtask(f('improved', 'minor')), true);
  assert.equal(closesSubtask(f('improved', 'info')), true);
  assert.equal(closesSubtask(f('improved', 'major')), false, 'critical -> major is better but still failing');
  assert.equal(closesSubtask(f('open', 'major')), false);
  assert.equal(closesSubtask(f('regressed', 'critical')), false);
  assert.equal(closesSubtask(f('new', 'major')), false);
});
