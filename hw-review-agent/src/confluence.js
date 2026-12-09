// Confluence REST API v2 helpers, run as the current user.
import api, { route, getAppContext } from '@forge/api';
import { randomUUID } from 'node:crypto';

async function ensureOk(response, what) {
  if (response.ok) return response;
  let detail = '';
  try {
    detail = (await response.text()).slice(0, 300);
  } catch {
    /* ignore */
  }
  throw new Error(`${what} failed (HTTP ${response.status}). ${detail}`);
}

/**
 * Resolve the space a report page goes to.
 *   1. An explicit space key (the user named a space) always wins.
 *   2. Otherwise the first readable space among `preferredSpaceIds` — the spaces of the pages
 *      the review already read (spec page, derating policy, parts library), so reports land
 *      next to the team's engineering docs instead of in an unrelated space.
 *   3. Otherwise the first global space the user can see, so the demo still works.
 * @param {string|null} spaceKey
 * @param {Array<string|null|undefined>} [preferredSpaceIds] in order of preference; blanks are skipped
 * @returns {Promise<{id:string,key:string,name:string}>}
 */
export async function resolveSpace(spaceKey, preferredSpaceIds = []) {
  if (!spaceKey) {
    // De-duplicate and drop empty entries (a page without a known space, a missing policy, …).
    for (const id of [...new Set(preferredSpaceIds.filter(Boolean).map(String))]) {
      const res = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces/${id}`, {
        headers: { Accept: 'application/json' },
      });
      // A space the user cannot see (403/404) is not an error here: try the next candidate.
      if (!res.ok) continue;
      const s = await res.json();
      if (s?.id && s?.key) return { id: String(s.id), key: s.key, name: s.name };
    }
  }
  const response = spaceKey
    ? await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?keys=${spaceKey}&limit=1`, {
        headers: { Accept: 'application/json' },
      })
    : await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?type=global&status=current&limit=1`, {
        headers: { Accept: 'application/json' },
      });
  await ensureOk(response, 'Looking up the Confluence space');
  const space = (await response.json()).results?.[0];
  if (!space) {
    throw new Error(spaceKey ? `Confluence space "${spaceKey}" was not found or you cannot see it.` : 'No Confluence space is available to you.');
  }
  return { id: space.id, key: space.key, name: space.name };
}

/**
 * Global spaces the current user can see (first 25, by name), for the "where should the
 * sample pages go" picker in the issue panel.
 * @returns {Promise<Array<{id:string,key:string,name:string}>>}
 */
export async function listSpaces() {
  const response = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?type=global&status=current&sort=name&limit=25`, {
    headers: { Accept: 'application/json' },
  });
  await ensureOk(response, 'Listing Confluence spaces');
  return ((await response.json()).results ?? []).map((s) => ({ id: s.id, key: s.key, name: s.name }));
}

/**
 * Read a page (title + storage body) as the current user.
 * @returns {Promise<{id:string,title:string,storage:string,url:string}>}
 */
export async function getPage(pageId, siteUrl, as = 'user') {
  // as = 'app' is used only by the attachment trigger, which has no interactive user.
  const response = await (as === 'app' ? api.asApp() : api.asUser()).requestConfluence(route`/wiki/api/v2/pages/${pageId}?body-format=storage`, {
    headers: { Accept: 'application/json' },
  });
  await ensureOk(response, `Reading Confluence page ${pageId}`);
  const page = await response.json();
  const webui = page._links?.webui ?? '';
  const base = page._links?.base ?? (siteUrl ? `${siteUrl.replace(/\/$/, '')}/wiki` : '');
  return { id: page.id, title: page.title, spaceId: page.spaceId ?? null, storage: page.body?.storage?.value ?? '', url: webui ? `${base}${webui}` : base };
}

/**
 * Find a current page by its exact title in any space the caller can see (first match).
 * Used for the team's "Approved parts library" page. Returns null when there is none.
 * @returns {Promise<{id:string,title:string,storage:string,url:string}|null>}
 */
export async function findPageByTitle(title, siteUrl, as = 'user') {
  const response = await (as === 'app' ? api.asApp() : api.asUser()).requestConfluence(
    route`/wiki/api/v2/pages?title=${title}&status=current&body-format=storage&limit=1`,
    { headers: { Accept: 'application/json' } },
  );
  await ensureOk(response, `Looking up the Confluence page "${title}"`);
  const body = await response.json();
  const page = body.results?.[0];
  if (!page) return null;
  const webui = page._links?.webui ?? '';
  const base = body._links?.base ?? page._links?.base ?? (siteUrl ? `${siteUrl.replace(/\/$/, '')}/wiki` : '');
  return { id: page.id, title: page.title, spaceId: page.spaceId ?? null, storage: page.body?.storage?.value ?? '', url: webui ? `${base}${webui}` : base };
}

/**
 * Create a page with a storage-format (XHTML) body.
 * @param {string} siteUrl e.g. https://example.atlassian.net — used to build the page link
 * @returns {Promise<{id:string,title:string,url:string}>}
 */
export async function createPage({ spaceId, title, storageBody, siteUrl }) {
  const response = await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      spaceId,
      status: 'current',
      title,
      body: { representation: 'storage', value: storageBody },
    }),
  });
  await ensureOk(response, `Creating Confluence page "${title}"`);
  const page = await response.json();
  const webui = page._links?.webui ?? '';
  const base = page._links?.base ?? (siteUrl ? `${siteUrl.replace(/\/$/, '')}/wiki` : '');
  return { id: page.id, title: page.title, url: webui ? `${base}${webui}` : base };
}

/** Module key of the "HW review status" macro in manifest.yml. */
export const STATUS_MACRO_KEY = 'hw-review-status';

/**
 * Storage-format XHTML for the app's own "HW review status" macro, put at the top of every
 * report the agent publishes so the snapshot report always shows the live status above it.
 *
 * A Forge macro is stored as an ADF extension node whose key names the app, the environment
 * (development / staging / production have different ids) and the module. Both ids come from
 * the running function's context, so the same code inserts the right macro in every environment.
 * The macro reads the issue key from the report itself (title and /browse link), so it needs
 * no configuration. Returns '' if the app context is unavailable; the report is then
 * published without the macro rather than failing.
 */
export function liveStatusMacro() {
  let ctx;
  try {
    ctx = getAppContext();
  } catch {
    return '';
  }
  const appId = ctx?.appAri?.appId;
  const envId = ctx?.environmentAri?.environmentId;
  if (!appId || !envId) return '';
  const key = `${appId}/${envId}/static/${STATUS_MACRO_KEY}`;
  const env = String(ctx.environmentType || 'PRODUCTION').toUpperCase();
  const param = (k, v) => `<ac:adf-parameter key="${k}">${v}</ac:adf-parameter>`;
  const attr = (k, v) => `<ac:adf-attribute key="${k}">${v}</ac:adf-attribute>`;
  return (
    '<ac:adf-extension><ac:adf-node type="extension">' +
    attr('extension-key', key) +
    attr('extension-type', 'com.atlassian.ecosystem') +
    attr(
      'parameters',
      param('local-id', randomUUID()) +
        param('extension-id', `ari:cloud:ecosystem::extension/${key}`) +
        param('extension-title', 'HW review status') +
        param('layout', 'extension') +
        param('forge-environment', env) +
        param('render', 'native'),
    ) +
    attr('text', 'HW review status') +
    attr('layout', 'default') +
    attr('local-id', randomUUID()) +
    '</ac:adf-node></ac:adf-extension>'
  );
}
