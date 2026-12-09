// Loss breakdown: where the watts go, per part and per mechanism, at both Vin corners and
// across load. The review only reports the resulting efficiency; this shows which loss to
// attack first (a slow high-side FET, a lossy snubber, gate drive at light load…).
//
// The numbers come from the same loss model as the review (physics.js): MOSFET conduction
// (with Rds(on) temperature rise), switching, dead-time body-diode conduction, gate drive,
// rectifier diode conduction, inductor DCR and RC snubber. Core loss, capacitor ESR loss and
// controller quiescent current are not modelled; the output says so.
import { runReview } from './review.js';
import { formatValue } from './units.js';

/** Load points for the "loss vs load" chart, as fractions of the rated output current. */
export const LOAD_STEPS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];

/** What each mechanism is and what usually reduces it. */
const MECHANISMS = {
  conduction: { label: 'conduction', lever: 'a lower-Rds(on) FET or two in parallel (conduction scales with I²)' },
  switching: { label: 'switching', lever: 'a faster FET (lower tr/tf), a lower fsw, or a lower Vin' },
  deadtime: { label: 'dead time', lever: 'a shorter dead time or a Schottky across the synchronous FET' },
  gate: { label: 'gate drive', lever: 'lower-Qg FETs or a lower fsw (this loss does not shrink with load)' },
  diode: { label: 'conduction', lever: 'synchronous rectification or a lower-Vf diode' },
  dcr: { label: 'copper (DCR)', lever: 'a lower-DCR inductor' },
  snubber: { label: 'snubber', lever: 'a smaller snubber capacitor, checked against switch-node ringing (loss = C·V²·fsw)' },
};

/** Designator(s) of the part in a role, e.g. "Q1"; null if the role is not in the BOM. */
const refFor = (components, role) => components.find((c) => c.role === role)?.designator ?? null;

/**
 * Flatten one loss-model corner into named items: [{ key, ref, mechanism, label, w }].
 * Keys are stable across corners and loads (e.g. "Q_HS:switching") so they can be lined up.
 */
export function cornerItems(corner, components) {
  const out = [];
  const add = (key, ref, mechanism, w, fallback) => {
    if (!(w > 0)) return;
    const who = ref ?? fallback;
    out.push({ key, ref: who, mechanism, label: `${who} ${MECHANISMS[mechanism].label}`, w });
  };
  for (const [role, item] of Object.entries(corner.items)) {
    const ref = refFor(components, role);
    if (role === 'Q_HS' || role === 'Q_LS') {
      add(`${role}:conduction`, ref, 'conduction', item.pCond, role === 'Q_HS' ? 'High-side FET' : 'Low-side FET');
      add(`${role}:switching`, ref, 'switching', item.pSw, role === 'Q_HS' ? 'High-side FET' : 'Low-side FET');
      add(`${role}:deadtime`, ref, 'deadtime', item.pExtra, role === 'Q_HS' ? 'High-side FET' : 'Low-side FET');
    } else if (role === 'D_FW') add('D_FW:diode', ref, 'diode', item.pTotal, 'Diode');
    else if (role === 'L_OUT') add('L_OUT:dcr', ref, 'dcr', item.pTotal, 'Inductor');
    else if (role === 'GATE_DRIVE') {
      out.push({ key: 'GATE_DRIVE:gate', ref: null, mechanism: 'gate', label: 'Gate drive', w: item.pTotal });
    } else if (role === 'SNUBBER') add('SNUBBER:snubber', refFor(components, 'R_SNUB'), 'snubber', item.pTotal, 'Snubber');
  }
  return out.filter((x) => x.w > 0).sort((a, b) => b.w - a.w);
}

/**
 * Loss breakdown for a design.
 * @param {{ bomCsv:string, params:object|Array, profile?:string, library?:object, assumptions?:object, loads?:number[] }} input
 * @returns {{ base, ok:boolean, corners:object[], worst:object|null, byLoad:object[], top:object|null, notes:string[] }}
 */
export function lossBreakdown({ bomCsv, params, profile, library, policy, assumptions = {}, loads = LOAD_STEPS }) {
  const base = runReview({ bomCsv, params, profile, library, policy, assumptions });
  const notes = [];
  const a = base.analysis;
  if (!a?.ok) {
    notes.push('The loss breakdown needs a supported topology (buck or boost) with Vin, Vout, Iout, fsw and L.');
    return { base, ok: false, corners: [], worst: null, byLoad: [], top: null, notes };
  }
  const corners = a.losses.byCorner.map((c) => {
    const items = cornerItems(c, base.components);
    return { vin: c.vin, pOut: c.pOut, pLoss: c.pLoss, efficiency: c.efficiency, items };
  });
  if (!corners.some((c) => c.items.length)) {
    notes.push('No loss data: the BOM lacks Rds(on), Vf or DCR for the power-stage parts (or their roles).');
  }
  // The corner with the lowest efficiency is the one that sets the requirement.
  const worst = corners.reduce((w, c) => (c.efficiency < w.efficiency ? c : w), corners[0]);

  // Loss vs load at the worst corner's Vin: same parts, only Iout changes.
  const common = { profile: base.profile.name, policy, assumptions, components: base.components };
  const byLoad = [];
  for (const f of loads) {
    const r = runReview({ ...common, parsedParams: { ...base.params, iout: base.params.iout * f, vinMin: worst.vin, vinMax: worst.vin } });
    if (!r.analysis?.ok) continue;
    const c = r.analysis.losses.byCorner[0];
    byLoad.push({ load: f, iout: base.params.iout * f, pOut: c.pOut, pLoss: c.pLoss, efficiency: c.efficiency, items: cornerItems(c, base.components) });
  }

  const topItem = worst.items[0] ?? null;
  const top = topItem
    ? { ...topItem, share: topItem.w / worst.pLoss, vin: worst.vin, lever: MECHANISMS[topItem.mechanism].lever }
    : null;
  // Light load: the load-independent losses (gate drive, snubber) take over; conduction falls
  // with I² and switching / dead time with I, so they shrink first.
  const light = byLoad[0];
  if (light) {
    const fixed = light.items.filter((x) => ['gate', 'snubber'].includes(x.mechanism)).reduce((s, x) => s + x.w, 0);
    if (light.pLoss > 0 && fixed / light.pLoss > 0.3) {
      notes.push(`At ${Math.round(light.load * 100)} % load, ${Math.round((fixed / light.pLoss) * 100)} % of the loss does not depend on load (gate drive, snubber).`);
    }
  }
  notes.push('Modelled: FET conduction (with Rds(on) rise), switching, dead time, gate drive, diode, inductor DCR, snubber. Not modelled: core loss, capacitor ESR loss, controller quiescent current.');
  return { base, ok: true, corners, worst, byLoad, top, notes };
}

const w = (x) => formatValue(x, 'W');
const pctText = (x) => `${(x * 100).toFixed(1)} %`;

/** One-line headline, e.g. "Q1 switching is 41 % of the 1.9 W loss at Vin 36 V — try a faster FET…". */
export function lossHeadline(lb) {
  if (!lb.ok || !lb.top) return lb.notes[0] ?? 'No loss data.';
  const t = lb.top;
  return `${t.label} is ${Math.round(t.share * 100)} % of the ${w(lb.worst.pLoss)} loss at Vin ${formatValue(t.vin, 'V')} (η ${pctText(lb.worst.efficiency)}); biggest lever: ${t.lever}.`;
}

/** Markdown for the agent / MCP clients: per-item table at both corners, then load points. */
export function lossesToMarkdown(lb) {
  if (!lb.ok) return lb.notes.join(' ');
  const keys = [...new Map(lb.corners.flatMap((c) => c.items).map((x) => [x.key, x])).values()];
  const at = (c, k) => c.items.find((x) => x.key === k)?.w;
  const head = lb.corners.map((c) => `Vin ${formatValue(c.vin, 'V')}`);
  const lines = [
    `**Loss breakdown** — ${lb.base.analysis.topology} at Iout ${formatValue(lb.base.params.iout, 'A')}. ${lossHeadline(lb)}`,
    '',
    `| Loss | ${head.join(' | ')} | Share at worst corner |`,
    `|---|${head.map(() => '---|').join('')}---|`,
  ];
  for (const k of keys.sort((a, b) => (at(lb.worst, b.key) ?? 0) - (at(lb.worst, a.key) ?? 0))) {
    const cells = lb.corners.map((c) => (at(c, k.key) != null ? w(at(c, k.key)) : '—'));
    const share = at(lb.worst, k.key) != null ? `${Math.round((at(lb.worst, k.key) / lb.worst.pLoss) * 100)} %` : '—';
    lines.push(`| ${k.label} | ${cells.join(' | ')} | ${share} |`);
  }
  lines.push(`| **Total** | ${lb.corners.map((c) => `**${w(c.pLoss)}** (η ${pctText(c.efficiency)})`).join(' | ')} | 100 % |`);
  if (lb.byLoad.length) {
    lines.push('', `Model efficiency vs load at Vin ${formatValue(lb.worst.vin, 'V')}: ${lb.byLoad.map((p) => `${Math.round(p.load * 100)} % → ${pctText(p.efficiency)}`).join(', ')}.`);
  }
  lines.push('', ...lb.notes.map((n) => `- ${n}`));
  return lines.join('\n');
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Confluence storage-format "Loss breakdown" section. */
export function lossesToConfluenceStorage(lb) {
  if (!lb.ok || !lb.worst.items.length) return '';
  const rows = lb.worst.items.map((x) => `<tr><td>${esc(x.label)}</td><td>${esc(w(x.w))}</td><td>${Math.round((x.w / lb.worst.pLoss) * 100)} %</td></tr>`);
  return [
    '<h2>Loss breakdown</h2>',
    `<p>${esc(lossHeadline(lb))}</p>`,
    `<table><tbody><tr><th>Loss at Vin ${esc(formatValue(lb.worst.vin, 'V'))}</th><th>Power</th><th>Share</th></tr>`,
    ...rows,
    `<tr><td><strong>Total</strong></td><td><strong>${esc(w(lb.worst.pLoss))}</strong></td><td>100 %</td></tr>`,
    '</tbody></table>',
    `<p><em>${esc(lb.notes[lb.notes.length - 1])}</em></p>`,
  ].join('\n');
}
