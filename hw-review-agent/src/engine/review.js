// Orchestrates a full design review: BOM + design parameters -> findings, summary, stresses.
import { parseBom, expandDesignators } from './bom.js';
import { parseValue } from './units.js';
import { analyzeConverter } from './physics.js';
import { applyLibrary } from './library.js';
import { applyPolicy, changeText } from './policy.js';
import { PROFILES, SEVERITY_ORDER, checkComponent } from './derating.js';

const PARAM_ALIASES = {
  vinMin: ['vinmin', 'inputvoltagemin', 'vinminimum', 'minimuminputvoltage', 'vinlow'],
  vinMax: ['vinmax', 'inputvoltagemax', 'vinmaximum', 'maximuminputvoltage', 'vinhigh'],
  vin: ['vin', 'inputvoltage', 'vinnom', 'vinnominal'],
  vout: ['vout', 'outputvoltage', 'voutnom', 'voutnominal'],
  iout: ['iout', 'ioutmax', 'outputcurrent', 'outputcurrentmax', 'maxoutputcurrent', 'loadcurrent', 'loadcurrentmax'],
  fsw: ['fsw', 'switchingfrequency', 'frequency', 'fs'],
  L: ['l', 'inductance', 'lout', 'outputinductance'],
  ta: ['ta', 'ambient', 'ambienttemperature', 'tamb', 'tambient', 'ambientmax', 'tamax', 'ambienttemperaturemax', 'operatingtemperaturemax'],
  efficiencyMin: ['efficiencymin', 'minefficiency', 'efficiency', 'eta', 'etamin'],
  rippleMax: ['ripplemax', 'outputripple', 'outputripplemax', 'vripple', 'ripple', 'outputvoltagerip', 'outputvoltageripplemax', 'outputrippleandnoisemax'],
  topology: ['topology', 'converter'],
  synchronous: ['synchronous', 'sync'],
  profile: ['profile', 'deratingprofile', 'derating', 'reliabilityclass'],
  // Test-data requirements
  efficiencyMinLoad: ['efficiencyminload', 'efficiencyload', 'efficiencyfromload', 'etaminload'],
  voutTolerance: ['vouttolerance', 'vouttol', 'regulation', 'outputtolerance', 'voutaccuracy'],
  tempMax: ['componenttempmax', 'tempmax', 'maxcomponenttemperature', 'tcasemax', 'hotspotmax', 'componenttemperaturemax'],
};
const TEXT_PARAMS = new Set(['topology', 'profile', 'synchronous']);
const norm = (s) => String(s).toLowerCase().replace(/[\s_\-.()/\[\]:]+/g, '');

/** Role assignments written as parameters, e.g. "High-side FET: Q1", "Input caps: C1-C4". */
const ROLE_PARAM_ALIASES = {
  // Roles are physical positions. In a boost the low-side FET is the main switch and the
  // high-side FET (or the diode) is the rectifier.
  Q_HS: ['qhs', 'highsidefet', 'highsidemosfet', 'hsfet', 'highside', 'topfet', 'controlfet', 'highsideswitch', 'syncrectifier', 'synchronousrectifier', 'rectifierfet'],
  Q_LS: ['qls', 'lowsidefet', 'lowsidemosfet', 'lsfet', 'lowside', 'syncfet', 'bottomfet', 'srfet', 'lowsideswitch', 'mainswitch', 'boostfet', 'boostswitch', 'mainfet'],
  D_FW: ['dfw', 'freewheeldiode', 'freewheelingdiode', 'catchdiode', 'rectifierdiode', 'boostdiode', 'outputdiode'],
  L_OUT: ['lout', 'powerinductor', 'outputinductor', 'buckinductor', 'mainindutor', 'maininductor', 'boostinductor', 'inputinductor'],
  C_IN: ['cin', 'inputcaps', 'inputcapacitors', 'inputcapacitor', 'cinbank'],
  C_OUT: ['cout', 'outputcaps', 'outputcapacitors', 'outputcapacitor', 'coutbank'],
  R_SNUB: ['rsnub', 'snubberr', 'snubberresistor'],
  C_SNUB: ['csnub', 'snubberc', 'snubbercapacitor'],
};
const looksLikeDesignators = (v) => /^\s*[A-Za-z]{1,4}\d+/.test(String(v));
const keyOf = (rawKey) => norm(String(rawKey).replace(/\(([^)]*)\)|\[([^\]]*)\]/g, ''));

/** True when a free-text key (e.g. "Vin (V)") names a known design parameter or a role assignment. */
export function isKnownParam(rawKey) {
  const key = keyOf(rawKey);
  return Object.values(PARAM_ALIASES).some((al) => al.includes(key)) || Object.values(ROLE_PARAM_ALIASES).some((al) => al.includes(key));
}

/**
 * Extract "Name: value" / "Name = value" / "Name | value" pairs from free text
 * (e.g. a Jira issue description), keeping only known design parameters.
 * @returns {Array<[string,string]>}
 */
export function extractParamsFromText(text) {
  const rows = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*\|/, ''); // table rows: "| Iout | 6 A |"
    const m = line.match(/^\s*[-*•]?\s*([A-Za-zА-Яа-яІіЇїЄєηΔ][^:=|]{0,40}?)\s*[:=|]\s*(.+?)\s*\|?\s*$/);
    if (m && isKnownParam(m[1])) rows.push([m[1].trim(), m[2].trim()]);
  }
  return rows;
}

/**
 * Normalize design parameters from an object or [name, value] rows (e.g. a Confluence table).
 * Values may carry units ("12 V", "500 kHz", "92 %").
 */
export function parseParams(input) {
  const entries = Array.isArray(input) ? input : Object.entries(input ?? {});
  const out = {};
  const unknown = [];
  for (const [rawKey, rawVal] of entries) {
    const key = keyOf(rawKey);
    // "L_OUT: L1" assigns a role; "Lout: 6.8 uH" is the inductance — decided by the value's shape.
    const role = Object.entries(ROLE_PARAM_ALIASES).find(([, al]) => al.includes(key))?.[0];
    if (role && looksLikeDesignators(rawVal)) {
      (out.roles ??= {})[role] = expandDesignators(rawVal).map((d) => d.toUpperCase());
      continue;
    }
    const field = Object.entries(PARAM_ALIASES).find(([, al]) => al.includes(key))?.[0];
    if (!field) {
      unknown.push(String(rawKey));
      continue;
    }
    if (TEXT_PARAMS.has(field)) {
      const t = String(rawVal).trim().toLowerCase();
      out[field] = field === 'synchronous' ? /^(y|yes|true|1|так|sync)/.test(t) : t;
      continue;
    }
    let s = String(rawVal).trim();
    let percent = false;
    if (s.endsWith('%')) {
      percent = true;
      s = s.slice(0, -1);
    }
    // Ranges like "9-36 V" for vin
    const range = s.match(/^([\d.,]+)\s*(?:-|–|\.\.|to)\s*([\d.,]+)\s*([a-zA-Zµ]*)$/);
    if (range && (field === 'vin' || field === 'vinMin' || field === 'vinMax')) {
      out.vinMin = parseValue(range[1] + range[3]);
      out.vinMax = parseValue(range[2] + range[3]);
      continue;
    }
    let v = parseValue(s.replace(/^±/, ''));
    if (v == null) continue;
    const fractional = field === 'efficiencyMin' || field === 'efficiencyMinLoad' || field === 'voutTolerance';
    if (percent || (fractional && v > 1)) v = v / 100;
    out[field] = v;
  }
  if (out.vin != null) {
    out.vinMin ??= out.vin;
    out.vinMax ??= out.vin;
  }
  return { params: out, unknown };
}

const ROLE_ALIASES = {
  Q_HS: ['Q_HS', 'HS', 'HIGH_SIDE', 'HIGHSIDE', 'Q_HIGH', 'SW_HS'],
  Q_LS: ['Q_LS', 'LS', 'LOW_SIDE', 'LOWSIDE', 'Q_LOW', 'SW_LS', 'SR'],
  D_FW: ['D_FW', 'FREEWHEEL', 'CATCH', 'D_CATCH', 'FW'],
  L_OUT: ['L_OUT', 'LOUT', 'L', 'POWER_INDUCTOR', 'L_BUCK'],
  C_IN: ['C_IN', 'CIN', 'INPUT_CAP', 'C_BULK_IN'],
  C_OUT: ['C_OUT', 'COUT', 'OUTPUT_CAP'],
  R_SNUB: ['R_SNUB', 'RSNUB', 'SNUBBER_R', 'R_SNUBBER'],
  C_SNUB: ['C_SNUB', 'CSNUB', 'SNUBBER_C', 'C_SNUBBER'],
};
export function canonicalRole(role) {
  if (!role) return null;
  const r = String(role).toUpperCase();
  return Object.entries(ROLE_ALIASES).find(([, al]) => al.includes(r))?.[0] ?? r;
}

/**
 * Give components their circuit roles. Explicit assignments from the parameters
 * ("High-side FET: Q1") win over the BOM's Role column.
 * @returns {{ byRole: Record<string, object[]>, unmatched: string[] }}
 */
export function applyRoles(components, roles = {}) {
  const byRole = {};
  const assigned = new Set();
  for (const c of components) {
    c.role = canonicalRole(c.role);
    for (const [role, refs] of Object.entries(roles ?? {})) {
      const hits = c.designators.filter((d) => refs.includes(d.toUpperCase()));
      if (hits.length) {
        c.role = role;
        hits.forEach((d) => assigned.add(d.toUpperCase()));
      }
    }
    if (c.role) (byRole[c.role] ??= []).push(c);
  }
  const unmatched = Object.values(roles ?? {}).flat().filter((r) => !assigned.has(r));
  return { byRole, unmatched };
}

const countBy = (findings) => {
  const counts = { critical: 0, major: 0, minor: 0, info: 0, pass: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1;
  return counts;
};

/**
 * Topology from the parameters ("Topology: Boost converter" -> boost); without one, a design
 * with Vout above Vin(max) is a boost and a design with power-stage roles is a buck.
 * @returns {string|null}
 */
export function resolveTopology(p, byRole = {}) {
  if (p.topology) {
    const t = String(p.topology).toLowerCase();
    if (/boost|step[\s-]?up/.test(t)) return 'boost';
    if (/buck|step[\s-]?down/.test(t)) return 'buck';
    return t;
  }
  if (p.vout > 0 && p.vinMax > 0 && p.vout > p.vinMax) return 'boost';
  return byRole.Q_HS || byRole.Q_LS || byRole.L_OUT ? 'buck' : null;
}

/**
 * Run a review.
 * @param {{ bomCsv: string, params?: object|Array, profile?: string, assumptions?: object,
 *   library?: {parts: object[], source?: string}, components?: object[] }} input
 *   library: approved parts whose ratings replace missing or inferred BOM ratings (by MPN).
 *   components: an already parsed (and possibly edited) BOM; used instead of parsing bomCsv.
 */
export function runReview({ bomCsv, params = {}, parsedParams, profile, assumptions = {}, library, policy, components }) {
  let bom;
  if (components) {
    bom = { components, warnings: [], inferredCount: components.filter((c) => c.inferred && Object.keys(c.inferred).length).length };
  } else {
    bom = parseBom(bomCsv);
    if (library?.parts?.length) {
      const matched = applyLibrary(bom.components, library, library.source ?? 'parts library');
      bom.libraryMatched = matched;
      bom.inferredCount = bom.components.filter((c) => c.inferred && Object.keys(c.inferred).length).length;
    }
  }
  // parsedParams: an already normalised parameter object (e.g. a sweep point); skips parsing.
  const { params: p, unknown } = parsedParams ? { params: { ...parsedParams }, unknown: [] } : parseParams(params);
  const profileName = (profile || p.profile || 'industrial').toLowerCase().replace(/\s+/g, '-');
  // The company derating policy (if any) is layered over the built-in profile.
  const { rules: prof, changes: policyChanges } = applyPolicy(PROFILES[profileName] ? profileName : 'industrial', policy);
  const warnings = [...bom.warnings];
  if (unknown.length) warnings.push(`Ignored unknown design parameters: ${unknown.join(', ')}`);
  if (!PROFILES[profileName]) warnings.push(`Unknown derating profile "${profileName}", using Industrial.`);
  if (policyChanges.length && !parsedParams) {
    warnings.push(`Derating limits from ${policy.source ?? 'the company derating policy'}: ${policyChanges.map(changeText).join('; ')}.`);
  }

  const { byRole, unmatched } = applyRoles(bom.components, p.roles);
  if (unmatched.length) warnings.push(`Role assignment refers to designators not in the BOM: ${unmatched.join(', ')}.`);
  if (bom.libraryMatched?.length) {
    warnings.push(`Ratings for ${bom.libraryMatched.join(', ')} were taken from ${library.source ?? 'the approved parts library'}.`);
  }
  if (bom.inferredCount) {
    warnings.push(`Ratings for ${bom.inferredCount} BOM line(s) were inferred from descriptions or package sizes; findings that rely on them are marked "rating inferred".`);
  }
  const one = (r) => byRole[r]?.[0];
  if (p.L == null && one('L_OUT')?.inductance) p.L = one('L_OUT').inductance;

  let analysis = null;
  const topology = resolveTopology(p, byRole);
  if (topology === 'buck' || topology === 'boost') {
    analysis = analyzeConverter(topology, p, byRole, assumptions);
    if (!analysis.ok) warnings.push(...analysis.errors);
  } else if (topology) {
    warnings.push(`Topology "${topology}" is not supported yet; only BOM operating-column checks were run.`);
  }

  const findings = [];
  for (const c of bom.components) {
    // Stress: explicit BOM operating columns win; else computed from topology.
    let computed = analysis?.ok ? analysis.stresses[c.role] : undefined;
    if (computed?.byRef) computed = { v: computed.v, irmsEach: computed.byRef[c.designator] };
    const explicit = {};
    if (c.vOp != null) explicit.v = c.vOp;
    if (c.iOp != null) {
      explicit.i = c.iOp;
      explicit.irms = c.iOp;
    }
    if (c.pOp != null) explicit.p = c.pOp;
    const stress = computed || Object.keys(explicit).length ? { ...(computed ?? {}), ...explicit } : null;
    findings.push(...checkComponent(c, stress, prof));
  }

  // Requirement checks
  if (analysis?.ok) {
    if (p.efficiencyMin != null) {
      const eff = analysis.efficiencyMin;
      const sev = eff < p.efficiencyMin ? 'major' : eff < p.efficiencyMin + 0.01 ? 'minor' : 'pass';
      findings.push({
        ref: 'SYSTEM',
        check: 'efficiency',
        severity: sev,
        stress: eff,
        rating: p.efficiencyMin,
        message: `Estimated worst-case efficiency ${(eff * 100).toFixed(1)}% vs required ${(p.efficiencyMin * 100).toFixed(1)}% (FET, diode and inductor DCR losses only).`,
        recommendation: sev === 'pass' ? undefined : 'Reduce conduction/switching losses or revisit fsw.',
      });
    }
    if (p.rippleMax != null && analysis.rippleV != null) {
      const sev = analysis.rippleV > p.rippleMax ? 'major' : analysis.rippleV > 0.9 * p.rippleMax ? 'minor' : 'pass';
      findings.push({
        ref: 'SYSTEM',
        check: 'output-ripple',
        severity: sev,
        stress: analysis.rippleV,
        rating: p.rippleMax,
        unit: 'V',
        message: `Estimated output ripple ${(analysis.rippleV * 1e3).toFixed(1)} mV p-p vs max ${(p.rippleMax * 1e3).toFixed(1)} mV (nominal capacitance, no DC-bias derating).`,
        recommendation: sev === 'pass' ? undefined : 'Add output capacitance, lower ESR, or increase L / fsw.',
      });
    }
    const dcm = analysis.corners.find((c) => !c.ccm);
    if (dcm) {
      findings.push({
        ref: 'SYSTEM',
        check: 'ccm',
        severity: 'info',
        message: `Inductor current goes discontinuous at Vin=${dcm.vin} V (ripple ${dcm.dI.toFixed(2)} A > 2× the average inductor current); CCM formulas are approximate there.`,
      });
    }
  }

  findings.sort((a, b) => {
    const ia = a.severity === 'pass' ? 99 : SEVERITY_ORDER.indexOf(a.severity);
    const ib = b.severity === 'pass' ? 99 : SEVERITY_ORDER.indexOf(b.severity);
    return ia - ib;
  });
  const counts = countBy(findings);
  const status = counts.critical ? 'FAIL' : counts.major ? 'FAIL' : counts.minor ? 'PASS_WITH_WARNINGS' : 'PASS';

  return {
    status,
    counts,
    profile: {
      name: PROFILES[profileName] ? profileName : 'industrial',
      label: policyChanges.length ? `${prof.label} + ${policy.source ?? 'company policy'}` : prof.label,
      policyChanges,
    },
    policy: policy ?? null,
    params: p,
    componentCount: bom.components.length,
    components: bom.components,
    findings,
    analysis,
    warnings,
  };
}
