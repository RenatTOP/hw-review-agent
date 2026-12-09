// Render review results: Markdown (Rovo chat / Jira), Confluence storage format, Jira sub-task payloads.
import { formatValue, pct } from './units.js';

const ICON = { critical: '🔴', major: '🟠', minor: '🟡', info: 'ℹ️', pass: '✅' };
const STATUS_TEXT = { FAIL: 'FAIL', PASS_WITH_WARNINGS: 'PASS WITH WARNINGS', PASS: 'PASS' };
const LOZENGE = { critical: 'Red', major: 'Red', minor: 'Yellow', info: 'Blue', pass: 'Green' };

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function stressCell(f) {
  if (f.stress == null) return '—';
  if (f.check === 'efficiency' || f.check === 'model-gap') return pct(f.stress, 1);
  if (f.unit === '°C') return `${f.stress.toFixed(0)} °C`;
  return formatValue(f.stress, f.unit ?? '');
}
export function ratingCell(f) {
  if (f.rating == null) return '—';
  if (f.check === 'efficiency') return `≥ ${pct(f.rating, 1)}`;
  if (f.check === 'model-gap') return `model ${pct(f.rating, 1)}`;
  if (f.check === 'output-ripple') return `≤ ${formatValue(f.rating, 'V')}`;
  if (f.unit === '°C') return `${f.check === 'thermal' ? '' : '≤ '}${f.rating} °C`;
  return formatValue(f.rating, f.unit ?? '');
}

const lz = (colour, text) =>
  `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${colour}</ac:parameter><ac:parameter ac:name="title">${esc(text)}</ac:parameter></ac:structured-macro>`;

/**
 * Compact six-column findings table (storage format) that stays readable on a
 * fixed-width Confluence page; passed checks go into a collapsed expand macro.
 */
function findingsSection(findings, { refHeader = 'Ref / part' } = {}) {
  const table = (list) => {
    const t = [`<table><tbody><tr><th>Severity</th><th>${esc(refHeader)}</th><th>Check</th><th>Stress → rating</th><th>Finding</th><th>Fix</th></tr>`];
    for (const f of list) {
      const ref = f.partNumber ? `<strong>${esc(f.ref)}</strong><br/><em>${esc(f.partNumber)}</em>` : `<strong>${esc(f.ref)}</strong>`;
      const util = f.utilization != null && f.check !== 'thermal' ? ` (${esc(pct(f.utilization))})` : '';
      const sr = f.stress != null ? `${esc(stressCell(f))} → ${esc(ratingCell(f))}${util}` : '—';
      t.push(
        `<tr><td>${lz(LOZENGE[f.severity], f.severity.toUpperCase())}</td><td>${ref}</td><td>${esc(f.check)}</td><td>${sr}</td><td>${esc(f.verdict ?? f.message)}</td><td>${esc(f.fix ?? f.recommendation ?? '')}</td></tr>`,
      );
    }
    t.push('</tbody></table>');
    return t.join('\n');
  };
  const actionable = findings.filter((f) => f.severity !== 'pass');
  const passed = findings.filter((f) => f.severity === 'pass');
  const h = ['<h2>Findings</h2>'];
  h.push(actionable.length ? table(actionable) : '<p>No findings — every check is within its limit.</p>');
  if (passed.length) {
    h.push(
      `<ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">Passed checks (${passed.length})</ac:parameter><ac:rich-text-body>${table(passed)}</ac:rich-text-body></ac:structured-macro>`,
    );
  }
  return h.join('\n');
}

const countsLine = (c) =>
  `🔴 ${c.critical} critical · 🟠 ${c.major} major · 🟡 ${c.minor} minor · ℹ️ ${c.info} info · ✅ ${c.pass} passed`;

/** Markdown summary of a bench test check. */
export function testToMarkdown(result, { maxFindings = 15 } = {}) {
  const r = result;
  const s = r.summary;
  const lines = [`**Bench test check: ${STATUS_TEXT[r.status]}** — ${r.pointCount} operating points.`, countsLine(r.counts)];
  const parts = [];
  if (s.efficiencyMin != null) parts.push(`η ${pct(s.efficiencyMin, 1)}–${pct(s.efficiencyMax, 1)}`);
  if (s.rippleMax != null) parts.push(`ripple ≤ ${formatValue(s.rippleMax, 'V')}`);
  if (s.tempWorst != null) parts.push(`hottest ${s.tempWorst.toFixed(0)} °C at max ambient`);
  if (parts.length) lines.push(`Measured: ${parts.join(', ')}.`);
  const shown = r.findings.filter((f) => f.severity !== 'pass').slice(0, maxFindings);
  if (shown.length) {
    lines.push('', '| | Point | Check | Measured | Limit | Finding |', '|---|---|---|---|---|---|');
    for (const f of shown) lines.push(`| ${ICON[f.severity]} | ${cell(f.ref)} | ${f.check} | ${stressCell(f)} | ${ratingCell(f)} | ${cell(f.message)} |`);
  }
  if (r.assumptions.length) lines.push('', `Assumptions: ${r.assumptions.join(' ')}`);
  if (r.warnings.length) lines.push(`Notes: ${r.warnings.join(' ')}`);
  return lines.join('\n');
}

/** Confluence storage page for a bench test check. */
export function testToConfluenceStorage(result, { issueKey, source, spec } = {}) {
  const r = result;
  const statusColour = r.status === 'FAIL' ? 'Red' : r.status === 'PASS' ? 'Green' : 'Yellow';
  const h = [];
  if (spec) h.push(specLine(spec));
  h.push(`<p>${lz(statusColour, STATUS_TEXT[r.status])} ${r.pointCount} operating points${source ? ` from <strong>${esc(source)}</strong>` : ''}${issueKey ? ` · Jira: <strong>${esc(issueKey)}</strong>` : ''}</p>`);
  h.push(
    `<p>${lz('Red', `${r.counts.critical} critical`)} ${lz('Red', `${r.counts.major} major`)} ${lz('Yellow', `${r.counts.minor} minor`)} ${lz('Blue', `${r.counts.info} info`)} ${lz('Green', `${r.counts.pass} passed`)}</p>`,
  );
  if (r.model?.points?.length) {
    h.push('<h2>Measured vs loss model</h2><table><tbody><tr><th>Operating point</th><th>Measured η</th><th>Model η</th><th>Gap</th></tr>');
    for (const pnt of r.model.points) {
      h.push(`<tr><td>${esc(pnt.label)}</td><td>${pct(pnt.measured, 1)}</td><td>${pct(pnt.model, 1)}</td><td>${(pnt.gap * 100).toFixed(1)} pt</td></tr>`);
    }
    h.push('</tbody></table>');
  }
  h.push(findingsSection(r.findings, { refHeader: 'Operating point' }));
  h.push('<h2>Assumptions</h2><ul>');
  for (const a of r.assumptions) h.push(`<li>${esc(a)}</li>`);
  h.push('<li>Efficiency computed as Vout·Iout / (Vin·Iin) when the CSV has no efficiency column.</li></ul>');
  if (r.warnings.length) {
    h.push('<h2>Notes</h2><ul>');
    for (const w of r.warnings) h.push(`<li>${esc(w)}</li>`);
    h.push('</ul>');
  }
  h.push('<p><em>Generated by HW Review Agent.</em></p>');
  return h.join('\n');
}

/** "Buck" / "Boost" for report headlines. */
const topologyName = (a) => (a?.topology === 'boost' ? 'Boost' : 'Buck');

/** Short Markdown summary for Rovo and Jira comments. */
export function toMarkdown(result, { maxFindings = 15, includePass = false } = {}) {
  const r = result;
  const lines = [];
  lines.push(`**Design review: ${STATUS_TEXT[r.status]}** — profile *${r.profile.label}*, ${r.componentCount} BOM lines.`);
  lines.push(
    `🔴 ${r.counts.critical} critical · 🟠 ${r.counts.major} major · 🟡 ${r.counts.minor} minor · ℹ️ ${r.counts.info} info · ✅ ${r.counts.pass} passed`,
  );
  if (r.analysis?.ok) {
    const a = r.analysis;
    const parts = [`η(min) ≈ ${pct(a.efficiencyMin, 1)}`];
    if (a.rippleV != null) parts.push(`ΔVout ≈ ${(a.rippleV * 1e3).toFixed(1)} mV`);
    parts.push(`IL(pk) ≈ ${Math.max(...a.corners.map((c) => c.iPk)).toFixed(2)} A`);
    lines.push(`${topologyName(a)} ${r.params.vinMin}–${r.params.vinMax} V → ${r.params.vout} V / ${r.params.iout} A @ ${formatValue(r.params.fsw, 'Hz')}: ${parts.join(', ')}.`);
  }
  const shown = r.findings.filter((f) => includePass || f.severity !== 'pass').slice(0, maxFindings);
  if (shown.length) {
    lines.push('');
    lines.push('| | Ref | Check | Stress | Rating | Finding |');
    lines.push('|---|---|---|---|---|---|');
    for (const f of shown) {
      lines.push(`| ${ICON[f.severity]} | ${cell(f.ref)} | ${f.check} | ${stressCell(f)} | ${ratingCell(f)} | ${cell(f.message)} |`);
    }
    const hidden = r.findings.filter((f) => includePass || f.severity !== 'pass').length - shown.length;
    if (hidden > 0) lines.push(`\n…and ${hidden} more in the full report.`);
  }
  if (r.warnings.length) {
    lines.push('');
    lines.push(`Notes: ${r.warnings.join(' ')}`);
  }
  return lines.join('\n');
}

/** "Requirements from: <spec page link>" line, when a Confluence spec page was used. */
const specLine = (spec) =>
  spec ? `<p>Requirements from: ${spec.url ? `<a href="${esc(spec.url)}">${esc(spec.title)}</a>` : `<strong>${esc(spec.title)}</strong>`}</p>` : '';

/** Confluence storage-format (XHTML) page body. */
export function toConfluenceStorage(result, { issueKey, title, spec } = {}) {
  const r = result;
  const statusColour = r.status === 'FAIL' ? 'Red' : r.status === 'PASS' ? 'Green' : 'Yellow';
  const h = [];
  if (spec) h.push(specLine(spec));
  h.push(`<p>${lz(statusColour, STATUS_TEXT[r.status])} Derating profile: <strong>${esc(r.profile.label)}</strong>${issueKey ? ` · Jira: <strong>${esc(issueKey)}</strong>` : ''}</p>`);
  h.push(
    `<p>${lz('Red', `${r.counts.critical} critical`)} ${lz('Red', `${r.counts.major} major`)} ${lz('Yellow', `${r.counts.minor} minor`)} ${lz('Blue', `${r.counts.info} info`)} ${lz('Green', `${r.counts.pass} passed`)}</p>`,
  );

  if (r.analysis?.ok) {
    const a = r.analysis;
    const p = r.params;
    h.push('<h2>Operating point</h2>');
    h.push('<table><tbody>');
    h.push('<tr><th>Corner</th><th>Duty</th><th>ΔI<sub>L</sub></th><th>I<sub>L,pk</sub></th><th>Losses</th><th>Efficiency</th></tr>');
    a.corners.forEach((c, idx) => {
      const lc = a.losses.byCorner[idx];
      h.push(
        `<tr><td>Vin = ${c.vin} V</td><td>${pct(c.D, 1)}</td><td>${c.dI.toFixed(2)} A</td><td>${c.iPk.toFixed(2)} A</td><td>${lc.pLoss.toFixed(2)} W</td><td>${pct(lc.efficiency, 1)}</td></tr>`,
      );
    });
    h.push('</tbody></table>');
    h.push(
      `<p>${topologyName(a)} ${p.vinMin}–${p.vinMax} V → ${p.vout} V / ${p.iout} A, f<sub>sw</sub> = ${esc(formatValue(p.fsw, 'Hz'))}, L = ${esc(formatValue(p.L, 'H'))}, T<sub>a</sub> = ${a.ta} °C${a.rippleV != null ? `, ΔV<sub>out</sub> ≈ ${(a.rippleV * 1e3).toFixed(1)} mV p-p` : ''}.</p>`,
    );
  }

  h.push(findingsSection(r.findings));

  // Transparency: list every rating the engine inferred instead of reading it from a column.
  const inferred = (r.components ?? []).flatMap((c) => Object.entries(c.inferred ?? {}).map(([field, src]) => ({ ref: c.designator, field, src, value: c[field] })));
  if (inferred.length) {
    const unit = { vRated: 'V', iRated: 'A', iSat: 'A', pRated: 'W', rdsOn: 'Ω', dcr: 'Ω', esr: 'Ω' };
    const rows = inferred
      .map((i) => `<tr><td>${esc(i.ref)}</td><td>${esc(i.field)}</td><td>${esc(formatValue(i.value, unit[i.field] ?? ''))}</td><td>${esc(i.src)}</td></tr>`)
      .join('');
    h.push(
      `<ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">Inferred ratings (${inferred.length}) — please verify against datasheets</ac:parameter><ac:rich-text-body><table><tbody><tr><th>Ref</th><th>Rating</th><th>Value</th><th>Source</th></tr>${rows}</tbody></table></ac:rich-text-body></ac:structured-macro>`,
    );
  }

  h.push('<h2>Assumptions</h2><ul>');
  if (r.analysis?.ok) {
    const as = r.analysis.assumptions;
    const boost = r.analysis.topology === 'boost';
    h.push(`<li>Ideal CCM ${boost ? 'boost' : 'buck'} equations evaluated at Vin(min) and Vin(max); worst case reported.</li>`);
    h.push(`<li>Switch-node overshoot: ${pct(as.vdsSpikeFactor - 1)} above ${boost ? 'Vout' : 'Vin(max)'}.</li>`);
    if (boost) h.push('<li>Boost roles: Q_LS main switch, Q_HS synchronous rectifier, D_FW boost diode, L_OUT power inductor; output ripple at Vin(min) (largest duty).</li>');
    h.push(`<li>R<sub>DS(on)</sub> temperature coefficient ${as.rdsTempCoeff * 100}%/°C, iterated to T<sub>j</sub>.</li>`);
    h.push(`<li>Switching loss ½·V·I·(t<sub>r</sub>+t<sub>f</sub>)·f<sub>sw</sub> plus gate drive Q<sub>g</sub>·${as.gateDriveV} V·f<sub>sw</sub>; Q<sub>rr</sub>, C<sub>oss</sub>, core and controller losses not included.</li>`);
    h.push('<li>Capacitor RMS current split between parallel parts by impedance at f<sub>sw</sub> (ESR + 1/ωC, ESL neglected; typical ESR used when the BOM has none).</li>');
  }
  h.push('<li>Derating limits are configurable defaults; adjust to your company policy.</li>');
  h.push('</ul>');
  if (r.warnings.length) {
    h.push('<h2>Notes</h2><ul>');
    for (const w of r.warnings) h.push(`<li>${esc(w)}</li>`);
    h.push('</ul>');
  }
  h.push(`<p><em>Generated by HW Review Agent${title ? ` — ${esc(title)}` : ''}.</em></p>`);
  return h.join('\n');
}

/** One sub-task payload per actionable finding (critical/major by default). */
export function toSubtasks(result, { severities = ['critical', 'major'] } = {}) {
  return result.findings
    .filter((f) => severities.includes(f.severity))
    .map((f) => ({
      summary: `[${f.severity.toUpperCase()}] ${f.ref}: ${f.check} — ${f.utilization != null && f.check !== 'thermal' ? pct(f.utilization) + ' of rating' : 'review'}`.slice(0, 250),
      description: [f.message, f.recommendation ? `Recommendation: ${f.recommendation}` : '', f.partNumber ? `Part: ${f.partNumber}` : '']
        .filter(Boolean)
        .join('\n\n'),
      severity: f.severity,
      ref: f.ref,
      check: f.check,
    }));
}
