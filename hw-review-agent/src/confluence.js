// Confluence REST API v2 helpers. Calls run as the current user; as = 'app' only where there is none.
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
 * Space for a new report page: the named space key, else the first readable space among
 * preferredSpaceIds (spaces of the spec / policy / library pages), else the first global space.
 * @returns {Promise<{id:string,key:string,name:string}>}
 */
export async function resolveSpace(spaceKey, preferredSpaceIds = []) {
  if (!spaceKey) {
    for (const id of [...new Set(preferredSpaceIds.filter(Boolean).map(String))]) {
      const res = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces/${id}`, {
        headers: { Accept: 'application/json' },
      });
      // Unreadable (403/404): try the next candidate.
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

/** Global spaces the user can see (first 25 by name), for the sample-design space picker. */
export async function listSpaces() {
  const response = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?type=global&status=current&sort=name&limit=25`, {
    headers: { Accept: 'application/json' },
  });
  await ensureOk(response, 'Listing Confluence spaces');
  return ((await response.json()).results ?? []).map((s) => ({ id: s.id, key: s.key, name: s.name }));
}

/**
 * Read a page with its storage body.
 * @returns {Promise<{id:string,title:string,spaceId:string|null,storage:string,url:string}>}
 */
export async function getPage(pageId, siteUrl, as = 'user') {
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
 * First current page with this exact title in any visible space, or null.
 * @returns {Promise<{id:string,title:string,spaceId:string|null,storage:string,url:string}|null>}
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
 * Create a page with a storage-format (XHTML) body. siteUrl is a fallback for the page link.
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
 * Storage XHTML for the live "HW review status" macro placed on top of every published report.
 * The extension key contains the app and environment ids, taken from the running context so
 * each environment inserts its own macro. Returns '' without an app context.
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
