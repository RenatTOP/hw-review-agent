// Infer missing component ratings from free text (Description / Comment / Value / MPN) and
// from the package size, so real-world BOM exports work without hand-made rating columns.
// Every inferred value is recorded in `c.inferred[field]` with its source, and shown in reports.

/** Imperial chip-size codes and the metric codes Altium/KiCad footprints use for them. */
const METRIC_TO_IMPERIAL = {
  '0603': '0201',
  '1005': '0402',
  '1608': '0603',
  '2012': '0805',
  '3216': '1206',
  '3225': '1210',
  '4532': '1812',
  '5025': '2010',
  '6332': '2512',
};
const IMPERIAL = ['0201', '0402', '0603', '0805', '1206', '1210', '1812', '2010', '2512'];

/** Typical thick-film chip resistor power ratings at 70 °C by case size (W). */
export const RESISTOR_PACKAGE_POWER = {
  '0201': 0.05,
  '0402': 0.0625,
  '0603': 0.1,
  '0805': 0.125,
  '1206': 0.25,
  '1210': 0.5,
  '1812': 0.75,
  '2010': 0.75,
  '2512': 1.0,
};

/**
 * Find the chip case size (imperial code) in footprint/description text.
 * Recognises "0603", "R0603", "RESC1608X55N", "R_0603_1608Metric", "CAPC3225X270N".
 */
export function detectPackage(text) {
  const t = String(text ?? '');
  // KiCad "R_0603_1608Metric": imperial code comes first
  const kicad = t.match(/_(\d{4})_(\d{4})Metric/i);
  if (kicad && IMPERIAL.includes(kicad[1])) return kicad[1];
  // IPC-7351 names: RESC1608X55N, CAPC3225X270N, INDC2012...
  const ipc = t.match(/(?:RESC|CAPC|INDC|CAPMP|DIOC|LEDC)(\d{4})X/i);
  if (ipc && METRIC_TO_IMPERIAL[ipc[1]]) return METRIC_TO_IMPERIAL[ipc[1]];
  const metric = t.match(/(\d{4})\s*Metric/i);
  if (metric && METRIC_TO_IMPERIAL[metric[1]]) return METRIC_TO_IMPERIAL[metric[1]];
  // Bare imperial code: "0603", "R0603", "C_0805"
  const imp = t.match(/(?:^|[^0-9])(0201|0402|0603|0805|1206|1210|1812|2010|2512)(?![0-9])/);
  return imp ? imp[1] : null;
}

const num = (s) => Number(String(s).replace(',', '.'));
const fraction = (s) => {
  const m = String(s).match(/^(\d+)\/(\d+)$/);
  return m ? Number(m[1]) / Number(m[2]) : num(s);
};

/** All "<number><unit>" matches of one quantity in text, as SI values. */
function scan(text, re, toValue) {
  const out = [];
  for (const m of String(text).matchAll(re)) {
    const v = toValue(m);
    if (Number.isFinite(v) && v > 0) out.push({ value: v, raw: m[0].trim() });
  }
  return out;
}

const VOLT_RE = /(?<![\w.,])(\d+(?:[.,]\d+)?)\s*(k)?V(?:DC|dc)?(?![a-zA-Z])/g;
const AMP_RE = /(?<![\w.,])(\d+(?:[.,]\d+)?)\s*(m)?A(?![a-zA-Z])/g;
const WATT_RE = /(?<![\w.,])(\d+\/\d+|\d+(?:[.,]\d+)?)\s*(m)?W(?![a-zA-Z])/g;
// "9mOhm", "9 mΩ", "18 MOHM" (distributor style: MOHM written without a space means milliohm)
const MILLIOHM_RE = /(?<![\w.,])(\d+(?:[.,]\d+)?)\s*m\s*(?:Ω|ohms?\b|r\b)/gi;

/**
 * Fill missing ratings on one parsed BOM component, in place.
 * @returns {object} the same component, with `inferred` describing what was filled
 */
export function enrichComponent(c) {
  const text = [c.description, c.value, c.partNumber, c.technology].filter(Boolean).join(' ; ');
  c.inferred ??= {};
  const set = (field, value, source) => {
    if (c[field] == null && Number.isFinite(value)) {
      c[field] = value;
      c.inferred[field] = source;
    }
  };

  const volts = scan(text, VOLT_RE, (m) => num(m[1]) * (m[2] ? 1e3 : 1));
  const amps = scan(text, AMP_RE, (m) => num(m[1]) * (m[2] ? 1e-3 : 1));
  const watts = scan(text, WATT_RE, (m) => fraction(m[1]) * (m[2] ? 1e-3 : 1));
  const mohms = scan(text, MILLIOHM_RE, (m) => num(m[1]) * 1e-3);
  const maxOf = (list) => list.reduce((a, b) => (b.value > a.value ? b : a));

  // Voltage rating: the largest voltage mentioned (a part's text rarely lists anything above its rating).
  // Not for ICs: "LDO 3.3V" or "5V output" describe an operating point, not a rating.
  if (volts.length && ['capacitor', 'transistor', 'diode', 'fuse'].includes(c.kind)) {
    const v = maxOf(volts);
    set('vRated', v.value, `description "${v.raw}"`);
  }

  if (c.kind === 'resistor') {
    if (watts.length) {
      const w = maxOf(watts);
      set('pRated', w.value, `description "${w.raw}"`);
    }
    const pkg = detectPackage([c.footprint, c.description, c.partNumber].filter(Boolean).join(' '));
    if (pkg) {
      c.package ??= pkg;
      set('pRated', RESISTOR_PACKAGE_POWER[pkg], `typical rating for ${pkg} chip resistor`);
    }
  }

  if (c.kind === 'inductor' && amps.length) {
    // Prefer explicit "Isat 7 A" / "Irms 8 A" labels; otherwise a single current rating is used for both.
    const labelled = (label) => {
      const m = text.match(new RegExp(`${label}\\s*[:=]?\\s*(\\d+(?:[.,]\\d+)?)\\s*(m)?A`, 'i'));
      return m ? { value: num(m[1]) * (m[2] ? 1e-3 : 1), raw: m[0] } : null;
    };
    const isat = labelled('I\\s*sat');
    const irms = labelled('I\\s*rms');
    if (isat) set('iSat', isat.value, `description "${isat.raw}"`);
    if (irms) set('iRated', irms.value, `description "${irms.raw}"`);
    if (!isat && !irms) {
      const a = maxOf(amps);
      set('iSat', a.value, `single current rating "${a.raw}" used as Isat`);
      set('iRated', a.value, `single current rating "${a.raw}" used as Irms`);
    }
    if (mohms.length) set('dcr', mohms[0].value, `description "${mohms[0].raw}"`);
  }

  if ((c.kind === 'transistor' || c.kind === 'diode') && amps.length) {
    const a = maxOf(amps);
    set('iRated', a.value, `description "${a.raw}"`);
  }
  if (c.kind === 'transistor' && mohms.length) set('rdsOn', mohms[0].value, `description "${mohms[0].raw}"`);
  if (c.kind === 'capacitor' && mohms.length) set('esr', mohms[0].value, `description "${mohms[0].raw}"`);

  return c;
}
