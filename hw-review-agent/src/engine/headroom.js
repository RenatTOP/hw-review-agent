// Design headroom: how far each operating condition can move before the first part reaches
// its derating limit. The review answers "does it pass at the spec?"; this answers "how much
// margin is there, and which part runs out first?".
//
// For each swept variable (output current, input voltage max / min, ambient temperature) the
// full review is re-run at ~30 points with only that variable changed. Every derating check is
// turned into a load factor = utilisation / derating limit (100 % = exactly at the limit), so
// a capacitor voltage, an inductor Isat and a MOSFET Tj can be compared on one axis.
import { runReview } from './review.js';
import { DEFAULT_ASSUMPTIONS } from './physics.js';
import { formatValue } from './units.js';

const POINTS = 31;
const LF_CAP = 2; // load factors above 200 % are drawn as 200 %
const MAX_SERIES = 4;

/**
 * The variables to sweep for a topology. Each has a benign end and a stressed end; `set`
 * writes a value into a copy of the parameters.
 */
function variablesFor(topology, p, ambient) {
  const vars = [
    {
      key: 'iout',
      label: 'Output current',
      unit: 'A',
      spec: p.iout,
      from: p.iout * 0.25,
      to: p.iout * 2,
      set: (q, x) => ({ ...q, iout: x }),
    },
    {
      key: 'vinMax',
      label: 'Input voltage (max)',
      unit: 'V',
      spec: p.vinMax,
      from: p.vinMin,
      // A boost stops being a boost when Vin reaches Vout.
      to: topology === 'boost' ? Math.min(p.vinMax * 2, p.vout * 0.97) : p.vinMax * 2,
      set: (q, x) => ({ ...q, vinMax: x, vinMin: Math.min(q.vinMin, x) }),
    },
    {
      key: 'vinMin',
      label: 'Input voltage (min)',
      unit: 'V',
      spec: p.vinMin,
      from: p.vinMax,
      // A buck needs Vin above Vout; below ~30 % of Vin(min) a boost duty cycle is unrealistic.
      to: topology === 'buck' ? p.vout * 1.05 : p.vinMin * 0.3,
      set: (q, x) => ({ ...q, vinMin: x, vinMax: Math.max(q.vinMax, x) }),
    },
    {
      key: 'ta',
      label: 'Ambient temperature',
      unit: '°C',
      spec: ambient,
      from: Math.min(25, ambient),
      to: Math.max(150, ambient + 50),
      set: (q, x) => ({ ...q, ta: x }),
    },
  ];
  return vars.filter((v) => Number.isFinite(v.spec) && Number.isFinite(v.from) && Number.isFinite(v.to) && v.from !== v.to);
}

/** Grid from the benign end to the stressed end, with the spec value itself included. */
function grid(v) {
  const xs = Array.from({ length: POINTS }, (_, i) => v.from + ((v.to - v.from) * i) / (POINTS - 1));
  const lo = Math.min(v.from, v.to);
  const hi = Math.max(v.from, v.to);
  if (v.spec >= lo && v.spec <= hi && !xs.some((x) => Math.abs(x - v.spec) < 1e-9 * Math.max(1, Math.abs(v.spec)))) xs.push(v.spec);
  const up = v.to > v.from;
  return xs.sort((a, b) => (up ? a - b : b - a));
}

/** Load factors (utilisation / derating limit) of every part check in one review. */
function loadFactors(result) {
  const out = {};
  for (const f of result.findings) {
    if (f.ref === 'SYSTEM' || f.check === 'dc-bias') continue;
    let lf = null;
    if (f.check === 'thermal' && f.utilization == null && f.severity === 'critical') lf = LF_CAP; // runaway
    else if (f.utilization != null && f.limit) lf = f.utilization / f.limit;
    if (lf == null || !Number.isFinite(lf)) continue;
    const key = `${f.ref} ${f.check}`;
    out[key] = Math.max(out[key] ?? 0, Math.min(lf, LF_CAP));
  }
  return out;
}

/** x where a series first goes above 1 (100 % of its derating limit), interpolated. */
function crossing(xs, ys) {
  for (let i = 0; i < ys.length; i++) {
    if (ys[i] == null || ys[i] <= 1) continue;
    // Over the limit already at the benign end of the range.
    if (i === 0) return { x: xs[0], atStart: true };
    let j = i - 1;
    while (j >= 0 && ys[j] == null) j--;
    if (j < 0) return { x: xs[i], atStart: true };
    const t = (1 - ys[j]) / (ys[i] - ys[j]);
    return { x: xs[j] + t * (xs[i] - xs[j]), atStart: false };
  }
  return null;
}

const splitKey = (key) => {
  const i = key.lastIndexOf(' ');
  return { ref: key.slice(0, i), check: key.slice(i + 1) };
};

/**
 * Sweep one variable.
 * @returns {object} see analyzeHeadroom
 */
function sweep(v, base, common) {
  const xs = grid(v);
  const rows = xs.map((x) => {
    const r = runReview({ ...common, parsedParams: v.set(base.params, x) });
    return r.analysis?.ok ? loadFactors(r) : null;
  });
  const keys = [...new Set(rows.flatMap((r) => (r ? Object.keys(r) : [])))];
  const seriesOf = (k) => rows.map((r) => (r ? r[k] ?? null : null));
  const parts = keys.map((k) => {
    const ys = seriesOf(k);
    const valid = ys.filter((y) => y != null);
    const first = valid[0] ?? 0;
    const last = valid[valid.length - 1] ?? 0;
    const max = Math.max(...valid, 0);
    const min = Math.min(...valid, Infinity);
    // A check depends on the variable when its load factor rises noticeably (> 5 points of
    // the limit) toward the stressed end; small drifts (e.g. Isat vs Vin in a buck) do not count.
    const dependent = last - first > 0.05;
    return { key: k, ...splitKey(k), ys, max, min, dependent, cross: dependent ? crossing(xs, ys) : null };
  });

  // The first dependent check to reach 100 %, counted from the benign end.
  const order = (x) => (v.to > v.from ? x : -x);
  const crossers = parts.filter((p) => p.cross && !p.cross.atStart).sort((a, b) => order(a.cross.x) - order(b.cross.x));
  const first = crossers[0] ?? null;
  // Checks already over their limit at the benign end of the range (e.g. a fixed operating
  // voltage from the BOM, or an undersized part): they need fixing, but they do not tell how
  // much this variable can move, so they are listed apart instead of setting the headroom.
  const alwaysOver = parts.filter((p) => (p.dependent ? p.cross?.atStart : p.min > 1)).map((p) => p.key);

  let limit = null;
  let margin = null;
  let status = 'beyond-range';
  if (first) {
    limit = first.cross.x;
    status = order(limit) < order(v.spec) ? 'below-spec' : 'ok';
    // Margin from the spec to the limit, positive when the limit lies beyond the spec.
    margin = v.key === 'ta' ? limit - v.spec : order(limit - v.spec) / Math.abs(v.spec);
  }

  const shown = parts
    .filter((p) => p.dependent)
    .sort((a, b) => (a === first ? -1 : b === first ? 1 : b.max - a.max))
    .slice(0, MAX_SERIES);
  return {
    key: v.key,
    label: v.label,
    unit: v.unit,
    spec: v.spec,
    range: [v.from, v.to],
    direction: v.to > v.from ? 'up' : 'down',
    status,
    limit,
    margin,
    limitingRef: first?.ref ?? null,
    limitingCheck: first?.check ?? null,
    alwaysOver,
    points: xs,
    series: shown.map((p) => ({ key: p.key, ref: p.ref, check: p.check, values: p.ys.map((y) => (y == null ? null : Number((y * 100).toFixed(1)))) })),
  };
}

/**
 * Headroom analysis for a design.
 * @param {{ bomCsv:string, params:object|Array, profile?:string, library?:object, assumptions?:object }} input
 * @returns {{ base:object, topology:string|null, variables:object[], mostSensitive:object|null, overAtSpec:string[], warnings:string[] }}
 */
export function analyzeHeadroom({ bomCsv, params, profile, library, policy, assumptions = {} }) {
  const base = runReview({ bomCsv, params, profile, library, policy, assumptions });
  const warnings = [];
  if (!base.analysis?.ok) {
    warnings.push('Headroom needs a supported topology (buck or boost) with Vin, Vout, Iout, fsw and L.');
    return { base, topology: base.analysis?.topology ?? null, variables: [], mostSensitive: null, overAtSpec: [], warnings };
  }
  const topology = base.analysis.topology ?? 'buck';
  const ambient = base.params.ta ?? assumptions.ambient ?? DEFAULT_ASSUMPTIONS.ambient;
  if (base.params.ta == null) warnings.push(`No ambient temperature given; ${ambient} °C assumed as the spec point.`);
  const fixed = base.components.filter((c) => c.vOp != null || c.iOp != null || c.pOp != null).map((c) => c.designator);
  if (fixed.length) {
    warnings.push(`${fixed.join(', ')} use operating values written in the BOM; those stay fixed in the sweep.`);
  }
  // Re-use the parsed BOM (library ratings already applied) for every sweep point.
  const common = { profile: base.profile.name, policy, assumptions, components: base.components };
  const variables = variablesFor(topology, base.params, ambient).map((v) => sweep(v, base, common));
  // The tightest margin among the current/voltage variables (temperature is in °C, not %).
  const relative = variables.filter((v) => v.key !== 'ta' && v.margin != null).sort((a, b) => a.margin - b.margin);
  // Checks over their derating limit at the spec point itself (the review's major/critical).
  const overAtSpec = Object.entries(loadFactors(base)).filter(([, lf]) => lf > 1).map(([k]) => k);
  return { base, topology, variables, mostSensitive: relative[0] ?? null, overAtSpec, warnings };
}

const fmt = (x, unit) => (unit === '°C' ? `${x.toFixed(0)} °C` : formatValue(x, unit));
const CHECK_LABEL = { voltage: 'voltage', isat: 'Isat', irms: 'RMS current', current: 'current', thermal: 'Tj', power: 'power', ripple: 'ripple current' };

/**
 * Cells for a variable whose sweep ended before any part reached its limit: the limit lies
 * beyond the swept range, so the margin is at least the distance from the spec to the range end.
 * e.g. Vin min swept from 18 V down to 5.25 V -> { limit: 'none down to 5.25 V', margin: '> +71 %' }.
 */
export function beyondRangeCells(v, format = fmt) {
  const end = v.range[1];
  const limit = `none ${v.direction === 'up' ? 'up' : 'down'} to ${format(end, v.unit)}`;
  if (v.key === 'ta') return { limit, margin: `> +${Math.abs(end - v.spec).toFixed(0)} °C` };
  const span = v.spec ? Math.abs(end - v.spec) / Math.abs(v.spec) : null;
  return { limit, margin: span == null ? '—' : `> +${Math.round(span * 100)} %` };
}

/** One sentence per variable, e.g. "Output current: L1 Isat reaches its derating limit at 4.9 A — 18 % below the 6 A spec." */
export function headroomSentence(v) {
  const spec = fmt(v.spec, v.unit);
  const who = v.limitingRef ? `${v.limitingRef} ${CHECK_LABEL[v.limitingCheck] ?? v.limitingCheck}` : '';
  const end = fmt(v.range[1], v.unit);
  if (v.status === 'beyond-range') return `${v.label}: no part reaches its derating limit between the spec (${spec}) and ${end}.`;
  const at = fmt(v.limit, v.unit);
  const size = v.key === 'ta' ? `${Math.abs(v.margin).toFixed(0)} °C` : `${Math.round(Math.abs(v.margin) * 100)} %`;
  const side = v.direction === 'up' ? (v.margin >= 0 ? 'above' : 'below') : v.margin >= 0 ? 'below' : 'above';
  const verdict = v.status === 'below-spec' ? `inside the spec range, so the design is already past it at ${spec}` : `${size} ${side} the ${spec} spec`;
  return `${v.label}: ${who} reaches its derating limit at ${at} — ${verdict}.`;
}

/** Markdown summary for the agent / MCP clients. */
export function headroomToMarkdown(h) {
  if (!h.variables.length) return h.warnings.join(' ') || 'No headroom analysis available.';
  const lines = [
    `**Design headroom** — ${h.topology}, profile ${h.base.profile.label}. Each variable was swept alone with the full review re-run at every point; 100 % = a part exactly at its derating limit.`,
    '',
    '| Variable | Spec | First limit | Limiting part | Margin |',
    '|---|---|---|---|---|',
  ];
  for (const v of h.variables) {
    const beyond = v.status === 'beyond-range' ? beyondRangeCells(v) : null;
    const limit = beyond ? beyond.limit : v.limit == null ? '—' : fmt(v.limit, v.unit);
    const who = v.limitingRef ? `${v.limitingRef} (${CHECK_LABEL[v.limitingCheck] ?? v.limitingCheck})` : '—';
    const margin =
      beyond
        ? beyond.margin
        : v.margin == null
          ? '—'
          : v.key === 'ta'
          ? `${v.margin >= 0 ? '+' : '−'}${Math.abs(v.margin).toFixed(0)} °C`
          : `${v.margin >= 0 ? '+' : '−'}${Math.round(Math.abs(v.margin) * 100)} %`;
    lines.push(`| ${v.label} | ${fmt(v.spec, v.unit)} | ${limit} | ${who} | ${margin} |`);
  }
  lines.push('', ...h.variables.map((v) => `- ${headroomSentence(v)}`));
  if (h.overAtSpec?.length) lines.push(`- Already over the derating limit at the spec point (see the review findings): ${h.overAtSpec.join(', ')}.`);
  if (h.mostSensitive) lines.push(`- Tightest margin: **${h.mostSensitive.label}**.`);
  if (h.warnings.length) lines.push('', `Notes: ${h.warnings.join(' ')}`);
  return lines.join('\n');
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Confluence storage-format "Design headroom" section. */
export function headroomToConfluenceStorage(h) {
  if (!h.variables.length) return '';
  const rows = h.variables.map((v) => `<tr><td>${esc(v.label)}</td><td>${esc(fmt(v.spec, v.unit))}</td><td>${esc(headroomSentence(v).replace(/^[^:]+: /, ''))}</td></tr>`);
  return [
    '<h2>Design headroom</h2>',
    '<p>Each operating condition was swept on its own with the full review re-run at every point. The table shows where the first part reaches its derating limit.</p>',
    '<table><tbody><tr><th>Variable</th><th>Spec</th><th>First limit</th></tr>',
    ...rows,
    '</tbody></table>',
  ].join('\n');
}
