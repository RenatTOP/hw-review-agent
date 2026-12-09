// Loss breakdown: per-part, per-mechanism watts at both Vin corners and across load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lossBreakdown, lossesToMarkdown, lossesToConfluenceStorage, lossHeadline, parseParams, extractParamsFromText } from '../src/index.js';

const read = (f) => readFileSync(new URL(`../demo/${f}`, import.meta.url), 'utf8');
const close = (a, b, tol = 1e-3) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);
const P = (lines) => parseParams(extractParamsFromText(lines.join('\n'))).params;
const buck = P(['Topology: buck', 'Vin: 18-36 V', 'Vout: 5 V', 'Iout: 6 A', 'fsw: 400 kHz', 'Ambient max: 60 °C']);
const lb = lossBreakdown({ bomCsv: read('buck-24v-5v-revB.csv'), params: buck });
const item = (corner, key) => corner.items.find((x) => x.key === key);

test('items match hand calculations at Vin 36 V', () => {
  const hi = lb.corners.find((c) => c.vin === 36);
  // Switching: ½·Vin·Iout·(tr + tf)·fsw = ½·36·6·(8 + 6) ns·400 kHz
  close(item(hi, 'Q_HS:switching').w, 0.5 * 36 * 6 * 14e-9 * 400e3);
  // Snubber: C·Vin²·fsw = 470 pF·36²·400 kHz
  close(item(hi, 'SNUBBER:snubber').w, 470e-12 * 36 * 36 * 400e3);
  // Gate drive: (Qg1 + Qg2)·5 V·fsw = (18 + 28) nC·5·400 kHz
  close(item(hi, 'GATE_DRIVE:gate').w, 46e-9 * 5 * 400e3);
  // Inductor: Irms²·DCR, Irms² = Iout² + ΔI²/12
  const dI = (36 - 5) * (5 / 36) / (6.8e-6 * 400e3);
  close(item(hi, 'L_OUT:dcr').w, (36 + (dI * dI) / 12) * 0.018);
  // Items add up to the corner total used for efficiency.
  close(hi.items.reduce((s, x) => s + x.w, 0), hi.pLoss);
});

test('items are named by designator and mechanism, largest first', () => {
  const worst = lb.worst;
  assert.equal(worst.vin, 36, 'the high-Vin corner has the lower efficiency');
  assert.deepEqual(worst.items.slice(0, 3).map((x) => x.label), ['L1 copper (DCR)', 'Q1 switching', 'R5 snubber']);
  assert.ok(worst.items.every((x, i) => i === 0 || worst.items[i - 1].w >= x.w));
  assert.equal(lb.top.label, 'L1 copper (DCR)');
  assert.match(lossHeadline(lb), /L1 copper \(DCR\) is 34 % of the 1\.9 W loss at Vin 36 V .*lower-DCR inductor/);
});

test('loss vs load: conduction shrinks with I², fixed losses do not, light load is dominated by them', () => {
  assert.equal(lb.byLoad.length, 10);
  const [light, full] = [lb.byLoad[0], lb.byLoad[9]];
  close(full.pLoss, lb.worst.pLoss);
  const at = (p, k) => p.items.find((x) => x.key === k)?.w ?? 0;
  close(at(light, 'GATE_DRIVE:gate'), at(full, 'GATE_DRIVE:gate'));
  close(at(light, 'SNUBBER:snubber'), at(full, 'SNUBBER:snubber'));
  // Switching loss ½·V·I·t·f is linear in load: 10 % load -> 10 % of the full-load value.
  close(at(light, 'Q_HS:switching'), at(full, 'Q_HS:switching') * 0.1);
  assert.ok(at(light, 'L_OUT:dcr') < at(full, 'L_OUT:dcr') / 10);
  assert.ok(light.efficiency < full.efficiency);
  assert.ok(lb.notes.some((n) => /At 10 % load, \d+ % of the loss does not depend on load/.test(n)));
});

test('boost: the rectifier diode is the biggest loss and the low-Vin corner is the worst', () => {
  const b = lossBreakdown({ bomCsv: read('boost-12v-24v.csv'), params: P(['Vin: 9-16 V', 'Vout: 24 V', 'Iout: 2 A', 'fsw: 300 kHz']) });
  assert.equal(b.worst.vin, 9);
  assert.equal(b.top.mechanism, 'diode');
  close(b.top.w, 0.45 * 2); // Vf · Iout: the boost diode carries the output current
  assert.match(b.top.lever, /synchronous rectification/);
});

test('markdown and Confluence output', () => {
  const md = lossesToMarkdown(lb);
  assert.match(md, /\| L1 copper \(DCR\) \| 651 mW \| 652 mW \| 34 % \|/);
  assert.match(md, /\| \*\*Total\*\* \| \*\*1\.42 W\*\* \(η 95\.5 %\) \| \*\*1\.9 W\*\* \(η 94\.0 %\) \| 100 % \|/);
  assert.match(md, /Not modelled: core loss/);
  assert.doesNotMatch(md, /undefined|NaN/);
  const html = lossesToConfluenceStorage(lb);
  assert.match(html, /<h2>Loss breakdown<\/h2>/);
  assert.match(html, /<td>Q1 switching<\/td><td>605 mW<\/td><td>32 %<\/td>/);
});

test('without a topology it explains what is missing', () => {
  const none = lossBreakdown({ bomCsv: read('buck-24v-5v-revB.csv'), params: { vout: 5 } });
  assert.equal(none.ok, false);
  assert.match(lossesToMarkdown(none), /needs a supported topology/);
  assert.equal(lossesToConfluenceStorage(none), '');
});
