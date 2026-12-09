// Rovo action handlers for the HW Design Review agent.
//
// Every action receives one `payload` object: the action inputs are top-level keys,
// and `payload.context` describes where the user is (e.g. context.jira.issueKey when
// Rovo chat is opened on a Jira issue). Handlers return plain objects that the agent
// reads and summarises for the user; they never throw, so the agent can explain errors.
import {
  runReview,
  parseParams,
  extractParamsFromText,
  toMarkdown,
  toConfluenceStorage,
  toSubtasks,
  traceWidth,
  traceTempRise,
  classifyCsv,
  runTestCheck,
  testToMarkdown,
  testToConfluenceStorage,
  toBugs,
  specToRows,
  pageIdFrom,
  pageIdsInText,
  compareRevisions,
  findingKeyFromSummary,
  revisionToMarkdown,
  revisionToConfluenceStorage,
  libraryFromStorage,
  policyFromStorage,
  suggestReplacements,
  suggestionsToMarkdown,
  suggestionsToConfluenceStorage,
  candidateSummary,
  analyzeHeadroom,
  headroomToMarkdown,
  headroomToConfluenceStorage,
  lossBreakdown,
  lossesToMarkdown,
  lossesToConfluenceStorage,
  closesSubtask,
} from './engine/index.js';
import {
  getIssue,
  loadCsvAttachments,
  addComment,
  getSubtaskTypeId,
  createSubtask,
  getProjectIssueTypes,
  createIssue,
  linkIssues,
  getRemoteLinks,
  MAX_BOM_BYTES,
  addAttachment,
  updateDescription,
  getIssueProperty,
  setIssueProperty,
} from './jira.js';
import { resolveSpace, createPage, getPage, findPageByTitle, liveStatusMacro, listSpaces } from './confluence.js';
import { designBriefing } from './briefing.js';
import { REVIEW_PROPERTY_KEY, gateDecision, gateErrorMessage, propertyChanged, reviewProperty } from './gate.js';
import { SAMPLE_FILES, SAMPLE_PAGES, SAMPLE_PREFIX, descriptionWithSampleParams, samplePageStorage } from './samples.js';
import { doc, paragraph, bulletList, text, status } from './adf.js';
import { makeResolver } from '@forge/resolver';
import { reviewSection, testSection, revisionSection, headroomSection, lossSection, macroSummary, MACRO_SECTIONS } from './panel.js';

/** Cap on findings returned to the agent, to keep responses small and readable. */
const MAX_FINDINGS_IN_RESPONSE = 20;

/** Work out which issue the user means: explicit input first, then the page they are on. */
function resolveIssueKey(payload) {
  const key = payload.issueKey || payload.context?.jira?.issueKey;
  return key ? String(key).trim().toUpperCase() : null;
}

/** Site base URL (https://<site>.atlassian.net) from the action context, when available. */
function siteUrlFrom(payload) {
  const url = payload.context?.jira?.url || payload.context?.confluence?.url;
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
}

/** Parse the optional free-text "designParams" input: JSON object or "Name: value" lines. */
function paramsFromInput(raw) {
  if (!raw) return [];
  const s = String(raw).trim();
  if (s.startsWith('{')) {
    try {
      return Object.entries(JSON.parse(s));
    } catch {
      /* not JSON — fall through to line parsing */
    }
  }
  // Allow "Vin: 18-36 V; Vout: 5 V" on a single line as well.
  return extractParamsFromText(s.replace(/;\s*/g, '\n'));
}

/**
 * Load the issue (if any), its CSV attachments labelled as 'bom' / 'measurements',
 * and the design parameters (issue description first, chat input overrides).
 */
async function loadContext(payload) {
  const issueKey = resolveIssueKey(payload);
  // 'user' for actions, the panel and MCP; 'app' only for the attachment trigger.
  const as = payload.as === 'app' ? 'app' : 'user';
  const issue = issueKey ? await getIssue(issueKey, as) : null;
  // Only download attachments when the user did not paste the data we need.
  const needFiles = issue && (!payload.bomCsv || (payload.wantsMeasurements && !payload.measurementsCsv));
  const csvFiles = needFiles ? await loadCsvAttachments(issue.attachments, classifyCsv, 5, as) : [];

  // Requirements come from three places; later sources override earlier ones:
  // Confluence spec page < issue description < what the user said in chat.
  const warnings = [];
  const spec = await findSpecPage(payload, issue, warnings);
  const library = await findLibrary(payload, warnings);
  const policy = await findPolicy(payload, warnings);
  const sources = [
    { label: spec ? `spec page "${spec.title}"` : null, rows: spec ? specToRows(spec.storage) : [] },
    { label: issue ? `${issue.key} description` : null, rows: issue ? extractParamsFromText(issue.descriptionText) : [] },
    { label: 'chat', rows: paramsFromInput(payload.designParams) },
  ];
  const { params } = parseParams(sources.flatMap((s) => s.rows));
  // Remember where each requirement came from, so the agent can say "92 % from the spec".
  const requirementSources = {};
  for (const s of sources) {
    if (!s.rows.length) continue;
    const { params: part } = parseParams(s.rows);
    for (const k of Object.keys(part)) requirementSources[k] = s.label;
  }
  return {
    issue,
    issueKey: issue?.key ?? issueKey,
    csvFiles,
    params,
    requirementSources,
    spec: spec ? { id: spec.id, title: spec.title, url: spec.url } : null,
    library,
    policy,
    // Spaces of the Confluence pages this review read, most specific first. Report pages are
    // published into the first of these the user can see (see resolveSpace), so they land
    // next to the team's engineering docs. Internal only: never returned to the agent.
    docSpaceIds: [spec?.spaceId, policy?.spaceId, library?.spaceId],
    warnings,
  };
}

/** Default title of the team's approved-parts page, looked up when no libraryPage is given. */
export const LIBRARY_PAGE_TITLE = 'Approved parts library';

/**
 * Load the approved-parts library: the libraryPage input (URL or id) if given, otherwise the
 * Confluence page titled "Approved parts library". A missing library is normal (null, no
 * warning); an unreadable one is a warning, never an error.
 * @returns {Promise<{parts:object[], source:string, page:{id:string,title:string,url:string}}|null>}
 */
async function findLibrary(payload, warnings) {
  const as = payload.as === 'app' ? 'app' : 'user';
  try {
    let page = null;
    if (payload.libraryPage) {
      const id = pageIdFrom(payload.libraryPage);
      if (!id) {
        warnings.push(`Could not read a Confluence page id from "${payload.libraryPage}"; use the page URL.`);
        return null;
      }
      page = await getPage(id, siteUrlFrom(payload), as);
    } else {
      page = await findPageByTitle(LIBRARY_PAGE_TITLE, siteUrlFrom(payload), as);
    }
    if (!page) return null;
    const source = `parts library "${page.title}"`;
    const lib = libraryFromStorage(page.storage, source);
    warnings.push(...lib.warnings);
    if (!lib.parts.length) return null;
    return { parts: lib.parts, source, spaceId: page.spaceId ?? null, page: { id: page.id, title: page.title, url: page.url } };
  } catch (e) {
    warnings.push(`Could not read the approved parts library: ${e.message}`);
    return null;
  }
}

/** Default title of the team's derating-policy page, looked up when no policyPage is given. */
export const POLICY_PAGE_TITLE = 'Derating policy';

/**
 * Load the company derating policy: the policyPage input (URL or id) if given, otherwise the
 * Confluence page titled "Derating policy". Its limits are layered over the built-in profile
 * in every review. A missing policy is normal (null); an unreadable one is a warning.
 * @returns {Promise<{rules:object, count:number, source:string, page:{id:string,title:string,url:string}}|null>}
 */
async function findPolicy(payload, warnings) {
  const as = payload.as === 'app' ? 'app' : 'user';
  try {
    let page = null;
    if (payload.policyPage) {
      const id = pageIdFrom(payload.policyPage);
      if (!id) {
        warnings.push(`Could not read a Confluence page id from "${payload.policyPage}"; use the page URL.`);
        return null;
      }
      page = await getPage(id, siteUrlFrom(payload), as);
    } else {
      page = await findPageByTitle(POLICY_PAGE_TITLE, siteUrlFrom(payload), as);
    }
    if (!page) return null;
    const p = policyFromStorage(page.storage, `derating policy "${page.title}"`);
    warnings.push(...p.warnings);
    if (!p.count) return null;
    return { rules: p.rules, count: p.count, source: page.title, spaceId: page.spaceId ?? null, page: { id: page.id, title: page.title, url: page.url } };
  } catch (e) {
    warnings.push(`Could not read the derating policy page: ${e.message}`);
    return null;
  }
}

/**
 * Find the Confluence specification for this request: explicit input, then a page link in
 * the issue description, then Confluence pages linked to the issue (preferring "spec" titles).
 * Failures are reported as warnings: a missing spec must never block a review.
 */
async function findSpecPage(payload, issue, warnings) {
  let id = payload.specPage ? pageIdFrom(payload.specPage) : null;
  if (payload.specPage && !id) warnings.push(`Could not read a Confluence page id from "${payload.specPage}"; use the page URL.`);
  if (!id && issue) id = pageIdsInText(issue.descriptionText)[0] ?? null;
  if (!id && issue) {
    try {
      const links = (await getRemoteLinks(issue.key, payload.as === 'app' ? 'app' : 'user')).filter((l) => l.isConfluence);
      const pick = links.find((l) => /spec|requirement|вимог/i.test(l.title)) ?? links[0];
      id = pick ? pageIdFrom(pick.url) : null;
    } catch (e) {
      warnings.push(`Could not read the issue's linked pages: ${e.message}`);
    }
  }
  if (!id) return null;
  try {
    return await getPage(id, siteUrlFrom(payload), payload.as === 'app' ? 'app' : 'user');
  } catch (e) {
    warnings.push(`Could not read the Confluence spec page ${id}: ${e.message}`);
    return null;
  }
}

/** Pick a CSV of a given kind: pasted text > named attachment > newest attachment of that kind. */
function pickCsv({ pasted, fileName, csvFiles, kind }) {
  if (pasted) return { text: String(pasted), source: 'pasted in chat' };
  const named = fileName ? csvFiles.find((f) => f.attachment.filename.toLowerCase() === String(fileName).toLowerCase()) : null;
  // With several BOM revisions attached, review the latest one (highest "revX" label, else newest).
  const latestBom = kind === 'bom' ? pickRevisionPair(csvFiles)?.after : null;
  const file = named ?? latestBom ?? csvFiles.find((f) => f.kind === kind);
  return file ? { text: file.text, source: `attachment ${file.attachment.filename}` } : null;
}

/** Shared loader for the design-review actions. */
async function loadAndReview(payload) {
  const { issue, issueKey, csvFiles, params, spec, requirementSources, library, policy, docSpaceIds, warnings: ctxWarnings } = await loadContext(payload);
  const bom = pickCsv({ pasted: payload.bomCsv, fileName: payload.bomFileName, csvFiles, kind: 'bom' });
  if (!bom) {
    throw new Error(
      issue
        ? `Issue ${issue.key} has no BOM CSV attachment (a CSV with a Designator column). Attach the BOM export or paste it.`
        : 'No BOM: open a Jira issue with a BOM .csv attachment, give an issue key, or paste the BOM CSV.',
    );
  }
  const result = runReview({ bomCsv: bom.text, params, profile: payload.profile || undefined, library, policy });
  result.warnings.unshift(...ctxWarnings);
  return { issue, issueKey, bomSource: bom.source, bomText: bom.text, params, result, spec, requirementSources, library, policy, docSpaceIds };
}

/** What the agent should know about the company derating policy (if one was found). */
const policyInfo = (policy, result) =>
  policy
    ? { page: policy.page, rules: policy.count, changedLimits: (result?.profile.policyChanges ?? []).length }
    : { page: null, hint: `No "${POLICY_PAGE_TITLE}" page found; the built-in profile limits apply.` };

/** What the agent should know about the library that was (or was not) used. */
const libraryInfo = (library) =>
  library ? { page: library.page, parts: library.parts.length } : { page: null, hint: `No "${LIBRARY_PAGE_TITLE}" page found; ratings come from the BOM or are inferred.` };

/**
 * Space for a new report page: the spaceKey the user named, else the space of the spec /
 * policy / library page the review read, else the first global space (see resolveSpace).
 */
const reportSpace = (payload, docSpaceIds = []) => resolveSpace(payload.spaceKey ? String(payload.spaceKey).trim() : null, docSpaceIds);

/** Shared loader for the bench-test actions. The BOM, when present, enables the loss-model comparison. */
async function loadAndCheckTests(payload) {
  const { issue, issueKey, csvFiles, params, spec, requirementSources, docSpaceIds, warnings: ctxWarnings } = await loadContext({ ...payload, wantsMeasurements: true });
  const meas = pickCsv({ pasted: payload.measurementsCsv, fileName: payload.measurementsFileName, csvFiles, kind: 'measurements' });
  if (!meas) {
    throw new Error(
      issue
        ? `Issue ${issue.key} has no bench-measurement CSV (columns like Vin, Iin, Vout, Iout, Ripple, T_Q1). Attach it or paste it.`
        : 'No measurements: open a Jira issue with a bench-data CSV attachment, give an issue key, or paste the CSV.',
    );
  }
  const bom = pickCsv({ pasted: payload.bomCsv, csvFiles, kind: 'bom' });
  const result = runTestCheck({ measurementsCsv: meas.text, params, bomCsv: bom?.text });
  result.warnings.unshift(...ctxWarnings);
  return { issue, issueKey, source: meas.source, bomSource: bom?.source ?? null, result, spec, requirementSources, docSpaceIds };
}

/** Compact, agent-friendly view of a review result. */
function summarise(result, extra = {}) {
  const actionable = result.findings.filter((f) => f.severity !== 'pass');
  return {
    ...extra,
    status: result.status,
    counts: result.counts,
    profile: result.profile.label,
    designParameters: result.params,
    efficiencyMin: result.analysis?.ok ? Number(result.analysis.efficiencyMin.toFixed(4)) : null,
    outputRippleV: result.analysis?.ok && result.analysis.rippleV != null ? Number(result.analysis.rippleV.toFixed(5)) : null,
    findings: actionable.slice(0, MAX_FINDINGS_IN_RESPONSE).map((f) => ({
      severity: f.severity,
      ref: f.ref,
      part: f.partNumber,
      check: f.check,
      message: f.message,
      recommendation: f.recommendation,
    })),
    omittedFindings: Math.max(0, actionable.length - MAX_FINDINGS_IN_RESPONSE),
    warnings: result.warnings,
    markdown: toMarkdown(result),
  };
}

const errorResult = (error) => ({ error: error instanceof Error ? error.message : String(error) });

// ---------------------------------------------------------------------------
// Jira comment bodies (ADF), shared by the publish actions and the attachment trigger.
// `link` is the Confluence report URL when one was published; `footer` is an extra line.
// ---------------------------------------------------------------------------
const statusColour = (s) => (s === 'FAIL' ? 'red' : s === 'PASS' ? 'green' : 'yellow');
const countsText = (c) => `${c.critical} critical · ${c.major} major · ${c.minor} minor · ${c.pass} passed. `;
const linkOrNull = (link) => (link ? text('Full report', { href: link }) : null);

export function reviewCommentAdf(result, { source, link, footer } = {}) {
  const top = result.findings.filter((f) => f.severity === 'critical' || f.severity === 'major').slice(0, 8);
  return doc(
    paragraph(status(result.status.replace(/_/g, ' '), statusColour(result.status)), ' ', text('HW design review', { strong: true }), ` (derating: ${result.profile.label}; ${source})`),
    paragraph(countsText(result.counts), linkOrNull(link)),
    top.length ? bulletList(top.map((f) => [text(`${f.ref}: `, { strong: true }), f.message])) : null,
    footer ? paragraph(footer) : null,
  );
}

export function testCommentAdf(result, { source, link, footer } = {}) {
  const bugs = toBugs(result);
  return doc(
    paragraph(status(result.status.replace(/_/g, ' '), statusColour(result.status)), ' ', text('Bench test check', { strong: true }), ` (${result.pointCount} operating points, ${source})`),
    paragraph(countsText(result.counts), linkOrNull(link)),
    bugs.length ? bulletList(bugs.map((b) => [text(b.summary, { strong: b.severity === 'critical' })])) : null,
    footer ? paragraph(footer) : null,
  );
}

export function revisionCommentAdf(cmp, { oldLabel, newLabel, subtasks = {}, link, footer } = {}) {
  const colour = cmp.verdict === 'REGRESSIONS' ? 'red' : cmp.verdict === 'ALL_RESOLVED' ? 'green' : 'yellow';
  const label = { REGRESSIONS: 'NEW FINDINGS', IMPROVED_STILL_OPEN: 'IMPROVED', ALL_RESOLVED: 'ALL RESOLVED' }[cmp.verdict];
  const t = cmp.tally;
  const items = cmp.findings
    .filter((f) => f.change !== 'open')
    .slice(0, 10)
    .map((f) => {
      const st = subtasks[f.key];
      const now = f.change === 'resolved' ? '' : ` — ${f.to.severity}${f.to.values ? ` (${f.to.values})` : ''}`;
      const tail = `${now}${st && closesSubtask(f) ? ` — ${st.key} can be closed` : ''}`;
      return [text(`${f.change}: `, { strong: f.change !== 'resolved' }), `${f.ref} ${f.check}${tail}`];
    });
  return doc(
    paragraph(status(label, colour), ' ', text('BOM revision check', { strong: true }), ` ${oldLabel} → ${newLabel}`),
    paragraph(
      `${t.resolved} resolved · ${t.new} new · ${t.regressed} worse · ${t.improved} better · ${t.open} still open. Critical ${cmp.old.counts.critical} → ${cmp.new.counts.critical}, major ${cmp.old.counts.major} → ${cmp.new.counts.major}. `,
      linkOrNull(link),
    ),
    items.length ? bulletList(items) : null,
    footer ? paragraph(footer) : null,
  );
}

// ---------------------------------------------------------------------------
// Action: run-design-review (read-only)
// ---------------------------------------------------------------------------
export async function runDesignReview(payload) {
  try {
    const { issue, issueKey, bomSource, result, spec, requirementSources, library, policy } = await loadAndReview(payload);
    // Reviews of the issue as it stands (attached BOM, no chat overrides) also refresh its
    // JQL-searchable status; "what if" runs with other parameters must not overwrite it.
    const asStored = issue && bomSource.startsWith('attachment ') && !payload.designParams && !payload.profile && !payload.bomFileName;
    if (asStored) await saveReviewProperty(issue.key, reviewProperty({ result, bomSource, labels: issue.labels }), 'user', { keepOther: true });
    return summarise(result, { issueKey, bomSource, specPage: spec, requirementSources, partsLibrary: libraryInfo(library), deratingPolicy: policyInfo(policy, result) });
  } catch (error) {
    console.error('runDesignReview failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action: full-design-review (read-only) — "is this board ready for layout?"
// ---------------------------------------------------------------------------

/**
 * Everything the separate actions compute, from one load of the issue: the review, library
 * replacements, headroom, loss breakdown, BOM revision comparison and bench check, folded into
 * a prioritised briefing (see briefing.js). The agent answers "do a full design review" with
 * one call and then offers publish-full-review for the report and sub-tasks.
 */
export async function fullDesignReview(payload) {
  try {
    const ctx = await loadContext({ ...payload, wantsMeasurements: true });
    const bom = pickCsv({ pasted: payload.bomCsv, fileName: payload.bomFileName, csvFiles: ctx.csvFiles, kind: 'bom' });
    if (!bom) {
      throw new Error(
        ctx.issue
          ? `Issue ${ctx.issue.key} has no BOM CSV attachment. Attach the BOM export, paste it, or try the sample design (create-sample-design).`
          : 'No BOM: open a Jira issue with a BOM .csv attachment, give an issue key, or paste the BOM CSV.',
      );
    }
    const common = { bomCsv: bom.text, params: ctx.params, profile: payload.profile || undefined, library: ctx.library, policy: ctx.policy };
    const result = runReview(common);
    result.warnings.unshift(...ctx.warnings);
    const suggestions = ctx.library ? suggestReplacements(common).suggestions : [];
    const headroom = result.analysis?.ok ? analyzeHeadroom(common) : null;
    const losses = result.analysis?.ok ? lossBreakdown(common) : null;
    // Revision comparison and bench data only make sense for the issue's own files.
    const pair = payload.bomCsv ? null : pickRevisionPair(ctx.csvFiles);
    const revision = pair
      ? {
          cmp: compareRevisions({ oldBomCsv: pair.before.text, newBomCsv: pair.after.text, params: ctx.params, library: ctx.library, policy: ctx.policy }),
          oldLabel: pair.before.attachment.filename,
          newLabel: pair.after.attachment.filename,
        }
      : null;
    const meas = payload.bomCsv ? null : pickCsv({ csvFiles: ctx.csvFiles, kind: 'measurements' });
    const tests = meas ? { result: runTestCheck({ measurementsCsv: meas.text, params: ctx.params, bomCsv: bom.text }), source: meas.source } : null;

    const briefing = designBriefing({
      result,
      bomSource: bom.source,
      suggestions,
      headroom,
      losses,
      revision,
      tests,
      subtasks: ctx.issue ? subtasksByFinding(ctx.issue) : {},
      labels: ctx.issue?.labels ?? [],
    });
    // The issue as it stands was reviewed in full: refresh its JQL-searchable status.
    const asStored = ctx.issue && bom.source.startsWith('attachment ') && !payload.designParams && !payload.profile && !payload.bomFileName;
    if (asStored) {
      await saveReviewProperty(
        ctx.issue.key,
        reviewProperty({ result, bomSource: bom.source, testsStatus: tests?.result.status ?? null, revisionVerdict: revision?.cmp.verdict ?? null, labels: ctx.issue.labels }),
      );
    }
    return {
      issueKey: ctx.issueKey,
      specPage: ctx.spec,
      requirementSources: ctx.requirementSources,
      partsLibrary: libraryInfo(ctx.library),
      deratingPolicy: policyInfo(ctx.policy, result),
      ...briefing,
      warnings: result.warnings.slice(0, 8),
    };
  } catch (error) {
    console.error('fullDesignReview failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action: publish-full-review (writes) — report page + comment + sub-tasks, one confirmation
// ---------------------------------------------------------------------------

/**
 * The write half of the full review: publishes the Confluence report (with replacements, losses,
 * headroom and the live status macro), comments on the issue, and, unless createSubtasks is
 * false, creates one sub-task per open critical/major finding (existing ones are skipped).
 * Each part reports its own error, so a sub-task problem never hides a published report.
 */
export async function publishFullReview(payload) {
  try {
    const report = await publishReviewReport(payload);
    if (report.error) return { error: `Report not published: ${report.error}` };
    const wantSubtasks = payload.createSubtasks !== false && String(payload.createSubtasks ?? '').toLowerCase() !== 'false';
    const subtasks = wantSubtasks ? await createFindingSubtasks(payload) : { skippedOnRequest: true };
    return {
      issueKey: report.issueKey,
      status: report.status,
      counts: report.counts,
      page: report.page,
      commentId: report.commentId,
      subtasks: subtasks.error ? { error: subtasks.error } : subtasks,
    };
  } catch (error) {
    console.error('publishFullReview failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action: suggest-replacements (read-only)
// ---------------------------------------------------------------------------
export async function suggestReplacementParts(payload) {
  try {
    const { issueKey, bomSource, bomText, params, library, policy } = await loadAndReview(payload);
    if (!library) {
      return {
        error:
          `No approved parts library found. Create a Confluence page titled "${LIBRARY_PAGE_TITLE}" with a table ` +
          '(columns: Category, MPN, Description, V_rated, I_rated, Isat, P_rated, Rds_on, Qg, …) or pass its URL as libraryPage.',
      };
    }
    const s = suggestReplacements({ bomCsv: bomText, params, profile: payload.profile || undefined, library, policy });
    return {
      issueKey,
      bomSource,
      partsLibrary: libraryInfo(library),
      baseReview: { status: s.base.status, counts: s.base.counts },
      suggestions: s.suggestions.map((x) => ({
        ref: x.ref,
        currentPart: x.partNumber,
        problems: x.problems.map((p) => `${p.severity} ${p.check}: ${p.message}`),
        candidatesChecked: x.considered,
        replacements: x.candidates.map((c) => ({
          partNumber: c.partNumber,
          description: c.description,
          ratings: c.ratings,
          resultWithThisPart: c.worst,
          margins: candidateSummary(c),
          fit: c.fitReasons ?? [],
          designEfficiencyMin: c.efficiencyMin != null ? Number(c.efficiencyMin.toFixed(4)) : null,
        })),
      })),
      markdown: suggestionsToMarkdown(s),
    };
  } catch (error) {
    console.error('suggestReplacementParts failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action: analyze-headroom (read-only)
// Sweeps output current, input voltage (max and min) and ambient temperature one at a time,
// re-running the full review at each point, and reports where the first part reaches its
// derating limit and how far that is from the spec.
// ---------------------------------------------------------------------------
export async function analyzeDesignHeadroom(payload) {
  try {
    const { issueKey, bomSource, bomText, params, library, policy } = await loadAndReview(payload);
    const h = analyzeHeadroom({ bomCsv: bomText, params, profile: payload.profile || undefined, library, policy });
    return {
      issueKey,
      bomSource,
      partsLibrary: libraryInfo(library),
      baseReview: { status: h.base.status, counts: h.base.counts },
      topology: h.topology,
      // One entry per swept variable; the per-point curves stay out of the response to keep it small.
      variables: h.variables.map((v) => ({
        variable: v.label,
        unit: v.unit,
        spec: v.spec,
        sweptFrom: v.range[0],
        sweptTo: v.range[1],
        firstLimitAt: v.limit == null ? null : Number(v.limit.toPrecision(3)),
        limitingPart: v.limitingRef,
        limitingCheck: v.limitingCheck,
        // Fraction of the spec value (°C for ambient); negative = the spec is already past the limit.
        margin: v.margin == null ? null : Number(v.margin.toFixed(3)),
        status: v.status,
      })),
      tightestMargin: h.mostSensitive?.label ?? null,
      overLimitAtSpec: h.overAtSpec,
      warnings: h.warnings,
      markdown: headroomToMarkdown(h),
    };
  } catch (error) {
    console.error('analyzeDesignHeadroom failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action: loss-breakdown (read-only)
// Where the power-stage losses go, per part and mechanism, at both Vin corners and vs load.
// ---------------------------------------------------------------------------
export async function analyzeLosses(payload) {
  try {
    const { issueKey, bomSource, bomText, params, library, policy } = await loadAndReview(payload);
    const lb = lossBreakdown({ bomCsv: bomText, params, profile: payload.profile || undefined, library, policy });
    if (!lb.ok) return { issueKey, bomSource, error: lb.notes[0] };
    const round = (x) => Number(x.toPrecision(3));
    return {
      issueKey,
      bomSource,
      topology: lb.base.analysis.topology,
      worstCorner: { vin: lb.worst.vin, lossW: round(lb.worst.pLoss), efficiency: Number(lb.worst.efficiency.toFixed(4)) },
      biggestLoss: lb.top ? { item: lb.top.label, watts: round(lb.top.w), share: Number(lb.top.share.toFixed(3)), lever: lb.top.lever } : null,
      corners: lb.corners.map((c) => ({
        vin: c.vin,
        lossW: round(c.pLoss),
        efficiency: Number(c.efficiency.toFixed(4)),
        items: c.items.map((x) => ({ item: x.label, watts: round(x.w) })),
      })),
      efficiencyVsLoad: lb.byLoad.map((p) => ({ loadFraction: p.load, iout: round(p.iout), efficiency: Number(p.efficiency.toFixed(4)) })),
      notes: lb.notes,
      markdown: lossesToMarkdown(lb),
    };
  } catch (error) {
    console.error('analyzeLosses failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action: publish-review-report (writes a Confluence page + a Jira comment)
// ---------------------------------------------------------------------------
export async function publishReviewReport(payload) {
  try {
    const { issue, issueKey, bomSource, bomText, params, result, spec, requirementSources, library, policy, docSpaceIds } = await loadAndReview(payload);
    // With a parts library the report also lists qualified replacements for failing parts.
    const replacementsHtml = library
      ? suggestionsToConfluenceStorage(suggestReplacements({ bomCsv: bomText, params, profile: payload.profile || undefined, library, policy }), {
          libraryTitle: library.page.title,
          libraryUrl: library.page.url,
        })
      : '';
    // Headroom (how far Iout / Vin / Ta can move before a part hits its limit) for buck and boost designs.
    const headroomHtml = result.analysis?.ok ? headroomToConfluenceStorage(analyzeHeadroom({ bomCsv: bomText, params, profile: payload.profile || undefined, library, policy })) : '';
    const lossesHtml = result.analysis?.ok ? lossesToConfluenceStorage(lossBreakdown({ bomCsv: bomText, params, profile: payload.profile || undefined, library, policy })) : '';
    const siteUrl = siteUrlFrom(payload);
    const space = await reportSpace(payload, docSpaceIds);

    // Titles must be unique within a space, so include a timestamp.
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const title = `HW design review — ${issueKey ?? 'BOM'} — ${stamp} UTC`;
    const page = await createPage({
      spaceId: space.id,
      title,
      storageBody: liveStatusMacro() + toConfluenceStorage(result, { issueKey, title: issue?.summary, spec }) + replacementsHtml + lossesHtml + headroomHtml,
      siteUrl,
    });

    let commentId = null;
    if (issueKey) {
      commentId = await addComment(issueKey, reviewCommentAdf(result, { source: bomSource, link: page.url }));
    }
    return { ...summarise(result, { issueKey, bomSource, specPage: spec, requirementSources }), page, space: space.key, commentId, markdown: undefined };
  } catch (error) {
    console.error('publishReviewReport failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action: create-finding-subtasks (writes Jira sub-tasks, skips duplicates)
// ---------------------------------------------------------------------------
export async function createFindingSubtasks(payload) {
  try {
    const { issue, result } = await loadAndReview(payload);
    if (!issue) return { error: 'Sub-tasks need a Jira issue: open one or give an issue key.' };

    const severities = payload.includeMinor ? ['critical', 'major', 'minor'] : ['critical', 'major'];
    const wanted = toSubtasks(result, { severities });
    if (!wanted.length) return { created: [], skipped: [], message: 'No findings at the selected severity — nothing to create.' };

    const issueTypeId = await getSubtaskTypeId(issue.projectId);
    if (!issueTypeId) return { error: 'This project has no sub-task issue type enabled.' };

    // Idempotency: do not create a sub-task whose summary already exists under this issue.
    const existing = new Set(issue.subtasks.map((s) => s.fields?.summary));
    const created = [];
    const skipped = [];
    for (const s of wanted) {
      if (existing.has(s.summary)) {
        skipped.push(s.summary);
        continue;
      }
      const key = await createSubtask({
        projectId: issue.projectId,
        parentKey: issue.key,
        issueTypeId,
        summary: s.summary,
        descriptionAdf: doc(...s.description.split('\n\n').map((p) => paragraph(p))),
      });
      created.push({ key, summary: s.summary });
    }
    return { issueKey: issue.key, created, skipped };
  } catch (error) {
    console.error('createFindingSubtasks failed', error);
    return errorResult(error);
  }
}

/** Compact, agent-friendly view of a bench-test check. */
function summariseTests(result, extra = {}) {
  const actionable = result.findings.filter((f) => f.severity !== 'pass');
  return {
    ...extra,
    status: result.status,
    counts: result.counts,
    operatingPoints: result.pointCount,
    requirements: result.params,
    measured: result.summary,
    modelComparison: result.model
      ? { worstPoint: result.model.worst.label, measured: result.model.worst.measured, model: result.model.worst.model, gapPoints: Number((result.model.worst.gap * 100).toFixed(1)) }
      : null,
    findings: actionable.slice(0, MAX_FINDINGS_IN_RESPONSE).map((f) => ({
      severity: f.severity,
      where: f.ref,
      check: f.check,
      message: f.message,
      recommendation: f.recommendation,
    })),
    omittedFindings: Math.max(0, actionable.length - MAX_FINDINGS_IN_RESPONSE),
    assumptions: result.assumptions,
    warnings: result.warnings,
    markdown: testToMarkdown(result),
  };
}

// ---------------------------------------------------------------------------
// Action: check-test-results (read-only)
// ---------------------------------------------------------------------------
export async function checkTestResults(payload) {
  try {
    const { issueKey, source, bomSource, result, spec, requirementSources } = await loadAndCheckTests(payload);
    return summariseTests(result, { issueKey, source, bomSource, specPage: spec, requirementSources });
  } catch (error) {
    console.error('checkTestResults failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action: publish-test-report (writes a Confluence page + a Jira comment)
// ---------------------------------------------------------------------------
export async function publishTestReport(payload) {
  try {
    const { issueKey, source, bomSource, result, spec, requirementSources, docSpaceIds } = await loadAndCheckTests(payload);
    const space = await reportSpace(payload, docSpaceIds);
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const title = `Bench test check — ${issueKey ?? 'measurements'} — ${stamp} UTC`;
    const page = await createPage({
      spaceId: space.id,
      title,
      storageBody: liveStatusMacro() + testToConfluenceStorage(result, { issueKey, source, spec }),
      siteUrl: siteUrlFrom(payload),
    });
    let commentId = null;
    if (issueKey) {
      commentId = await addComment(issueKey, testCommentAdf(result, { source, link: page.url }));
    }
    return { ...summariseTests(result, { issueKey, source, bomSource, specPage: spec, requirementSources }), page, space: space.key, commentId, markdown: undefined };
  } catch (error) {
    console.error('publishTestReport failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action: file-test-failure-bugs (writes Bugs linked to the issue, skips duplicates)
// ---------------------------------------------------------------------------
export async function fileTestFailureBugs(payload) {
  try {
    const { issue, result } = await loadAndCheckTests(payload);
    if (!issue) return { error: 'Filing bugs needs a Jira issue: open one or give an issue key.' };
    const severities = payload.includeMinor ? ['critical', 'major', 'minor'] : ['critical', 'major'];
    const bugs = toBugs(result, { severities });
    if (!bugs.length) return { issueKey: issue.key, created: [], skipped: [], message: 'No failing checks at the selected severity — nothing to file.' };

    // Prefer a real Bug issue type linked to the test issue; fall back to sub-tasks.
    const types = await getProjectIssueTypes(issue.projectId);
    const bugType = types.find((t) => !t.subtask && t.hierarchyLevel !== -1 && /^bug$/i.test(t.name));
    const subType = types.find((t) => t.subtask === true || t.hierarchyLevel === -1);
    if (!bugType && !subType) return { error: 'This project has neither a Bug nor a sub-task issue type.' };

    const existing = new Set([...issue.linkedSummaries, ...issue.subtasks.map((s) => s.fields?.summary)]);
    const created = [];
    const skipped = [];
    const warnings = [];
    for (const b of bugs) {
      if (existing.has(b.summary)) {
        skipped.push(b.summary);
        continue;
      }
      const descriptionAdf = doc(...b.description.split('\n\n').map((p) => paragraph(p)));
      if (bugType) {
        const key = await createIssue({ projectId: issue.projectId, issueTypeId: bugType.id, summary: b.summary, descriptionAdf });
        try {
          await linkIssues(key, issue.key);
        } catch (e) {
          warnings.push(`Created ${key} but could not link it to ${issue.key}: ${e.message}`);
        }
        created.push({ key, summary: b.summary, type: bugType.name });
      } else {
        const key = await createIssue({ projectId: issue.projectId, issueTypeId: subType.id, summary: b.summary, descriptionAdf, parentKey: issue.key });
        created.push({ key, summary: b.summary, type: subType.name });
      }
    }
    return { issueKey: issue.key, created, skipped, warnings };
  } catch (error) {
    console.error('fileTestFailureBugs failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// BOM revision comparison (rev A -> rev B)
// ---------------------------------------------------------------------------

/** Revision label from a file name: "power-bom-revB.csv" -> "B", "bom_rev_3.csv" -> "3". */
function revisionOf(filename) {
  const m = /(?:^|[^a-z])rev(?:ision)?[\s_.-]*([a-z]|\d+)(?![a-z])/i.exec(String(filename ?? ''));
  return m ? m[1].toUpperCase() : null;
}

/**
 * Choose the two BOM revisions to compare. Explicit file names win; otherwise, when the
 * file names carry revision labels ("revA", "rev_B", "rev 3") the two highest are used,
 * else the two newest BOM attachments (older one = before, newer one = after).
 */
export function pickRevisionPair(csvFiles, { oldFileName, newFileName } = {}) {
  const boms = csvFiles.filter((f) => f.kind === 'bom');
  const byName = (n) => boms.find((f) => f.attachment.filename.toLowerCase() === String(n).toLowerCase());
  if (oldFileName || newFileName) {
    const before = oldFileName ? byName(oldFileName) : null;
    const after = newFileName ? byName(newFileName) : null;
    if ((oldFileName && !before) || (newFileName && !after)) {
      throw new Error(`BOM attachment not found: ${[oldFileName && !before ? oldFileName : null, newFileName && !after ? newFileName : null].filter(Boolean).join(', ')}.`);
    }
    // Only one name given: compare it with the newest other BOM.
    const other = boms.find((f) => f !== (before ?? after));
    return before && after ? { before, after } : before ? { before, after: other } : { before: other, after };
  }
  if (boms.length < 2) return null;
  const labelled = boms.map((f) => ({ f, rev: revisionOf(f.attachment.filename) }));
  if (labelled.filter((x) => x.rev).length >= 2) {
    // Numbers sort numerically, letters alphabetically ("B" > "A", "10" > "9").
    const key = (r) => (/^\d+$/.test(r) ? r.padStart(6, '0') : r);
    const sorted = labelled.filter((x) => x.rev).sort((x, y) => key(x.rev).localeCompare(key(y.rev)));
    return { before: sorted[sorted.length - 2].f, after: sorted[sorted.length - 1].f };
  }
  return { before: boms[1], after: boms[0] }; // csvFiles are newest first
}

/** Existing sub-tasks created by create-finding-subtasks, keyed by finding ("Q1|voltage"). */
function subtasksByFinding(issue) {
  const out = {};
  for (const s of issue?.subtasks ?? []) {
    const k = findingKeyFromSummary(s.fields?.summary);
    if (k) out[k] = { key: s.key, status: s.fields?.status?.name ?? '' };
  }
  return out;
}

/** Shared loader: issue context, the two BOM revisions, and the comparison. */
async function loadAndCompare(payload) {
  const ctx = await loadContext(payload);
  let pair;
  if (payload.oldBomCsv && payload.newBomCsv) {
    pair = { before: { text: String(payload.oldBomCsv), label: 'pasted rev A' }, after: { text: String(payload.newBomCsv), label: 'pasted rev B' } };
  } else {
    const p = pickRevisionPair(ctx.csvFiles, { oldFileName: payload.oldFileName, newFileName: payload.newFileName });
    if (!p?.before || !p?.after) {
      throw new Error(
        ctx.issue
          ? `Issue ${ctx.issue.key} needs two BOM CSV attachments (for example power-bom-revA.csv and power-bom-revB.csv) to compare revisions.`
          : 'No BOM revisions: open a Jira issue with two BOM .csv attachments, give an issue key, or paste both BOMs.',
      );
    }
    pair = { before: { text: p.before.text, label: p.before.attachment.filename }, after: { text: p.after.text, label: p.after.attachment.filename } };
  }
  const cmp = compareRevisions({ oldBomCsv: pair.before.text, newBomCsv: pair.after.text, params: ctx.params, profile: payload.profile || undefined, library: ctx.library, policy: ctx.policy });
  cmp.warnings.unshift(...ctx.warnings);
  const subtasks = subtasksByFinding(ctx.issue);
  return { ...ctx, cmp, oldLabel: pair.before.label, newLabel: pair.after.label, subtasks };
}

/** Compact, agent-friendly view of a revision comparison. */
function summariseRevision({ issueKey, cmp, oldLabel, newLabel, subtasks, spec, requirementSources }) {
  const closable = cmp.findings.filter((f) => closesSubtask(f) && subtasks[f.key]).map((f) => ({ ...subtasks[f.key], finding: `${f.ref}: ${f.check}` }));
  return {
    issueKey,
    before: oldLabel,
    after: newLabel,
    verdict: cmp.verdict,
    tally: cmp.tally,
    review: { before: cmp.old, after: cmp.new },
    findings: cmp.findings.slice(0, MAX_FINDINGS_IN_RESPONSE).map((f) => ({
      change: f.change,
      ref: f.ref,
      check: f.check,
      before: f.from,
      after: f.to,
      subtask: subtasks[f.key]?.key ?? null,
      note: f.change === 'resolved' ? f.message : f.recommendation ?? f.message,
    })),
    subtasksThatCanBeClosed: closable,
    bomChanges: {
      changed: cmp.bom.changed.map((c) => ({ ref: c.ref, from: c.from.partNumber, to: c.to.partNumber, fields: c.fields.filter((x) => x.field !== 'partNumber') })),
      added: cmp.bom.added.map((c) => ({ ref: c.ref, part: c.to.partNumber })),
      removed: cmp.bom.removed.map((c) => ({ ref: c.ref, part: c.from.partNumber })),
      unchangedDesignators: cmp.bom.unchangedCount,
    },
    specPage: spec,
    requirementSources,
    warnings: cmp.warnings,
    markdown: revisionToMarkdown(cmp, { oldLabel, newLabel }),
  };
}

// ---------------------------------------------------------------------------
// Action: compare-bom-revisions (read-only)
// ---------------------------------------------------------------------------
export async function compareBomRevisions(payload) {
  try {
    return summariseRevision(await loadAndCompare(payload));
  } catch (error) {
    console.error('compareBomRevisions failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action: publish-revision-comparison (writes a Confluence page + a Jira comment)
// ---------------------------------------------------------------------------
export async function publishRevisionComparison(payload) {
  try {
    const data = await loadAndCompare(payload);
    const { issueKey, cmp, oldLabel, newLabel, subtasks, docSpaceIds } = data;
    const space = await reportSpace(payload, docSpaceIds);
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const title = `BOM revision check — ${issueKey ?? 'BOM'} — ${stamp} UTC`;
    const page = await createPage({
      spaceId: space.id,
      title,
      storageBody: liveStatusMacro() + revisionToConfluenceStorage(cmp, { issueKey, oldLabel, newLabel, subtasks }),
      siteUrl: siteUrlFrom(payload),
    });
    let commentId = null;
    if (issueKey) {
      commentId = await addComment(issueKey, revisionCommentAdf(cmp, { oldLabel, newLabel, subtasks, link: page.url }));
    }
    return { ...summariseRevision(data), page, space: space.key, commentId, markdown: undefined };
  } catch (error) {
    console.error('publishRevisionComparison failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Trigger: avi:jira:created:attachment — automatic check when a CSV is attached
// ---------------------------------------------------------------------------

/**
 * Runs when any attachment is added to any issue. Only CSVs that the engine recognises as
 * a BOM or as bench data are processed; everything else is ignored silently. The result is
 * one short comment on that issue, posted as the app (there is no interactive user in a
 * product event). No Confluence page is created: full reports stay an explicit, confirmed
 * action of the Rovo agent.
 *
 *   new BOM, earlier BOM revision present -> revision comparison comment
 *   first BOM                             -> design review comment
 *   bench measurements                    -> bench test check comment
 *
 * Event fields used (Forge Jira events reference): event.attachment.{id, issueId, fileName,
 * size}, event.selfGenerated. Never throws: errors are logged and returned for the logs.
 */
export async function onAttachmentCreated(event) {
  const att = event?.attachment;
  try {
    if (event?.selfGenerated) return { skipped: 'self-generated event' };
    if (!att?.issueId) return { skipped: 'event has no issue id' };
    if (!/\.(csv|tsv|txt)$/i.test(att.fileName ?? '')) return { skipped: `not a CSV: ${att.fileName}` };
    if (Number(att.size) > MAX_BOM_BYTES) return { skipped: `too large: ${att.size} bytes` };

    const ctx = await loadContext({ issueKey: att.issueId, as: 'app', wantsMeasurements: true });
    const file = ctx.csvFiles.find((f) => String(f.attachment.id) === String(att.id));
    if (!file) return { skipped: 'attachment is not among the issue’s newest CSV files' };
    if (file.kind !== 'bom' && file.kind !== 'measurements') return { skipped: `${att.fileName} is neither a BOM nor bench data` };

    const footer = `Automatic check by HW Review after ${att.fileName} was attached. Ask the HW Design Review agent in Rovo to publish the full report or create sub-tasks.`;
    let body;
    let kind;
    if (file.kind === 'bom') {
      const pair = pickRevisionPair(ctx.csvFiles);
      if (pair && (pair.after === file || pair.before === file)) {
        kind = 'revision';
        const cmp = compareRevisions({ oldBomCsv: pair.before.text, newBomCsv: pair.after.text, params: ctx.params, library: ctx.library, policy: ctx.policy });
        body = revisionCommentAdf(cmp, {
          oldLabel: pair.before.attachment.filename,
          newLabel: pair.after.attachment.filename,
          subtasks: subtasksByFinding(ctx.issue),
          footer,
        });
      } else {
        kind = 'review';
        const result = runReview({ bomCsv: file.text, params: ctx.params, library: ctx.library, policy: ctx.policy });
        body = reviewCommentAdf(result, { source: `attachment ${att.fileName}`, footer });
      }
    } else {
      kind = 'tests';
      const bom = pickCsv({ csvFiles: ctx.csvFiles, kind: 'bom' });
      const result = runTestCheck({ measurementsCsv: file.text, params: ctx.params, bomCsv: bom?.text });
      body = testCommentAdf(result, { source: `attachment ${att.fileName}`, footer });
    }
    const commentId = await addComment(ctx.issue.key, body, 'app');
    console.log(`Auto ${kind} check posted on ${ctx.issue.key} for ${att.fileName} (comment ${commentId})`);
    // Keep the JQL-searchable "hw-review" property in step with the latest BOM and bench data.
    await saveReviewProperty(ctx.issue.key, propertyFromContext(ctx), 'app');
    return { issueKey: ctx.issue.key, kind, commentId };
  } catch (error) {
    console.error('onAttachmentCreated failed', att?.fileName, error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// Action / panel button: create-sample-design (writes: description, attachments, pages)
// ---------------------------------------------------------------------------

/**
 * Turn an empty issue into a complete demo in one step, so a first-time user sees every
 * feature without preparing data: appends the design parameters to the description (only if
 * it has none), attaches BOM rev A, bench data and BOM rev B, and, unless createPages is
 * false, creates the "Derating policy" and "Approved parts library" pages when they do not
 * exist yet. Safe to repeat: files and pages that are already there are skipped.
 * Refuses an issue that already carries the user's own BOM, so real data is never mixed with
 * the sample.
 */
export async function createSampleDesign(payload) {
  try {
    const issueKey = resolveIssueKey(payload);
    if (!issueKey) return { error: 'Open a Jira issue (or name one) to add the sample design to.' };
    const issue = await getIssue(issueKey);

    // The user's own files (anything not named sample-…): never mix a real BOM with the sample.
    const own = issue.attachments.filter((a) => !String(a.filename).startsWith(SAMPLE_PREFIX));
    const ownBom = (await loadCsvAttachments(own, classifyCsv)).find((f) => f.kind === 'bom');
    if (ownBom) {
      return {
        error: `${issue.key} already has a BOM (${ownBom.attachment.filename}), so the sample design was not added. Try the sample on a new, empty issue.`,
      };
    }

    // 1. Design parameters: append them only when the description has none.
    const { params: existingParams } = parseParams(extractParamsFromText(issue.descriptionText));
    const hasParams = Object.keys(existingParams).length > 0;
    if (!hasParams) await updateDescription(issue.key, descriptionWithSampleParams(issue.descriptionAdf));

    // 2. Files, rev A first. Already attached sample files are skipped.
    const present = new Set(issue.attachments.map((a) => a.filename));
    const attached = [];
    const skipped = [];
    for (const f of SAMPLE_FILES) {
      if (present.has(f.filename)) {
        skipped.push(f.filename);
        continue;
      }
      await addAttachment(issue.key, f.filename, f.text);
      attached.push(f.filename);
    }

    // 3. Optional Confluence pages the review reads; existing pages (any space) are left alone.
    const pages = [];
    const wantPages = payload.createPages !== false && String(payload.createPages ?? '').toLowerCase() !== 'false';
    if (wantPages) {
      const siteUrl = siteUrlFrom(payload);
      let space = null;
      for (const page of SAMPLE_PAGES) {
        const existing = await findPageByTitle(page.title, siteUrl);
        if (existing) {
          pages.push({ title: page.title, url: existing.url, status: 'existing' });
          continue;
        }
        space ??= await resolveSpace(payload.spaceKey ? String(payload.spaceKey).trim() : null);
        const created = await createPage({ spaceId: space.id, title: page.title, storageBody: samplePageStorage(page), siteUrl });
        pages.push({ title: page.title, url: created.url, status: 'created', space: space.key });
      }
    }

    return {
      issueKey: issue.key,
      description: hasParams
        ? 'The description already had design parameters, so it was left unchanged; the review uses them with the sample files.'
        : 'Design parameters of the sample (24 V → 5 V / 6 A buck, 400 kHz, industrial derating) were appended to the description.',
      attached,
      skipped,
      pages,
      nextSteps: [
        'Open the HW Review panel on the issue: design review, losses, headroom, revision comparison and bench test are ready.',
        'Ask the agent: "Did rev B fix the review findings?", "How much headroom does this design have?", "Publish the review report".',
      ],
    };
  } catch (error) {
    console.error('createSampleDesign failed', error);
    return errorResult(error);
  }
}

// ---------------------------------------------------------------------------
// JQL-searchable review status ("hw-review" issue property) and the workflow gate
// ---------------------------------------------------------------------------

/**
 * Store the "hw-review" issue property, but only when something other than the check time
 * changed: the panel calls this on every load, and needless writes would only add noise.
 * Never throws — a user who may view but not edit the issue still gets the panel.
 */
async function saveReviewProperty(issueKey, value, as = 'user', { keepOther = false } = {}) {
  if (!issueKey || !value) return false;
  try {
    const before = await getIssueProperty(issueKey, REVIEW_PROPERTY_KEY, as);
    // Callers that only ran the design review (agent action, workflow gate) keep the bench and
    // revision verdicts the panel or trigger stored, instead of erasing them.
    if (keepOther && before) {
      for (const k of ['benchStatus', 'revisionVerdict']) if (value[k] == null && before[k] != null) value[k] = before[k];
    }
    if (!propertyChanged(before, value)) return false;
    await setIssueProperty(issueKey, REVIEW_PROPERTY_KEY, value, as);
    return true;
  } catch (e) {
    console.warn(`Could not save the ${REVIEW_PROPERTY_KEY} property of ${issueKey}: ${e.message}`);
    return false;
  }
}

/** The property for an issue context: review of its latest BOM plus the bench verdict, or null without a BOM. */
function propertyFromContext(ctx) {
  const bom = pickCsv({ csvFiles: ctx.csvFiles, kind: 'bom' });
  if (!bom) return null;
  const result = runReview({ bomCsv: bom.text, params: ctx.params, library: ctx.library, policy: ctx.policy });
  const meas = pickCsv({ csvFiles: ctx.csvFiles, kind: 'measurements' });
  const testsStatus = meas ? runTestCheck({ measurementsCsv: meas.text, params: ctx.params, bomCsv: bom.text }).status : null;
  const pair = pickRevisionPair(ctx.csvFiles);
  const revisionVerdict = pair
    ? compareRevisions({ oldBomCsv: pair.before.text, newBomCsv: pair.after.text, params: ctx.params, library: ctx.library, policy: ctx.policy }).verdict
    : null;
  return reviewProperty({ result, bomSource: bom.source, testsStatus, revisionVerdict, labels: ctx.issue?.labels ?? [] });
}

/**
 * Workflow validator "HW design review gate". Jira calls it on every transition it was added
 * to, with { issue: { key }, modifiedFields, ... } and no user session, so it reads as the app.
 * It re-runs the review on the issue's latest BOM and blocks the transition while critical or
 * major findings are open, unless the issue carries the waiver label (also when that label is
 * added on the transition screen). If the check itself fails it blocks, naming the waiver.
 * @returns {{result: boolean, errorMessage?: string}}
 */
export async function validateDesignGate(args) {
  const issueKey = args?.issue?.key ?? args?.issue?.id;
  try {
    const ctx = await loadContext({ issueKey, as: 'app' });
    const labels = [...(ctx.issue?.labels ?? []), ...(args?.modifiedFields?.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name ?? ''))];
    const bom = pickCsv({ csvFiles: ctx.csvFiles, kind: 'bom' });
    const result = bom ? runReview({ bomCsv: bom.text, params: ctx.params, library: ctx.library, policy: ctx.policy }) : null;
    const decision = gateDecision({ result, bomSource: bom?.source ?? null, labels });
    if (result) await saveReviewProperty(ctx.issue.key, reviewProperty({ result, bomSource: bom.source, labels }), 'app', { keepOther: true });
    console.log(`Design review gate on ${ctx.issue?.key}: ${decision.reason}`);
    return decision.result ? { result: true } : { result: false, errorMessage: decision.errorMessage };
  } catch (error) {
    console.error('validateDesignGate failed', issueKey, error);
    return { result: false, errorMessage: gateErrorMessage(error) };
  }
}

// ---------------------------------------------------------------------------
// Jira issue panel ("HW Review"): resolver for the UI Kit frontend
// ---------------------------------------------------------------------------

/**
 * Everything the issue panel shows, computed in one pass: the issue context (attachments,
 * spec page, parameters) is loaded once, then the design review and the bench-test check
 * run on whatever CSVs the issue has. Each section fails independently, so a missing
 * measurement file never hides the design review (and vice versa).
 */
export async function loadPanelData(issueKey) {
  const ctx = await loadContext({ issueKey, wantsMeasurements: true });
  const bom = pickCsv({ csvFiles: ctx.csvFiles, kind: 'bom' });
  const meas = pickCsv({ csvFiles: ctx.csvFiles, kind: 'measurements' });

  let review = null;
  let headroom = null;
  let losses = null;
  let reviewResult = null;
  if (bom) {
    try {
      const result = runReview({ bomCsv: bom.text, params: ctx.params, library: ctx.library, policy: ctx.policy });
      reviewResult = result;
      result.warnings.unshift(...ctx.warnings);
      // With a parts library, the panel names a concrete replacement for each failing part.
      const replacements = ctx.library ? suggestReplacements({ bomCsv: bom.text, params: ctx.params, library: ctx.library, policy: ctx.policy }).suggestions : [];
      review = reviewSection({ result, bomSource: bom.source, replacements, library: ctx.library?.page ?? null, policy: ctx.policy?.page ?? null });
    } catch (e) {
      review = { error: e.message };
    }
    try {
      headroom = headroomSection(analyzeHeadroom({ bomCsv: bom.text, params: ctx.params, library: ctx.library, policy: ctx.policy }));
    } catch (e) {
      headroom = { error: e.message };
    }
    try {
      losses = lossSection(lossBreakdown({ bomCsv: bom.text, params: ctx.params, library: ctx.library, policy: ctx.policy }));
    } catch (e) {
      losses = { error: e.message };
    }
  }
  // Revision comparison, only when the issue carries two or more BOM revisions.
  let revision = null;
  const pair = pickRevisionPair(ctx.csvFiles);
  if (pair) {
    try {
      const cmp = compareRevisions({ oldBomCsv: pair.before.text, newBomCsv: pair.after.text, params: ctx.params, library: ctx.library, policy: ctx.policy });
      revision = revisionSection({ cmp, oldLabel: pair.before.attachment.filename, newLabel: pair.after.attachment.filename, subtasks: subtasksByFinding(ctx.issue) });
    } catch (e) {
      revision = { error: e.message };
    }
  }
  let tests = null;
  if (meas) {
    try {
      const result = runTestCheck({ measurementsCsv: meas.text, params: ctx.params, bomCsv: bom?.text });
      tests = testSection({ result, source: meas.source });
    } catch (e) {
      tests = { error: e.message };
    }
  }
  // Opening the panel keeps the JQL-searchable "hw-review" property current (written only on change).
  if (reviewResult) {
    await saveReviewProperty(
      ctx.issueKey,
      reviewProperty({ result: reviewResult, bomSource: bom.source, testsStatus: tests?.status ?? null, revisionVerdict: revision?.verdict ?? null, labels: ctx.issue?.labels ?? [] }),
    );
  }
  return {
    issueKey: ctx.issueKey,
    summary: ctx.issue?.summary ?? null,
    spec: ctx.spec,
    requirementSources: ctx.requirementSources,
    review,
    losses,
    headroom,
    revision,
    tests,
    generatedAt: new Date().toISOString(),
  };
}

// The resolver runs as the viewing user (all REST calls in jira.js / confluence.js use
// asUser()), so the panel can never show data the user could not open themselves.
// makeResolver maps each frontend invoke('<name>') call to the function with that name.
export const panelHandler = makeResolver({
  getPanelData: async ({ context }) => {
    try {
      const key = context?.extension?.issue?.key;
      if (!key) return { error: 'The panel could not tell which issue it is on.' };
      return await loadPanelData(key);
    } catch (error) {
      console.error('getPanelData failed', error);
      return errorResult(error);
    }
  },
  // Spaces for the "create the sample pages in…" picker of the sample-design dialog.
  listSpaces: async () => {
    try {
      return { spaces: await listSpaces() };
    } catch (error) {
      console.error('listSpaces failed', error);
      return errorResult(error);
    }
  },
  // "Try with a sample design" button: same action as the agent's, on the issue being viewed.
  createSampleDesign: async ({ payload, context }) => {
    const key = context?.extension?.issue?.key;
    if (!key) return { error: 'The panel could not tell which issue it is on.' };
    return createSampleDesign({ issueKey: key, createPages: payload?.createPages, spaceKey: payload?.spaceKey });
  },
});

// ---------------------------------------------------------------------------
// Confluence macro "HW review status": live review status of a Jira issue on a page
// ---------------------------------------------------------------------------

/** A Jira issue key such as PLAT-33519 (project key: a letter, then letters, digits or _). */
const ISSUE_KEY = /\b([A-Z][A-Z0-9_]{1,9}-[1-9]\d{0,6})\b/g;

/** Standards, encodings and hashes written like issue keys (IPC-2221, ISO-9001, UTF-8, SHA-256). */
const NOT_ISSUE_KEY = /^(UTF|ISO|IEC|IPC|MIL|SHA|JESD|JEDEC|AEC|EN|UL|CISPR|ANSI|IEEE|RFC|AES|TLS|NEMA|DIN|EIA|JIS|GB|DO|CVE)-/;

/**
 * Jira issue keys mentioned on a Confluence page, most reliable first:
 *   1. Jira issue macros (<ac:parameter ac:name="key">PLAT-1</ac:parameter>)
 *   2. links to issues (…/browse/PLAT-1), as in the reports the agent publishes
 *   3. the page title (report titles are "HW design review — PLAT-1 — …")
 *   4. anywhere else in the text
 * Used when the macro has no issue key configured, so it works on a report page as dropped.
 */
export function issueKeysOnPage(page) {
  const out = [];
  const add = (k) => {
    if (!out.includes(k)) out.push(k);
  };
  const storage = page?.storage ?? '';
  for (const m of storage.matchAll(/ac:name="key">\s*([A-Z][A-Z0-9_]{1,9}-[1-9]\d{0,6})\s*</g)) add(m[1]);
  for (const m of storage.matchAll(/\/browse\/([A-Z][A-Z0-9_]{1,9}-[1-9]\d{0,6})\b/g)) add(m[1]);
  // Title and text also mention standards and encodings that look like keys (IPC-2221, UTF-8).
  const addText = (k) => {
    if (!NOT_ISSUE_KEY.test(k)) add(k);
  };
  for (const m of (page?.title ?? '').matchAll(ISSUE_KEY)) addText(m[1]);
  // Plain text only: tags removed so attribute values (ids, URLs of other kinds) do not count.
  for (const m of storage.replace(/<[^>]*>/g, ' ').matchAll(ISSUE_KEY)) addText(m[1]);
  return out;
}

/** How many page-detected keys the macro tries before giving up (each try reads one issue). */
const MACRO_MAX_KEY_TRIES = 3;

/** True for "issue does not exist / you cannot see it" errors from jira.js, which mean "try the next key". */
const isMissingIssue = (e) => /^Reading issue .* \(HTTP (403|404)\)/.test(e?.message ?? '');

/**
 * Data for the macro. `config` is the macro configuration ({ issueKey, sections }); `pageId`
 * is the page the macro sits on, read only when no issue key is configured.
 * Everything runs as the viewing user, so the macro never shows an issue the reader cannot open.
 */
export async function loadMacroData({ config = {}, pageId }) {
  // Classic macro config stores an untouched CheckboxGroup as undefined and a cleared one as [].
  const sections = Array.isArray(config.sections) ? config.sections.filter((s) => MACRO_SECTIONS.includes(s)) : MACRO_SECTIONS;
  const configured = String(config.issueKey ?? '').trim().toUpperCase();
  if (configured) {
    if (!/^[A-Z][A-Z0-9_]{1,9}-[1-9]\d{0,6}$/.test(configured)) {
      return { needsConfig: true, error: `"${config.issueKey}" is not a Jira issue key (expected something like PLAT-123).` };
    }
    try {
      return { ...macroSummary(await loadPanelData(configured), sections), keySource: 'config' };
    } catch (e) {
      if (isMissingIssue(e)) return { error: `${configured} does not exist, or you do not have permission to see it in Jira.` };
      throw e;
    }
  }
  // No key configured: look for one on the page itself.
  if (!pageId) return { needsConfig: true };
  const page = await getPage(pageId);
  const keys = issueKeysOnPage(page).slice(0, MACRO_MAX_KEY_TRIES);
  for (const key of keys) {
    try {
      return { ...macroSummary(await loadPanelData(key), sections), keySource: 'page' };
    } catch (e) {
      if (!isMissingIssue(e)) throw e;
    }
  }
  return {
    needsConfig: true,
    error: keys.length ? `None of the issues mentioned on this page (${keys.join(', ')}) could be opened.` : null,
  };
}

// Resolver for the macro frontend (src/frontend/macro.jsx). The frontend passes the config it
// read with useConfig(), which is always current; context.extension.config is the fallback.
export const macroHandler = makeResolver({
  getMacroData: async ({ payload, context }) => {
    try {
      const config = payload?.config ?? context?.extension?.config ?? {};
      const pageId = context?.extension?.content?.id;
      return await loadMacroData({ config, pageId });
    } catch (error) {
      console.error('getMacroData failed', error);
      return errorResult(error);
    }
  },
});

// ---------------------------------------------------------------------------
// Action: calculate-trace-width (pure calculation, no product access)
// ---------------------------------------------------------------------------
export async function calculateTraceWidth(payload) {
  try {
    const current = Number(payload.currentA);
    if (!(current > 0)) return { error: 'currentA must be a positive number of amperes.' };
    const deltaT = payload.tempRiseC > 0 ? Number(payload.tempRiseC) : 10;
    const copperOz = payload.copperOz > 0 ? Number(payload.copperOz) : 1;
    const layer = String(payload.layer || 'external').toLowerCase().startsWith('int') ? 'internal' : 'external';
    const w = traceWidth({ current, deltaT, copperOz, layer });
    const out = {
      method: 'IPC-2221 (generic chart fit, conservative)',
      inputs: { currentA: current, tempRiseC: deltaT, copperOz, layer },
      requiredWidthMm: Number(w.widthMm.toFixed(3)),
      requiredWidthMil: Number(w.widthMil.toFixed(1)),
      crossSectionMil2: Number(w.areaMil2.toFixed(1)),
    };
    if (payload.actualWidthMm > 0) {
      const rise = traceTempRise({ current, widthMm: Number(payload.actualWidthMm), copperOz, layer });
      out.actualWidthMm = Number(payload.actualWidthMm);
      out.estimatedTempRiseC = Number(rise.toFixed(1));
      out.verdict = rise <= deltaT ? 'OK' : 'TOO NARROW';
    }
    return out;
  } catch (error) {
    console.error('calculateTraceWidth failed', error);
    return errorResult(error);
  }
}
