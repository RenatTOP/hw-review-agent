// Design-review quality gate for Jira workflows, and the issue property that makes review
// results searchable with JQL.
//
//   - gateDecision(): the rule behind the "HW design review gate" workflow validator. A
//     transition (for example to "Ready for layout" or "Done") is blocked while the latest BOM
//     on the issue has open critical or major findings, unless the team accepted the risk
//     with the label "hw-review-waived".
//   - reviewProperty(): the JSON stored in the issue property "hw-review", indexed by the
//     jira:entityProperty module, so a filter like `hwReviewStatus = FAIL` or
//     `hwOpenFindings > 0 ORDER BY hwOpenFindings DESC` lists boards that still need work.
//
// Pure functions only (no Forge imports), so both are unit-tested directly.
import { stressCell, ratingCell } from './engine/index.js';

/** Issue property key (must match propertyKey of the jira:entityProperty module). */
export const REVIEW_PROPERTY_KEY = 'hw-review';

/** Label that lets a transition through despite open findings (a recorded, visible waiver). */
export const WAIVER_LABEL = 'hw-review-waived';

/** How many blocking findings the validator names in its error message. */
const MAX_NAMED = 3;

/** Critical and major findings: the ones that block a transition. */
export const blockingFindings = (result) => result.findings.filter((f) => f.severity === 'critical' || f.severity === 'major');

/** "L1 isat 6.79 A → 7 A" — short enough for a transition error message. */
function findingLabel(f) {
  const values = f.stress == null && f.rating == null ? '' : ` ${stressCell(f)} → ${ratingCell(f)}`;
  return `${f.ref} ${f.check}${values}`;
}

/**
 * Decide whether the transition may go ahead.
 * @param {{ result?: object|null, bomSource?: string|null, labels?: string[] }} input
 *   result: runReview result for the latest BOM, or null when the issue has no BOM
 * @returns {{ result: boolean, errorMessage?: string, reason: string }}
 */
export function gateDecision({ result = null, bomSource = null, labels = [] }) {
  if (labels.includes(WAIVER_LABEL)) return { result: true, reason: 'waived' };
  // Issues without a BOM are not hardware design work; the gate does not apply to them.
  if (!result) return { result: true, reason: 'no-bom' };
  const blocking = blockingFindings(result);
  if (!blocking.length) return { result: true, reason: 'clean' };
  const named = blocking.slice(0, MAX_NAMED).map(findingLabel).join('; ');
  const more = blocking.length > MAX_NAMED ? ` and ${blocking.length - MAX_NAMED} more` : '';
  const what = `${blocking.length} open critical/major finding${blocking.length === 1 ? '' : 's'}`;
  return {
    result: false,
    reason: 'blocked',
    errorMessage:
      `HW design review: ${what} in ${bomSource ?? 'the BOM'} (${named}${more}). ` +
      `Fix them (see the HW Review panel) or add the label "${WAIVER_LABEL}" to accept the risk.`,
  };
}

/** Error message when the gate itself could not run: fail closed, but say how to get past it. */
export const gateErrorMessage = (error) =>
  `HW design review gate could not check this issue (${String(error?.message ?? error).slice(0, 160)}). ` +
  `Try again, or add the label "${WAIVER_LABEL}" to proceed without the check.`;

/**
 * The "hw-review" issue property for JQL. Times are ISO strings (date type); efficiency is a
 * percentage with one decimal. Optional parts are left out when the issue has no such data.
 */
export function reviewProperty({ result, bomSource, testsStatus = null, revisionVerdict = null, labels = [], now = new Date() }) {
  const c = result.counts;
  const prop = {
    status: result.status,
    critical: c.critical,
    major: c.major,
    minor: c.minor,
    open: c.critical + c.major,
    profile: result.profile?.label ?? null,
    bom: String(bomSource ?? '').replace(/^attachment /, ''),
    waived: labels.includes(WAIVER_LABEL),
    checkedAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
  if (result.analysis?.ok && result.analysis.efficiencyMin != null) prop.efficiencyMin = Math.round(result.analysis.efficiencyMin * 1000) / 10;
  if (testsStatus) prop.benchStatus = testsStatus;
  if (revisionVerdict) prop.revisionVerdict = revisionVerdict;
  return prop;
}

/** True when two property values differ in anything but the check time (avoids needless writes). */
export function propertyChanged(before, after) {
  const strip = (p) => {
    if (!p || typeof p !== 'object') return p ?? null;
    const { checkedAt, ...rest } = p;
    return JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k]]));
  };
  return strip(before) !== strip(after);
}
