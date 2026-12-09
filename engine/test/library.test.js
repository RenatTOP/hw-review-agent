// Approved-parts library: parsing (CSV and Confluence table), ratings lookup, replacement suggestions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  libraryFromCsv,
  libraryFromStorage,
  parseCsv,
  runReview,
  suggestReplacements,
  suggestionsToMarkdown,
  parseParams,
  extractParamsFromText,
  toConfluenceStorage,
  fitScore,
  packageOf,
} from '../src/index.js';

const read = (f) => readFileSync(new URL(`../demo/${f}`, import.meta.url), 'utf8');
const libCsv = read('approved-parts.csv');
const bom = read('buck-24v-5v.csv');
const params = parseParams(
  extractParamsFromText(['Topology: buck', 'Vin: 18-36 V', 'Vout: 5 V', 'Iout: 6 A', 'fsw: 400 kHz', 'Ambient max: 60 °C', 'Efficiency min: 92 %'].join('\n')),
).params;
const lib = libraryFromCsv(libCsv, 'Approved parts library');

/** The same library as a Confluence storage-format table. */
const asStorage = (csv) => {
  const rows = parseCsv(csv);
  const tr = (cells, tag) => `<tr>${cells.map((c) => `<${tag}>${c.replace(/&/g, '&amp;')}</${tag}>`).join('')}</tr>`;
  return `<p>Qualified parts. Ask components engineering before adding one.</p><table><tbody>${tr(rows[0], 'th')}${rows.slice(1).map((r) => tr(r, 'td')).join('')}</tbody></table>`;
};

test('library parses categories into part kinds, with ratings from the columns', () => {
  assert.equal(lib.parts.length, 27);
  assert.deepEqual(lib.warnings, []);
  const by = Object.fromEntries(lib.parts.map((p) => [p.partNumber, p]));
  assert.equal(by['DEMO-NFET-60V-7M'].kind, 'transistor');
  assert.equal(by['DEMO-NFET-60V-7M'].vRated, 60);
  assert.ok(Math.abs(by['DEMO-NFET-60V-7M'].rdsOn - 0.007) < 1e-12);
  assert.equal(by['DEMO-IND-6U8-10A'].kind, 'inductor');
  assert.equal(by['DEMO-IND-6U8-10A'].iSat, 10);
  assert.equal(by['DEMO-MLCC-10U-100V-1210'].capTech, 'ceramic');
  assert.equal(by['DEMO-POLY-100U-10V'].capTech, 'polymer');
  assert.equal(by['DEMO-RES-2R2-2010'].pRated, 0.75);
});

test('the same library reads from a Confluence page table', () => {
  const fromPage = libraryFromStorage(asStorage(libCsv), 'page "Approved parts library"');
  assert.equal(fromPage.parts.length, 27);
  assert.deepEqual(
    fromPage.parts.map((p) => [p.partNumber, p.kind, p.vRated ?? null]),
    lib.parts.map((p) => [p.partNumber, p.kind, p.vRated ?? null]),
  );
  assert.match(libraryFromStorage('<p>no table</p>').warnings[0], /no table with an MPN column/);
});

test('library ratings replace values the engine would only infer from descriptions', () => {
  // A real-world export: no rating columns, only descriptions (and an MPN without a voltage in it).
  const csv = ['Designator,MPN,Description', 'Q1,ACME-Q7731,MOSFET N-CH 30V', 'C1,UNKNOWN-CAP,CAP CER 10UF 50V X7R 1210'].join('\n');
  const small = libraryFromCsv('Category,MPN,V_rated (V),Rds_on (mOhm)\nMOSFET,ACME-Q7731,60,7', 'Approved parts library');
  const plain = runReview({ bomCsv: csv, params: {} });
  const q1Plain = plain.components.find((c) => c.designator === 'Q1');
  assert.equal(q1Plain.vRated, 30, 'without the library the 30V in the description is used');
  assert.ok(q1Plain.inferred.vRated);
  const withLib = runReview({ bomCsv: csv, params: {}, library: { ...small, source: 'Approved parts library' } });
  const q1 = withLib.components.find((c) => c.designator === 'Q1');
  assert.equal(q1.vRated, 60, 'library value wins over the inferred one');
  assert.equal(q1.inferred.vRated, undefined);
  assert.equal(q1.fromLibrary.vRated, 'Approved parts library');
  assert.ok(withLib.warnings.some((w) => /Ratings for Q1 were taken from Approved parts library/.test(w)));
  // Explicit BOM columns are never overwritten.
  const explicit = runReview({ bomCsv: 'Designator,MPN,V_rated\nQ1,ACME-Q7731,45', params: {}, library: small });
  assert.equal(explicit.components[0].vRated, 45);
});

const { base, suggestions } = suggestReplacements({ bomCsv: bom, params, library: lib });
const forRef = (ref) => suggestions.find((s) => s.ref === ref);

test('suggestions cover every part with a critical or major finding', () => {
  assert.equal(base.status, 'FAIL');
  assert.deepEqual(suggestions.map((s) => s.ref).sort(), ['C1,C2,C3', 'L1', 'Q1', 'R5']);
});

test('each suggestion is re-reviewed: the swapped part passes and the least over-designed comes first', () => {
  const q1 = forRef('Q1');
  assert.equal(q1.candidates[0].partNumber, 'DEMO-NFET-60V-7M');
  assert.ok(q1.candidates.every((c) => c.worst === 'pass' || c.worst === 'minor'));
  assert.ok(q1.candidates[0].tj > 60 && q1.candidates[0].tj < 150, 'Tj recomputed with the new part');
  assert.ok(!q1.candidates.some((c) => c.partNumber === 'DEMO-NFET-40V-9M' || c.partNumber === 'DEMO-NFET-30V-6M'));
  assert.equal(forRef('L1').candidates[0].partNumber, 'DEMO-IND-6U8-10A');
  assert.deepEqual(forRef('C1,C2,C3').candidates.map((c) => c.partNumber), ['DEMO-MLCC-10U-100V-1210']);
  // 0.25 W 1206 would run at 98 % — rejected; 2010 at 32 % comes first.
  assert.deepEqual(forRef('R5').candidates.map((c) => c.partNumber), ['DEMO-RES-2R2-2010', 'DEMO-RES-2R2-2512']);
});

test('incompatible parts are never offered: other inductance, lower capacitance, other dielectric family', () => {
  const all = suggestions.flatMap((s) => s.candidates.map((c) => c.partNumber));
  assert.ok(!all.includes('DEMO-IND-4U7-12A'), '4.7 µH is not a like-for-like swap for 6.8 µH');
  assert.ok(!all.includes('DEMO-MLCC-4U7-100V-1210'), 'less capacitance than the 10 µF it replaces');
  assert.ok(!all.includes('DEMO-POLY-100U-10V'), 'polymer is not offered for a ceramic position');
});

test('a part with no fixing candidate says so', () => {
  const small = { parts: lib.parts.filter((p) => !/DEMO-RES-2R2-(2010|2512)/.test(p.partNumber)) };
  const r = suggestReplacements({ bomCsv: bom, params, library: small });
  const r5 = r.suggestions.find((s) => s.ref === 'R5');
  assert.equal(r5.candidates.length, 0);
  assert.match(suggestionsToMarkdown(r), /R5 \(DEMO-RES-2R2-0603\).*no library part fixes it/);
});

test('suggestions markdown has numbers, not just verdicts', () => {
  const md = suggestionsToMarkdown({ base, suggestions });
  assert.match(md, /DEMO-NFET-60V-7M \| 60 V · 35 A · 7 mΩ \| pass — voltage 69 % · current \d+ % · Tj \d+ °C/);
  assert.match(md, /DEMO-RES-2R2-2010 \| 750 mW \| pass — power 32 %/);
  assert.doesNotMatch(md, /undefined|NaN/);
  assert.doesNotMatch(toConfluenceStorage(base), /undefined|NaN/);
});

test('a bootstrap diode is replaced by a bootstrap diode, not the biggest rectifier that passes', () => {
  const revB = suggestReplacements({ bomCsv: read('buck-24v-5v-revB.csv'), params, library: lib });
  const d1 = revB.suggestions.find((s) => s.ref === 'D1');
  assert.ok(d1, 'the 40 V cost-down diode is flagged');
  assert.equal(d1.candidates[0].partNumber, 'DEMO-DIODE-100V-BOOT');
  assert.deepEqual(d1.candidates[0].fitReasons, ['same purpose (bootstrap)', 'same current class']);
  const rect = d1.candidates.find((c) => c.partNumber === 'DEMO-SCHOTTKY-60V-5A');
  assert.ok(rect, 'the power Schottky still passes and stays listed as an alternative');
  assert.ok(rect.fit < d1.candidates[0].fit);
  assert.match(suggestionsToMarkdown(revB), /DEMO-DIODE-100V-BOOT .*same purpose \(bootstrap\)/);
});

test('fit score: package and current class', () => {
  const part = (o) => ({ kind: 'transistor', ...o });
  assert.equal(packageOf({ description: 'N-channel MOSFET 60 V 7 mOhm, PowerPAK 5x6' }), 'POWERPAK5X6');
  assert.equal(packageOf({ footprint: 'R_2010', description: '' }), null, 'footprint names without a case code are not guessed');
  assert.equal(packageOf({ description: 'MLCC 10 uF 25 V X7R 1210' }), '1210');
  const q = part({ description: 'MOSFET PowerPAK 5x6', iRated: 30 });
  assert.ok(fitScore(q, part({ description: 'MOSFET PowerPAK 5x6', iRated: 35 }), ['voltage']).score > fitScore(q, part({ description: 'MOSFET TOLL', iRated: 60 }), ['voltage']).score);
  // When current is the problem, a bigger current rating is the fix, not a mismatch.
  assert.deepEqual(fitScore(q, part({ description: 'MOSFET TOLL', iRated: 120 }), ['current']).reasons, []);
});
