// "Try with a sample design": everything a first-time user (or a hackathon judge on a fresh
// site) needs to see the whole app working in under a minute — a 24 V → 5 V / 6 A buck stage
// with two BOM revisions and bench measurements, plus the two optional Confluence pages the
// app reads (company derating policy, approved parts library).
//
// Pure functions only (no Forge imports), so this module is unit-tested directly.
import { BOM_REV_A, BOM_REV_B, BENCH_REV_A, APPROVED_PARTS, DERATING_POLICY } from './samples/data.js';
import { parseCsv } from './engine/index.js';

/** Prefix of every sample attachment, so the app can tell them apart from the user's own files. */
export const SAMPLE_PREFIX = 'sample-';

/**
 * Files attached to the issue, in upload order. The "revA"/"revB" labels in the names are what
 * the revision comparison uses to tell old from new, whatever order Jira lists them in.
 */
export const SAMPLE_FILES = [
  { filename: 'sample-power-board-revA-bom.csv', text: BOM_REV_A, what: 'BOM, revision A' },
  { filename: 'sample-bench-revA.csv', text: BENCH_REV_A, what: 'bench measurements of rev A (12 operating points)' },
  { filename: 'sample-power-board-revB-bom.csv', text: BOM_REV_B, what: 'BOM, revision B (fixes plus a cost-down)' },
];

/** Design parameters written into the issue description ("Name: value" lines the app reads). */
export const SAMPLE_PARAM_LINES = [
  'Topology: buck',
  'Vin: 18-36 V',
  'Vout: 5 V',
  'Iout: 6 A',
  'fsw: 400 kHz',
  'Ambient max: 60 °C',
  'Efficiency min: 92 %',
  'Efficiency min load: 50 %',
  'Output ripple max: 50 mV',
  'Vout tolerance: ±2 %',
  'Component temp max: 105 °C',
  'Derating profile: industrial',
];

/** Titles the app looks up by default (kept in sync with POLICY_PAGE_TITLE / LIBRARY_PAGE_TITLE). */
export const SAMPLE_PAGES = [
  {
    title: 'Derating policy',
    intro:
      'Maximum stress as a fraction of the part rating, by derating profile. The HW Design Review app reads this table and applies it on top of its built-in profiles in every review. Tj margin is in °C below Tj(max). This is a sample policy: edit the numbers to match your company rules.',
    csv: DERATING_POLICY,
    what: 'company derating limits per part type and profile (30 rules)',
  },
  {
    title: 'Approved parts library',
    intro:
      'Parts qualified for new designs, with their ratings. The HW Design Review app fills in missing ratings from this table and proposes replacements from it for failing parts. This is a sample library: replace it with your own approved parts.',
    csv: APPROVED_PARTS,
    what: 'qualified parts with ratings, used for missing ratings and replacement suggestions',
  },
];

/** Escape text for Confluence storage format (XHTML). */
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** CSV text -> Confluence storage-format table (first row as header cells). */
export function csvToStorageTable(csv) {
  const rows = parseCsv(csv).filter((r) => r.some((c) => String(c).trim() !== ''));
  if (!rows.length) return '';
  const tr = (cells, tag) => `<tr>${cells.map((c) => `<${tag}>${esc(c)}</${tag}>`).join('')}</tr>`;
  return `<table><tbody>${tr(rows[0], 'th')}${rows.slice(1).map((r) => tr(r, 'td')).join('')}</tbody></table>`;
}

/** Storage-format body of a sample Confluence page. */
export function samplePageStorage(page) {
  return `<p>${esc(page.intro)}</p>${csvToStorageTable(page.csv)}<p><em>Created by the HW Design Review app as a sample.</em></p>`;
}

/**
 * The issue description with the sample design parameters appended (the existing text is kept).
 * @param {object|null} adf current description (ADF document) or null when empty
 */
export function descriptionWithSampleParams(adf) {
  const para = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
  const existing = adf?.type === 'doc' && Array.isArray(adf.content) ? adf.content : [];
  return {
    type: 'doc',
    version: 1,
    content: [
      ...existing,
      para('Sample design (added by HW Design Review): 24 V → 5 V / 6 A synchronous buck stage, power board rev A → rev B.'),
      ...SAMPLE_PARAM_LINES.map(para),
    ],
  };
}
