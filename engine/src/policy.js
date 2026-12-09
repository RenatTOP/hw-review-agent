// Company derating policy: the team's own derating limits, kept as a table on a Confluence
// page, layered over the built-in profiles (commercial / industrial / high-rel).
//
// Accepted table shapes (header row first, case and punctuation ignored):
//   Part type | Check   | Limit                      -> applies to every profile
//   Part type | Check   | Profile | Limit            -> one row per profile
//   Part type | Check   | Commercial | Industrial | High-rel   -> one column per profile
// Examples of rows:
//   Ceramic capacitor | Voltage | 50 %
//   Inductor          | Isat    | 70 %
//   MOSFET            | Tj margin | 30 °C
// Limits are fractions of the rating ("70 %", "0.7" or "70"), except the MOSFET junction
// margin, which is in °C below Tj(max).
import { PROFILES } from './derating.js';
import { htmlTables } from './spec.js';
import { parseCsv } from './bom.js';

const norm = (s) => String(s ?? '').toLowerCase().replace(/[\s_\-.()/:%]+/g, '');

/** Part-type text -> profile keys it sets. A generic "Capacitor" row sets every capacitor family. */
const CAP_TECHS = ['ceramic', 'ceramic-c0g', 'electrolytic', 'polymer', 'tantalum', 'film', 'capacitor'];
const PART_TYPES = [
  [/c0g|np0|class ?i\b/i, ['ceramic-c0g'], 2],
  [/ceramic|mlcc|x7r|x5r|class ?ii/i, ['ceramic'], 2],
  [/electrolytic|alumin/i, ['electrolytic'], 2],
  [/polymer/i, ['polymer'], 2],
  [/tantalum/i, ['tantalum'], 2],
  [/film/i, ['film'], 2],
  [/capacitor|\bcap\b/i, CAP_TECHS, 1],
  [/inductor|choke|coil/i, ['inductor'], 1],
  [/diode|schottky|rectifier|tvs|zener/i, ['diode'], 1],
  [/mosfet|\bfet\b|transistor|gan|igbt|switch/i, ['transistor'], 1],
  [/resistor|shunt/i, ['resistor'], 1],
  [/other|generic|\bic\b|controller|regulator/i, ['generic'], 1],
];

/** Check text -> profile field. */
const CHECKS = [
  [/tj|junction|temperaturemargin|thermal/, 'tjMarginC'],
  [/isat|saturation/, 'isat'],
  [/irms|rmscurrent/, 'irms'],
  [/ripple/, 'ripple'],
  [/power|dissipation/, 'power'],
  [/current|^i$|^if$|^id$/, 'current'],
  [/voltage|^v$|vds|vr|vrrm|working/, 'voltage'],
];

/** Which fields each profile key has, so a policy cannot invent checks the engine does not run. */
const FIELDS_OF = (key) => Object.keys(PROFILES.industrial[key] ?? {});

const PROFILE_ALIASES = { commercial: 'commercial', industrial: 'industrial', highrel: 'high-rel', highreliability: 'high-rel', automotive: 'high-rel', all: '*', any: '*', '': '*' };

function parseLimit(text, field) {
  const s = String(text ?? '').trim();
  if (!s || s === '—' || s === '-') return null;
  const m = s.replace(',', '.').match(/-?\d+(\.\d+)?/);
  if (!m) return NaN;
  let v = Number(m[0]);
  if (field === 'tjMarginC') return v; // °C
  if (/%/.test(s) || v > 1) v /= 100;
  return v;
}

/**
 * Policy from table rows (header first).
 * @returns {{ rules: Record<string, Record<string, Record<string, number>>>, count:number, warnings:string[] }}
 *   rules[profileName | '*'][profileKey][field] = limit
 */
export function policyFromRows(rows, source = 'derating policy') {
  const warnings = [];
  const rules = {};
  if (!rows?.length || rows.length < 2) return { rules, count: 0, warnings: [`${source}: no rows.`] };
  const header = rows[0].map(norm);
  const typeIdx = header.findIndex((h) => /^(parttype|type|component|componenttype|category|part)$/.test(h));
  const checkIdx = header.findIndex((h) => /^(check|parameter|stress|rating|derate|deratedparameter)$/.test(h));
  if (typeIdx < 0 || checkIdx < 0) return { rules, count: 0, warnings: [`${source}: needs "Part type" and "Check" columns.`] };
  const profileIdx = header.findIndex((h, i) => /^(profile|class|reliabilityclass|grade)$/.test(h) && i !== typeIdx);
  // Limit columns: one "Limit" column, or one column per profile.
  const limitCols = header
    .map((h, i) => ({ i, p: /^(limit|max|maximum|deratinglimit|value|derating)$/.test(h) ? 'row' : PROFILE_ALIASES[h] && h !== '' ? PROFILE_ALIASES[h] : null }))
    .filter((c) => c.p && c.i !== typeIdx && c.i !== checkIdx && c.i !== profileIdx);
  if (!limitCols.length) return { rules, count: 0, warnings: [`${source}: needs a "Limit" column or one column per profile (Commercial, Industrial, High-rel).`] };

  // Generic rows first, specific ones after, so "Ceramic capacitor" beats "Capacitor" whatever the row order.
  const parsed = [];
  rows.slice(1).forEach((r, n) => {
    const typeText = r[typeIdx] ?? '';
    if (!String(typeText).trim()) return;
    const type = PART_TYPES.find(([re]) => re.test(typeText));
    const check = CHECKS.find(([re]) => re.test(norm(r[checkIdx])));
    if (!type) return warnings.push(`${source}: row ${n + 2} — unknown part type "${typeText}".`);
    if (!check) return warnings.push(`${source}: row ${n + 2} — unknown check "${r[checkIdx]}".`);
    let field = check[1];
    // "Current" on an inductor means its RMS rating.
    if (field === 'current' && type[1][0] === 'inductor') field = 'irms';
    const keys = type[1].filter((k) => FIELDS_OF(k).includes(field));
    if (!keys.length) return warnings.push(`${source}: row ${n + 2} — "${r[checkIdx]}" is not a derating check for ${typeText}.`);
    for (const col of limitCols) {
      const v = parseLimit(r[col.i], field);
      if (v == null) continue;
      const ok = field === 'tjMarginC' ? Number.isFinite(v) && v >= 0 && v < 150 : Number.isFinite(v) && v > 0 && v <= 1;
      if (!ok) {
        warnings.push(`${source}: row ${n + 2} — limit "${r[col.i]}" for ${typeText} ${r[checkIdx]} is out of range; ignored.`);
        continue;
      }
      const prof = col.p === 'row' ? (profileIdx >= 0 ? PROFILE_ALIASES[norm(r[profileIdx])] ?? null : '*') : col.p;
      if (!prof) {
        warnings.push(`${source}: row ${n + 2} — unknown profile "${r[profileIdx]}".`);
        continue;
      }
      parsed.push({ prof, keys, field, v, specificity: type[2] });
    }
  });
  parsed.sort((a, b) => a.specificity - b.specificity);
  for (const { prof, keys, field, v } of parsed) {
    for (const k of keys) ((rules[prof] ??= {})[k] ??= {})[field] = v;
  }
  return { rules, count: parsed.length, warnings };
}

/** Policy from CSV text. */
export const policyFromCsv = (text, source) => policyFromRows(parseCsv(text), source);

/** Policy from a Confluence page body: the first table with part-type and check columns. */
export function policyFromStorage(html, source = 'derating policy page') {
  const tables = htmlTables(html);
  for (const t of tables) {
    const p = policyFromRows(t, source);
    if (p.count) return p;
  }
  return { rules: {}, count: 0, warnings: [`${source}: no table with "Part type", "Check" and "Limit" columns.`] };
}

/**
 * The profile with the policy applied: built-in limits, then policy rules for every profile
 * ('*'), then rules for this profile. Returns the merged rules and the list of changes.
 */
export function applyPolicy(profileName, policy) {
  const base = PROFILES[profileName] ?? PROFILES.industrial;
  const merged = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, typeof v === 'object' ? { ...v } : v]));
  const changes = [];
  for (const layer of [policy?.rules?.['*'], policy?.rules?.[profileName]]) {
    for (const [key, fields] of Object.entries(layer ?? {})) {
      for (const [field, v] of Object.entries(fields)) {
        const before = merged[key]?.[field];
        if (before === v) continue;
        (merged[key] ??= {})[field] = v;
        changes.push({ key, field, from: before ?? null, to: v });
      }
    }
  }
  return { rules: merged, changes };
}

const KEY_LABEL = {
  ceramic: 'ceramic capacitor',
  'ceramic-c0g': 'C0G capacitor',
  electrolytic: 'electrolytic capacitor',
  polymer: 'polymer capacitor',
  tantalum: 'tantalum capacitor',
  film: 'film capacitor',
  capacitor: 'capacitor (other)',
  inductor: 'inductor',
  diode: 'diode',
  transistor: 'MOSFET',
  resistor: 'resistor',
  generic: 'other part',
};
const FIELD_LABEL = { voltage: 'voltage', current: 'current', ripple: 'ripple current', isat: 'Isat', irms: 'RMS current', power: 'power', tjMarginC: 'Tj margin' };
const limitText = (field, v) => (field === 'tjMarginC' ? `${v} °C` : `${Math.round(v * 100)} %`);

/** "inductor Isat 80 % → 70 %" for one change. */
export function changeText(c) {
  return `${KEY_LABEL[c.key] ?? c.key} ${FIELD_LABEL[c.field] ?? c.field} ${c.from == null ? '—' : limitText(c.field, c.from)} → ${limitText(c.field, c.to)}`;
}
