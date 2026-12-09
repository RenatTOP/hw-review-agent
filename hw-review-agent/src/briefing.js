// "Full design review": one briefing that answers the question a hardware lead actually asks —
// is this board ready for layout, and if not, what exactly do we change first?
//
// It combines what the separate actions compute (review, library replacements, headroom, loss
// breakdown, BOM revision comparison, bench check) into a prioritised action list, so the agent
// can answer in one step instead of chaining five tool calls.
//
// Pure functions only (no Forge imports), so this module is unit-tested directly.
import { findingKey, headroomSentence, lossHeadline, closesSubtask, stressCell, ratingCell } from './engine/index.js';
import { groupTestFindings } from './panel.js';
import { gateDecision, blockingFindings } from './gate.js';

/** Severity marks used in the Markdown the agent shows. */
const MARK = { critical: '🔴', major: '🟠', minor: '🟡', info: 'ℹ️' };

/** How many "watch" (minor) items and bench problems the briefing lists. */
const MAX_WATCH = 5;
const MAX_BENCH = 3;

/** "6.79 A → 7 A" for a finding with values, else ''. */
const values = (f) => (f.stress == null && f.rating == null ? '' : `${stressCell(f)} → ${ratingCell(f)}`);

/** Load factor in % of the derating limit, e.g. 129 for a part 29 % past it (null when unknown). */
const pctOfLimit = (f) => (f.utilization != null && f.limit ? Math.round((f.utilization / f.limit) * 100) : null);

/**
 * Build the briefing.
 * @param {object} p
 * @param {object} p.result           runReview result for the BOM under review
 * @param {string} p.bomSource        e.g. "attachment power-board-revB-bom.csv"
 * @param {object[]} [p.suggestions]  suggestReplacements(...).suggestions (library present)
 * @param {object|null} [p.headroom]  analyzeHeadroom result
 * @param {object|null} [p.losses]    lossBreakdown result
 * @param {object|null} [p.revision]  { cmp, oldLabel, newLabel } from compareRevisions
 * @param {object|null} [p.tests]     { result, source } from runTestCheck
 * @param {Record<string,{key:string,status:string}>} [p.subtasks] existing sub-tasks by finding key
 * @param {string[]} [p.labels]       issue labels (for the workflow gate waiver)
 */
export function designBriefing({ result, bomSource, suggestions = [], headroom = null, losses = null, revision = null, tests = null, subtasks = {}, labels = [] }) {
  const best = new Map(suggestions.filter((s) => s.candidates.length).map((s) => [s.ref, s.candidates[0]]));

  // 1. What blocks layout: critical and major findings, worst first, each with its fix.
  const actions = blockingFindings(result).map((f, i) => {
    const ref = String(f.ref).split(',')[0].trim();
    const c = best.get(ref) ?? best.get(f.ref);
    const st = subtasks[findingKey(f)];
    return {
      priority: i + 1,
      severity: f.severity,
      ref: f.ref,
      part: f.partNumber ?? null,
      check: f.check,
      values: values(f),
      percentOfLimit: pctOfLimit(f),
      problem: f.message,
      fix: c ? `Replace with ${c.partNumber} (${c.ratings}); the review then reports ${c.worst} for ${f.ref}.` : f.recommendation ?? null,
      replacement: c ? { partNumber: c.partNumber, ratings: c.ratings, resultWithThisPart: c.worst } : null,
      subtask: st ? `${st.key} (${st.status})` : null,
    };
  });

  // 2. What to keep an eye on: close-to-limit (minor) findings.
  const watch = result.findings
    .filter((f) => f.severity === 'minor')
    .slice(0, MAX_WATCH)
    .map((f) => ({ ref: f.ref, check: f.check, values: values(f), percentOfLimit: pctOfLimit(f) }));

  // 3. Workflow gate: what the "HW design review gate" validator would say right now.
  const gate = gateDecision({ result, bomSource, labels });

  // 4. Headroom, efficiency, revision and bench, one line (or a few facts) each.
  const headroomInfo = headroom?.variables?.length
    ? {
        tightest: headroom.mostSensitive ? headroomSentence(headroom.mostSensitive) : null,
        conditions: headroom.variables.map((v) => headroomSentence(v)),
        overLimitAtSpec: headroom.overAtSpec,
      }
    : null;
  const a = result.analysis;
  const efficiency = a?.ok
    ? {
        min: Math.round(a.efficiencyMin * 1000) / 10,
        spec: result.params.efficiencyMin != null ? Math.round(result.params.efficiencyMin * 1000) / 10 : null,
        biggestLoss: losses?.ok ? lossHeadline(losses) : null,
      }
    : null;
  const revisionInfo = revision
    ? {
        from: revision.oldLabel,
        to: revision.newLabel,
        verdict: revision.cmp.verdict,
        tally: revision.cmp.tally,
        newOrWorse: revision.cmp.findings.filter((f) => f.change === 'new' || f.change === 'regressed').map((f) => `${f.ref} ${f.check}`),
        closableSubtasks: revision.cmp.findings
          .filter((f) => closesSubtask(f) && subtasks[f.key])
          .map((f) => ({ key: subtasks[f.key].key, status: subtasks[f.key].status, finding: `${f.ref} ${f.check}` })),
      }
    : null;
  // Bench data measured on another board revision than the BOM under review is still useful
  // (thermal and efficiency trends), but the reader must know it is not this revision.
  const benchRev = tests ? revisionLabel(tests.source) : null;
  const bomRev = revisionLabel(bomSource);
  const benchInfo = tests
    ? {
        source: tests.source,
        status: tests.result.status,
        counts: tests.result.counts,
        measuredOn: benchRev,
        otherRevision: Boolean(benchRev && bomRev && benchRev !== bomRev),
        // One short line per failing check: the message plus how many operating points fail.
        worst: groupTestFindings(tests.result.findings)
          .filter((f) => f.severity === 'critical' || f.severity === 'major')
          .slice(0, MAX_BENCH)
          .map((f) => {
            const share = /(\d+ of \d+ points)/.exec(f.ref ?? '')?.[1];
            return `${f.message.replace(/\.$/, '')}${share ? ` (${share})` : ''}`;
          }),
      }
    : null;

  const ready = actions.length === 0;
  const verdict = !ready ? 'NOT READY' : watch.length ? 'READY WITH NOTES' : 'READY';
  const briefing = {
    verdict,
    readyForLayout: ready,
    status: result.status,
    counts: result.counts,
    profile: result.profile.label,
    bomSource,
    actions,
    watch,
    workflowGate: { wouldBlock: !gate.result, reason: gate.reason, message: gate.errorMessage ?? null },
    headroom: headroomInfo,
    efficiency,
    revision: revisionInfo,
    bench: benchInfo,
    subtasksToCreate: actions.filter((x) => !x.subtask).length,
  };
  briefing.markdown = briefingToMarkdown(briefing);
  return briefing;
}

/** The briefing as Markdown, in the order a design-review meeting would go through it. */
export function briefingToMarkdown(b) {
  const L = [];
  const bom = String(b.bomSource).replace(/^attachment /, '');
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const open = [b.counts.critical ? `${b.counts.critical} critical` : '', b.counts.major ? `${b.counts.major} major` : ''].filter(Boolean).join(' and ');
  const head =
    b.verdict === 'NOT READY'
      ? `${open} finding${b.actions.length === 1 ? '' : 's'} still open`
      : b.verdict === 'READY WITH NOTES'
        ? `no critical or major findings, ${b.watch.length} close to their limits`
        : 'every check passes';
  L.push(`**Full design review: ${b.verdict} for layout** — ${head} (derating: ${b.profile}; ${bom}).`);
  if (b.workflowGate.wouldBlock) L.push('The "HW design review gate" on the workflow would block this issue until these are fixed or waived.');
  if (b.actions.length) {
    L.push('', '**Fix before layout**');
    for (const x of b.actions) {
      const pct = x.percentOfLimit != null ? ` (${x.percentOfLimit} % of the derating limit)` : '';
      const st = x.subtask ? ` Sub-task ${x.subtask}.` : '';
      L.push(`${x.priority}. ${MARK[x.severity] ?? ''} **${x.ref} ${x.check}** ${x.values}${pct}. ${x.fix ?? ''}${st}`.replace(/\s+\./g, '.'));
    }
  }
  if (b.watch.length) {
    const item = (w) => `${w.ref} ${w.check} ${w.values}${w.percentOfLimit != null ? ` (${w.percentOfLimit} % of limit)` : ''}`.trim();
    L.push('', `**Watch** (close to their limits): ${b.watch.map(item).join('; ')}.`);
  }
  if (b.headroom) {
    L.push('', `**Headroom**: ${b.headroom.tightest ?? b.headroom.conditions[0]}`);
    const others = b.headroom.conditions.filter((c) => c !== b.headroom.tightest);
    if (others.length) L.push(...others.map((c) => `- ${c}`));
  }
  if (b.efficiency) {
    const spec = b.efficiency.spec != null ? ` against the ${b.efficiency.spec} % spec` : '';
    L.push('', `**Efficiency**: model minimum ${b.efficiency.min.toFixed(1)} %${spec}.${b.efficiency.biggestLoss ? ` ${b.efficiency.biggestLoss}` : ''}`);
  }
  if (b.revision) {
    const t = b.revision.tally;
    const closable = b.revision.closableSubtasks.length ? ` Sub-tasks that can be closed: ${b.revision.closableSubtasks.map((s) => s.key).join(', ')}.` : '';
    const worse = b.revision.newOrWorse.length ? ` New or worse: ${b.revision.newOrWorse.join(', ')}.` : '';
    L.push('', `**Revision** ${b.revision.from} → ${b.revision.to}: ${t.resolved} resolved, ${t.new + t.regressed} new or worse, ${t.open + t.improved} still open.${worse}${closable}`);
  }
  if (b.bench) {
    const c = b.bench.counts;
    const src = String(b.bench.source).replace(/^attachment /, '');
    const rev = b.bench.otherRevision ? ` — measured on rev ${b.bench.measuredOn}, not the reviewed BOM; re-test after the fixes` : '';
    L.push('', `**Bench test** (${src}${rev}): ${b.bench.status.replace(/_/g, ' ')} — ${c.critical} critical, ${c.major} major.`);
    L.push(...b.bench.worst.map((w) => `- ${w}`));
  }
  if (b.actions.length) {
    const n = b.subtasksToCreate;
    L.push('', `**Next step**: publish the report${n ? ` and create ${plural(n, 'sub-task')} for the open findings` : ' (sub-tasks already exist for every open finding)'} in one go.`);
  }
  return L.join('\n');
}

/** Board revision named in a file name ("power-board-revB-bom.csv" -> "B"), or null. */
function revisionLabel(name) {
  return /rev[\s_-]?([A-Z0-9]{1,3})(?![a-z])/i.exec(String(name ?? ''))?.[1]?.toUpperCase() ?? null;
}

