// Approved-parts library: the team's list of qualified parts with their ratings, kept as a
// table on a Confluence page (or a CSV). Two uses:
//  1. Ratings lookup: a BOM part whose MPN is in the library takes its ratings from there
//     instead of guessing them from the description (library data beats inference).
//  2. Replacement suggestions: for every part with a critical or major finding, try each
//     library part of the same kind in its place, re-run the whole review, and keep the ones
//     that fix the part without making anything else worse.
import { parseBom, parseCsv } from './bom.js';
import { htmlTables } from './spec.js';
import { runReview } from './review.js';
import { SEVERITY_ORDER } from './derating.js';
import { formatValue } from './units.js';

/** Category text -> designator prefix, so library parts are classified like BOM lines. */
const CATEGORY_PREFIX = [
  [/mosfet|\bfet\b|transistor|gan|igbt|switch/i, 'Q'],
  [/diode|schottky|rectifier|tvs|zener/i, 'D'],
  [/inductor|choke|coil/i, 'L'],
  [/capacitor|\bcap\b|mlcc/i, 'C'],
  [/resistor|\bres\b|shunt/i, 'R'],
  [/controller|regulator|\bic\b|driver/i, 'U'],
];
const CATEGORY_HEADER = /^(category|class|kind|parttype|componenttype|type|group)$/;
const normHeader = (h) => String(h).toLowerCase().replace(/\(([^)]*)\)|\[([^\]]*)\]/g, '').replace(/[\s_\-.()/]+/g, '');

/** Prefix for a library row from its category cell, else from its description / MPN. */
function prefixFor(category, fallbackText) {
  for (const [re, p] of CATEGORY_PREFIX) if (re.test(category ?? '')) return p;
  for (const [re, p] of CATEGORY_PREFIX) if (re.test(fallbackText ?? '')) return p;
  return null;
}

const csvCell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

/**
 * Library from table rows (header first). Needs an MPN column; a Category/Type column with
 * MOSFET / Diode / Inductor / Capacitor / Resistor tells parts apart (else the description).
 * @returns {{ parts: object[], warnings: string[] }}
 */
export function libraryFromRows(rows, source = 'parts library') {
  const warnings = [];
  if (!rows?.length || rows.length < 2) return { parts: [], warnings: [`${source}: no rows.`] };
  const header = rows[0].map((h) => String(h).trim());
  const catIdx = header.findIndex((h) => CATEGORY_HEADER.test(normHeader(h)));
  // Only treat "Type" as the category when it holds categories, not dielectrics like X7R.
  const isCategory =
    catIdx >= 0 && rows.slice(1).some((r) => CATEGORY_PREFIX.some(([re]) => re.test(r[catIdx] ?? '')));
  const keep = header.map((_, i) => !(isCategory && i === catIdx));
  const descIdx = header.findIndex((h) => /^(description|desc)$/.test(normHeader(h)));
  const lines = [['Designator', ...header.filter((_, i) => keep[i])].map(csvCell).join(',')];
  const counters = {};
  rows.slice(1).forEach((r, n) => {
    const prefix = prefixFor(isCategory ? r[catIdx] : null, [r[descIdx], ...r].join(' '));
    if (!prefix) {
      warnings.push(`${source}: row ${n + 2} has no recognisable part category; skipped.`);
      return;
    }
    counters[prefix] = (counters[prefix] ?? 0) + 1;
    lines.push([`${prefix}${900 + counters[prefix]}`, ...r.filter((_, i) => keep[i])].map(csvCell).join(','));
  });
  const parsed = parseBom(lines.join('\n'));
  const parts = parsed.components
    .filter((c) => c.partNumber)
    .map((c) => ({ ...c, libraryPart: true, designator: c.partNumber, designators: [] }));
  if (!parts.length) warnings.push(`${source}: no parts with an MPN column were found.`);
  return { parts, warnings: [...warnings, ...parsed.warnings.map((w) => `${source}: ${w}`)] };
}

/** Library from CSV text. */
export function libraryFromCsv(text, source) {
  return libraryFromRows(parseCsv(text), source);
}

/** Library from a Confluence page body: the first table with an MPN / part-number column. */
export function libraryFromStorage(html, source = 'parts library page') {
  const table = htmlTables(html).find((t) => t[0]?.some((h) => /^(mpn|partnumber|manufacturerpartnumber|mfrpn|pn)$/.test(normHeader(h))));
  if (!table) return { parts: [], warnings: [`${source}: no table with an MPN column.`] };
  return libraryFromRows(table, source);
}

/** Ratings and model data a library entry can supply. */
export const LIBRARY_FIELDS = ['vRated', 'iRated', 'iSat', 'pRated', 'rippleRated', 'rdsOn', 'qg', 'tr', 'tf', 'rthJA', 'tjMax', 'vf', 'dcr', 'esr'];

const mpnKey = (s) => String(s ?? '').trim().toUpperCase();

/**
 * Fill BOM ratings from the library for parts whose MPN is listed. Explicit BOM values stay;
 * values the engine only inferred from descriptions are replaced by library data.
 * Mutates the components; returns the designators that were matched.
 */
export function applyLibrary(components, library, source = 'parts library') {
  const byMpn = new Map((library?.parts ?? []).map((p) => [mpnKey(p.partNumber), p]));
  const matched = [];
  for (const c of components) {
    const lib = byMpn.get(mpnKey(c.partNumber));
    if (!lib) continue;
    let used = false;
    for (const f of LIBRARY_FIELDS) {
      if (lib[f] == null) continue;
      const inferred = c.inferred && c.inferred[f];
      if (c[f] == null || inferred) {
        c[f] = lib[f];
        if (inferred) delete c.inferred[f];
        (c.fromLibrary ??= {})[f] = source;
        used = true;
      }
    }
    if (c.kind === 'capacitor' && !c.capTech && lib.capTech) c.capTech = lib.capTech;
    if (used) matched.push(c.designator);
  }
  return matched;
}

const rank = (s) => (s === 'pass' || s == null ? 99 : SEVERITY_ORDER.indexOf(s));
const isBad = (s) => s === 'critical' || s === 'major';

/** Same physical kind of part; capacitors must also share a technology family. */
function compatible(orig, cand) {
  if (orig.kind !== cand.kind) return false;
  if (orig.kind === 'capacitor' && orig.capTech && cand.capTech) {
    const fam = (t) => (t.startsWith('ceramic') ? 'ceramic' : t);
    if (fam(orig.capTech) !== fam(cand.capTech)) return false;
    // A replacement capacitor must keep at least the capacitance it replaces.
    if (orig.capacitance && cand.capacitance && cand.capacitance < orig.capacitance * 0.999) return false;
  }
  if (orig.kind === 'inductor' && orig.inductance && cand.inductance) {
    // Inductance sets ripple and loop behaviour: only ±10 % swaps are like-for-like.
    if (Math.abs(cand.inductance / orig.inductance - 1) > 0.1) return false;
  }
  if (orig.kind === 'resistor' && orig.resistance && cand.resistance) {
    if (Math.abs(cand.resistance / orig.resistance - 1) > 0.01) return false;
  }
  return true;
}

// What a part is for, read from its description and role. A bootstrap diode should be replaced
// by another bootstrap diode, not by the largest power rectifier that happens to pass.
const PURPOSES = [
  ['bootstrap', /\bboot(strap)?\b|\bbst\b/i],
  ['snubber', /snub/i],
  ['gate drive', /\bgate\b/i],
  ['current sense', /\bsense\b|\bshunt\b|\bcs\b/i],
  ['feedback', /feedback|\bfb\b/i],
  ['TVS / clamp', /\btvs\b|clamp|zener/i],
  ['power rectifier', /rectifier|freewheel|catch|\bD_FW\b/i],
];
const PACKAGE_RE =
  /\b(01005|0201|0402|0603|0805|1206|1210|1812|2010|2220|2512|SOD-?\d+\w*|SOT-?\d+\w*|SMA|SMB|SMC|PowerPAK[\s-]*[\w.x]+|PowerDI-?\d+|TOLL|D2PAK|DPAK|TO-?\d+\w*|[DV]?QFN[\w-]*|SON[\w-]*)\b/i;

const purposesOf = (p) => new Set(PURPOSES.filter(([, re]) => re.test(`${p.description ?? ''} ${p.role ?? ''} ${p.value ?? ''}`)).map(([n]) => n));
/** Package/case of a part: the footprint column if there is one, else a case code in the description. */
export function packageOf(p) {
  const m = `${p.footprint ?? ''} ${p.description ?? ''}`.match(PACKAGE_RE);
  return m ? m[1].toUpperCase().replace(/[\s-]+/g, '') : null;
}

/**
 * How well a candidate fits the place of the original, beyond passing the review:
 * same purpose (bootstrap, snubber…), same package, and the same current class when current
 * is not what needs fixing. Higher is a closer, drop-in-like swap.
 * @returns {{ score:number, reasons:string[] }}
 */
export function fitScore(orig, cand, problemChecks = []) {
  const reasons = [];
  let score = 0;
  const po = purposesOf(orig);
  const pc = purposesOf(cand);
  const shared = [...po].filter((x) => pc.has(x));
  if (shared.length) {
    score += 2;
    reasons.push(`same purpose (${shared.join(', ')})`);
  } else if (po.size && pc.size) {
    score -= 2;
    reasons.push(`different purpose (${[...pc].join(', ')})`);
  }
  const ko = packageOf(orig);
  const kc = packageOf(cand);
  if (ko && kc && ko === kc) {
    score += 1;
    reasons.push(`same package (${kc})`);
  }
  const currentIsTheProblem = problemChecks.some((c) => c === 'current' || c === 'thermal' || c === 'irms' || c === 'isat');
  if ((orig.kind === 'diode' || orig.kind === 'transistor') && !currentIsTheProblem && orig.iRated && cand.iRated) {
    const ratio = cand.iRated / orig.iRated;
    if (ratio >= 0.5 && ratio <= 2) {
      score += 1;
      reasons.push('same current class');
    } else if (ratio > 3) {
      score -= 1;
      reasons.push(`${Math.round(ratio)}× the current rating`);
    }
  }
  return { score, reasons };
}

/** Swap a candidate's ratings onto a BOM line, keeping designators, role and operating values. */
function substitute(orig, cand) {
  const out = { ...orig, inferred: {}, fromLibrary: {} };
  for (const f of [...LIBRARY_FIELDS, 'capacitance', 'inductance', 'resistance', 'capTech', 'partNumber', 'value', 'description', 'footprint']) {
    if (cand[f] != null && cand[f] !== '') out[f] = cand[f];
  }
  return out;
}

/** Short ratings label for a part, e.g. "60 V · 35 A · 7 mΩ". */
export function ratingsLabel(p) {
  const bits = [];
  if (p.vRated != null) bits.push(formatValue(p.vRated, 'V'));
  if (p.kind === 'inductor' && p.iSat != null) bits.push(`Isat ${formatValue(p.iSat, 'A')}`);
  if (p.iRated != null) bits.push(formatValue(p.iRated, 'A'));
  if (p.pRated != null) bits.push(formatValue(p.pRated, 'W'));
  if (p.rdsOn != null) bits.push(formatValue(p.rdsOn, 'Ω'));
  if (p.capacitance != null) bits.push(formatValue(p.capacitance, 'F'));
  if (p.inductance != null) bits.push(formatValue(p.inductance, 'H'));
  return bits.join(' · ');
}

/**
 * Suggest library replacements for BOM lines with critical or major findings.
 * Each candidate is validated by re-running the full review with that one line swapped, so
 * losses, Tj, efficiency and ripple are all recomputed. A candidate is kept when its line has
 * no critical/major finding and no other line or system check gets worse.
 * @param {{ bomCsv:string, params:object, profile?:string, library:{parts:object[]}, maxPerPart?:number }} input
 */
export function suggestReplacements({ bomCsv, params, profile, library, policy, maxPerPart = 3 }) {
  const base = runReview({ bomCsv, params, profile, library, policy });
  const comps = base.components;
  const findingsOf = (result, designator) => result.findings.filter((f) => f.ref === designator && f.check !== 'dc-bias');
  const worstOf = (list) => list.reduce((w, f) => (rank(f.severity) < rank(w) ? f.severity : w), 'pass');
  const otherBad = (result, designator) =>
    result.findings.filter((f) => f.ref !== designator && isBad(f.severity)).map((f) => `${f.ref}|${f.check}`);
  const baseOtherBad = (d) => new Set(otherBad(base, d));

  const out = [];
  for (const orig of comps) {
    const own = findingsOf(base, orig.designator);
    const problems = own.filter((f) => isBad(f.severity));
    if (!problems.length) continue;
    const before = new Set(baseOtherBad(orig.designator));
    const candidates = [];
    for (const cand of library?.parts ?? []) {
      if (mpnKey(cand.partNumber) === mpnKey(orig.partNumber) || !compatible(orig, cand)) continue;
      const swapped = comps.map((c) => (c === orig ? substitute(orig, cand) : c));
      const r = runReview({ bomCsv, params, profile, policy, components: swapped });
      const mine = findingsOf(r, orig.designator);
      if (mine.some((f) => isBad(f.severity))) continue;
      // Reject a swap that breaks something elsewhere (e.g. efficiency or another part's Tj).
      if (otherBad(r, orig.designator).some((k) => !before.has(k))) continue;
      const util = mine.filter((f) => f.utilization != null && f.check !== 'thermal').map((f) => f.utilization);
      const tj = mine.find((f) => f.check === 'thermal')?.stress ?? null;
      const fit = fitScore(orig, cand, problems.map((f) => f.check));
      candidates.push({
        partNumber: cand.partNumber,
        description: cand.description ?? '',
        ratings: ratingsLabel(cand),
        fit: fit.score,
        fitReasons: fit.reasons,
        worst: worstOf(mine),
        // Highest utilisation among its checks: closest to the limit = least over-designed.
        maxUtilization: util.length ? Math.max(...util) : null,
        checks: mine.map((f) => ({ check: f.check, severity: f.severity, verdict: f.verdict ?? '', stress: f.stress, rating: f.rating, unit: f.unit, utilization: f.utilization })),
        tj,
        efficiencyMin: r.analysis?.ok ? r.analysis.efficiencyMin : null,
        status: r.status,
        counts: r.counts,
      });
    }
    // Clean passes first, then minor; within a tier, the closest drop-in (same purpose, package,
    // current class), then the least over-designed part (cost proxy). Remaining ties (two 60 V
    // FETs at the same Vds ratio): the cooler junction wins.
    candidates.sort(
      (a, b) =>
        rank(b.worst) - rank(a.worst) ||
        b.fit - a.fit ||
        (b.maxUtilization ?? 0) - (a.maxUtilization ?? 0) ||
        (a.tj ?? 0) - (b.tj ?? 0),
    );
    out.push({
      ref: orig.designator,
      partNumber: orig.partNumber,
      role: orig.role,
      problems: problems.map((f) => ({ check: f.check, severity: f.severity, verdict: f.verdict ?? '', message: f.message })),
      candidates: candidates.slice(0, maxPerPart),
      considered: (library?.parts ?? []).filter((c) => compatible(orig, c)).length,
    });
  }
  return { base, suggestions: out };
}

/** "voltage 69 % · current 22 % · Tj 78 °C" for one candidate. */
export function candidateSummary(c) {
  return c.checks
    .map((x) => (x.check === 'thermal' && x.stress != null ? `Tj ${x.stress.toFixed(0)} °C` : x.utilization != null ? `${x.check} ${Math.round(x.utilization * 100)} %` : null))
    .filter(Boolean)
    .join(' · ');
}

/** " · same purpose (bootstrap) · same package (1210)" or "". */
const fitNote = (c) => (c.fitReasons?.length ? ` · ${c.fitReasons.join(' · ')}` : '');

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Confluence storage-format section "Suggested replacements" for a review report page. */
export function suggestionsToConfluenceStorage({ suggestions }, { libraryTitle, libraryUrl } = {}) {
  if (!suggestions.length) return '';
  const src = libraryUrl ? `<a href="${esc(libraryUrl)}">${esc(libraryTitle ?? 'parts library')}</a>` : esc(libraryTitle ?? 'the parts library');
  const rows = suggestions.flatMap((s) => {
    const problem = esc(s.problems.map((p) => `${p.severity} ${p.check}`).join(', '));
    if (!s.candidates.length) return [`<tr><td>${esc(s.ref)}</td><td>${esc(s.partNumber)}</td><td>${problem}</td><td colspan="3">No qualified part fixes it (${s.considered} compatible parts checked).</td></tr>`];
    return s.candidates.map(
      (c, i) =>
        `<tr><td>${i ? '' : esc(s.ref)}</td><td>${i ? '' : esc(s.partNumber)}</td><td>${i ? '' : problem}</td><td><strong>${esc(c.partNumber)}</strong></td><td>${esc(c.ratings)}</td><td>${esc(`${c.worst} — ${candidateSummary(c)}${fitNote(c)}`)}</td></tr>`,
    );
  });
  return [
    '<h2>Suggested replacements</h2>',
    `<p>Parts from ${src} that fix each critical or major finding. Every suggestion was checked by re-running the full review with that part in place (losses, T<sub>j</sub>, efficiency and ripple recomputed); the closest drop-in (same purpose, package and current class) is listed first, then the least over-designed part.</p>`,
    '<table><tbody><tr><th>Ref</th><th>Current part</th><th>Problem</th><th>Suggested part</th><th>Ratings</th><th>Result with this part</th></tr>',
    ...rows,
    '</tbody></table>',
  ].join('\n');
}

/** Markdown table of suggestions for the agent / MCP clients. */
export function suggestionsToMarkdown({ base, suggestions }) {
  if (!suggestions.length) return 'No part has a critical or major finding: nothing to replace.';
  const lines = ['| Ref | Problem | Suggested part | Ratings | Result |', '|---|---|---|---|---|'];
  for (const s of suggestions) {
    const problem = s.problems.map((p) => `${p.severity} ${p.check}`).join(', ');
    if (!s.candidates.length) {
      lines.push(`| ${s.ref} (${s.partNumber}) | ${problem} | — | — | no library part fixes it (${s.considered} compatible checked) |`);
      continue;
    }
    for (const c of s.candidates) lines.push(`| ${s.ref} (${s.partNumber}) | ${problem} | ${c.partNumber} | ${c.ratings} | ${c.worst} — ${candidateSummary(c)}${fitNote(c)} |`);
  }
  return [`**Replacement suggestions** — base review ${base.status} (${base.counts.critical} critical, ${base.counts.major} major).`, '', ...lines].join('\n');
}
