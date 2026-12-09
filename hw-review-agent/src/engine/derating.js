// Derating rules. Profiles are configurable starting points loosely following common practice
// (IPC-9592, NASA EEE-INST-002 style limits). Teams should tune them to their own policy.
import { formatValue, pct } from './units.js';

export const PROFILES = {
  commercial: {
    label: 'Commercial',
    resistor: { power: 0.7 },
    ceramic: { voltage: 0.8 },
    'ceramic-c0g': { voltage: 0.9 },
    electrolytic: { voltage: 0.8, ripple: 0.9 },
    polymer: { voltage: 0.9, ripple: 0.9 },
    tantalum: { voltage: 0.6, ripple: 0.8 },
    film: { voltage: 0.8, ripple: 0.9 },
    capacitor: { voltage: 0.8, ripple: 0.9 },
    inductor: { isat: 0.9, irms: 0.9 },
    diode: { voltage: 0.85, current: 0.8 },
    transistor: { voltage: 0.85, current: 0.8, tjMarginC: 15 },
    generic: { voltage: 0.9 },
  },
  industrial: {
    label: 'Industrial',
    resistor: { power: 0.6 },
    ceramic: { voltage: 0.6 },
    'ceramic-c0g': { voltage: 0.8 },
    electrolytic: { voltage: 0.8, ripple: 0.8 },
    polymer: { voltage: 0.8, ripple: 0.8 },
    tantalum: { voltage: 0.5, ripple: 0.7 },
    film: { voltage: 0.7, ripple: 0.8 },
    capacitor: { voltage: 0.7, ripple: 0.8 },
    inductor: { isat: 0.8, irms: 0.8 },
    diode: { voltage: 0.75, current: 0.7 },
    transistor: { voltage: 0.8, current: 0.7, tjMarginC: 25 },
    generic: { voltage: 0.8 },
  },
  'high-rel': {
    label: 'High-reliability / automotive',
    resistor: { power: 0.5 },
    ceramic: { voltage: 0.5 },
    'ceramic-c0g': { voltage: 0.6 },
    electrolytic: { voltage: 0.6, ripple: 0.7 },
    polymer: { voltage: 0.7, ripple: 0.7 },
    tantalum: { voltage: 0.5, ripple: 0.6 },
    film: { voltage: 0.6, ripple: 0.7 },
    capacitor: { voltage: 0.6, ripple: 0.7 },
    inductor: { isat: 0.7, irms: 0.7 },
    diode: { voltage: 0.7, current: 0.6 },
    transistor: { voltage: 0.75, current: 0.6, tjMarginC: 40 },
    generic: { voltage: 0.7 },
  },
};

export const SEVERITY_ORDER = ['critical', 'major', 'minor', 'info'];

const refOf = (c) => c.designator;

/** Which BOM rating field each check relies on (to flag ratings inferred from text). */
const RATING_FIELD = { voltage: 'vRated', power: 'pRated', isat: 'iSat', irms: 'iRated', current: 'iRated', ripple: 'rippleRated' };

function judge(args) {
  const out = judgeRaw(args);
  const source = args.c.inferred?.[RATING_FIELD[args.check]];
  if (source) {
    out.ratingInferred = source;
    if (out.verdict) out.verdict += ' (rating inferred)';
    out.message += ` Rating inferred from ${source}.`;
  }
  return out;
}

function judgeRaw({ c, check, stress, rating, limit, unit, what }) {
  const util = stress / rating;
  let severity = null;
  if (util > 1) severity = 'critical';
  else if (util > limit) severity = 'major';
  else if (util > 0.9 * limit) severity = 'minor';
  const needed = stress / limit;
  const base = {
    ref: refOf(c),
    partNumber: c.partNumber || c.value || '',
    check,
    stress,
    rating,
    unit,
    utilization: util,
    limit,
  };
  if (!severity) {
    return { ...base, severity: 'pass', verdict: `Within ${pct(limit)} limit`, message: `${what}: ${pct(util)} of rating (limit ${pct(limit)}).` };
  }
  const verb = severity === 'critical' ? 'exceeds its absolute rating' : severity === 'major' ? 'violates derating' : 'is close to the derating limit';
  return {
    ...base,
    severity,
    // Short forms for compact tables; full sentences for chat and Jira.
    verdict: severity === 'critical' ? 'Exceeds absolute rating' : severity === 'major' ? `Violates ${pct(limit)} derating` : `Close to ${pct(limit)} limit`,
    fix: `Rated ≥ ${formatValue(needed, unit)}`,
    message: `${what} ${formatValue(stress, unit)} is ${pct(util)} of rated ${formatValue(rating, unit)} — ${verb} (limit ${pct(limit)}).`,
    recommendation: `Use a part rated ≥ ${formatValue(needed, unit)}, or reduce the stress.`,
  };
}

function missing(c, check, what) {
  return {
    ref: refOf(c),
    partNumber: c.partNumber || c.value || '',
    check,
    severity: 'info',
    message: `${what} is known but the rating is missing in the BOM — cannot verify.`,
    recommendation: `Add the ${check} rating column for ${refOf(c)}.`,
  };
}

/**
 * Check one component against its stresses.
 * @param {object} c component record (from parseBom)
 * @param {object} s stress: { v, i, irms, iavg, ipk, p, tj, runaway, irmsEach }
 * @param {object} profile one of PROFILES
 */
export function checkComponent(c, s, profile) {
  const out = [];
  if (!s) return out;
  const kind = c.kind;

  const volt = (lim, what = 'Voltage') => {
    if (s.v == null) return;
    if (c.vRated == null) out.push(missing(c, 'voltage', what));
    else out.push(judge({ c, check: 'voltage', stress: s.v, rating: c.vRated, limit: lim, unit: 'V', what }));
  };

  if (kind === 'resistor') {
    let p = s.p;
    if (p == null && s.i != null && c.resistance) p = s.i * s.i * c.resistance;
    if (p == null && s.v != null && c.resistance) p = (s.v * s.v) / c.resistance;
    if (p != null) {
      if (c.pRated == null) out.push(missing(c, 'power', 'Dissipation'));
      else out.push(judge({ c, check: 'power', stress: p, rating: c.pRated, limit: profile.resistor.power, unit: 'W', what: 'Dissipation' }));
    }
  } else if (kind === 'capacitor') {
    const tech = c.capTech ?? 'capacitor';
    const lim = profile[tech] ?? profile.capacitor;
    volt(lim.voltage);
    const irms = s.irmsEach ?? s.irms;
    if (irms != null && lim.ripple != null && c.rippleRated != null) {
      out.push(judge({ c, check: 'ripple', stress: irms, rating: c.rippleRated, limit: lim.ripple, unit: 'A', what: 'Ripple current' }));
    } else if (irms != null && ['electrolytic', 'polymer', 'tantalum'].includes(tech) && c.rippleRated == null) {
      out.push(missing(c, 'ripple', 'Ripple current'));
    }
    if (tech === 'ceramic' && s.v != null && c.vRated != null && s.v / c.vRated > 0.4) {
      out.push({
        ref: refOf(c),
        partNumber: c.partNumber || c.value || '',
        check: 'dc-bias',
        severity: 'info',
        message: `Class-II MLCC biased at ${pct(s.v / c.vRated)} of rated voltage — effective capacitance may drop substantially (DC-bias).`,
        recommendation: 'Check the manufacturer DC-bias curve; consider a higher voltage rating or larger case size.',
      });
    }
  } else if (kind === 'inductor') {
    if (s.ipk != null) {
      if (c.iSat == null) out.push(missing(c, 'isat', 'Peak current'));
      else out.push(judge({ c, check: 'isat', stress: s.ipk, rating: c.iSat, limit: profile.inductor.isat, unit: 'A', what: 'Peak current vs Isat' }));
    }
    if (s.irms != null) {
      if (c.iRated == null) out.push(missing(c, 'irms', 'RMS current'));
      else out.push(judge({ c, check: 'irms', stress: s.irms, rating: c.iRated, limit: profile.inductor.irms, unit: 'A', what: 'RMS current' }));
    }
  } else if (kind === 'diode') {
    volt(profile.diode.voltage, 'Reverse voltage');
    const i = s.iavg ?? s.i;
    if (i != null) {
      if (c.iRated == null) out.push(missing(c, 'current', 'Average current'));
      else out.push(judge({ c, check: 'current', stress: i, rating: c.iRated, limit: profile.diode.current, unit: 'A', what: 'Average current' }));
    }
  } else if (kind === 'transistor') {
    volt(profile.transistor.voltage, 'Vds');
    const i = s.irms ?? s.i;
    if (i != null) {
      if (c.iRated == null) out.push(missing(c, 'current', 'RMS drain current'));
      else out.push(judge({ c, check: 'current', stress: i, rating: c.iRated, limit: profile.transistor.current, unit: 'A', what: 'RMS drain current' }));
    }
    if (s.runaway) {
      out.push({
        ref: refOf(c),
        partNumber: c.partNumber || '',
        check: 'thermal',
        severity: 'critical',
        message: 'Thermal runaway: junction temperature does not converge with the given RθJA.',
        recommendation: 'Improve cooling (copper area, heatsink) or choose a lower-Rds(on) part.',
      });
    } else if (s.tj != null) {
      const tjMax = c.tjMax ?? 150;
      const allowed = tjMax - profile.transistor.tjMarginC;
      const sev = s.tj > tjMax ? 'critical' : s.tj > allowed ? 'major' : s.tj > allowed - 10 ? 'minor' : 'pass';
      out.push({
        ref: refOf(c),
        partNumber: c.partNumber || '',
        check: 'thermal',
        severity: sev,
        stress: s.tj,
        rating: tjMax,
        unit: '°C',
        utilization: (s.tj - 25) / (tjMax - 25),
        limit: (allowed - 25) / (tjMax - 25),
        message:
          sev === 'pass'
            ? `Tj ≈ ${s.tj.toFixed(0)} °C (allowed ${allowed} °C).`
            : `Estimated Tj ≈ ${s.tj.toFixed(0)} °C vs allowed ${allowed} °C (Tjmax ${tjMax} °C − ${profile.transistor.tjMarginC} °C margin)${c.tjMax == null ? '; Tjmax assumed 150 °C' : ''}.`,
        recommendation: sev === 'pass' ? undefined : 'Lower losses (Rds(on), switching speed) or improve thermal path (RθJA).',
      });
    }
  } else if (s.v != null && c.vRated != null) {
    out.push(judge({ c, check: 'voltage', stress: s.v, rating: c.vRated, limit: profile.generic.voltage, unit: 'V', what: 'Voltage' }));
  }
  return out;
}
