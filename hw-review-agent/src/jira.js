// Jira REST API helpers. By default every call runs as the current user (asUser), so Jira
// enforces that user's own project permissions — the app can only see and change what they can.
// The read/comment helpers also accept as = 'app' for the attachment trigger, which has no
// interactive user: it then acts as the app itself, and only on the issue that fired the event.
import api, { route } from '@forge/api';
import { randomUUID } from 'node:crypto';
import { adfToText } from './adf.js';

/** Request client for the given identity ('user' by default, or 'app'). */
const client = (as) => (as === 'app' ? api.asApp() : api.asUser());

/** Largest BOM file we are willing to download and parse (bytes). */
export const MAX_BOM_BYTES = 1024 * 1024;

/** Throw a readable error for a failed Jira response. */
async function ensureOk(response, what) {
  if (response.ok) return response;
  let detail = '';
  try {
    detail = (await response.text()).slice(0, 300);
  } catch {
    /* ignore body read errors */
  }
  throw new Error(`${what} failed (HTTP ${response.status}). ${detail}`);
}

/**
 * Load the fields the review needs from one issue.
 * @returns {Promise<{key:string,id:string,summary:string,descriptionText:string,projectId:string,attachments:object[],subtasks:object[]}>}
 */
export async function getIssue(issueKey, as = 'user') {
  const response = await client(as)
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,description,attachment,project,subtasks,issuelinks,labels`, {
      headers: { Accept: 'application/json' },
    });
  await ensureOk(response, `Reading issue ${issueKey}`);
  const issue = await response.json();
  // Summaries of every issue already linked to this one, used to avoid filing duplicate bugs.
  const linkedSummaries = (issue.fields.issuelinks ?? [])
    .map((l) => (l.inwardIssue ?? l.outwardIssue)?.fields?.summary)
    .filter(Boolean);
  return {
    key: issue.key,
    id: issue.id,
    summary: issue.fields.summary ?? '',
    descriptionText: adfToText(issue.fields.description),
    // The raw ADF, so callers can append to the description without losing its formatting.
    descriptionAdf: issue.fields.description ?? null,
    projectId: issue.fields.project?.id,
    attachments: issue.fields.attachment ?? [],
    labels: issue.fields.labels ?? [],
    subtasks: issue.fields.subtasks ?? [],
    linkedSummaries,
  };
}

/**
 * Download the newest CSV-like attachments (up to `max`) and label each one with `classify(text)`.
 * Lets a BOM and bench data live on the same issue under any file names.
 * @returns {Promise<Array<{attachment:object,text:string,kind:string}>>}
 */
export async function loadCsvAttachments(attachments, classify, max = 5, as = 'user') {
  const csv = attachments
    .filter((a) => /\.(csv|tsv|txt)$/i.test(a.filename) && a.size <= MAX_BOM_BYTES)
    .sort((a, b) => String(b.created).localeCompare(String(a.created)))
    .slice(0, max);
  const out = [];
  for (const attachment of csv) {
    const text = await downloadAttachmentText(attachment, as);
    out.push({ attachment, text, kind: classify(text) });
  }
  return out;
}

/**
 * Remote links of an issue (Confluence pages linked with "Link Confluence page", web links).
 * @returns {Promise<Array<{url:string,title:string,isConfluence:boolean}>>}
 */
export async function getRemoteLinks(issueKey, as = 'user') {
  const response = await client(as).requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`, {
    headers: { Accept: 'application/json' },
  });
  await ensureOk(response, `Reading links of ${issueKey}`);
  const links = await response.json();
  return links.map((l) => ({
    url: l.object?.url ?? '',
    title: l.object?.title ?? '',
    isConfluence: /confluence/i.test(l.application?.type ?? '') || /\/wiki\//.test(l.object?.url ?? ''),
  }));
}

/** All issue types available in a project. */
export async function getProjectIssueTypes(projectId) {
  const response = await api
    .asUser()
    .requestJira(route`/rest/api/3/issuetype/project?projectId=${projectId}`, {
      headers: { Accept: 'application/json' },
    });
  await ensureOk(response, 'Reading project issue types');
  return response.json();
}

/** Create an issue (optionally a sub-task under parentKey). Returns the new issue key. */
export async function createIssue({ projectId, issueTypeId, summary, descriptionAdf, parentKey }) {
  const fields = { project: { id: projectId }, issuetype: { id: issueTypeId }, summary, description: descriptionAdf };
  if (parentKey) fields.parent = { key: parentKey };
  const response = await api.asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  await ensureOk(response, `Creating issue "${summary}"`);
  return (await response.json()).key;
}

/** Link two issues with the standard "Relates" link type. */
export async function linkIssues(fromKey, toKey, typeName = 'Relates') {
  const response = await api.asUser().requestJira(route`/rest/api/3/issueLink`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: { name: typeName }, inwardIssue: { key: fromKey }, outwardIssue: { key: toKey } }),
  });
  await ensureOk(response, `Linking ${fromKey} to ${toKey}`);
}

/** Download an attachment as text. redirect=false makes Jira return the bytes directly. */
export async function downloadAttachmentText(attachment, as = 'user') {
  if (attachment.size > MAX_BOM_BYTES) {
    throw new Error(`Attachment ${attachment.filename} is ${attachment.size} bytes; the limit is ${MAX_BOM_BYTES}.`);
  }
  const response = await client(as)
    .requestJira(route`/rest/api/3/attachment/content/${attachment.id}?redirect=false`, {
      headers: { Accept: '*/*' },
    });
  await ensureOk(response, `Downloading ${attachment.filename}`);
  return response.text();
}

/** Add an ADF comment to an issue. Returns the created comment id. */
export async function addComment(issueKey, adfBody, as = 'user') {
  const response = await client(as).requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: adfBody }),
  });
  await ensureOk(response, `Adding a comment to ${issueKey}`);
  return (await response.json()).id;
}

/** Find the sub-task issue type available in a project (hierarchy level -1). */
export async function getSubtaskTypeId(projectId) {
  const response = await api
    .asUser()
    .requestJira(route`/rest/api/3/issuetype/project?projectId=${projectId}`, {
      headers: { Accept: 'application/json' },
    });
  await ensureOk(response, 'Reading project issue types');
  const types = await response.json();
  const sub = types.find((t) => t.subtask === true || t.hierarchyLevel === -1);
  return sub?.id ?? null;
}

/** Create one sub-task under a parent issue. Returns the new issue key. */
export async function createSubtask({ projectId, parentKey, issueTypeId, summary, descriptionAdf }) {
  const response = await api.asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        project: { id: projectId },
        parent: { key: parentKey },
        issuetype: { id: issueTypeId },
        summary,
        description: descriptionAdf,
      },
    }),
  });
  await ensureOk(response, `Creating sub-task "${summary}"`);
  return (await response.json()).key;
}

/**
 * A multipart/form-data body with one part named "file", built as a plain Buffer. Forge's
 * requestJira sends Buffers as they are, whereas a streaming form-data object arrives empty
 * ("Required part 'file' is not present"), so the body is assembled here by hand.
 * @returns {{body: Buffer, boundary: string}}
 */
export function multipartFile(filename, text, contentType = 'text/csv') {
  const boundary = `----hw-review-${randomUUID()}`;
  const safeName = String(filename).replace(/["\r\n]/g, '_');
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${contentType}\r\n\r\n`, 'utf8'),
    Buffer.from(text, 'utf8'),
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ]);
  return { body, boundary };
}

/**
 * Attach a text file to an issue (multipart upload, as the user). Jira requires the
 * X-Atlassian-Token: no-check header on this endpoint and the form field to be named "file".
 * @returns {Promise<{id:string,filename:string}>}
 */
export async function addAttachment(issueKey, filename, text, contentType = 'text/csv') {
  const { body, boundary } = multipartFile(filename, text, contentType);
  const response = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/attachments`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'X-Atlassian-Token': 'no-check', 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
  await ensureOk(response, `Attaching ${filename} to ${issueKey}`);
  const [created] = await response.json();
  return { id: created?.id, filename: created?.filename ?? filename };
}

/** Replace an issue's description with an ADF document (as the user). */
export async function updateDescription(issueKey, descriptionAdf) {
  const response = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { description: descriptionAdf } }),
  });
  await ensureOk(response, `Updating the description of ${issueKey}`);
}

/** Read an issue property (null when it is not set). */
export async function getIssueProperty(issueKey, propertyKey, as = 'user') {
  const response = await client(as).requestJira(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`, {
    headers: { Accept: 'application/json' },
  });
  if (response.status === 404) return null;
  await ensureOk(response, `Reading property ${propertyKey} of ${issueKey}`);
  return (await response.json()).value ?? null;
}

/** Create or replace an issue property (a JSON value; Jira indexes the paths the app declared). */
export async function setIssueProperty(issueKey, propertyKey, value, as = 'user') {
  const response = await client(as).requestJira(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  await ensureOk(response, `Saving property ${propertyKey} of ${issueKey}`);
}
