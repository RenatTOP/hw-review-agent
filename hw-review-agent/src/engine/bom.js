// BOM parsing: CSV text (Altium/KiCad/hand-made exports) -> normalized component records.
import { parseValue } from './units.js';
import { enrichComponent } from './enrich.js';

/** Expand designator lists: "C1, C2", "C1-C4", "R10 R11" -> ["C1","C2","C3","C4", ...]. */
export function expandDesignators(text) {
  const out = [];
  for (const token of String(text ?? '').split(/[,;\s]+/).filter(Boolean)) {
    const range = token.match(/^([A-Za-z]+)(\d+)[-–]([A-Za-z]*)(\d+)$/);
    if (range && (!range[3] || range[3] === range[1]) && Number(range[4]) >= Number(range[2]) && Number(range[4]) - Number(range[2]) < 500) {
      for (let i = Number(range[2]); i <= Number(range[4]); i++) out.push(`${range[1]}${i}`);
    } else {
      out.push(token);
    }
  }
  return out;
}

/** True when a DNP/Fitted cell says the part is not assembled. */
function isNotFitted(header, cell) {
  const v = String(cell ?? '').trim().toLowerCase();
  if (v === '') return false;
  const h = String(header).toLowerCase();
  if (/fitted|populate(?!.*not)|mounted|assembly/.test(h) && !/dnp|do ?not/.test(h)) {
    return /^(no|n|false|0|not fitted|dnp|dnf|nf|not placed)$/.test(v);
  }
  return /^(yes|y|true|1|x|dnp|dnf|not fitted)$/.test(v);
}

/** Header aliases (lower-cased, spaces/underscores/dashes/dots removed). */
const ALIASES = {
  designator: ['designator', 'designators', 'refdes', 'reference', 'references', 'ref', 'refs'],
  quantity: ['qty', 'quantity', 'count'],
  partNumber: ['mpn', 'partnumber', 'manufacturerpartnumber', 'mfrpartnumber', 'mfrpn', 'pn'],
  libRef: ['libref', 'libraryref', 'symbol'],
  manufacturer: ['manufacturer', 'mfr', 'mfg', 'vendor'],
  value: ['value', 'val', 'comment'],
  description: ['description', 'desc'],
  footprint: ['footprint', 'package', 'case'],
  role: ['role', 'function', 'circuitrole'],
  technology: ['technology', 'dielectric', 'tech', 'captype', 'type', 'material'],
  vRated: ['vrated', 'voltagerating', 'ratedvoltage', 'vmax', 'vdss', 'vds', 'vrrm', 'vr', 'voltage'],
  iRated: ['irated', 'currentrating', 'ratedcurrent', 'imax', 'id', 'ifav', 'if', 'current', 'irms'],
  iSat: ['isat', 'saturationcurrent'],
  pRated: ['prated', 'powerrating', 'ratedpower', 'power', 'pmax'],
  rippleRated: ['ripplerated', 'ripplecurrent', 'iripple', 'ripplerating'],
  rdsOn: ['rdson', 'rds', 'ron'],
  qg: ['qg', 'gatecharge'],
  tr: ['tr', 'risetime'],
  tf: ['tf', 'falltime'],
  rthJA: ['rthja', 'thetaja', 'rja', 'rthjaambient', 'thermalresistance'],
  tjMax: ['tjmax', 'tj', 'maxjunctiontemp', 'tjunctionmax'],
  vf: ['vf', 'forwardvoltage'],
  dcr: ['dcr', 'rdc', 'windingresistance'],
  esr: ['esr'],
  capacitance: ['capacitance', 'cap'],
  inductance: ['inductance', 'ind'],
  resistance: ['resistance', 'res'],
  vOp: ['vop', 'voperating', 'appliedvoltage', 'vapplied', 'workingvoltage'],
  iOp: ['iop', 'ioperating', 'appliedcurrent', 'iapplied', 'workingcurrent'],
  pOp: ['pop', 'poperating', 'appliedpower', 'papplied', 'dissipation'],
  dnp: ['dnp', 'donotpopulate', 'donotplace', 'fitted', 'populate', 'mounted'],
};

const NUMERIC_FIELDS = new Set([
  'vRated', 'iRated', 'iSat', 'pRated', 'rippleRated', 'rdsOn', 'qg', 'tr', 'tf', 'rthJA', 'tjMax',
  'vf', 'dcr', 'esr', 'capacitance', 'inductance', 'resistance', 'vOp', 'iOp', 'pOp',
]);

const norm = (h) => String(h).toLowerCase().replace(/[\s_\-.()/\[\]]+/g, '');

/** Strip a unit suffix in the header, e.g. "Rds_on (mOhm)" -> scale hint 1e-3. */
function headerScale(header) {
  const m = String(header).match(/\(([^)]+)\)|\[([^\]]+)\]/);
  if (!m) return 1;
  const unit = (m[1] || m[2]).trim();
  const scale = parseValue(`1${unit}`);
  return scale && Number.isFinite(scale) ? scale : 1;
}

/** Minimal RFC-4180-ish CSV parser with auto delimiter detection (',', ';', '\t'). */
export function parseCsv(text) {
  const src = String(text ?? '').replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const counts = [',', ';', '\t'].map((d) => [d, firstLine.split(d).length]);
  counts.sort((a, b) => b[1] - a[1]);
  const delim = counts[0][1] > 1 ? counts[0][0] : ',';

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

/** Map a designator prefix to a component class. */
export function classifyDesignator(designator) {
  const first = String(designator).split(/[,\s]+/).find(Boolean) ?? '';
  const prefix = (first.match(/^[A-Za-z]+/) ?? [''])[0].toUpperCase();
  const map = {
    R: 'resistor',
    RS: 'resistor',
    C: 'capacitor',
    L: 'inductor',
    FB: 'ferrite',
    D: 'diode',
    Z: 'diode',
    ZD: 'diode',
    Q: 'transistor',
    M: 'transistor',
    T: 'transformer',
    TR: 'transformer',
    U: 'ic',
    IC: 'ic',
    F: 'fuse',
    J: 'connector',
    P: 'connector',
    X: 'connector',
    Y: 'crystal',
    TP: 'testpoint',
  };
  return map[prefix] ?? 'other';
}

/** Capacitor technology from free text. */
export function classifyCapTech(text) {
  const t = String(text ?? '').toLowerCase();
  if (/c0g|np0|x7r|x5r|x6s|x7s|x8r|y5v|z5u|mlcc|ceramic/.test(t)) {
    if (/c0g|np0/.test(t)) return 'ceramic-c0g';
    return 'ceramic';
  }
  if (/polymer|\bpoly\b|poscap|oscon/.test(t)) return 'polymer';
  if (/tantal/.test(t)) return 'tantalum';
  if (/electrolytic|alu|e-cap|elko/.test(t)) return 'electrolytic';
  if (/film|polyprop|pp |mkp|mkt/.test(t)) return 'film';
  return null;
}

/**
 * Parse BOM CSV into component records.
 * @returns {{ components: object[], warnings: string[], columns: Record<string,string> }}
 */
export function parseBom(csvText) {
  const rows = parseCsv(csvText);
  const warnings = [];
  if (rows.length < 2) {
    return { components: [], warnings: ['BOM has no data rows.'], columns: {} };
  }
  const header = rows[0];
  const colIndex = {};
  const colScale = {};
  const columns = {};
  header.forEach((h, idx) => {
    const key = norm(String(h).replace(/\(([^)]+)\)|\[([^\]]+)\]/g, ''));
    // Altium numbers supplier columns: "Manufacturer Part Number 1" -> also try without the digit.
    const keyNoDigits = key.replace(/\d+$/, '');
    for (const [field, aliases] of Object.entries(ALIASES)) {
      if (colIndex[field] !== undefined) continue;
      if (aliases.includes(key) || (keyNoDigits !== key && aliases.includes(keyNoDigits))) {
        colIndex[field] = idx;
        colScale[field] = headerScale(h);
        columns[field] = String(h).trim();
        break;
      }
    }
  });
  if (colIndex.designator === undefined) {
    warnings.push('No designator column found (expected e.g. "Designator" or "RefDes").');
  }

  const components = [];
  let skippedDnp = 0;
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (colIndex.dnp !== undefined && isNotFitted(columns.dnp, row[colIndex.dnp])) {
      skippedDnp += 1;
      continue;
    }
    const rec = { row: r + 1 };
    for (const [field, idx] of Object.entries(colIndex)) {
      const raw = row[idx] !== undefined ? String(row[idx]).trim() : '';
      if (NUMERIC_FIELDS.has(field)) {
        if (raw === '') {
          rec[field] = null;
          continue;
        }
        const v = parseValue(raw);
        if (v === null) {
          warnings.push(`Row ${r + 1}: could not parse ${columns[field]}="${raw}".`);
          rec[field] = null;
        } else {
          // Only apply header unit scale when the cell itself was a bare number.
          const bare = /^[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?$/.test(raw.replace(',', '.'));
          rec[field] = bare ? v * (colScale[field] ?? 1) : v;
        }
      } else {
        rec[field] = raw;
      }
    }
    if (!rec.designator) continue;
    if (field_isNumericOnly(rec.designator)) continue; // totals rows etc.
    rec.designators = expandDesignators(rec.designator);
    if (!rec.partNumber && rec.libRef) rec.partNumber = rec.libRef;
    rec.quantity = rec.quantity ? Number(rec.quantity) || rec.designators.length : rec.designators.length;
    rec.kind = classifyDesignator(rec.designator);
    if (rec.kind === 'capacitor') {
      rec.capTech = classifyCapTech([rec.technology, rec.description, rec.value, rec.partNumber].join(' '));
      if (rec.capacitance == null) rec.capacitance = firstValue([rec.value, rec.description], 'F');
    }
    if (rec.kind === 'resistor' && rec.resistance == null) rec.resistance = firstValue([rec.value, rec.description], 'R');
    if (rec.kind === 'inductor' && rec.inductance == null) rec.inductance = firstValue([rec.value, rec.description], 'H');
    rec.role = (rec.role || '').toUpperCase().replace(/[\s-]+/g, '_') || null;
    enrichComponent(rec);
    components.push(rec);
  }
  if (skippedDnp) warnings.push(`${skippedDnp} BOM line(s) marked DNP / not fitted were skipped.`);
  const inferredCount = components.filter((c) => Object.keys(c.inferred ?? {}).length).length;
  return { components, warnings, columns, inferredCount };
}

/**
 * First value of one kind in free text: 'F' capacitance ("10uF 50V X7R" -> 1e-5),
 * 'H' inductance ("6.8UH"), 'R' resistance ("2R2", "100K OHM", "2.2", "4k7").
 */
function firstValue(texts, kind) {
  for (const t of texts) {
    const s = String(t ?? '').trim();
    if (!s) continue;
    if (kind === 'R') {
      const whole = parseValue(s);
      if (whole != null) return whole; // "2R2", "100k", "2.2"
      const m = s.match(/(\d+(?:[.,]\d+)?)\s*([kKmM]?)\s*(?:Ω|ohms?\b|OHMS?\b)/);
      if (m) return parseValue(`${m[1]}${m[2] === 'M' ? 'M' : m[2]}`);
      const rkm = s.match(/(?:^|\s)(\d+[RkKM]\d*)(?:\s|$)/);
      if (rkm) return parseValue(rkm[1]);
      continue;
    }
    const re = new RegExp(`(\\d+(?:[.,]\\d+)?)\\s*([pnuµμmPNU]?)${kind}(?![a-zA-Z])`, 'i');
    const m = s.match(re);
    if (m) return parseValue(`${m[1]}${m[2]}${kind}`);
    const whole = parseValue(s);
    if (whole != null) return whole;
  }
  return null;
}

/** A designator cell that is only a number (e.g. a totals row) is not a part. */
function field_isNumericOnly(s) {
  return /^\s*\d+(?:[.,]\d+)?\s*$/.test(String(s));
}
