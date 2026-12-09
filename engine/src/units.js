// Engineering-notation value parsing: "4.7uF", "100n", "10k", "4R7", "0.25W", "1/4W", "500 kHz", "12 V".

const PREFIX = {
  p: 1e-12,
  P: 1e-12, // distributor style "10PF"
  n: 1e-9,
  N: 1e-9, // "100NF"
  u: 1e-6,
  U: 1e-6, // "10UF", "6.8UH"
  'µ': 1e-6,
  'μ': 1e-6,
  m: 1e-3,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
};

// Units we strip after the prefix. Order matters: longer first.
const UNITS = ['Vpp', 'Vp-p', 'Ohms', 'ohms', 'Ohm', 'ohm', 'Ω', 'hz', 'Hz', 'HZ', 'F', 'H', 'V', 'A', 'W', 's', 'S', 'R', '°C', 'C'];

/**
 * Parse an engineering value. Returns a number in base SI units, or null when unparseable.
 * Ambiguity note: a bare "m" means milli (1e-3) and "M" means mega (1e6).
 */
export function parseValue(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  let s = String(input).trim();
  if (s === '') return null;

  // Fractions like "1/4W" or "1/8"
  const frac = s.match(/^(\d+)\s*\/\s*(\d+)\s*([a-zA-ZΩµμ°]*)$/);
  if (frac) {
    const den = Number(frac[2]);
    if (den === 0) return null;
    return Number(frac[1]) / den;
  }

  s = s.replace(/,/g, '.').replace(/\s+/g, '');

  // RKM code: "4R7" -> 4.7, "4k7" -> 4700, "2u2" -> 2.2e-6
  const rkm = s.match(/^(\d+)([RrpnuµμmkKMG])(\d+)([a-zA-ZΩ]*)$/);
  if (rkm) {
    const mult = rkm[2] === 'R' || rkm[2] === 'r' ? 1 : PREFIX[rkm[2]];
    return Number(`${rkm[1]}.${rkm[3]}`) * mult;
  }

  const m = s.match(/^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)(.*)$/);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  let rest = m[2];
  if (rest === '') return num;

  // Strip trailing unit
  for (const u of UNITS) {
    if (rest.endsWith(u) && rest.length >= u.length) {
      const candidate = rest.slice(0, rest.length - u.length);
      // Don't strip "m" from "m" alone etc. Only strip if what's left is '' or a single prefix.
      if (candidate === '' || (candidate.length === 1 && PREFIX[candidate] !== undefined)) {
        rest = candidate;
        break;
      }
    }
  }
  if (rest === '') return num;
  if (rest.length === 1 && PREFIX[rest] !== undefined) return num * PREFIX[rest];
  return null;
}

/** Format a number with an engineering prefix, e.g. 4.7e-6 -> "4.7 µ". */
export function formatValue(value, unit = '', digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value === 0) return `0 ${unit}`.trim();
  const abs = Math.abs(value);
  const table = [
    [1e9, 'G'],
    [1e6, 'M'],
    [1e3, 'k'],
    [1, ''],
    [1e-3, 'm'],
    [1e-6, 'µ'],
    [1e-9, 'n'],
    [1e-12, 'p'],
  ];
  for (const [mult, p] of table) {
    if (abs >= mult * 0.9995) {
      const v = Number((value / mult).toPrecision(digits));
      return `${v} ${p}${unit}`.trim();
    }
  }
  return `${Number(value.toPrecision(digits))} ${unit}`.trim();
}

export function pct(x, digits = 0) {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—';
  return `${(x * 100).toFixed(digits)}%`;
}
