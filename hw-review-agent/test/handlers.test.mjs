// Local tests for the Rovo action handlers with a fake @forge/api (no Atlassian site needed).
// Run: node --experimental-test-module-mocks --test test/handlers.test.mjs
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const demoCsv = readFileSync(join(here, '..', '..', 'engine', 'demo', 'buck-24v-5v.csv'), 'utf8');
const benchCsv = readFileSync(join(here, '..', '..', 'engine', 'demo', 'bench-revA.csv'), 'utf8');
const revBCsv = readFileSync(join(here, '..', '..', 'engine', 'demo', 'buck-24v-5v-revB.csv'), 'utf8');
// The demo approved-parts CSV rendered as a Confluence table, the way the library page stores it.
const csvAsTable = (file) => {
  const lines = readFileSync(join(here, '..', '..', 'engine', 'demo', file), 'utf8').trim().split(/\r?\n/);
  const cells = (l) => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).filter((x, i, a) => i < a.length - 1 || x !== '').map((x) => x.replace(/,$/, '').replace(/^"|"$/g, ''));
  const tr = (l, tag) => `<tr>${cells(l).map((c) => `<${tag}>${c}</${tag}>`).join('')}</tr>`;
  return `<table><tbody>${tr(lines[0], 'th')}${lines.slice(1).map((l) => tr(l, 'td')).join('')}</tbody></table>`;
};
const libraryHtml = csvAsTable('approved-parts.csv');
// The demo company derating policy, as the "Derating policy" Confluence page stores it.
const policyHtml = `<p>Approved by the reliability board.</p>${csvAsTable('derating-policy.csv')}`;
const specHtml = readFileSync(join(here, '..', '..', 'engine', 'demo', 'spec-page-storage.html'), 'utf8');

// ---- Fake Jira/Confluence ---------------------------------------------------
const calls = [];
let state;
const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const raw = (status, body) => ({ ok: status < 300, status, json: async () => JSON.parse(body), text: async () => body });

function adfDescription(lines) {
  return { type: 'doc', version: 1, content: lines.map((l) => ({ type: 'paragraph', content: [{ type: 'text', text: l }] })) };
}

function handle(product, path, opts = {}, as = 'user') {
  calls.push({ product, path, as, method: opts.method ?? 'GET', headers: opts.headers, body: typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body });
  if (product === 'jira') {
    // The trigger addresses the issue by id (10001), actions by key (HW-1).
    if (path.startsWith('/rest/api/3/issue/HW-1?') || path.startsWith('/rest/api/3/issue/10001?')) {
      return json(200, {
        id: '10001',
        key: 'HW-1',
        fields: {
          summary: '24 V to 5 V buck stage',
          description: state.descriptionAdf ?? adfDescription(state.description),
          project: { id: '10000' },
          attachment: state.attachments,
          labels: state.labels,
          subtasks: state.subtasks,
          issuelinks: state.links.map((summary) => ({ outwardIssue: { fields: { summary } } })),
        },
      });
    }
    if (path === '/rest/api/3/issue/HW-1/remotelink') return json(200, state.remoteLinks);
    if (path === '/rest/api/3/attachment/content/499?redirect=false') return raw(200, 'meeting notes, nothing to see');
    if (path === '/rest/api/3/attachment/content/500?redirect=false') return raw(200, demoCsv);
    if (path === '/rest/api/3/attachment/content/501?redirect=false') return raw(200, benchCsv);
    if (path === '/rest/api/3/attachment/content/502?redirect=false') return raw(200, revBCsv);
    if (path === '/rest/api/3/issueLink' && opts.method === 'POST') return { ok: true, status: 201, json: async () => ({}), text: async () => '' };
    if (path === '/rest/api/3/issue/HW-1/comment') return json(201, { id: '9001' });
    // Issue properties (the JQL-searchable "hw-review" status).
    const prop = /^\/rest\/api\/3\/issue\/HW-1\/properties\/([\w-]+)$/.exec(path);
    if (prop && opts.method === 'PUT') {
      state.props[prop[1]] = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    }
    if (prop) return state.props[prop[1]] ? json(200, { key: prop[1], value: state.props[prop[1]] }) : json(404, { errorMessages: ['not found'] });
    // Uploads (sample design): remember the file so later reads of the issue see it.
    if (path === '/rest/api/3/issue/HW-1/attachments' && opts.method === 'POST') {
      const buf = Buffer.from(opts.body).toString('utf8');
      const filename = /filename="([^"]+)"/.exec(buf)[1];
      // Multipart part = headers, blank line, file bytes, then the closing boundary.
      const text = buf.slice(buf.indexOf('\r\n\r\n') + 4).replace(/\r\n--[^\r\n]+--\r\n$/, '');
      const id = String(600 + state.attachments.length);
      state.files[id] = text;
      state.attachments.push({ id, filename, size: text.length, created: `2026-12-10T10:0${state.attachments.length}:00.000+0000` });
      return json(200, [{ id, filename }]);
    }
    if (path.startsWith('/rest/api/3/attachment/content/')) {
      const id = /content\/(\d+)/.exec(path)[1];
      if (state.files?.[id] != null) return raw(200, state.files[id]);
    }
    if (path === '/rest/api/3/issue/HW-1' && opts.method === 'PUT') {
      state.descriptionAdf = JSON.parse(opts.body).fields.description;
      return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
    }
    if (path === '/rest/api/3/issuetype/project?projectId=10000') {
      return json(200, [
        { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 },
        { id: '10003', name: 'Subtask', subtask: true, hierarchyLevel: -1 },
        ...(state.hasBugType ? [{ id: '10004', name: 'Bug', subtask: false, hierarchyLevel: 0 }] : []),
      ]);
    }
    if (path === '/rest/api/3/issue' && opts.method === 'POST') return json(201, { key: `HW-${100 + calls.length}` });
  }
  if (product === 'confluence') {
    if (path === '/wiki/api/v2/pages/555?body-format=storage') {
      return json(200, { id: '555', title: 'Power board rev A — Electrical specification', spaceId: state.specSpaceId ?? null, body: { storage: { value: specHtml } }, _links: { webui: '/spaces/ENG/pages/555', base: 'https://demo.atlassian.net/wiki' } });
    }
    // The page a macro sits on (tests set state.macroPage).
    if (path === '/wiki/api/v2/pages/600?body-format=storage' && state.macroPage) {
      return json(200, { id: '600', ...state.macroPage, _links: { webui: '/spaces/ENG/pages/600', base: 'https://demo.atlassian.net/wiki' } });
    }
    // Single-space lookups by id (report space next to the policy / library / spec page).
    // 777 = first global space, 901 = space of the policy page, 902 = space of the library page;
    // any other id behaves like a space the user cannot see.
    const byId = path.match(/^\/wiki\/api\/v2\/spaces\/(\d+)$/);
    if (byId) {
      const known = { 777: { id: '777', key: 'ENG', name: 'Engineering' }, 901: { id: '901', key: 'ENGS', name: 'Engineering standards' }, 902: { id: '902', key: 'LIB', name: 'Component library' } };
      return known[byId[1]] ? json(200, known[byId[1]]) : json(404, { message: 'not found' });
    }
    if (path.startsWith('/wiki/api/v2/spaces')) return json(200, { results: [{ id: '777', key: 'ENG', name: 'Engineering' }] });
    // Title lookup of the approved parts library (absent unless a test adds it).
    if (path.startsWith('/wiki/api/v2/pages?title=Approved%20parts%20library&')) {
      return json(200, {
        results: state.libraryPage ? [{ id: '888', title: 'Approved parts library', spaceId: '902', body: { storage: { value: libraryHtml } }, _links: { webui: '/spaces/ENG/pages/888' } }] : [],
        _links: { base: 'https://demo.atlassian.net/wiki' },
      });
    }
    // Title lookup of the company derating policy (absent unless a test adds it).
    if (path.startsWith('/wiki/api/v2/pages?title=Derating%20policy&')) {
      return json(200, {
        results: state.policyPage ? [{ id: '889', title: 'Derating policy', spaceId: '901', body: { storage: { value: policyHtml } }, _links: { webui: '/spaces/ENG/pages/889' } }] : [],
        _links: { base: 'https://demo.atlassian.net/wiki' },
      });
    }
    if (path === '/wiki/api/v2/pages') {
      return json(200, { id: '12345', title: JSON.parse(opts.body).title, _links: { webui: '/spaces/ENG/pages/12345', base: 'https://demo.atlassian.net/wiki' } });
    }
  }
  return json(404, { error: `unexpected ${product} ${path}` });
}

mock.module('@forge/api', {
  exports: {
    default: {
      asUser: () => ({
        requestJira: async (path, opts) => handle('jira', path, opts, 'user'),
        requestConfluence: async (path, opts) => handle('confluence', path, opts, 'user'),
      }),
      asApp: () => ({
        requestJira: async (path, opts) => handle('jira', path, opts, 'app'),
        requestConfluence: async (path, opts) => handle('confluence', path, opts, 'app'),
      }),
    },
    // The running function's app and environment (tests can make it throw via state.noAppContext).
    getAppContext: () => {
      if (state.noAppContext) throw new Error('no app context');
      return { appAri: { appId: 'app-1' }, environmentAri: { environmentId: 'env-1' }, environmentType: 'DEVELOPMENT' };
    },
    route: (strings, ...values) => strings.reduce((acc, s, i) => acc + s + (i < values.length ? encodeURIComponent(values[i]) : ''), ''),
  },
});

const handlers = await import('../src/index.js');
// "Read-only" = no change to issue content: reads, plus the app's own JQL status property.
const readOnly = (c) => c.method === 'GET' || c.path.endsWith('/properties/hw-review');
const ctx = { context: { cloudId: 'c', jira: { issueKey: 'HW-1', url: 'https://demo.atlassian.net/browse/HW-1' } } };

beforeEach(() => {
  calls.length = 0;
  state = {
    description: ['Review before layout', 'Topology: buck', 'Vin: 18-36 V', 'Vout: 5 V', 'Iout: 6 A', 'fsw: 400 kHz', 'Ambient max: 60 °C', 'Efficiency min: 92 %', 'Efficiency min load: 50 %', 'Output ripple max: 50 mV', 'Vout tolerance: ±2 %', 'Component temp max: 105 °C'],
    attachments: [
      { id: '499', filename: 'notes.txt', size: 10, created: '2026-12-01T10:00:00.000+0000' },
      { id: '500', filename: 'power-bom.csv', size: demoCsv.length, created: '2026-12-05T10:00:00.000+0000' },
      // Newest attachment, deliberately without "bom"/"test" in its name: classification is by content.
      { id: '501', filename: 'scope-export-0612.csv', size: benchCsv.length, created: '2026-12-06T10:00:00.000+0000' },
    ],
    subtasks: [],
    links: [],
    remoteLinks: [],
    hasBugType: true,
    files: {},
    descriptionAdf: null,
    labels: [],
    props: {},
  };
});

// ---- Tests -----------------------------------------------------------------
test('run-design-review reads the issue, downloads the BOM and returns findings', async () => {
  const r = await handlers.runDesignReview({ ...ctx });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.issueKey, 'HW-1');
  assert.equal(r.bomSource, 'attachment power-bom.csv');
  assert.equal(r.status, 'FAIL');
  assert.equal(r.designParameters.vinMax, 36);
  assert.ok(r.findings.some((f) => f.ref === 'Q1' && f.check === 'voltage' && f.severity === 'critical'));
  assert.match(r.markdown, /Design review: FAIL/);
  assert.ok(calls.every(readOnly), 'review is read-only');
});

test('designParams input overrides the description', async () => {
  const r = await handlers.runDesignReview({ ...ctx, designParams: 'Vin: 18-30 V; Iout: 4 A' });
  assert.equal(r.designParameters.vinMax, 30);
  assert.equal(r.designParameters.iout, 4);
  assert.ok(!r.findings.some((f) => f.ref === 'Q1' && f.check === 'voltage' && f.severity === 'critical'), '30 V * 1.15 = 34.5 V < 40 V');
});

test('pasted BOM works without an issue', async () => {
  const r = await handlers.runDesignReview({ context: {}, bomCsv: demoCsv, designParams: 'Topology: buck\nVin: 18-36 V\nVout: 5 V\nIout: 6 A\nfsw: 400 kHz' });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.bomSource, 'pasted in chat');
  // No Jira access at all; the only call is the read-only parts-library lookup in Confluence.
  assert.equal(calls.filter((c) => c.product === 'jira').length, 0);
  assert.ok(calls.every(readOnly));
});

test('missing BOM attachment gives an actionable error', async () => {
  state.attachments = [];
  const r = await handlers.runDesignReview({ ...ctx });
  assert.match(r.error, /no BOM CSV attachment/);
});

test('design review picks the BOM by content even when bench data is newer', async () => {
  const r = await handlers.runDesignReview({ ...ctx });
  assert.equal(r.bomSource, 'attachment power-bom.csv');
});

test('check-test-results finds failures, uses the BOM for the model gap, and is read-only', async () => {
  const r = await handlers.checkTestResults({ ...ctx });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.source, 'attachment scope-export-0612.csv');
  assert.equal(r.bomSource, 'attachment power-bom.csv');
  assert.equal(r.status, 'FAIL');
  assert.equal(r.operatingPoints, 12);
  assert.ok(r.findings.some((f) => f.check === 'temperature' && /R5/.test(f.where) && f.severity === 'critical'));
  assert.ok(r.modelComparison.gapPoints > 2);
  assert.match(r.markdown, /Bench test check: FAIL/);
  assert.ok(calls.every(readOnly));
});

test('requirements come from a Confluence spec page linked to the issue', async () => {
  // The description now only holds roles; every electrical requirement lives in the spec.
  state.description = ['Power stage review', 'High-side FET: Q1', 'Low-side FET: Q2', 'Power inductor: L1', 'Input caps: C1-C4', 'Output caps: C5-C7', 'Snubber C: C8', 'Snubber R: R5', 'Vin max: 30 V'];
  state.remoteLinks = [
    { object: { url: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/999/Meeting+notes', title: 'Meeting notes' }, application: { type: 'com.atlassian.confluence' } },
    { object: { url: 'https://demo.atlassian.net/wiki/pages/viewpage.action?pageId=555', title: 'Power board rev A — Electrical specification' }, application: { type: 'com.atlassian.confluence' } },
  ];
  const r = await handlers.runDesignReview({ ...ctx });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.specPage.id, '555');
  assert.equal(r.designParameters.vinMin, 18); // from the spec table
  assert.equal(r.designParameters.vinMax, 30); // the issue description overrides the spec
  assert.equal(r.requirementSources.vinMin, 'spec page "Power board rev A — Electrical specification"');
  assert.equal(r.requirementSources.vinMax, 'HW-1 description');
  assert.equal(r.requirementSources.efficiencyMin, 'spec page "Power board rev A — Electrical specification"');
  assert.equal(r.status, 'FAIL');
});

test('an explicit specPage URL wins and a broken spec only warns', async () => {
  const ok = await handlers.checkTestResults({ ...ctx, specPage: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/555/Spec' });
  assert.equal(ok.specPage.title, 'Power board rev A — Electrical specification');
  const bad = await handlers.runDesignReview({ ...ctx, specPage: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/404/Missing' });
  assert.equal(bad.error, undefined);
  assert.ok(bad.warnings.some((w) => /Could not read the Confluence spec page 404/.test(w)));
});

test('missing bench data gives an actionable error', async () => {
  state.attachments = state.attachments.filter((a) => a.id !== '501');
  const r = await handlers.checkTestResults({ ...ctx });
  assert.match(r.error, /no bench-measurement CSV/);
});

test('publish-test-report creates a page and a comment listing the grouped bugs', async () => {
  const r = await handlers.publishTestReport({ ...ctx, spaceKey: 'ENG' });
  assert.equal(r.error, undefined, r.error);
  const page = calls.find((c) => c.path === '/wiki/api/v2/pages');
  assert.match(page.body.title, /^Bench test check — HW-1 — /);
  assert.match(page.body.body.value, /Measured vs loss model/);
  const comment = JSON.stringify(calls.find((c) => c.path === '/rest/api/3/issue/HW-1/comment').body.body);
  assert.match(comment, /R5 over 105 °C at max ambient/);
});

test('file-test-failure-bugs files linked Bugs once, then skips duplicates', async () => {
  const first = await handlers.fileTestFailureBugs({ ...ctx });
  assert.equal(first.error, undefined, first.error);
  assert.equal(first.created.length, 4);
  assert.ok(first.created.every((c) => c.type === 'Bug'));
  const posts = calls.filter((c) => c.path === '/rest/api/3/issue' && c.method === 'POST');
  assert.ok(posts.every((p) => p.body.fields.issuetype.id === '10004' && !p.body.fields.parent));
  const links = calls.filter((c) => c.path === '/rest/api/3/issueLink');
  assert.equal(links.length, 4);
  assert.equal(links[0].body.type.name, 'Relates');
  assert.equal(links[0].body.outwardIssue.key, 'HW-1');

  state.links = first.created.map((c) => c.summary);
  calls.length = 0;
  const second = await handlers.fileTestFailureBugs({ ...ctx });
  assert.equal(second.created.length, 0);
  assert.equal(second.skipped.length, 4);
});

test('reports go next to the policy page when no space is named; library space is next in line', async () => {
  state.policyPage = true;
  state.libraryPage = true;
  const r = await handlers.publishReviewReport({ ...ctx });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.space, 'ENGS');
  assert.equal(calls.find((c) => c.path === '/wiki/api/v2/pages' && c.method === 'POST').body.spaceId, '901');
  // The space ids stay internal: the agent sees the pages, not where they live.
  assert.equal(JSON.stringify(r).includes('902'), false);

  calls.length = 0;
  state.policyPage = false;
  const lib = await handlers.publishReviewReport({ ...ctx });
  assert.equal(lib.space, 'LIB');
});

test('report space: spec page first, unreadable spaces skipped, named space and fallback', async () => {
  state.policyPage = true;
  // The spec page lives in a space the user cannot see (404) → skipped, policy space used.
  state.specSpaceId = '903';
  const spec = await handlers.publishReviewReport({ ...ctx, specPage: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/555/Spec' });
  assert.equal(spec.space, 'ENGS');
  // A readable spec space wins over the policy space.
  state.specSpaceId = '902';
  const specOk = await handlers.publishTestReport({ ...ctx, specPage: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/555/Spec' });
  assert.equal(specOk.error, undefined, specOk.error);
  assert.equal(specOk.space, 'LIB');
  // A space the user named always wins (revision report: needs rev A + rev B attached).
  withRevisions();
  const named = await handlers.publishRevisionComparison({ ...ctx, spaceKey: 'ENG' });
  assert.equal(named.error, undefined, named.error);
  assert.equal(named.space, 'ENG');
  // No policy, library or spec page → first global space, as before.
  state.policyPage = false;
  state.specSpaceId = undefined;
  const plain = await handlers.publishReviewReport({ ...ctx });
  assert.equal(plain.space, 'ENG');
});

test('file-test-failure-bugs falls back to sub-tasks without a Bug type', async () => {
  state.hasBugType = false;
  const r = await handlers.fileTestFailureBugs({ ...ctx });
  assert.equal(r.created.length, 4);
  const posts = calls.filter((c) => c.path === '/rest/api/3/issue' && c.method === 'POST');
  assert.ok(posts.every((p) => p.body.fields.issuetype.id === '10003' && p.body.fields.parent.key === 'HW-1'));
  assert.equal(calls.filter((c) => c.path === '/rest/api/3/issueLink').length, 0);
});

test('publish-review-report creates a storage-format page and an ADF comment', async () => {
  const r = await handlers.publishReviewReport({ ...ctx, spaceKey: 'ENG' });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.page.url, 'https://demo.atlassian.net/wiki/spaces/ENG/pages/12345');
  assert.equal(r.commentId, '9001');
  const page = calls.find((c) => c.path === '/wiki/api/v2/pages');
  assert.equal(page.body.spaceId, '777');
  assert.equal(page.body.body.representation, 'storage');
  assert.match(page.body.body.value, /ac:name="status"/);
  const comment = calls.find((c) => c.path === '/rest/api/3/issue/HW-1/comment');
  assert.equal(comment.body.body.type, 'doc');
  const link = JSON.stringify(comment.body.body);
  assert.ok(link.includes('https://demo.atlassian.net/wiki/spaces/ENG/pages/12345'));
});

test('create-finding-subtasks creates one sub-task per critical/major finding and skips duplicates', async () => {
  const first = await handlers.createFindingSubtasks({ ...ctx });
  assert.equal(first.error, undefined, first.error);
  assert.ok(first.created.length >= 4);
  const posts = calls.filter((c) => c.path === '/rest/api/3/issue' && c.method === 'POST');
  assert.equal(posts.length, first.created.length);
  assert.equal(posts[0].body.fields.issuetype.id, '10003');
  assert.equal(posts[0].body.fields.parent.key, 'HW-1');
  assert.equal(posts[0].body.fields.description.type, 'doc');

  // Second run: the issue now already has those sub-tasks.
  state.subtasks = first.created.map((c) => ({ key: c.key, fields: { summary: c.summary } }));
  calls.length = 0;
  const second = await handlers.createFindingSubtasks({ ...ctx });
  assert.equal(second.created.length, 0);
  assert.equal(second.skipped.length, first.created.length);
});

test('issue panel data: both sections from one context load, chart rows, read-only', async () => {
  const d = await handlers.loadPanelData('HW-1');
  assert.equal(d.issueKey, 'HW-1');
  assert.equal(d.review.status, 'FAIL');
  assert.equal(d.review.source, 'attachment power-bom.csv');
  assert.ok(d.review.findings.some((f) => f.ref.startsWith('Q1') && f.check === 'voltage' && f.severity === 'critical'));
  assert.ok(d.review.findings.every((f) => f.severity !== 'pass'));
  assert.equal(d.tests.status, 'FAIL');
  assert.equal(d.tests.pointCount, 12);
  // Chart rows are [load label, efficiency %, series]; measured curves for every Vin plus model points.
  assert.ok(d.tests.chart.length >= 12);
  for (const [x, y, s] of d.tests.chart) {
    assert.match(x, /^[\d.]+ A$/);
    assert.ok(y > 50 && y < 100, `efficiency ${y} %`);
    assert.match(s, /^(Measured|Model) [\d.]+ V$/);
  }
  assert.ok(d.tests.chart.some((r) => r[2].startsWith('Model')));
  assert.ok(d.tests.modelGap.points > 2);
  // Measured and model curves of one Vin get one colour family; every series has a colour.
  const pal = Object.fromEntries(d.tests.chartPalette.map((p) => [p.key, p.value]));
  assert.equal(new Set(d.tests.chart.map((r) => r[2])).size, d.tests.chartPalette.length);
  assert.equal(pal['Measured 18 V'], '#0C66E4');
  assert.equal(pal['Model 18 V'], '#85B8FF');
  // Findings carry "stress → rating" values, e.g. Q1 Vds 41.4 V against a 40 V part.
  const q1 = d.review.findings.find((f) => f.ref.startsWith('Q1') && f.check === 'voltage');
  assert.match(q1.values, /V → 40 V$/);
  // Bench findings are grouped: R5 appears once, with its share of operating points.
  const r5 = d.tests.findings.filter((f) => f.ref.startsWith('R5'));
  assert.equal(r5.length, 1);
  assert.match(r5[0].ref, /^R5 · 4 of 12 points \(worst Vin [\d.]+ V, Iout [\d.]+ A\)$/);
  assert.equal(r5[0].severity, 'critical');
  assert.ok(d.tests.findings.filter((f) => f.check !== 'model-gap').every((f) => f.ref.includes(' of ')));
  assert.equal(d.tests.findings.find((f) => f.check === 'model-gap').ref, 'Vin 36 V, Iout 3 A');
  // Only one issue fetch and one download per attachment: the context is shared.
  assert.equal(calls.filter((c) => c.path.startsWith('/rest/api/3/issue/HW-1?')).length, 1);
  assert.equal(calls.filter((c) => c.path.includes('/attachment/content/501')).length, 1);
  assert.ok(calls.every(readOnly));
  // The whole view model must be plain JSON for the UI Kit bridge.
  assert.deepEqual(JSON.parse(JSON.stringify(d)), d);
});

test('issue panel data without bench data still shows the design review', async () => {
  state.attachments = state.attachments.filter((a) => a.id !== '501');
  const d = await handlers.loadPanelData('HW-1');
  assert.equal(d.review.status, 'FAIL');
  assert.equal(d.tests, null);
});

test('issue panel resolver reads the issue key from the extension context', async () => {
  const ok = await handlers.panelHandler({ call: { functionKey: 'getPanelData', payload: {} }, context: { extension: { issue: { key: 'HW-1' } } } });
  assert.equal(ok.issueKey, 'HW-1');
  const bad = await handlers.panelHandler({ call: { functionKey: 'getPanelData', payload: {} }, context: { extension: {} } });
  assert.match(bad.error, /which issue/);
});

// ---- BOM revisions -----------------------------------------------------------
function withRevisions() {
  state.attachments = [
    { id: '500', filename: 'power-bom-revA.csv', size: demoCsv.length, created: '2026-12-05T10:00:00.000+0000' },
    { id: '501', filename: 'scope-export-0612.csv', size: benchCsv.length, created: '2026-12-06T10:00:00.000+0000' },
    { id: '502', filename: 'power-bom-revB.csv', size: revBCsv.length, created: '2026-12-07T10:00:00.000+0000' },
  ];
  // Sub-tasks as create-finding-subtasks wrote them for rev A.
  state.subtasks = [
    { key: 'HW-11', fields: { summary: '[CRITICAL] Q1: voltage — 104% of rating', status: { name: 'To Do' } } },
    { key: 'HW-12', fields: { summary: '[CRITICAL] R5: power — 244% of rating', status: { name: 'In Progress' } } },
    { key: 'HW-13', fields: { summary: '[MAJOR] L1: isat — 97% of rating', status: { name: 'To Do' } } },
    { key: 'HW-14', fields: { summary: '[MAJOR] C1,C2,C3: voltage — 72% of rating', status: { name: 'To Do' } } },
  ];
}

test('pickRevisionPair uses revX labels, then upload order, and honours explicit names', () => {
  const f = (filename, created) => ({ kind: 'bom', attachment: { filename, created }, text: filename });
  // Newest first, as loadCsvAttachments returns them; labels beat upload order.
  const labelled = [f('bom-revA-fixed.csv', '3'), f('bom-revC.csv', '2'), f('bom-revB.csv', '1')];
  let p = handlers.pickRevisionPair(labelled);
  assert.equal(p.before.attachment.filename, 'bom-revB.csv');
  assert.equal(p.after.attachment.filename, 'bom-revC.csv');
  p = handlers.pickRevisionPair([f('bom_rev10.csv', '1'), f('bom_rev9.csv', '2')]);
  assert.equal(p.after.attachment.filename, 'bom_rev10.csv', 'numeric revisions sort numerically');
  p = handlers.pickRevisionPair([f('new.csv', '2'), f('old.csv', '1')]);
  assert.equal(p.before.attachment.filename, 'old.csv');
  p = handlers.pickRevisionPair(labelled, { oldFileName: 'bom-revA-fixed.csv', newFileName: 'bom-revB.csv' });
  assert.equal(p.before.attachment.filename, 'bom-revA-fixed.csv');
  assert.equal(handlers.pickRevisionPair([f('only.csv', '1')]), null);
  assert.throws(() => handlers.pickRevisionPair(labelled, { oldFileName: 'nope.csv' }), /not found: nope.csv/);
});

test('compare-bom-revisions: resolved findings map to sub-tasks, the cost-down D1 is new, read-only', async () => {
  withRevisions();
  const r = await handlers.compareBomRevisions({ ...ctx });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.before, 'power-bom-revA.csv');
  assert.equal(r.after, 'power-bom-revB.csv');
  assert.equal(r.verdict, 'REGRESSIONS');
  assert.deepEqual(r.tally, { resolved: 3, new: 1, regressed: 0, improved: 0, open: 3 });
  assert.deepEqual(r.subtasksThatCanBeClosed.map((s) => s.key).sort(), ['HW-11', 'HW-12', 'HW-14']);
  assert.equal(r.findings.find((f) => f.ref === 'L1' && f.check === 'isat').subtask, 'HW-13');
  assert.equal(r.findings[0].ref, 'D1');
  assert.deepEqual(r.bomChanges.added, [{ ref: 'C9', part: 'DEMO-MLCC-100N-100V-0603' }]);
  assert.match(r.markdown, /BOM revision check: New or worse findings/);
  assert.ok(calls.every(readOnly));
});

test('with two BOM revisions the design review uses the latest one', async () => {
  withRevisions();
  const r = await handlers.runDesignReview({ ...ctx });
  assert.equal(r.bomSource, 'attachment power-bom-revB.csv');
  assert.ok(!r.findings.some((f) => f.ref === 'Q1' && f.check === 'voltage'));
});

test('compare-bom-revisions with one BOM explains what to attach', async () => {
  const r = await handlers.compareBomRevisions({ ...ctx });
  assert.match(r.error, /needs two BOM CSV attachments/);
});

test('publish-revision-comparison writes one page and one comment naming closable sub-tasks', async () => {
  withRevisions();
  const r = await handlers.publishRevisionComparison({ ...ctx, spaceKey: 'ENG' });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.page.id, '12345');
  const writes = calls.filter((c) => c.method === 'POST');
  assert.equal(writes.length, 2, 'only the page and the comment are written; no issue is transitioned');
  const page = writes.find((c) => c.path === '/wiki/api/v2/pages');
  assert.match(page.body.title, /^BOM revision check — HW-1 — /);
  assert.match(page.body.body.value, /HW-11 \(To Do\) — can be closed/);
  const comment = JSON.stringify(writes.find((c) => c.path === '/rest/api/3/issue/HW-1/comment').body);
  assert.match(comment, /NEW FINDINGS/);
  assert.match(comment, /HW-12 can be closed/);
  assert.match(comment, /D1 voltage — major/);
});

test('issue panel shows the revision tab when two BOM revisions are attached', async () => {
  withRevisions();
  const d = await handlers.loadPanelData('HW-1');
  assert.equal(d.review.source, 'attachment power-bom-revB.csv');
  assert.equal(d.revision.verdict, 'REGRESSIONS');
  assert.equal(d.revision.before.label, 'power-bom-revA.csv');
  assert.equal(d.revision.before.counts.critical, 2);
  assert.equal(d.revision.after.counts.critical, 0);
  assert.equal(d.revision.findings.find((f) => f.ref === 'Q1').subtask, 'HW-11 (can close)');
  assert.ok(d.revision.bomChanges.some((c) => c.ref === 'D1' && /vRated 100 V → 40 V/.test(c.what)));
  const single = (withRevisions(), state.attachments.splice(2, 1), await handlers.loadPanelData('HW-1'));
  assert.equal(single.revision, null);
});

// ---- Attachment trigger ------------------------------------------------------
const attachmentEvent = (id, fileName, size = 2000) => ({
  eventType: 'avi:jira:created:attachment',
  selfGenerated: false,
  attachment: { id, issueId: '10001', fileName, size: String(size), mimeType: 'text/csv', createDate: '2026-12-07T12:00:00.000Z', author: { accountId: 'u-1' } },
});
const postedComment = () => {
  const writes = calls.filter((c) => c.method === 'POST');
  assert.equal(writes.length, 1, 'exactly one write: the comment');
  assert.equal(writes[0].path, '/rest/api/3/issue/HW-1/comment');
  assert.equal(writes[0].as, 'app', 'the trigger acts as the app');
  return JSON.stringify(writes[0].body);
};

test('trigger: a first BOM gets a design review comment, as the app, without a Confluence page', async () => {
  state.attachments = state.attachments.filter((a) => a.id !== '501');
  const r = await handlers.onAttachmentCreated(attachmentEvent('500', 'power-bom.csv'));
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual([r.issueKey, r.kind], ['HW-1', 'review']);
  const body = postedComment();
  assert.match(body, /HW design review/);
  assert.match(body, /Automatic check by HW Review after power-bom.csv was attached/);
  assert.ok(!calls.some((c) => c.product === 'confluence' && c.method === 'POST'));
  assert.ok(calls.every((c) => c.as === 'app'));
});

test('trigger: a second BOM revision gets a revision comparison naming closable sub-tasks', async () => {
  withRevisions();
  const r = await handlers.onAttachmentCreated(attachmentEvent('502', 'power-bom-revB.csv'));
  assert.equal(r.kind, 'revision');
  const body = postedComment();
  assert.match(body, /BOM revision check/);
  assert.match(body, /power-bom-revA.csv → power-bom-revB.csv/);
  assert.match(body, /HW-11 can be closed/);
});

test('trigger: bench data gets a bench test comment', async () => {
  const r = await handlers.onAttachmentCreated(attachmentEvent('501', 'scope-export-0612.csv'));
  assert.equal(r.kind, 'tests');
  assert.match(postedComment(), /Bench test check/);
});

test('trigger ignores other files, self-generated events and unrecognised CSVs without writing', async () => {
  assert.match((await handlers.onAttachmentCreated(attachmentEvent('900', 'photo.png'))).skipped, /not a CSV/);
  assert.match((await handlers.onAttachmentCreated({ ...attachmentEvent('500', 'power-bom.csv'), selfGenerated: true })).skipped, /self-generated/);
  assert.match((await handlers.onAttachmentCreated(attachmentEvent('500', 'huge.csv', 5e6))).skipped, /too large/);
  state.attachments.push({ id: '499', filename: 'notes.csv', size: 10, created: '2026-12-07T10:00:00.000+0000' });
  assert.match((await handlers.onAttachmentCreated(attachmentEvent('499', 'notes.csv'))).skipped, /neither a BOM nor bench data/);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
});

// ---- Approved parts library --------------------------------------------------
test('suggest-replacements without a library page explains how to create one', async () => {
  const r = await handlers.suggestReplacementParts({ ...ctx });
  assert.match(r.error, /No approved parts library found.*"Approved parts library"/);
});

test('suggest-replacements proposes verified parts from the Confluence library, read-only', async () => {
  state.libraryPage = true;
  const r = await handlers.suggestReplacementParts({ ...ctx });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.partsLibrary.page.title, 'Approved parts library');
  assert.equal(r.partsLibrary.parts, 27);
  const q1 = r.suggestions.find((s) => s.ref === 'Q1');
  assert.equal(q1.replacements[0].partNumber, 'DEMO-NFET-60V-7M');
  assert.match(q1.replacements[0].margins, /voltage 69 %/);
  assert.equal(r.suggestions.find((s) => s.ref === 'R5').replacements[0].partNumber, 'DEMO-RES-2R2-2010');
  assert.match(r.markdown, /Replacement suggestions/);
  assert.ok(calls.every(readOnly));
});

test('with a library, the review reports it and the panel names replacements in Fix', async () => {
  state.libraryPage = true;
  const r = await handlers.runDesignReview({ ...ctx });
  assert.equal(r.partsLibrary.parts, 27);
  const d = await handlers.loadPanelData('HW-1');
  assert.equal(d.review.library.title, 'Approved parts library');
  assert.equal(d.review.replacementCount, 4);
  const q1 = d.review.findings.find((f) => f.ref.startsWith('Q1') && f.check === 'voltage');
  assert.match(q1.fix, /^→ DEMO-NFET-60V-7M \(60 V/);
});

test('publish-review-report adds a "Suggested replacements" section when a library exists', async () => {
  state.libraryPage = true;
  const r = await handlers.publishReviewReport({ ...ctx, spaceKey: 'ENG' });
  assert.equal(r.error, undefined, r.error);
  const page = calls.find((c) => c.path === '/wiki/api/v2/pages' && c.method === 'POST');
  assert.match(page.body.body.value, /<h2>Suggested replacements<\/h2>/);
  assert.match(page.body.body.value, /DEMO-NFET-60V-7M/);
  assert.match(page.body.body.value, /href="https:\/\/demo.atlassian.net\/wiki\/spaces\/ENG\/pages\/888"/);
});

test('analyze-headroom sweeps Iout, Vin and Ta and names the first part to hit its limit, read-only', async () => {
  const r = await handlers.analyzeDesignHeadroom({ ...ctx });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.topology, 'buck');
  assert.deepEqual(r.variables.map((v) => v.variable), ['Output current', 'Input voltage (max)', 'Input voltage (min)', 'Ambient temperature']);
  const iout = r.variables[0];
  assert.equal(iout.limitingPart, 'L1');
  assert.equal(iout.firstLimitAt, 4.81);
  assert.equal(iout.status, 'below-spec');
  assert.ok(r.overLimitAtSpec.includes('L1 isat'));
  assert.match(r.markdown, /\| Output current \| 6 A \| 4\.81 A \| L1 \(Isat\) \| −20 % \|/);
  assert.ok(calls.every(readOnly));
});

test('issue panel has a Headroom section with a table row and a chart per condition', async () => {
  const d = await handlers.loadPanelData('HW-1');
  const h = d.headroom;
  assert.equal(h.error, undefined, h.error);
  assert.deepEqual(h.rows.map((r) => r.key), ['iout', 'vinMax', 'vinMin', 'ta']);
  const iout = h.rows[0];
  assert.deepEqual([iout.spec, iout.limit, iout.who, iout.margin, iout.state], ['6 A', '4.81 A', 'L1 Isat', '−20 %', 'below']);
  assert.equal(h.rows.find((r) => r.key === 'ta').state, 'ok');
  // No part reaches a limit down to the end of the Vin min sweep: worded as such, margin as a bound.
  const vinMin = h.rows.find((r) => r.key === 'vinMin');
  assert.deepEqual([vinMin.limit, vinMin.who, vinMin.margin, vinMin.state], ['none down to 5.25 V', '—', '> +71 %', 'ok']);
  assert.equal(h.defaultChart, 'iout');
  const chart = h.charts.iout;
  // [x label, % of limit, series]; the grey limit line is a series of its own at 100 %.
  assert.ok(chart.data.every((row) => row.length === 3 && typeof row[1] === 'number'));
  assert.ok(chart.data.some((row) => row[2] === 'Derating limit' && row[1] === 100));
  assert.ok(chart.data.some((row) => row[2] === 'L1 Isat'));
  assert.ok(chart.data.some((row) => row[0] === '6 A'), 'the spec point is always on the x axis');
  assert.deepEqual(new Set(chart.palette.map((p) => p.key)), new Set(chart.data.map((row) => row[2])));
  // x labels ascend (the Vin min sweep runs downward but is drawn left to right).
  const xs = [...new Set(h.charts.vinMin.data.map((row) => parseFloat(row[0])))];
  assert.deepEqual(xs, [...xs].sort((a, b) => a - b));
});

test('loss-breakdown names the biggest loss and its lever, per corner and vs load, read-only', async () => {
  const r = await handlers.analyzeLosses({ ...ctx });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.worstCorner.vin, 36);
  assert.equal(r.biggestLoss.item, 'L1 copper (DCR)');
  assert.match(r.biggestLoss.lever, /lower-DCR inductor/);
  assert.equal(r.corners.length, 2);
  assert.ok(r.corners[1].items.some((x) => x.item === 'Q1 switching'));
  assert.equal(r.efficiencyVsLoad.length, 10);
  assert.match(r.markdown, /Loss breakdown/);
  assert.ok(calls.every(readOnly));
});

test('issue panel has a Losses section: table, corner chart and load chart rows', async () => {
  const d = await handlers.loadPanelData('HW-1');
  const l = d.losses;
  assert.equal(l.error, undefined, l.error);
  assert.equal(l.headline.label, 'L1 copper (DCR)');
  assert.equal(l.headline.vin, '36 V');
  assert.deepEqual(l.corners.map((c) => c.name), ['Vin 18 V', 'Vin 36 V']);
  assert.equal(l.rows[0].label, 'L1 copper (DCR)');
  assert.equal(l.rows[0].values.length, 2);
  for (const chart of [l.cornerChart, l.loadChart]) {
    assert.ok(chart.length > 0);
    assert.ok(chart.every((row) => typeof row.x === 'string' && typeof row.loss === 'string' && Number.isFinite(row.w)));
  }
  assert.equal(new Set(l.loadChart.map((row) => row.x)).size, 10);
  assert.match(l.loadChart[0].x, /^10 % \(600 mA\)$/);
});

test('publish-review-report adds a "Loss breakdown" section', async () => {
  const r = await handlers.publishReviewReport({ ...ctx, spaceKey: 'ENG' });
  assert.equal(r.error, undefined, r.error);
  const page = calls.find((c) => c.path === '/wiki/api/v2/pages' && c.method === 'POST');
  assert.match(page.body.body.value, /<h2>Loss breakdown<\/h2>/);
});

test('publish-review-report adds a "Design headroom" section', async () => {
  const r = await handlers.publishReviewReport({ ...ctx, spaceKey: 'ENG' });
  assert.equal(r.error, undefined, r.error);
  const page = calls.find((c) => c.path === '/wiki/api/v2/pages' && c.method === 'POST');
  assert.match(page.body.body.value, /<h2>Design headroom<\/h2>/);
  assert.match(page.body.body.value, /L1 Isat reaches its derating limit at 4\.81 A/);
});

// ---- Company derating policy ------------------------------------------------
test('without a "Derating policy" page the built-in profile applies and the agent is told how to add one', async () => {
  const r = await handlers.runDesignReview({ ...ctx });
  assert.equal(r.profile, 'Industrial');
  assert.equal(r.deratingPolicy.page, null);
  assert.match(r.deratingPolicy.hint, /No "Derating policy" page found/);
  assert.ok(!r.warnings.some((w) => /derating policy/i.test(w)), r.warnings.join('\n'));
});

test('a "Derating policy" page tightens the limits in every review and the panel links it', async () => {
  state.policyPage = true;
  const r = await handlers.runDesignReview({ ...ctx });
  assert.equal(r.profile, 'Industrial + Derating policy');
  assert.equal(r.deratingPolicy.page.title, 'Derating policy');
  assert.equal(r.deratingPolicy.rules, 30);
  assert.ok(r.deratingPolicy.changedLimits > 0);
  assert.ok(r.warnings.some((w) => /Derating limits from Derating policy: .*inductor Isat 80 % → 75 %/.test(w)));
  // The 6.3 V polymer on the 5 V rail (79 %) is fine under Industrial (80 %) but not under the policy (70 %).
  assert.ok(r.findings.some((f) => f.ref === 'C7' && f.check === 'voltage' && f.severity === 'major'));
  const d = await handlers.loadPanelData('HW-1');
  assert.equal(d.review.policy.title, 'Derating policy');
  assert.ok(d.review.policy.changes.includes('polymer capacitor voltage 80 % → 70 %'));
  assert.equal(d.review.profile, 'Industrial + Derating policy');
  // The headroom sweep uses the same limits: L1 runs out at 75 % of Isat instead of 80 %.
  assert.equal(d.headroom.rows[0].limit, '4.46 A');
});

test('an explicit policyPage that is not a page link only warns', async () => {
  const r = await handlers.runDesignReview({ ...ctx, policyPage: 'the usual one' });
  assert.equal(r.error, undefined);
  assert.ok(r.warnings.some((w) => /Could not read a Confluence page id from "the usual one"/.test(w)));
});

test('calculate-trace-width returns IPC-2221 width and checks an existing trace', async () => {
  const r = await handlers.calculateTraceWidth({ currentA: 5, actualWidthMm: 1.0 });
  assert.ok(r.requiredWidthMm > 1.5 && r.requiredWidthMm < 3);
  assert.equal(r.verdict, 'TOO NARROW');
  const bad = await handlers.calculateTraceWidth({ currentA: -1 });
  assert.match(bad.error, /positive/);
});

// ---- Confluence macro "HW review status" -------------------------------------
test('issueKeysOnPage: Jira macros, then issue links, then the title, then plain text', () => {
  const keys = handlers.issueKeysOnPage({
    title: 'HW design review — HW-7 — 2026-12-07',
    storage:
      '<p>UTF-8 export, IPC-2221 widths, see HW-9.</p><a href="https://demo.atlassian.net/browse/HW-5">issue</a>' +
      '<ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">HW-3</ac:parameter></ac:structured-macro>' +
      '<ac:image ac:alt="IMG-1234"/>',
  });
  // Standards and encodings (UTF-8, IPC-2221) are not keys; attribute values do not count.
  assert.deepEqual(keys, ['HW-3', 'HW-5', 'HW-7', 'HW-9']);
  assert.deepEqual(handlers.issueKeysOnPage({ title: 'Approved parts library', storage: '<p>No issues here.</p>' }), []);
});

test('macro with an issue key: live verdict, open critical/major findings only, chosen sections, read-only', async () => {
  withRevisions();
  const d = await handlers.loadMacroData({ config: { issueKey: ' hw-1 ', sections: ['findings', 'headroom', 'revision'] } });
  assert.equal(d.error, undefined, d.error);
  assert.equal(d.issueKey, 'HW-1');
  assert.equal(d.keySource, 'config');
  assert.equal(d.summary, '24 V to 5 V buck stage');
  // The latest BOM revision is reviewed, as in the panel.
  assert.equal(d.review.source, 'attachment power-bom-revB.csv');
  assert.ok(['FAIL', 'PASS_WITH_WARNINGS', 'PASS'].includes(d.review.status));
  assert.ok(d.findings.rows.length <= 8);
  assert.ok(d.findings.rows.every((f) => f.severity === 'critical' || f.severity === 'major'));
  assert.equal(d.findings.rows.length + d.findings.more, d.review.counts.critical + d.review.counts.major);
  assert.ok(d.headroom.rows.some((r) => r.key === 'iout'));
  assert.ok(['REGRESSIONS', 'IMPROVED_STILL_OPEN', 'ALL_RESOLVED'].includes(d.revision.verdict));
  // Sections left out of the config are not computed into the response.
  assert.equal(d.losses, null);
  assert.equal(d.tests, null);
  // No charts or full tables: the macro gets a small payload.
  assert.equal(d.headroom.charts, undefined);
  assert.ok(JSON.stringify(d).length < 8000, `payload ${JSON.stringify(d).length} bytes`);
  assert.ok(calls.every(readOnly));
  assert.deepEqual(JSON.parse(JSON.stringify(d)), d);
});

test('macro without config finds the issue on its page, skipping keys it cannot open', async () => {
  state.macroPage = {
    title: 'Design review meeting',
    body: { storage: { value: '<ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">NOPE-1</ac:parameter></ac:structured-macro><p>Board: <a href="/browse/HW-1">HW-1</a></p>' } },
  };
  const d = await handlers.loadMacroData({ pageId: '600' });
  assert.equal(d.error, undefined, d.error);
  assert.equal(d.issueKey, 'HW-1');
  assert.equal(d.keySource, 'page');
  assert.equal(d.review.status, 'FAIL');
  // Unconfigured: every section is shown.
  assert.ok(d.findings && d.headroom && d.losses && d.tests);
  assert.equal(d.tests.status, 'FAIL');
  assert.ok(d.losses.headline.label);
  assert.ok(calls.some((c) => c.path.startsWith('/rest/api/3/issue/NOPE-1?')));
});

test('macro explains what to do when there is no usable issue key', async () => {
  state.macroPage = { title: 'Approved parts library', body: { storage: { value: '<p>No issue here.</p>' } } };
  const none = await handlers.loadMacroData({ pageId: '600' });
  assert.equal(none.needsConfig, true);
  assert.equal(none.error, null);
  const bad = await handlers.loadMacroData({ config: { issueKey: 'not a key' } });
  assert.equal(bad.needsConfig, true);
  assert.match(bad.error, /not a Jira issue key/);
  const missing = await handlers.loadMacroData({ config: { issueKey: 'NOPE-1' } });
  assert.match(missing.error, /NOPE-1 does not exist, or you do not have permission/);
  // An empty selection (all boxes cleared) still shows the verdict, nothing else.
  const bare = await handlers.loadMacroData({ config: { issueKey: 'HW-1', sections: [] } });
  assert.equal(bare.review.status, 'FAIL');
  assert.equal(bare.findings, null);
  assert.equal(bare.headroom, null);
});

test('macro resolver uses the config from the frontend and the page id from the context', async () => {
  state.macroPage = { title: 'HW design review — HW-1 — 2026-12-07 10:00 UTC', body: { storage: { value: '' } } };
  const fromPage = await handlers.macroHandler({ call: { functionKey: 'getMacroData', payload: { config: {} } }, context: { extension: { content: { id: '600' } } } });
  assert.equal(fromPage.issueKey, 'HW-1');
  assert.equal(fromPage.keySource, 'page');
  const fromConfig = await handlers.macroHandler({ call: { functionKey: 'getMacroData', payload: { config: { issueKey: 'HW-1' } } }, context: { extension: {} } });
  assert.equal(fromConfig.keySource, 'config');
});

test('published reports start with the live "HW review status" macro of this app and environment', async () => {
  await handlers.publishReviewReport({ ...ctx, spaceKey: 'ENG' });
  const body = calls.find((c) => c.path === '/wiki/api/v2/pages').body.body.value;
  assert.ok(body.startsWith('<ac:adf-extension><ac:adf-node type="extension">'), body.slice(0, 80));
  assert.match(body, /<ac:adf-attribute key="extension-key">app-1\/env-1\/static\/hw-review-status<\/ac:adf-attribute>/);
  assert.match(body, /<ac:adf-parameter key="extension-id">ari:cloud:ecosystem::extension\/app-1\/env-1\/static\/hw-review-status</);
  assert.match(body, /<ac:adf-parameter key="forge-environment">DEVELOPMENT</);
  // The macro finds the issue from the report itself: the title and the issue link name it.
  const page = { title: calls.find((c) => c.path === '/wiki/api/v2/pages').body.title, storage: body };
  assert.equal(handlers.issueKeysOnPage(page)[0], 'HW-1');
  // Revision comparison and bench test reports carry it too.
  withRevisions();
  calls.length = 0;
  await handlers.publishRevisionComparison({ ...ctx, spaceKey: 'ENG' });
  assert.ok(calls.find((c) => c.path === '/wiki/api/v2/pages').body.body.value.startsWith('<ac:adf-extension>'));
});

test('without an app context the report is still published, just without the macro', async () => {
  state.noAppContext = true;
  const r = await handlers.publishReviewReport({ ...ctx, spaceKey: 'ENG' });
  assert.equal(r.error, undefined, r.error);
  const body = calls.find((c) => c.path === '/wiki/api/v2/pages').body.body.value;
  assert.ok(!body.includes('ac:adf-extension'));
});

test('with the derating policy, Q1 drops from critical to minor in rev B and its sub-task can be closed', async () => {
  withRevisions();
  state.policyPage = true;
  const r = await handlers.compareBomRevisions({ ...ctx });
  assert.equal(r.error, undefined, r.error);
  const q1 = r.findings.find((f) => f.ref === 'Q1' && f.check === 'voltage');
  assert.equal(q1.change, 'improved');
  assert.equal(q1.after.severity, 'minor');
  assert.ok(r.subtasksThatCanBeClosed.some((s) => s.key === 'HW-11'));
  // The panel marks it too.
  const d = await handlers.loadPanelData('HW-1');
  assert.equal(d.revision.findings.find((f) => f.ref === 'Q1').subtask, 'HW-11 (can close)');
});

// ---- Sample design ("Try with a sample design") ------------------------------
const samples = await import('../src/samples.js');
const engine = await import('../src/engine/index.js');

function emptyIssue() {
  state.attachments = [];
  state.description = [];
}

test('sample pages parse back into the policy and library the review reads, without warnings', () => {
  const [policyPage, libraryPage] = samples.SAMPLE_PAGES;
  assert.deepEqual([policyPage.title, libraryPage.title], [handlers.POLICY_PAGE_TITLE, handlers.LIBRARY_PAGE_TITLE]);
  const policy = engine.policyFromStorage(samples.samplePageStorage(policyPage));
  assert.equal(policy.count, 30);
  assert.deepEqual(policy.warnings, []);
  const library = engine.libraryFromStorage(samples.samplePageStorage(libraryPage));
  assert.equal(library.parts.length, 27);
  assert.deepEqual(library.warnings, []);
  // Quotes and commas inside CSV cells survive; markup is escaped.
  assert.match(samples.csvToStorageTable('A,B\n"x, y",<z>\n'), /<td>x, y<\/td><td>&lt;z&gt;<\/td>/);
});

test('create-sample-design turns an empty issue into a full demo: parameters, three files, two pages', async () => {
  emptyIssue();
  const r = await handlers.createSampleDesign({ ...ctx, spaceKey: 'ENG' });
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual(r.attached, ['sample-power-board-revA-bom.csv', 'sample-bench-revA.csv', 'sample-power-board-revB-bom.csv']);
  assert.match(r.description, /appended/);
  assert.deepEqual(r.pages.map((p) => [p.title, p.status]), [['Derating policy', 'created'], ['Approved parts library', 'created']]);
  // Uploads carry the no-check header and a multipart body named "file".
  const upload = calls.find((c) => c.path === '/rest/api/3/issue/HW-1/attachments');
  assert.match(Buffer.from(upload.body).toString('utf8'), /name="file"; filename="sample-power-board-revA-bom.csv"/);
  // The description now holds the sample parameters, so the whole panel works on the issue.
  const d = await handlers.loadPanelData('HW-1');
  assert.equal(d.review.source, 'attachment sample-power-board-revB-bom.csv');
  assert.equal(d.review.status, 'FAIL');
  assert.equal(d.revision.verdict, 'REGRESSIONS');
  assert.equal(d.tests.status, 'FAIL');
  assert.ok(d.headroom.rows.length === 4 && d.losses.headline.label);
});

test('create-sample-design is safe to repeat and keeps an existing description', async () => {
  emptyIssue();
  await handlers.createSampleDesign({ ...ctx, createPages: false });
  state.libraryPage = true;
  state.policyPage = true;
  calls.length = 0;
  const again = await handlers.createSampleDesign({ ...ctx });
  assert.deepEqual(again.attached, []);
  assert.equal(again.skipped.length, 3);
  assert.match(again.description, /left unchanged/);
  assert.deepEqual(again.pages.map((p) => p.status), ['existing', 'existing']);
  assert.ok(!calls.some((c) => c.method !== 'GET'), 'nothing written the second time');
});

test('create-sample-design refuses an issue that already has its own BOM, without writing', async () => {
  const r = await handlers.createSampleDesign({ ...ctx });
  assert.match(r.error, /already has a BOM \(power-bom\.csv\)/);
  assert.ok(calls.every(readOnly));
});

test('create-sample-design with createPages false leaves Confluence alone; the panel button uses the issue in view', async () => {
  emptyIssue();
  const r = await handlers.panelHandler({ call: { functionKey: 'createSampleDesign', payload: { createPages: false } }, context: { extension: { issue: { key: 'HW-1' } } } });
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual(r.pages, []);
  assert.ok(!calls.some((c) => c.product === 'confluence'));
  const spaces = await handlers.panelHandler({ call: { functionKey: 'listSpaces', payload: {} }, context: {} });
  assert.deepEqual(spaces.spaces, [{ id: '777', key: 'ENG', name: 'Engineering' }]);
});

test('attachment uploads send a plain multipart Buffer whose boundary matches the Content-Type header', async () => {
  // Regression: a streaming form-data object reached Jira empty ("Required part 'file' is not present").
  emptyIssue();
  await handlers.createSampleDesign({ ...ctx, createPages: false });
  const uploads = calls.filter((x) => x.path === '/rest/api/3/issue/HW-1/attachments');
  assert.equal(uploads.length, 3);
  for (const c of uploads) {
    assert.ok(Buffer.isBuffer(c.body), 'body is a Buffer');
    assert.equal(c.headers['X-Atlassian-Token'], 'no-check');
    const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(c.headers['Content-Type'])[1];
    const text = c.body.toString('utf8');
    assert.ok(text.startsWith(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sample-`));
    assert.match(text, /\r\nContent-Type: text\/csv\r\n\r\n/);
    assert.ok(text.endsWith(`\r\n--${boundary}--\r\n`));
  }
});

// ---- Workflow gate and JQL property -----------------------------------------
const gate = await import('../src/gate.js');

test('gate rule: blocks on open critical/major findings, names them, and honours the waiver label', () => {
  const r = engine.runReview({ bomCsv: demoCsv, params: engine.parseParams(engine.extractParamsFromText(state.description.join('\n'))).params });
  const blocked = gate.gateDecision({ result: r, bomSource: 'attachment power-bom.csv', labels: [] });
  assert.equal(blocked.result, false);
  assert.match(blocked.errorMessage, /^HW design review: \d+ open critical\/major findings in attachment power-bom\.csv \(Q1 voltage 41\.4 V → 40 V; /);
  assert.match(blocked.errorMessage, /and \d+ more\)/);
  assert.match(blocked.errorMessage, /add the label "hw-review-waived"/);
  assert.ok(blocked.errorMessage.length < 400, `${blocked.errorMessage.length} chars`);
  assert.deepEqual(gate.gateDecision({ result: r, labels: ['hw-review-waived'] }), { result: true, reason: 'waived' });
  assert.deepEqual(gate.gateDecision({ result: null }), { result: true, reason: 'no-bom' });
  const clean = { ...r, findings: r.findings.filter((f) => f.severity !== 'critical' && f.severity !== 'major') };
  assert.equal(gate.gateDecision({ result: clean }).result, true);
});

test('JQL property: counts, efficiency in %, optional parts, and change detection ignoring the time', () => {
  const r = engine.runReview({ bomCsv: demoCsv, params: engine.parseParams(engine.extractParamsFromText(state.description.join('\n'))).params });
  const now = new Date('2026-12-09T10:00:00.123Z');
  const p = gate.reviewProperty({ result: r, bomSource: 'attachment power-bom.csv', testsStatus: 'FAIL', now });
  assert.equal(p.status, 'FAIL');
  assert.equal(p.open, p.critical + p.major);
  assert.equal(p.bom, 'power-bom.csv');
  assert.equal(p.benchStatus, 'FAIL');
  assert.equal(p.revisionVerdict, undefined);
  assert.equal(p.checkedAt, '2026-12-09T10:00:00Z');
  assert.ok(p.efficiencyMin > 90 && p.efficiencyMin < 100);
  const later = gate.reviewProperty({ result: r, bomSource: 'attachment power-bom.csv', testsStatus: 'FAIL', now: new Date('2026-12-10T10:00:00Z') });
  assert.equal(gate.propertyChanged(p, later), false);
  assert.equal(gate.propertyChanged(p, { ...later, major: later.major + 1 }), true);
  assert.equal(gate.propertyChanged(null, later), true);
});

test('workflow validator blocks the demo BOM as the app, saves the property, and lets a waiver through', async () => {
  const blocked = await handlers.validateDesignGate({ issue: { key: 'HW-1' }, transition: { to: { id: '3' } } });
  assert.equal(blocked.result, false);
  assert.match(blocked.errorMessage, /open critical\/major findings in attachment power-bom\.csv/);
  assert.ok(calls.every((c) => c.as === 'app'), 'no user session in a validator');
  assert.equal(state.props['hw-review'].status, 'FAIL');
  // Waiver on the issue, or added on the transition screen.
  state.labels = ['hw-review-waived'];
  assert.deepEqual(await handlers.validateDesignGate({ issue: { key: 'HW-1' } }), { result: true });
  state.labels = [];
  assert.deepEqual(await handlers.validateDesignGate({ issue: { key: 'HW-1' }, modifiedFields: { labels: ['hw-review-waived'] } }), { result: true });
});

test('workflow validator lets issues without a BOM through and fails closed with a hint when it cannot check', async () => {
  state.attachments = state.attachments.filter((a) => a.id !== '500');
  assert.deepEqual(await handlers.validateDesignGate({ issue: { key: 'HW-1' } }), { result: true });
  const broken = await handlers.validateDesignGate({ issue: { key: 'NOPE-1' } });
  assert.equal(broken.result, false);
  assert.match(broken.errorMessage, /could not check this issue .*add the label "hw-review-waived"/);
});

test('the panel keeps the property current but writes it only when the result changes', async () => {
  await handlers.loadPanelData('HW-1');
  const first = state.props['hw-review'];
  assert.equal(first.status, 'FAIL');
  assert.equal(first.benchStatus, 'FAIL');
  calls.length = 0;
  await handlers.loadPanelData('HW-1');
  assert.ok(!calls.some((c) => c.method === 'PUT'), 'same result, no second write');
  // A "what if" review with chat parameters does not overwrite the stored status.
  calls.length = 0;
  await handlers.runDesignReview({ ...ctx, designParams: 'Iout: 2 A' });
  assert.ok(!calls.some((c) => c.method === 'PUT'));
});

test('review-only writers (agent action, gate) keep the bench and revision verdicts stored by the panel', async () => {
  withRevisions();
  await handlers.loadPanelData('HW-1');
  assert.equal(state.props['hw-review'].benchStatus, 'FAIL');
  assert.ok(state.props['hw-review'].revisionVerdict);
  calls.length = 0;
  await handlers.runDesignReview({ ...ctx });
  await handlers.validateDesignGate({ issue: { key: 'HW-1' } });
  assert.equal(state.props['hw-review'].benchStatus, 'FAIL');
  assert.ok(state.props['hw-review'].revisionVerdict);
  assert.ok(!calls.some((c) => c.method === 'PUT'), 'nothing changed, nothing written');
});

// ---- Full design review (one-step briefing) and one-step publishing -----------
const briefingMod = await import('../src/briefing.js');

test('full-design-review: one load, prioritised fixes with replacements, sub-tasks, revision, bench, gate', async () => {
  withRevisions();
  state.libraryPage = true;
  state.policyPage = true;
  const r = await handlers.fullDesignReview({ ...ctx });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.verdict, 'NOT READY');
  assert.equal(r.readyForLayout, false);
  assert.equal(r.bomSource, 'attachment power-bom-revB.csv');
  // Worst first, numbered, each with a fix; library parts are named with the result they give.
  assert.deepEqual(r.actions.map((a) => a.priority), r.actions.map((_, i) => i + 1));
  assert.ok(r.actions.every((a) => a.severity === 'critical' || a.severity === 'major'));
  assert.ok(r.actions.every((a) => a.fix));
  const l1 = r.actions.find((a) => a.ref === 'L1' && a.check === 'isat');
  assert.ok(l1.replacement, 'L1 gets a qualified part from the library');
  assert.match(l1.fix, /^Replace with \S+ \(.+\); the review then reports (pass|minor|info) for L1\.$/);
  assert.equal(l1.subtask, 'HW-13 (To Do)');
  assert.ok(l1.percentOfLimit > 100);
  // Revision: the policy makes Q1 a closable improvement as well.
  assert.deepEqual(r.revision.closableSubtasks.map((s) => s.key).sort(), ['HW-11', 'HW-12', 'HW-14']);
  assert.equal(r.bench.status, 'FAIL');
  assert.ok(r.bench.worst.length > 0);
  assert.match(r.headroom.tightest, /reaches its derating limit at/);
  assert.match(r.efficiency.biggestLoss, /biggest lever/);
  assert.equal(r.workflowGate.wouldBlock, true);
  assert.equal(r.subtasksToCreate, r.actions.filter((a) => !a.subtask).length);
  for (const h of ['Full design review: NOT READY for layout', '**Fix before layout**', '**Headroom**', '**Efficiency**', '**Revision**', '**Bench test**', '**Next step**']) {
    assert.ok(r.markdown.includes(h), `markdown has ${h}`);
  }
  assert.doesNotMatch(r.markdown, /undefined|NaN|null/);
  // One issue read, read-only apart from the status property (which now carries bench and revision).
  assert.equal(calls.filter((c) => c.path.startsWith('/rest/api/3/issue/HW-1?')).length, 1);
  assert.ok(calls.every(readOnly));
  assert.equal(state.props['hw-review'].benchStatus, 'FAIL');
  assert.ok(state.props['hw-review'].revisionVerdict);
  assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
});

test('briefing verdicts: READY WITH NOTES without blocking findings, READY when everything passes', () => {
  const params = engine.parseParams(engine.extractParamsFromText(state.description.join('\n'))).params;
  const r = engine.runReview({ bomCsv: revBCsv, params });
  const notes = briefingMod.designBriefing({ result: { ...r, findings: r.findings.filter((f) => f.severity !== 'critical' && f.severity !== 'major') }, bomSource: 'attachment b.csv' });
  assert.equal(notes.verdict, 'READY WITH NOTES');
  assert.equal(notes.workflowGate.wouldBlock, false);
  assert.match(notes.markdown, /READY WITH NOTES for layout\*\* — no critical or major findings/);
  assert.doesNotMatch(notes.markdown, /Next step/);
  const ready = briefingMod.designBriefing({ result: { ...r, findings: r.findings.filter((f) => f.severity === 'pass') }, bomSource: 'attachment b.csv' });
  assert.equal(ready.verdict, 'READY');
});

test('full-design-review without a BOM points to the sample design', async () => {
  state.attachments = [];
  const r = await handlers.fullDesignReview({ ...ctx });
  assert.match(r.error, /no BOM CSV attachment.*sample design/);
});

test('publish-full-review: report page, comment and sub-tasks in one call; sub-tasks can be skipped', async () => {
  const r = await handlers.publishFullReview({ ...ctx, spaceKey: 'ENG' });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.page.id, '12345');
  assert.equal(r.commentId, '9001');
  assert.ok(r.subtasks.created.length > 0);
  assert.ok(calls.some((c) => c.path === '/wiki/api/v2/pages' && c.method === 'POST'));
  calls.length = 0;
  const noSubs = await handlers.publishFullReview({ ...ctx, spaceKey: 'ENG', createSubtasks: false });
  assert.equal(noSubs.subtasks.skippedOnRequest, true);
  assert.ok(!calls.some((c) => c.path === '/rest/api/3/issue' && c.method === 'POST'));
});
