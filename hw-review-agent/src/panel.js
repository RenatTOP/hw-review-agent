// View model for the "HW Review" Jira issue panel.
//
// The resolver runs the same deterministic engine as the Rovo actions, then this module
// turns the (large) engine results into a small, plain JSON object that the UI Kit
// frontend can render directly. Keeping this a pure function (no Forge imports) means it
// can be unit-tested without mocking anything.
import { formatValue, stressCell, ratingCell, changeText, beyondRangeCells, closesSubtask } from './engine/index.js';

/** How many findings the panel lists per tab (the full list lives in the Confluence report). */
export const PANEL_MAX_FINDINGS = 25;

/** Rounded percentage (0.9234 -> 92.3) for chart values; charts want numbers, not strings. */
const pct1 = (x) => Math.round(x * 1000) / 10;

/** Load label used on the chart's x axis, e.g. "1.5 A". Strings keep the axis categorical. */
const ampsLabel = (a) => `${Number(a.toFixed(2))} A`;

/** Volts label for chart series, e.g. "24 V". */
const voltsLabel = (v) => `${Number(v.toFixed(1))} V`;

/** Engine findings -> rows for the panel table (actionable ones only, worst first). */
function panelFindings(findings, refOf) {
  const actionable = findings.filter((f) => f.severity !== 'pass');
  return {
    rows: actionable.slice(0, PANEL_MAX_FINDINGS).map((f) => ({
      severity: f.severity,
      ref: refOf(f),
      check: f.check,
      // Same "stress → rating" formatting as the Confluence report, e.g. "41.4 V → 40 V".
      values: f.stress == null && f.rating == null ? '' : `${stressCell(f)} → ${ratingCell(f)}`,
      verdict: f.verdict ?? '',
      fix: f.fix ?? '',
      message: f.message ?? '',
    })),
    omitted: Math.max(0, actionable.length - PANEL_MAX_FINDINGS),
  };
}

/** Design review result -> panel section. With library replacements, Fix names the part. */
export function reviewSection({ result, bomSource, replacements = [], library = null, policy = null }) {
  const { rows, omitted } = panelFindings(result.findings, (f) => [f.ref, f.partNumber].filter(Boolean).join(' · '));
  const best = new Map(replacements.filter((s) => s.candidates.length).map((s) => [s.ref, s.candidates[0]]));
  for (const row of rows) {
    const ref = row.ref.split(' · ')[0];
    const c = best.get(ref);
    if (c && (row.severity === 'critical' || row.severity === 'major')) row.fix = `→ ${c.partNumber} (${c.ratings})`;
  }
  const a = result.analysis;
  return {
    status: result.status,
    counts: result.counts,
    profile: result.profile.label,
    source: bomSource,
    componentCount: result.componentCount,
    inferredCount: result.components?.filter((c) => c.inferred && Object.keys(c.inferred).length).length ?? 0,
    efficiencyMin: a?.ok ? pct1(a.efficiencyMin) : null,
    rippleOut: a?.ok && a.rippleV != null ? formatValue(a.rippleV, 'V') : null,
    findings: rows,
    omitted,
    library,
    // Company derating policy page and the limits it changed against the built-in profile.
    policy: policy ? { ...policy, changes: (result.profile.policyChanges ?? []).map(changeText) } : null,
    replacementCount: best.size,
    warnings: result.warnings.slice(0, 5),
  };
}

/**
 * Efficiency-vs-load chart rows: [load label, efficiency %, series].
 * One "Measured <Vin>" series per input voltage, plus "Model <Vin>" where the loss model
 * was compared. Rows are sorted by load so the lines are drawn left to right.
 */
export function efficiencyChart(result) {
  const rows = [];
  for (const p of result.curve ?? []) rows.push({ iout: p.iout, row: [ampsLabel(p.iout), pct1(p.eff), `Measured ${voltsLabel(p.vin)}`] });
  for (const p of result.model?.points ?? []) {
    if (p.vin == null || p.iout == null) continue;
    rows.push({ iout: p.iout, row: [ampsLabel(p.iout), pct1(p.model), `Model ${voltsLabel(p.vin)}`] });
  }
  rows.sort((a, b) => a.iout - b.iout);
  return rows.map((r) => r.row);
}

/**
 * Hue pairs per input voltage: [measured (saturated), model (light)], so each measured
 * curve and its model share one colour family. Values are Atlassian Design System hexes.
 */
const HUES = [
  ['#0C66E4', '#85B8FF'], // blue
  ['#22A06B', '#7EE2B8'], // green
  ['#6E5DC6', '#B8ACF6'], // purple
  ['#E56910', '#FEC195'], // orange
  ['#1D7F8C', '#9DD9EE'], // teal
  ['#C9372C', '#FD9891'], // red
];

/** LineChart colorPalette ({ key: series, value: colour }) for the series in `chart`. */
export function chartPalette(chart) {
  const vins = [...new Set(chart.map((r) => r[2].replace(/^(Measured|Model) /, '')))].sort((a, b) => parseFloat(a) - parseFloat(b));
  const series = new Set(chart.map((r) => r[2]));
  const out = [];
  vins.forEach((v, i) => {
    const [dark, light] = HUES[i % HUES.length];
    if (series.has(`Measured ${v}`)) out.push({ key: `Measured ${v}`, value: dark });
    if (series.has(`Model ${v}`)) out.push({ key: `Model ${v}`, value: light });
  });
  return out;
}

const SEVERITY_RANK = { critical: 0, major: 1, minor: 2, info: 3, pass: 4 };

/** Group key, as for filed bugs: one row per component for temperatures, one per check otherwise. */
const groupKey = (f) => (f.check === 'temperature' ? `temperature:${f.component}` : f.check);

/**
 * Collapse per-operating-point bench findings into one finding per group, so the panel
 * says "R5 — 4 of 12 points" once instead of listing R5 four times. The worst point
 * (highest severity, then furthest past the limit) represents the group.
 */
export function groupTestFindings(findings) {
  const totals = new Map();
  const groups = new Map();
  for (const f of findings) {
    const k = groupKey(f);
    totals.set(k, (totals.get(k) ?? 0) + 1);
    if (f.severity === 'pass') continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  // Lower efficiency is worse; for everything else a higher measured value is worse.
  const badness = (f) => (f.check === 'efficiency' ? -(f.stress ?? 0) : f.stress ?? 0);
  const out = [];
  for (const [k, list] of groups) {
    const worst = list.reduce((a, b) => {
      const d = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
      return d < 0 || (d === 0 && badness(b) > badness(a)) ? b : a;
    });
    const at = String(worst.ref ?? '').replace(/^.*?@\s*/, '');
    const who = worst.check === 'temperature' ? `${worst.component} · ` : '';
    // Count points that actually fail (critical/major), matching the filed bug summaries;
    // a group with only close-to-limit (minor) points counts those instead.
    const failing = list.filter((f) => f.severity === 'critical' || f.severity === 'major').length;
    out.push({
      ...worst,
      // A check that ran at a single point (e.g. the model gap) just names that point.
      ref: totals.get(k) === 1 ? `${who}${at}` : `${who}${failing || list.length} of ${totals.get(k)} points (worst ${at})`,
    });
  }
  return out.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}

/** Revision comparison -> panel section (findings diff plus a short list of BOM changes). */
export function revisionSection({ cmp, oldLabel, newLabel, subtasks = {} }) {
  const pct1OrNull = (x) => (x == null ? null : pct1(x));
  return {
    verdict: cmp.verdict,
    tally: cmp.tally,
    before: { label: oldLabel, status: cmp.old.status, counts: cmp.old.counts, efficiencyMin: pct1OrNull(cmp.old.efficiencyMin) },
    after: { label: newLabel, status: cmp.new.status, counts: cmp.new.counts, efficiencyMin: pct1OrNull(cmp.new.efficiencyMin) },
    findings: cmp.findings.slice(0, PANEL_MAX_FINDINGS).map((f) => ({
      change: f.change,
      ref: f.ref,
      check: f.check,
      before: f.from ? `${f.from.severity}${f.from.values ? ` · ${f.from.values}` : ''}` : '—',
      after: f.to ? `${f.to.severity}${f.to.values ? ` · ${f.to.values}` : ''}` : '—',
      subtask: subtasks[f.key] ? `${subtasks[f.key].key}${closesSubtask(f) ? ' (can close)' : ''}` : '',
    })),
    bomChanges: [...cmp.bom.changed, ...cmp.bom.added, ...cmp.bom.removed].map((c) => ({
      type: c.type,
      ref: c.ref,
      before: c.from?.partNumber ?? '—',
      after: c.to?.partNumber ?? '—',
      what: c.fields ? c.fields.filter((x) => x.field !== 'partNumber').map((x) => `${x.field} ${x.from} → ${x.to}`).join('; ') : '',
    })),
    unchanged: cmp.bom.unchangedCount,
  };
}

/** Check names as engineers say them, for chart series and table cells. */
const CHECK_NAME = { voltage: 'voltage', isat: 'Isat', irms: 'RMS current', current: 'current', thermal: 'Tj', power: 'power', ripple: 'ripple' };
const seriesName = (s) => `${s.ref} ${CHECK_NAME[s.check] ?? s.check}`;

/** Axis / cell value with its unit, e.g. "4.81 A", "40 V", "95 °C". */
const withUnit = (x, unit) => (unit === '°C' ? `${Math.round(x)} °C` : formatValue(x, unit));

/** Signed margin: "+11 %", "−20 %", "+35 °C". */
function marginText(v) {
  // No part reached its limit within the sweep: the margin is at least the swept distance.
  if (v.status === 'beyond-range') return beyondRangeCells(v, withUnit).margin;
  if (v.margin == null) return '—';
  const sign = v.margin >= 0 ? '+' : '−';
  return v.key === 'ta' ? `${sign}${Math.abs(Math.round(v.margin))} °C` : `${sign}${Math.round(Math.abs(v.margin) * 100)} %`;
}

/** Colour of the dashed "100 % = derating limit" reference line. */
const LIMIT_COLOUR = '#8590A2';

/**
 * One chart per swept variable: rows [x label, % of derating limit, series], x ascending.
 * Every other sweep point is enough for the panel; the limit line is drawn as its own series.
 */
function headroomChart(v) {
  const isSpec = (x) => Math.abs(x - v.spec) < 1e-9 * Math.max(1, Math.abs(v.spec));
  const idx = v.points.map((x, i) => ({ x, i })).sort((a, b) => a.x - b.x);
  // Every other grid point, the last one, and always the spec point (engineers look for it).
  const grid = idx.filter((p) => !isSpec(p.x));
  const keep = idx.filter((p) => isSpec(p.x) || grid.indexOf(p) % 2 === 0 || p === grid[grid.length - 1]);
  const rows = [];
  for (const { x, i } of keep) {
    const xl = withUnit(x, v.unit);
    rows.push([xl, 100, 'Derating limit']);
    for (const s of v.series) if (s.values[i] != null) rows.push([xl, s.values[i], seriesName(s)]);
  }
  const palette = [{ key: 'Derating limit', value: LIMIT_COLOUR }, ...v.series.map((s, n) => ({ key: seriesName(s), value: HUES[n % HUES.length][0] }))];
  return { data: rows, palette };
}

/** Headroom analysis -> panel section: summary table rows plus one chart per variable. */
export function headroomSection(h) {
  if (!h.variables.length) return { empty: h.warnings[0] ?? 'Headroom needs a buck or boost design.' };
  return {
    rows: h.variables.map((v) => ({
      key: v.key,
      label: v.label,
      spec: withUnit(v.spec, v.unit),
      limit: v.status === 'beyond-range' ? beyondRangeCells(v, withUnit).limit : v.limit == null ? '—' : withUnit(v.limit, v.unit),
      who: v.limitingRef ? `${v.limitingRef} ${CHECK_NAME[v.limitingCheck] ?? v.limitingCheck}` : '—',
      margin: marginText(v),
      // ok: limit beyond the spec; tight: under 10 % (or 10 °C) beyond it; below: the spec is already past it.
      state: v.status === 'below-spec' ? 'below' : v.status === 'beyond-range' ? 'ok' : (v.key === 'ta' ? v.margin < 10 : v.margin < 0.1) ? 'tight' : 'ok',
    })),
    charts: Object.fromEntries(h.variables.map((v) => [v.key, { label: v.label, ...headroomChart(v) }])),
    defaultChart: h.variables.find((v) => v.key === 'iout') ? 'iout' : h.variables[0].key,
    mostSensitive: h.mostSensitive?.label ?? null,
    overAtSpec: h.overAtSpec.map((k) => k.replace(/ (\w+)$/, (_, c) => ` ${CHECK_NAME[c] ?? c}`)),
    warnings: h.warnings.slice(0, 3),
  };
}

/** Watts rounded for charts (3 significant digits keep mW-level items visible). */
const watts = (x) => Number(x.toPrecision(3));

/**
 * Loss breakdown -> panel section.
 *  - table: every loss item at both Vin corners, sorted by the worst corner
 *  - cornerChart: one stacked bar per Vin corner (where the watts go)
 *  - loadChart: one stacked bar per load step at the worst corner (how they scale with load)
 * Chart rows are long-form objects { x, loss, w }, as the UI Kit bar charts expect.
 */
export function lossSection(lb) {
  if (!lb.ok) return { empty: lb.notes[0] ?? 'No loss data.' };
  const at = (c, k) => c.items.find((x) => x.key === k)?.w ?? null;
  const keys = lb.worst.items.map((x) => x.key);
  // Items that only appear at the other corner go last.
  for (const c of lb.corners) for (const x of c.items) if (!keys.includes(x.key)) keys.push(x.key);
  const labelOf = new Map(lb.corners.flatMap((c) => c.items).map((x) => [x.key, x.label]));
  const cornerName = (c) => `Vin ${formatValue(c.vin, 'V')}`;
  return {
    headline: {
      label: lb.top?.label ?? null,
      share: lb.top ? Math.round(lb.top.share * 100) : null,
      lever: lb.top?.lever ?? null,
      vin: formatValue(lb.worst.vin, 'V'),
      total: formatValue(lb.worst.pLoss, 'W'),
      efficiency: pct1(lb.worst.efficiency),
    },
    corners: lb.corners.map((c) => ({ name: cornerName(c), total: formatValue(c.pLoss, 'W'), efficiency: pct1(c.efficiency) })),
    rows: keys.map((k) => ({
      key: k,
      label: labelOf.get(k),
      values: lb.corners.map((c) => (at(c, k) == null ? '—' : formatValue(at(c, k), 'W'))),
      share: at(lb.worst, k) == null ? '—' : `${Math.round((at(lb.worst, k) / lb.worst.pLoss) * 100)} %`,
    })),
    cornerChart: lb.corners.flatMap((c) => c.items.map((x) => ({ x: cornerName(c), loss: x.label, w: watts(x.w) }))),
    loadChart: lb.byLoad.flatMap((p) => p.items.map((x) => ({ x: `${Math.round(p.load * 100)} % (${formatValue(p.iout, 'A')})`, loss: x.label, w: watts(x.w) }))),
    loadEfficiency: lb.byLoad.map((p) => `${Math.round(p.load * 100)} %: ${pct1(p.efficiency)} %`).join(' · '),
    notes: lb.notes,
  };
}

// ---------------------------------------------------------------------------
// Confluence macro "HW review status": a compact, live summary of the issue panel
// ---------------------------------------------------------------------------

/** How many critical/major findings the macro lists (a page is not the place for the full table). */
export const MACRO_MAX_FINDINGS = 8;

/** Sections the macro can show under the verdict, in display order (keys of the macro config). */
export const MACRO_SECTIONS = ['findings', 'headroom', 'losses', 'revision', 'tests'];

/**
 * Issue panel data (see loadPanelData) -> the smaller object the Confluence macro renders.
 * Only the sections listed in `sections` are kept, so the macro sends just what it shows.
 * A section that failed keeps its { error } so the macro can say what went wrong.
 */
export function macroSummary(d, sections = MACRO_SECTIONS) {
  const want = new Set(sections);
  const r = d.review;
  const review =
    r && !r.error
      ? {
          status: r.status,
          counts: r.counts,
          profile: r.profile,
          source: r.source,
          componentCount: r.componentCount,
          efficiencyMin: r.efficiencyMin,
          policy: r.policy ? { title: r.policy.title, url: r.policy.url } : null,
          library: r.library ? { title: r.library.title, url: r.library.url } : null,
        }
      : r;
  // The findings a reader of the page must act on: critical and major only, worst first.
  let findings = null;
  if (want.has('findings') && r && !r.error) {
    const open = r.findings.filter((f) => f.severity === 'critical' || f.severity === 'major');
    findings = {
      rows: open.slice(0, MACRO_MAX_FINDINGS).map(({ severity, ref, check, values, fix }) => ({ severity, ref, check, values, fix })),
      // Rows beyond the cap plus any the panel itself had already cut.
      more: Math.max(0, open.length - MACRO_MAX_FINDINGS) + (r.omitted ?? 0),
      minor: r.counts.minor,
    };
  }
  const h = d.headroom;
  const l = d.losses;
  const v = d.revision;
  const t = d.tests;
  return {
    issueKey: d.issueKey,
    summary: d.summary ?? null,
    spec: d.spec,
    review,
    findings,
    headroom: want.has('headroom') && h ? (h.rows ? { rows: h.rows, overAtSpec: h.overAtSpec } : h) : null,
    losses: want.has('losses') && l ? (l.headline ? { headline: l.headline, corners: l.corners } : l) : null,
    revision:
      want.has('revision') && v
        ? v.verdict
          ? { verdict: v.verdict, tally: v.tally, before: { label: v.before.label, counts: v.before.counts }, after: { label: v.after.label, counts: v.after.counts } }
          : v
        : null,
    tests:
      want.has('tests') && t
        ? t.status
          ? { status: t.status, counts: t.counts, source: t.source, pointCount: t.pointCount, efficiencyMin: t.efficiencyMin }
          : t
        : null,
    generatedAt: d.generatedAt,
  };
}

/** Bench test result -> panel section. */
export function testSection({ result, source }) {
  const { rows, omitted } = panelFindings(groupTestFindings(result.findings), (f) => f.ref ?? '');
  const s = result.summary;
  const chart = efficiencyChart(result);
  return {
    status: result.status,
    counts: result.counts,
    source,
    pointCount: result.pointCount,
    efficiencyMin: s.efficiencyMin != null ? pct1(s.efficiencyMin) : null,
    rippleMax: s.rippleMax != null ? formatValue(s.rippleMax, 'V') : null,
    tempWorst: s.tempWorst != null ? Math.round(s.tempWorst * 10) / 10 : null,
    modelGap: result.model ? { at: result.model.worst.label, points: Math.round(result.model.worst.gap * 1000) / 10 } : null,
    chart,
    chartPalette: chartPalette(chart),
    findings: rows,
    omitted,
    warnings: result.warnings.slice(0, 5),
  };
}
