// BOM revision comparison (rev A -> rev B).
//
// Two views of the same change:
//  1. What changed in the BOM: parts added, removed or replaced (MPN, value, ratings).
//  2. What that did to the design review: findings resolved, new, improved, regressed or
//     still open. This answers "did rev B fix what the review flagged, and did it break
//     anything else?" without anyone diffing spreadsheets by hand.
import { parseBom, expandDesignators } from './bom.js';
import { runReview } from './review.js';
import { formatValue, pct } from './units.js';
import { SEVERITY_ORDER } from './derating.js';
import { stressCell, ratingCell } from './report.js';

/** Fields compared per part, with the unit used to display them. */
const COMPARED = [
  ['partNumber', ''],
  ['value', ''],
  ['vRated', 'V'],
  ['iRated', 'A'],
  ['iSat', 'A'],
  ['pRated', 'W'],
  ['rippleRated', 'A'],
  ['rdsOn', 'Ω'],
  ['capacitance', 'F'],
  ['capTech', ''],
  ['role', ''],
];

const show = (v, unit) => (v == null || v === '' ? '—' : typeof v === 'number' ? formatValue(v, unit) : String(v));

/** Normalise a designator list ("C3, C1-C2" -> "C1,C2,C3") so groupings compare equal. */
export function normRef(ref) {
  const list = expandDesignators(String(ref ?? ''));
  if (!list.length) return String(ref ?? '');
  return [...new Set(list)].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).join(',');
}

/** Per-designator map of BOM lines. */
function byDesignator(components) {
  const m = new Map();
  for (const c of components) for (const d of c.designators ?? [c.designator]) m.set(d, c);
  return m;
}

/**
 * Part-level differences between two parsed BOMs. Designators with the same change are
 * grouped into one entry, e.g. "C1, C2, C3: 50 V MLCC -> 100 V MLCC".
 * @returns {{added:object[], removed:object[], changed:object[], unchangedCount:number}}
 */
export function diffBoms(oldComponents, newComponents) {
  const a = byDesignator(oldComponents);
  const b = byDesignator(newComponents);
  const groups = new Map();
  let unchangedCount = 0;
  const add = (type, ref, key, entry) => {
    const k = `${type}|${key}`;
    if (!groups.has(k)) groups.set(k, { type, refs: [], ...entry });
    groups.get(k).refs.push(ref);
  };
  for (const [ref, oldC] of a) {
    const newC = b.get(ref);
    if (!newC) {
      add('removed', ref, oldC.partNumber ?? oldC.value, { from: { partNumber: oldC.partNumber, value: oldC.value, description: oldC.description } });
      continue;
    }
    const fields = [];
    for (const [f, unit] of COMPARED) {
      const x = oldC[f] ?? null;
      const y = newC[f] ?? null;
      const same = typeof x === 'number' && typeof y === 'number' ? Math.abs(x - y) <= 1e-9 * Math.max(Math.abs(x), Math.abs(y)) : String(x ?? '') === String(y ?? '');
      if (!same) fields.push({ field: f, from: show(x, unit), to: show(y, unit) });
    }
    if (!fields.length) {
      unchangedCount += 1;
      continue;
    }
    add('changed', ref, JSON.stringify(fields), {
      from: { partNumber: oldC.partNumber, value: oldC.value, description: oldC.description },
      to: { partNumber: newC.partNumber, value: newC.value, description: newC.description },
      fields,
    });
  }
  for (const [ref, newC] of b) {
    if (!a.has(ref)) add('added', ref, newC.partNumber ?? newC.value, { to: { partNumber: newC.partNumber, value: newC.value, description: newC.description } });
  }
  const list = [...groups.values()].map((g) => ({ ...g, ref: normRef(g.refs.join(',')).replace(/,/g, ', ') }));
  const pick = (t) => list.filter((g) => g.type === t).sort((x, y) => x.ref.localeCompare(y.ref, 'en', { numeric: true }));
  return { added: pick('added'), removed: pick('removed'), changed: pick('changed'), unchangedCount };
}

const rank = (s) => (s === 'pass' || s == null ? 99 : SEVERITY_ORDER.indexOf(s));

/** Key that identifies "the same finding" across revisions. */
export const findingKey = (f) => `${normRef(f.ref)}|${f.check}`;

/**
 * Finding-level differences between two review results.
 * Each entry: { key, ref, check, change, from: {severity, values}, to: {severity, values}, message }
 * where change is resolved | new | improved | regressed | open.
 */
export function diffReviews(oldResult, newResult) {
  const index = (r) => new Map(r.findings.filter((f) => f.check !== 'dc-bias').map((f) => [findingKey(f), f]));
  const a = index(oldResult);
  const b = index(newResult);
  const view = (f) => (f ? { severity: f.severity, values: f.stress == null && f.rating == null ? '' : `${stressCell(f)} → ${ratingCell(f)}` } : null);
  const out = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(k);
    const y = b.get(k);
    const rx = rank(x?.severity);
    const ry = rank(y?.severity);
    if (rx === 99 && ry === 99) continue; // passed (or absent) in both revisions
    let change;
    if (ry === 99) change = 'resolved';
    else if (rx === 99) change = 'new';
    else if (ry > rx) change = 'improved';
    else if (ry < rx) change = 'regressed';
    else change = 'open';
    const f = y ?? x;
    out.push({
      key: k,
      ref: f.ref,
      check: f.check,
      change,
      from: view(x),
      to: view(y),
      // Why it is resolved: a part that disappears from the BOM resolves its findings too.
      message: change === 'resolved' ? (y ? `Now passes: ${y.message}` : 'Part removed from the BOM.') : y.message,
      recommendation: change === 'resolved' ? null : y.recommendation ?? null,
    });
  }
  const order = { regressed: 0, new: 1, open: 2, improved: 3, resolved: 4 };
  return out.sort((p, q) => order[p.change] - order[q.change] || rank(p.to?.severity ?? p.from?.severity) - rank(q.to?.severity ?? q.from?.severity));
}

/**
 * Parse a sub-task summary written by toSubtasks() back into a finding key:
 * "[CRITICAL] Q1: voltage — 104% of rating" -> "Q1|voltage". Returns null for other summaries.
 */
export function findingKeyFromSummary(summary) {
  const m = /^\[(CRITICAL|MAJOR|MINOR|INFO)\]\s+(.+?):\s+([\w-]+)\s+—/.exec(String(summary ?? ''));
  return m ? `${normRef(m[2])}|${m[3]}` : null;
}

/**
 * Full revision comparison: parse both BOMs, review both with the same parameters, diff.
 * @param {{ oldBomCsv:string, newBomCsv:string, params:object, profile?:string, library?:object }} input
 */
export function compareRevisions({ oldBomCsv, newBomCsv, params, profile, library, policy }) {
  const oldReview = runReview({ bomCsv: oldBomCsv, params, profile, library, policy });
  const newReview = runReview({ bomCsv: newBomCsv, params, profile, library, policy });
  const bom = diffBoms(parseBom(oldBomCsv).components, parseBom(newBomCsv).components);
  const findings = diffReviews(oldReview, newReview);
  const tally = { resolved: 0, new: 0, regressed: 0, improved: 0, open: 0 };
  for (const f of findings) tally[f.change] += 1;
  const eff = (r) => (r.analysis?.ok ? r.analysis.efficiencyMin : null);
  // Verdict of the change itself: anything new or worse needs attention before release.
  const verdict = tally.new || tally.regressed ? 'REGRESSIONS' : tally.open ? 'IMPROVED_STILL_OPEN' : 'ALL_RESOLVED';
  return {
    verdict,
    tally,
    old: { status: oldReview.status, counts: oldReview.counts, efficiencyMin: eff(oldReview) },
    new: { status: newReview.status, counts: newReview.counts, efficiencyMin: eff(newReview) },
    profile: newReview.profile,
    params: newReview.params,
    bom,
    findings,
    warnings: [...new Set([...oldReview.warnings.map((w) => `rev A: ${w}`), ...newReview.warnings.map((w) => `rev B: ${w}`)])],
    oldReview,
    newReview,
  };
}

const VERDICT_TEXT = {
  REGRESSIONS: 'New or worse findings',
  IMPROVED_STILL_OPEN: 'Improved, findings still open',
  ALL_RESOLVED: 'All findings resolved',
};
const CHANGE_ICON = { resolved: '✅', new: '🆕', regressed: '🔺', improved: '🔽', open: '⏳' };

const md = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const effText = (x) => (x == null ? '—' : pct(x, 1));

/** Short markdown summary for the agent / MCP clients. */
export function revisionToMarkdown(cmp, { oldLabel = 'rev A', newLabel = 'rev B', maxRows = 20 } = {}) {
  const t = cmp.tally;
  const lines = [
    `**BOM revision check: ${VERDICT_TEXT[cmp.verdict]}** — ${oldLabel} → ${newLabel}.`,
    `Review: ${cmp.old.status} → ${cmp.new.status} · critical ${cmp.old.counts.critical} → ${cmp.new.counts.critical} · major ${cmp.old.counts.major} → ${cmp.new.counts.major} · model efficiency ${effText(cmp.old.efficiencyMin)} → ${effText(cmp.new.efficiencyMin)}.`,
    `Findings: ✅ ${t.resolved} resolved · 🆕 ${t.new} new · 🔺 ${t.regressed} worse · 🔽 ${t.improved} better · ⏳ ${t.open} still open.`,
    `BOM: ${cmp.bom.changed.length} changed, ${cmp.bom.added.length} added, ${cmp.bom.removed.length} removed, ${cmp.bom.unchangedCount} designators unchanged.`,
  ];
  if (cmp.findings.length) {
    lines.push('', '| | Ref | Check | Before | After |', '|---|---|---|---|---|');
    for (const f of cmp.findings.slice(0, maxRows)) {
      const cell = (v) => (v ? `${v.severity}${v.values ? ` (${v.values})` : ''}` : '—');
      lines.push(`| ${CHANGE_ICON[f.change]} ${f.change} | ${md(f.ref)} | ${f.check} | ${md(cell(f.from))} | ${md(cell(f.to))} |`);
    }
  }
  return lines.join('\n');
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const lz = (colour, text) =>
  `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${colour}</ac:parameter><ac:parameter ac:name="title">${esc(text)}</ac:parameter></ac:structured-macro>`;
const CHANGE_COLOUR = { resolved: 'Green', new: 'Red', regressed: 'Red', improved: 'Blue', open: 'Yellow' };
const SEV_COLOUR = { critical: 'Red', major: 'Red', minor: 'Yellow', info: 'Blue', pass: 'Green' };

/**
 * True when the sub-task filed for this finding can be closed. Sub-tasks are only filed for
 * critical and major findings, so the issue they track is fixed once the finding passes, the
 * part is gone, or it improved to minor / info (still worth a look, but no longer a failure).
 */
export function closesSubtask(f) {
  return f.change === 'resolved' || (f.change === 'improved' && !['critical', 'major'].includes(f.to?.severity));
}

/**
 * Confluence storage-format page body.
 * @param {object} cmp result of compareRevisions
 * @param {{ issueKey?:string, oldLabel?:string, newLabel?:string, subtasks?:Record<string,{key:string,status:string}> }} opts
 *   subtasks maps finding keys to existing Jira sub-tasks, so closable ones are marked.
 */
export function revisionToConfluenceStorage(cmp, { issueKey, oldLabel = 'rev A', newLabel = 'rev B', subtasks = {} } = {}) {
  const h = [];
  const vColour = cmp.verdict === 'REGRESSIONS' ? 'Red' : cmp.verdict === 'ALL_RESOLVED' ? 'Green' : 'Yellow';
  h.push(`<p>${lz(vColour, VERDICT_TEXT[cmp.verdict])} <strong>${esc(oldLabel)}</strong> → <strong>${esc(newLabel)}</strong>${issueKey ? ` · Jira: <strong>${esc(issueKey)}</strong>` : ''} · derating profile ${esc(cmp.profile.label)}</p>`);
  h.push('<table><tbody><tr><th></th><th>Verdict</th><th>Critical</th><th>Major</th><th>Minor</th><th>Model efficiency (min)</th></tr>');
  for (const [label, r] of [[oldLabel, cmp.old], [newLabel, cmp.new]]) {
    h.push(`<tr><td><strong>${esc(label)}</strong></td><td>${esc(r.status.replace(/_/g, ' '))}</td><td>${r.counts.critical}</td><td>${r.counts.major}</td><td>${r.counts.minor}</td><td>${effText(r.efficiencyMin)}</td></tr>`);
  }
  h.push('</tbody></table>');

  h.push('<h2>Findings</h2><table><tbody><tr><th>Change</th><th>Ref</th><th>Check</th><th>Before</th><th>After</th><th>Sub-task</th><th>Note</th></tr>');
  for (const f of cmp.findings) {
    const cell = (v) => (v ? `${lz(SEV_COLOUR[v.severity] ?? 'Grey', v.severity)} ${esc(v.values)}` : '—');
    const st = subtasks[f.key];
    const stCell = st ? `${esc(st.key)} (${esc(st.status)})${closesSubtask(f) ? ' — can be closed' : ''}` : '—';
    const note = f.change === 'resolved' ? f.message : f.recommendation ?? f.message;
    h.push(`<tr><td>${lz(CHANGE_COLOUR[f.change], f.change)}</td><td>${esc(f.ref)}</td><td>${esc(f.check)}</td><td>${cell(f.from)}</td><td>${cell(f.to)}</td><td>${stCell}</td><td>${esc(note)}</td></tr>`);
  }
  h.push('</tbody></table>');

  h.push('<h2>BOM changes</h2><table><tbody><tr><th>Change</th><th>Ref</th><th>Before</th><th>After</th><th>What changed</th></tr>');
  const part = (p) => (p ? esc([p.partNumber, p.value].filter(Boolean).join(' · ')) : '—');
  for (const c of [...cmp.bom.changed, ...cmp.bom.added, ...cmp.bom.removed]) {
    const what = c.fields ? c.fields.filter((x) => x.field !== 'partNumber').map((x) => `${x.field}: ${x.from} → ${x.to}`).join('; ') : '';
    h.push(`<tr><td>${esc(c.type)}</td><td>${esc(c.ref)}</td><td>${part(c.from)}</td><td>${part(c.to)}</td><td>${esc(what)}</td></tr>`);
  }
  h.push(`</tbody></table><p>${cmp.bom.unchangedCount} designators unchanged.</p>`);
  if (cmp.warnings.length) h.push(`<h2>Warnings</h2><ul>${cmp.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`);
  return h.join('\n');
}
