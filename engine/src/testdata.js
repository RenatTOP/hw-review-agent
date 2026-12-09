// Bench measurement checks: efficiency, output ripple, Vout regulation and component temperature
// (extrapolated to the maximum ambient), plus a comparison with the loss model when a BOM is available.
import { parseCsv, parseBom, classifyDesignator } from './bom.js';

/** Short table fix + longer recommendation for each failing bench check. */
const FIXES = {
  efficiency: [
    'Cut switching/fixed losses',
    'Check switch-node ringing and dead time, reduce Coss/Qrr losses (faster or synchronous rectification, lower-Qrr FET) and gate-drive loss; verify inductor core loss at this fsw.',
  ],
  'output-ripple': [
    'Lower-ESL Cout; re-measure',
    'Add low-ESL ceramic output capacitance close to the load, check the output loop layout, and re-measure with a tip-and-barrel probe (20 MHz bandwidth limit) to exclude probe pickup.',
  ],
  'vout-regulation': [
    'Check divider and load-line',
    'Check feedback divider tolerance and reference accuracy, remote-sense or load-line drop, and compensation at this operating point.',
  ],
};
const TEMP_FIX = {
  resistor: ['Larger package or split power', 'Use a larger package (e.g. 1206/2010) or several resistors in parallel, or re-design the snubber RC for lower dissipation (P ≈ C·V²·fsw).'],
  transistor: ['Lower losses or better cooling', 'Lower Rds(on) or switching loss (faster edges, lower Qg), add copper area/thermal vias under the tab, or add airflow/heatsinking.'],
  inductor: ['Lower DCR / core loss', 'Choose an inductor with lower DCR and core loss at this ripple and fsw, or a larger size for better thermal resistance.'],
  diode: ['Lower Vf or better cooling', 'Use a lower-Vf or synchronous solution and add copper area for heat spreading.'],
  default: ['Improve thermal path', 'Add copper area and thermal vias, improve airflow, or reduce the component dissipation.'],
};
import { parseValue, formatValue, pct } from './units.js';
import { analyzeConverter } from './physics.js';
import { applyRoles, resolveTopology } from './review.js';
import { SEVERITY_ORDER } from './derating.js';

const norm = (h) => String(h).toLowerCase().replace(/\(([^)]*)\)|\[([^\]]*)\]/g, '').replace(/[\s_\-.()/\[\]]+/g, '');

const COLS = {
  vin: ['vin', 'inputvoltage', 'uin'],
  iin: ['iin', 'inputcurrent'],
  pin: ['pin', 'inputpower'],
  vout: ['vout', 'outputvoltage', 'uout'],
  iout: ['iout', 'outputcurrent', 'iload', 'load', 'loadcurrent'],
  pout: ['pout', 'outputpower'],
  eff: ['efficiency', 'eff', 'eta', 'η'],
  ripple: ['ripple', 'vripple', 'outputripple', 'rippleout', 'vrippleout'],
  ta: ['ta', 'ambient', 'tamb', 'tambient', 'ambienttemperature'],
};

/** Unit hint from a header such as "Ripple (mVpp)" -> 1e-3. */
function headerScale(header) {
  const m = String(header).match(/\(([^)]+)\)|\[([^\]]+)\]/);
  if (!m) return 1;
  const unit = (m[1] || m[2]).trim();
  if (unit === '%') return 1;
  const s = parseValue(`1${unit}`);
  return s && Number.isFinite(s) ? s : 1;
}

/** A temperature column: "T_Q1 (°C)", "Temp L1", "TC_Q1". Returns the component name or null. */
function tempColumnName(header) {
  const h = String(header).replace(/\(([^)]*)\)|\[([^\]]*)\]/g, '').trim();
  const m = h.match(/^(?:t|tc|temp|temperature)[\s_-]+([A-Za-z]+\d*[A-Za-z0-9,]*)$/i);
  return m ? m[1].toUpperCase() : null;
}

/** Decide what a CSV is: 'bom', 'measurements' or 'unknown'. */
export function classifyCsv(text) {
  const header = parseCsv(String(text ?? '').split(/\r?\n/, 1)[0] ?? '')[0] ?? [];
  const keys = header.map(norm);
  if (keys.some((k) => ['designator', 'designators', 'refdes', 'reference', 'references', 'ref'].includes(k))) return 'bom';
  const has = (field) => keys.some((k) => COLS[field].includes(k));
  if ((has('vin') || has('pin')) && (has('iout') || has('pout'))) return 'measurements';
  return 'unknown';
}

/**
 * Parse a bench-measurement CSV into rows with SI values.
 * Efficiency is computed from Pout/Pin when the CSV does not give it.
 */
export function parseMeasurements(csvText) {
  const rows = parseCsv(csvText);
  const warnings = [];
  if (rows.length < 2) return { rows: [], tempNames: [], warnings: ['Measurement CSV has no data rows.'] };
  const header = rows[0];
  const map = {};
  const temps = {};
  header.forEach((h, idx) => {
    const t = tempColumnName(h);
    if (t && !COLS.ta.includes(norm(h))) {
      temps[t] = idx;
      return;
    }
    const key = norm(h);
    for (const [field, aliases] of Object.entries(COLS)) {
      if (map[field] === undefined && aliases.includes(key)) {
        map[field] = { idx, scale: headerScale(h), header: String(h).trim() };
        break;
      }
    }
  });
  const num = (row, field) => {
    const c = map[field];
    if (!c) return null;
    const raw = String(row[c.idx] ?? '').trim();
    if (raw === '') return null;
    const v = parseValue(raw.replace(/%$/, ''));
    if (v === null) return null;
    const bare = /^[-+]?\d*[.,]?\d+(?:[eE][-+]?\d+)?%?$/.test(raw);
    return bare ? v * c.scale : v;
  };

  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const m = { row: r + 1 };
    for (const f of Object.keys(COLS)) m[f] = num(row, f);
    if (m.pin == null && m.vin != null && m.iin != null) m.pin = m.vin * m.iin;
    if (m.pout == null && m.vout != null && m.iout != null) m.pout = m.vout * m.iout;
    if (m.eff != null && m.eff > 1) m.eff /= 100;
    if (m.eff == null && m.pin > 0 && m.pout != null) m.eff = m.pout / m.pin;
    m.temps = {};
    for (const [name, idx] of Object.entries(temps)) {
      const v = parseValue(String(row[idx] ?? '').trim());
      if (v != null) m.temps[name] = v;
    }
    out.push(m);
  }
  if (!map.vin) warnings.push('No Vin column found.');
  if (!map.iout && !map.pout) warnings.push('No Iout/Pout column found.');
  return { rows: out, tempNames: Object.keys(temps), warnings };
}

const pointLabel = (m) =>
  [m.vin != null ? `Vin ${Number(m.vin.toPrecision(3))} V` : null, m.iout != null ? `Iout ${Number(m.iout.toPrecision(3))} A` : null]
    .filter(Boolean)
    .join(', ') || `row ${m.row}`;

/**
 * Evaluate measurements against requirements.
 * @param {object[]} rows from parseMeasurements
 * @param {object} p normalized params (efficiencyMin, efficiencyMinLoad, rippleMax, vout, voutTolerance, tempMax, ta, iout)
 * @param {{ components?: object[] }} [opts] BOM components, for the loss-model comparison
 */
export function evaluateMeasurements(rows, p, opts = {}) {
  const findings = [];
  const assumptions = [];
  const ioutMax = p.iout ?? Math.max(...rows.map((m) => m.iout ?? 0));
  const effLoad = p.efficiencyMinLoad ?? 0.5;
  const taMax = p.ta ?? null;
  let tempMax = p.tempMax;
  if (tempMax == null && rows.some((m) => Object.keys(m.temps).length)) {
    tempMax = 105;
    assumptions.push('Component temperature limit not given; 105 °C assumed.');
  }
  if (p.efficiencyMin != null) assumptions.push(`Efficiency requirement applied at Iout ≥ ${pct(effLoad)} of ${formatValue(ioutMax, 'A')}.`);
  if (taMax != null) assumptions.push(`Temperatures extrapolated linearly to Ta = ${taMax} °C (rise above ambient kept constant).`);

  for (const m of rows) {
    const where = pointLabel(m);
    // Efficiency
    if (p.efficiencyMin != null && m.eff != null && (m.iout == null || m.iout >= effLoad * ioutMax - 1e-9)) {
      const gap = m.eff - p.efficiencyMin;
      const sev = gap < -0.02 ? 'critical' : gap < 0 ? 'major' : gap < 0.005 ? 'minor' : 'pass';
      findings.push({
        ref: where,
        point: m,
        check: 'efficiency',
        severity: sev,
        stress: m.eff,
        rating: p.efficiencyMin,
        verdict: sev === 'pass' ? 'Meets requirement' : sev === 'minor' ? 'Within 0.5 pt of limit' : `${(-gap * 100).toFixed(1)} pt below requirement`,
        message: `Measured efficiency ${pct(m.eff, 1)} at ${where} vs required ≥ ${pct(p.efficiencyMin, 1)}.`,
      });
    }
    // Output ripple
    if (p.rippleMax != null && m.ripple != null) {
      const r = m.ripple / p.rippleMax;
      const sev = r > 1.2 ? 'critical' : r > 1 ? 'major' : r > 0.9 ? 'minor' : 'pass';
      findings.push({
        ref: where,
        point: m,
        check: 'output-ripple',
        severity: sev,
        stress: m.ripple,
        rating: p.rippleMax,
        unit: 'V',
        verdict: sev === 'pass' ? 'Meets requirement' : sev === 'minor' ? 'Close to limit' : `${pct(r)} of limit`,
        message: `Output ripple ${formatValue(m.ripple, 'V')} p-p at ${where} vs max ${formatValue(p.rippleMax, 'V')}.`,
      });
    }
    // Vout regulation
    if (p.vout != null && p.voutTolerance != null && m.vout != null) {
      const dev = (m.vout - p.vout) / p.vout;
      const r = Math.abs(dev) / p.voutTolerance;
      const sev = r > 1.5 ? 'critical' : r > 1 ? 'major' : r > 0.8 ? 'minor' : 'pass';
      findings.push({
        ref: where,
        point: m,
        check: 'vout-regulation',
        severity: sev,
        stress: m.vout,
        rating: p.vout,
        unit: 'V',
        verdict: sev === 'pass' ? 'Within tolerance' : `${dev >= 0 ? '+' : ''}${(dev * 100).toFixed(1)}% vs ±${pct(p.voutTolerance, 1)}`,
        message: `Vout ${formatValue(m.vout, 'V')} at ${where} deviates ${(dev * 100).toFixed(2)}% from ${p.vout} V (tolerance ±${pct(p.voutTolerance, 1)}).`,
      });
    }
    // Component temperatures, extrapolated to the worst-case ambient
    for (const [name, t] of Object.entries(m.temps)) {
      if (tempMax == null) continue;
      const taRow = m.ta ?? 25;
      const tWorst = taMax != null ? t + (taMax - taRow) : t;
      const sev = tWorst > tempMax ? 'critical' : tWorst > tempMax - 10 ? 'minor' : 'pass';
      findings.push({
        ref: `${name} @ ${where}`,
        component: name,
        point: m,
        check: 'temperature',
        severity: sev,
        stress: tWorst,
        rating: tempMax,
        unit: '°C',
        verdict: sev === 'pass' ? 'Within limit' : sev === 'minor' ? 'Within 10 °C of limit' : `${(tWorst - tempMax).toFixed(0)} °C over limit`,
        message:
          taMax != null && taMax !== taRow
            ? `${name} measured ${t.toFixed(0)} °C at Ta ${taRow} °C → ${tWorst.toFixed(0)} °C at Ta ${taMax} °C (limit ${tempMax} °C), ${where}.`
            : `${name} measured ${t.toFixed(0)} °C (limit ${tempMax} °C), ${where}.`,
      });
    }
  }

  // Loss-model comparison (buck or boost, needs the BOM with roles)
  let model = null;
  const { byRole } = applyRoles(opts.components ?? [], p.roles);
  const L = p.L ?? byRole.L_OUT?.[0]?.inductance;
  const topology = resolveTopology(p, byRole);
  const mainSwitch = topology === 'boost' ? byRole.Q_LS : byRole.Q_HS;
  if ((topology === 'buck' || topology === 'boost') && mainSwitch && L && p.fsw && p.vout) {
    const points = [];
    // The loss model has no Coss/Qrr/core/controller losses, which dominate at light load,
    // so it is only compared in the same load range as the efficiency requirement.
    assumptions.push(`Loss model compared with measurements at Iout ≥ ${pct(effLoad)} of full load only (model omits Coss, Qrr, core and controller losses).`);
    for (const m of rows) {
      if (m.vin == null || m.iout == null || m.eff == null || m.iout <= 0) continue;
      if (topology === 'buck' ? m.vin <= p.vout : m.vin >= p.vout) continue;
      if (m.iout < effLoad * ioutMax - 1e-9) continue;
      const a = analyzeConverter(topology, { vinMin: m.vin, vinMax: m.vin, vout: p.vout, iout: m.iout, fsw: p.fsw, L, ta: m.ta ?? 25 }, byRole);
      if (a.ok) points.push({ label: pointLabel(m), vin: m.vin, iout: m.iout, measured: m.eff, model: a.efficiencyMin, gap: a.efficiencyMin - m.eff });
    }
    if (points.length) {
      const worst = points.reduce((a, b) => (b.gap > a.gap ? b : a));
      model = { points, worst };
      if (worst.gap > 0.02) {
        findings.push({
          ref: worst.label,
          check: 'model-gap',
          severity: 'info',
          stress: worst.measured,
          rating: worst.model,
          verdict: `${(worst.gap * 100).toFixed(1)} pt below loss model`,
          message: `Measured efficiency ${pct(worst.measured, 1)} is ${(worst.gap * 100).toFixed(1)} pt below the loss model (${pct(worst.model, 1)}) at ${worst.label}: losses not in the model (Qrr, Coss, gate drive, core loss, layout) are significant.`,
          recommendation: 'Check switch-node ringing and dead time; measure inductor core loss; compare with a double-pulse test.',
        });
      }
    }
  }

  // Attach a short fix (for tables) and a longer recommendation to every non-passing check.
  for (const f of findings) {
    if (f.severity === 'pass' || f.fix) continue;
    const pair = f.check === 'temperature' ? TEMP_FIX[classifyDesignator(f.component)] ?? TEMP_FIX.default : FIXES[f.check];
    if (pair) {
      f.fix = pair[0];
      f.recommendation ??= pair[1];
    }
  }

  findings.sort((a, b) => {
    const ia = a.severity === 'pass' ? 99 : SEVERITY_ORDER.indexOf(a.severity);
    const ib = b.severity === 'pass' ? 99 : SEVERITY_ORDER.indexOf(b.severity);
    return ia - ib;
  });
  return { findings, model, assumptions };
}

/**
 * Full test-data check.
 * @param {{ measurementsCsv: string, params: object, bomCsv?: string }} input  params already normalized (parseParams)
 */
export function runTestCheck({ measurementsCsv, params, bomCsv }) {
  const parsed = parseMeasurements(measurementsCsv);
  const components = bomCsv ? parseBom(bomCsv).components : [];
  const { findings, model, assumptions } = evaluateMeasurements(parsed.rows, params, { components });
  const counts = { critical: 0, major: 0, minor: 0, info: 0, pass: 0 };
  for (const f of findings) counts[f.severity] += 1;
  const status = counts.critical || counts.major ? 'FAIL' : counts.minor ? 'PASS_WITH_WARNINGS' : 'PASS';
  const effs = parsed.rows.map((m) => m.eff).filter((v) => v != null);
  const ripples = parsed.rows.map((m) => m.ripple).filter((v) => v != null);
  const temps = findings.filter((f) => f.check === 'temperature').map((f) => f.stress);
  const warnings = [...parsed.warnings];
  if (!findings.length) warnings.push('No checks ran: give requirements such as "Efficiency min", "Output ripple max", "Vout tolerance" or "Component temp max".');
  return {
    status,
    counts,
    params,
    pointCount: parsed.rows.length,
    summary: {
      efficiencyMin: effs.length ? Math.min(...effs) : null,
      efficiencyMax: effs.length ? Math.max(...effs) : null,
      rippleMax: ripples.length ? Math.max(...ripples) : null,
      tempWorst: temps.length ? Math.max(...temps) : null,
    },
    // Every measured efficiency point, for charts (efficiency vs load, one curve per Vin).
    curve: parsed.rows
      .filter((m) => m.vin != null && m.iout != null && m.eff != null)
      .map((m) => ({ vin: m.vin, iout: m.iout, eff: m.eff })),
    findings,
    model,
    assumptions,
    warnings,
  };
}

/**
 * Group failing findings into bug reports: one per check (and per component for temperatures).
 * @returns {{summary:string, description:string, severity:string, points:number}[]}
 */
export function toBugs(result, { severities = ['critical', 'major'] } = {}) {
  const groups = new Map();
  for (const f of result.findings) {
    if (!severities.includes(f.severity)) continue;
    const key = f.check === 'temperature' ? `temperature:${f.component}` : f.check;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const total = (check) => result.findings.filter((f) => f.check === check).length;
  const bugs = [];
  for (const [key, list] of groups) {
    const worst = list.reduce((a, b) => (SEVERITY_ORDER.indexOf(b.severity) < SEVERITY_ORDER.indexOf(a.severity) ? b : a));
    const check = list[0].check;
    const title = {
      efficiency: `Efficiency below ${pct(list[0].rating, 1)}`,
      'output-ripple': `Output ripple above ${formatValue(list[0].rating, 'V')}`,
      'vout-regulation': `Vout out of tolerance`,
      temperature: `${list[0].component} over ${list[0].rating} °C at max ambient`,
    }[check] ?? check;
    const n = check === 'temperature' ? list.length : list.length;
    const of = check === 'temperature' ? result.findings.filter((f) => f.check === 'temperature' && f.component === list[0].component).length : total(check);
    bugs.push({
      key,
      severity: worst.severity,
      points: n,
      summary: `[TEST ${worst.severity.toUpperCase()}] ${title} at ${n} of ${of} operating points`.slice(0, 250),
      description: [
        `Bench test check failed at ${n} of ${of} operating points.`,
        ...list.slice(0, 12).map((f) => `• ${f.message}`),
        worst.recommendation ? `Recommendation: ${worst.recommendation}` : '',
        list.length > 12 ? `…and ${list.length - 12} more.` : '',
        result.assumptions.length ? `Assumptions: ${result.assumptions.join(' ')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    });
  }
  return bugs.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
}
