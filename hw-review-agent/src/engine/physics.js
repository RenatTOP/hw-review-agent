// Closed-form power-stage physics: MOSFET losses with Tj iteration, buck stage stresses, IPC-2221 trace width.

/** Default assumptions; every one is surfaced in the review report. */
export const DEFAULT_ASSUMPTIONS = {
  vdsSpikeFactor: 1.15, // switch-node overshoot over Vin(max)
  rdsTempCoeff: 0.004, // per °C, Rds(on) rise vs 25 °C (≈ +40% at 125 °C)
  deadTime: 20e-9, // s, per edge, synchronous buck
  bodyDiodeVf: 0.8, // V
  gateDriveV: 5, // V, for gate-charge loss reporting
  ambient: 25, // °C if not given
};

/**
 * MOSFET loss + junction temperature with Rds(on) temperature iteration.
 * @returns {{pCond:number,pSw:number,pExtra:number,pTotal:number,pGate:number|null,tj:number|null,runaway:boolean}}
 */
export function fetLosses({
  irms,
  vSw = 0,
  iSw = 0,
  fsw,
  rdsOn,
  tr = 0,
  tf = 0,
  qg = null,
  vgs = DEFAULT_ASSUMPTIONS.gateDriveV,
  rthJA = null,
  ta = DEFAULT_ASSUMPTIONS.ambient,
  alpha = DEFAULT_ASSUMPTIONS.rdsTempCoeff,
  pExtra = 0,
}) {
  const pSw = 0.5 * vSw * iSw * ((tr ?? 0) + (tf ?? 0)) * fsw;
  const pGate = qg != null ? qg * vgs * fsw : null; // dissipated mostly in driver/gate resistor
  let tj = ta;
  let pCond = irms * irms * rdsOn;
  let runaway = false;
  if (rthJA != null) {
    for (let k = 0; k < 50; k++) {
      const rds = rdsOn * (1 + alpha * (tj - 25));
      pCond = irms * irms * rds;
      const next = ta + (pCond + pSw + pExtra) * rthJA;
      if (next > 400) {
        runaway = true;
        tj = next;
        break;
      }
      if (Math.abs(next - tj) < 0.01) {
        tj = next;
        break;
      }
      tj = next;
    }
  } else {
    tj = null;
  }
  return { pCond, pSw, pExtra, pTotal: pCond + pSw + pExtra, pGate, tj, runaway };
}

/** Operating point of an ideal CCM buck at a given Vin. */
export function buckPoint({ vin, vout, iout, fsw, L }) {
  const D = vout / vin;
  const dI = ((vin - vout) * D) / (L * fsw);
  const iPk = iout + dI / 2;
  const iValley = iout - dI / 2;
  const iLrms = Math.sqrt(iout * iout + (dI * dI) / 12);
  const sq = iout * iout + (dI * dI) / 12;
  return {
    vin,
    D,
    dI,
    iPk,
    iValley,
    iLrms,
    ccm: iValley >= 0,
    iHsRms: Math.sqrt(D * sq),
    iLsRms: Math.sqrt((1 - D) * sq),
    iDiodeAvg: (1 - D) * iout,
    iCinRms: iout * Math.sqrt(D * (1 - D)),
  };
}

const sum = (arr) => arr.reduce((a, b) => a + b, 0);

/** Typical ESR when the BOM does not give one (Ω). */
export const DEFAULT_ESR = { ceramic: 0.003, 'ceramic-c0g': 0.003, polymer: 0.015, tantalum: 0.1, electrolytic: 0.2, film: 0.01 };

/** Capacitor impedance magnitude at f (ESL neglected). */
export function capImpedance(c, f) {
  const esr = c.esr ?? DEFAULT_ESR[c.capTech] ?? 0.05;
  const xc = c.capacitance > 0 ? 1 / (2 * Math.PI * f * c.capacitance) : Infinity;
  return Math.sqrt(esr * esr + xc * xc);
}

/**
 * Split a bank RMS current between parallel BOM lines by admittance at fsw.
 * @returns {Record<string, number>} RMS current per single part, keyed by BOM designator string
 */
export function splitRipple(caps, iTotal, f) {
  const y = caps.map((c) => (c.quantity || 1) / capImpedance(c, f));
  const yTot = sum(y.filter(Number.isFinite));
  const out = {};
  caps.forEach((c, i) => {
    const share = yTot > 0 ? y[i] / yTot : 1 / caps.length;
    out[c.designator] = (iTotal * share) / (c.quantity || 1);
  });
  return out;
}

/**
 * Buck converter stress analysis across Vin corners.
 * @param {object} p  vinMin, vinMax, vout, iout, fsw, L, ta, synchronous
 * @param {object} parts  { hs, ls, diode, inductor, cin: [], cout: [] } component records
 * @param {object} a  assumptions override
 */
export function analyzeBuck(p, parts = {}, a = {}) {
  const as = { ...DEFAULT_ASSUMPTIONS, ...a };
  const ta = p.ta ?? as.ambient;
  const errors = [];
  for (const k of ['vinMin', 'vinMax', 'vout', 'iout', 'fsw', 'L']) {
    if (!(Number.isFinite(p[k]) && p[k] > 0)) errors.push(`Missing or invalid design parameter: ${k}`);
  }
  if (!errors.length && p.vout >= p.vinMin) errors.push('Vout must be below Vin(min) for a buck converter.');
  if (errors.length) return { ok: false, errors };

  const corners = [p.vinMin, p.vinMax].map((vin) => buckPoint({ vin, vout: p.vout, iout: p.iout, fsw: p.fsw, L: p.L }));
  const [lo, hi] = corners;
  const vSwPk = p.vinMax * as.vdsSpikeFactor;
  const synchronous = p.synchronous ?? Boolean(parts.ls);
  const stresses = {};
  const losses = { byCorner: [] };

  // Input capacitor RMS: maximum of D(1-D) over the D range.
  const dRange = [p.vout / p.vinMax, p.vout / p.vinMin];
  const dWorst = dRange[0] <= 0.5 && dRange[1] >= 0.5 ? 0.5 : Math.abs(dRange[0] - 0.5) < Math.abs(dRange[1] - 0.5) ? dRange[0] : dRange[1];
  const iCinRmsTotal = p.iout * Math.sqrt(dWorst * (1 - dWorst));

  for (const c of corners) {
    const corner = { vin: c.vin, items: {} };
    const hs = parts.hs;
    if (hs?.rdsOn != null) {
      corner.items.Q_HS = fetLosses({
        irms: c.iHsRms,
        vSw: c.vin,
        iSw: p.iout,
        fsw: p.fsw,
        rdsOn: hs.rdsOn,
        tr: hs.tr,
        tf: hs.tf,
        qg: hs.qg,
        rthJA: hs.rthJA,
        ta,
      });
    }
    if (synchronous && parts.ls?.rdsOn != null) {
      const pDead = as.bodyDiodeVf * p.iout * 2 * as.deadTime * p.fsw;
      corner.items.Q_LS = fetLosses({
        irms: c.iLsRms,
        fsw: p.fsw,
        rdsOn: parts.ls.rdsOn,
        qg: parts.ls.qg,
        rthJA: parts.ls.rthJA,
        ta,
        pExtra: pDead,
      });
    }
    if (!synchronous && parts.diode) {
      const vf = parts.diode.vf ?? 0.5;
      const pD = vf * c.iDiodeAvg;
      corner.items.D_FW = {
        pTotal: pD,
        tj: parts.diode.rthJA != null ? ta + pD * parts.diode.rthJA : null,
      };
    }
    if (parts.inductor?.dcr != null) {
      corner.items.L_OUT = { pTotal: c.iLrms * c.iLrms * parts.inductor.dcr };
    }
    // Gate-drive loss Qg·Vdrv·fsw for every switch with a known Qg: load-independent,
    // so it dominates the model at light load. Burned in the driver/gate resistors, not the FET.
    const qgTotal = (parts.hs?.qg ?? 0) + (synchronous ? parts.ls?.qg ?? 0 : 0);
    if (qgTotal > 0) corner.items.GATE_DRIVE = { pTotal: qgTotal * as.gateDriveV * p.fsw };
    // RC snubber across the switch node: the cap charges and discharges to Vin every cycle,
    // so the resistor burns C·Vin²·fsw regardless of load.
    if (parts.snubC?.capacitance > 0) corner.items.SNUBBER = { pTotal: parts.snubC.capacitance * c.vin * c.vin * p.fsw };
    corner.pLoss = sum(Object.values(corner.items).map((x) => x.pTotal));
    corner.pOut = p.vout * p.iout;
    corner.efficiency = corner.pOut / (corner.pOut + corner.pLoss);
    losses.byCorner.push(corner);
  }

  const worst = (role, key) => {
    const vals = losses.byCorner.map((c) => c.items[role]?.[key]).filter((v) => v != null);
    return vals.length ? Math.max(...vals) : null;
  };
  const anyRunaway = (role) => losses.byCorner.some((c) => c.items[role]?.runaway);

  if (parts.hs) {
    stresses.Q_HS = {
      v: vSwPk,
      irms: Math.max(lo.iHsRms, hi.iHsRms),
      ipk: hi.iPk,
      p: worst('Q_HS', 'pTotal'),
      tj: worst('Q_HS', 'tj'),
      runaway: anyRunaway('Q_HS'),
    };
  }
  if (synchronous && parts.ls) {
    stresses.Q_LS = {
      v: vSwPk,
      irms: Math.max(lo.iLsRms, hi.iLsRms),
      ipk: hi.iPk,
      p: worst('Q_LS', 'pTotal'),
      tj: worst('Q_LS', 'tj'),
      runaway: anyRunaway('Q_LS'),
    };
  }
  if (!synchronous && parts.diode) {
    stresses.D_FW = {
      v: vSwPk,
      iavg: Math.max(lo.iDiodeAvg, hi.iDiodeAvg),
      ipk: hi.iPk,
      p: worst('D_FW', 'pTotal'),
      tj: worst('D_FW', 'tj'),
    };
  }
  if (parts.inductor) {
    stresses.L_OUT = { ipk: hi.iPk, irms: Math.max(lo.iLrms, hi.iLrms), p: worst('L_OUT', 'pTotal') };
  }
  if (parts.snubC?.capacitance > 0) {
    stresses.C_SNUB = { v: vSwPk };
    if (parts.snubR) stresses.R_SNUB = { p: worst('SNUBBER', 'pTotal') };
  }

  // Capacitor banks: split RMS current between parallel parts by admittance at fsw.
  const bank = (list) => (list ?? []).filter(Boolean);
  const cin = bank(parts.cin);
  const cout = bank(parts.cout);
  const iCoutRmsTotal = hi.dI / (2 * Math.sqrt(3));
  if (cin.length) stresses.C_IN = { v: p.vinMax, irmsTotal: iCinRmsTotal, byRef: splitRipple(cin, iCinRmsTotal, p.fsw) };
  if (cout.length) stresses.C_OUT = { v: p.vout, irmsTotal: iCoutRmsTotal, byRef: splitRipple(cout, iCoutRmsTotal, p.fsw) };

  // Output ripple estimate: ESR term + capacitive term at Vin(max).
  let rippleV = null;
  const cTot = sum(cout.map((c) => (c.capacitance ?? 0) * (c.quantity || 1)));
  if (cTot > 0) {
    const esrG = sum(cout.filter((c) => c.esr > 0).map((c) => (c.quantity || 1) / c.esr));
    const esrEff = esrG > 0 ? 1 / esrG : 0;
    rippleV = hi.dI * esrEff + hi.dI / (8 * p.fsw * cTot);
  }

  return {
    ok: true,
    errors: [],
    topology: 'buck',
    synchronous,
    ta,
    corners,
    losses,
    stresses,
    rippleV,
    coutTotal: cTot,
    efficiencyMin: Math.min(...losses.byCorner.map((c) => c.efficiency)),
    assumptions: as,
  };
}

/**
 * Operating point of an ideal CCM boost at a given Vin.
 * Inductor current = input current Iin = Iout / (1 − D); the main (low-side) switch conducts
 * during D, the rectifier (diode or high-side sync FET) during 1 − D.
 */
export function boostPoint({ vin, vout, iout, fsw, L }) {
  const D = 1 - vin / vout;
  const iin = iout / (1 - D);
  const dI = (vin * D) / (L * fsw);
  const iPk = iin + dI / 2;
  const iValley = iin - dI / 2;
  const sq = iin * iin + (dI * dI) / 12; // mean square of the inductor current
  return {
    vin,
    D,
    iin,
    dI,
    iPk,
    iValley,
    iLrms: Math.sqrt(sq),
    ccm: iValley >= 0,
    iSwRms: Math.sqrt(D * sq), // main switch (Q_LS)
    iRectRms: Math.sqrt((1 - D) * sq), // synchronous rectifier (Q_HS)
    iDiodeAvg: iout, // the boost diode carries the whole load current on average
    // Output cap: −Iout during D, (iL − Iout) during 1 − D  ->  RMS² = (1 − D)·<iL²> − Iout²
    iCoutRms: Math.sqrt(Math.max(0, (1 - D) * sq - iout * iout)),
    iCinRms: dI / (2 * Math.sqrt(3)), // continuous input current: only the inductor ripple
  };
}

/**
 * Boost converter stress analysis across Vin corners. Same result shape as analyzeBuck, so
 * derating checks, reports and revision diffs work unchanged. Role mapping (physical position):
 *   Q_LS main switch · Q_HS synchronous rectifier · D_FW boost diode · L_OUT power inductor
 * @param {object} parts  { sw, rect, diode, inductor, cin: [], cout: [], snubC, snubR }
 */
export function analyzeBoost(p, parts = {}, a = {}) {
  const as = { ...DEFAULT_ASSUMPTIONS, ...a };
  const ta = p.ta ?? as.ambient;
  const errors = [];
  for (const k of ['vinMin', 'vinMax', 'vout', 'iout', 'fsw', 'L']) {
    if (!(Number.isFinite(p[k]) && p[k] > 0)) errors.push(`Missing or invalid design parameter: ${k}`);
  }
  if (!errors.length && p.vout <= p.vinMax) errors.push('Vout must be above Vin(max) for a boost converter.');
  if (errors.length) return { ok: false, errors };

  const corners = [p.vinMin, p.vinMax].map((vin) => boostPoint({ vin, vout: p.vout, iout: p.iout, fsw: p.fsw, L: p.L }));
  // Switch node swings between 0 and Vout; overshoot on top of Vout stresses switch, rectifier and diode.
  const vSwPk = p.vout * as.vdsSpikeFactor;
  const synchronous = p.synchronous ?? Boolean(parts.rect);
  const losses = { byCorner: [] };

  for (const c of corners) {
    const corner = { vin: c.vin, items: {} };
    if (parts.sw?.rdsOn != null) {
      corner.items.Q_LS = fetLosses({
        irms: c.iSwRms,
        vSw: p.vout,
        iSw: c.iin,
        fsw: p.fsw,
        rdsOn: parts.sw.rdsOn,
        tr: parts.sw.tr,
        tf: parts.sw.tf,
        qg: parts.sw.qg,
        rthJA: parts.sw.rthJA,
        ta,
      });
    }
    if (synchronous && parts.rect?.rdsOn != null) {
      corner.items.Q_HS = fetLosses({
        irms: c.iRectRms,
        fsw: p.fsw,
        rdsOn: parts.rect.rdsOn,
        qg: parts.rect.qg,
        rthJA: parts.rect.rthJA,
        ta,
        pExtra: as.bodyDiodeVf * c.iin * 2 * as.deadTime * p.fsw,
      });
    }
    if (!synchronous && parts.diode) {
      const pD = (parts.diode.vf ?? 0.5) * c.iDiodeAvg;
      corner.items.D_FW = { pTotal: pD, tj: parts.diode.rthJA != null ? ta + pD * parts.diode.rthJA : null };
    }
    if (parts.inductor?.dcr != null) corner.items.L_OUT = { pTotal: c.iLrms * c.iLrms * parts.inductor.dcr };
    const qgTotal = (parts.sw?.qg ?? 0) + (synchronous ? parts.rect?.qg ?? 0 : 0);
    if (qgTotal > 0) corner.items.GATE_DRIVE = { pTotal: qgTotal * as.gateDriveV * p.fsw };
    if (parts.snubC?.capacitance > 0) corner.items.SNUBBER = { pTotal: parts.snubC.capacitance * p.vout * p.vout * p.fsw };
    corner.pLoss = sum(Object.values(corner.items).map((x) => x.pTotal));
    corner.pOut = p.vout * p.iout;
    corner.efficiency = corner.pOut / (corner.pOut + corner.pLoss);
    losses.byCorner.push(corner);
  }

  const worst = (role, key) => {
    const vals = losses.byCorner.map((c) => c.items[role]?.[key]).filter((v) => v != null);
    return vals.length ? Math.max(...vals) : null;
  };
  const maxOf = (key) => Math.max(...corners.map((c) => c[key]));
  const anyRunaway = (role) => losses.byCorner.some((c) => c.items[role]?.runaway);

  const stresses = {};
  if (parts.sw) {
    stresses.Q_LS = { v: vSwPk, irms: maxOf('iSwRms'), ipk: maxOf('iPk'), p: worst('Q_LS', 'pTotal'), tj: worst('Q_LS', 'tj'), runaway: anyRunaway('Q_LS') };
  }
  if (synchronous && parts.rect) {
    stresses.Q_HS = { v: vSwPk, irms: maxOf('iRectRms'), ipk: maxOf('iPk'), p: worst('Q_HS', 'pTotal'), tj: worst('Q_HS', 'tj'), runaway: anyRunaway('Q_HS') };
  }
  if (!synchronous && parts.diode) {
    stresses.D_FW = { v: vSwPk, iavg: p.iout, ipk: maxOf('iPk'), p: worst('D_FW', 'pTotal'), tj: worst('D_FW', 'tj') };
  }
  if (parts.inductor) stresses.L_OUT = { ipk: maxOf('iPk'), irms: maxOf('iLrms'), p: worst('L_OUT', 'pTotal') };
  if (parts.snubC?.capacitance > 0) {
    stresses.C_SNUB = { v: vSwPk };
    if (parts.snubR) stresses.R_SNUB = { p: worst('SNUBBER', 'pTotal') };
  }

  const bank = (list) => (list ?? []).filter(Boolean);
  const cin = bank(parts.cin);
  const cout = bank(parts.cout);
  const iCinRmsTotal = maxOf('iCinRms');
  const iCoutRmsTotal = maxOf('iCoutRms'); // highest at Vin(min), where D is largest
  if (cin.length) stresses.C_IN = { v: p.vinMax, irmsTotal: iCinRmsTotal, byRef: splitRipple(cin, iCinRmsTotal, p.fsw) };
  if (cout.length) stresses.C_OUT = { v: p.vout, irmsTotal: iCoutRmsTotal, byRef: splitRipple(cout, iCoutRmsTotal, p.fsw) };

  // Output ripple at Vin(min): the output cap alone supplies Iout during D (capacitive term),
  // and the rectifier current step of up to IL(pk) flows through the ESR.
  let rippleV = null;
  const cTot = sum(cout.map((c) => (c.capacitance ?? 0) * (c.quantity || 1)));
  if (cTot > 0) {
    const lo = corners[0];
    const esrG = sum(cout.filter((c) => c.esr > 0).map((c) => (c.quantity || 1) / c.esr));
    const esrEff = esrG > 0 ? 1 / esrG : 0;
    rippleV = (p.iout * lo.D) / (cTot * p.fsw) + lo.iPk * esrEff;
  }

  return {
    ok: true,
    errors: [],
    topology: 'boost',
    synchronous,
    ta,
    corners,
    losses,
    stresses,
    rippleV,
    coutTotal: cTot,
    efficiencyMin: Math.min(...losses.byCorner.map((c) => c.efficiency)),
    assumptions: as,
  };
}

/**
 * Pick the topology model and map BOM roles to its parts.
 * @param {'buck'|'boost'} topology
 * @param {Record<string, object[]>} byRole  components grouped by role (applyRoles)
 */
export function analyzeConverter(topology, p, byRole, assumptions = {}) {
  const one = (r) => byRole[r]?.[0];
  const common = { inductor: one('L_OUT'), cin: byRole.C_IN, cout: byRole.C_OUT, snubC: one('C_SNUB'), snubR: one('R_SNUB'), diode: one('D_FW') };
  if (topology === 'boost') return analyzeBoost(p, { ...common, sw: one('Q_LS'), rect: one('Q_HS') }, assumptions);
  return analyzeBuck(p, { ...common, hs: one('Q_HS'), ls: one('Q_LS') }, assumptions);
}

/** Supported topologies; anything else falls back to BOM operating-column checks only. */
export const TOPOLOGIES = ['buck', 'boost'];

/**
 * IPC-2221 trace sizing (conservative generic chart fit): I = k · ΔT^0.44 · A^0.725, A in mil².
 * k = 0.048 external, 0.024 internal. 1 oz/ft² copper = 1.378 mil (35 µm).
 */
export function traceWidth({ current, deltaT = 10, copperOz = 1, layer = 'external' }) {
  const k = layer === 'internal' ? 0.024 : 0.048;
  const area = Math.pow(current / (k * Math.pow(deltaT, 0.44)), 1 / 0.725);
  const widthMil = area / (1.378 * copperOz);
  return { areaMil2: area, widthMil, widthMm: widthMil * 0.0254, method: 'IPC-2221' };
}

/** Inverse: temperature rise of a given trace at a given current (IPC-2221). */
export function traceTempRise({ current, widthMm, copperOz = 1, layer = 'external' }) {
  const k = layer === 'internal' ? 0.024 : 0.048;
  const area = (widthMm / 0.0254) * 1.378 * copperOz;
  return Math.pow(current / (k * Math.pow(area, 0.725)), 1 / 0.44);
}
