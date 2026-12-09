// Read design requirements from a Confluence specification page (storage-format XHTML).
// Understands "Name: value" paragraphs and spec tables with Min / Typ / Max / Unit columns.
import { extractParamsFromText, isKnownParam } from './review.js';

const decode = (s) =>
  String(s)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&plusmn;/g, '±')
    .replace(/&deg;/g, '°')
    .replace(/&micro;/g, 'µ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

/** Cells of every row of every table: string[][][] */
export function htmlTables(html) {
  return tables(html);
}

function tables(html) {
  const out = [];
  for (const t of String(html).matchAll(/<table[\s\S]*?<\/table>/gi)) {
    const rows = [];
    for (const tr of t[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
      const cells = [...tr[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((m) => decode(m[1]));
      if (cells.length) rows.push(cells);
    }
    if (rows.length) out.push(rows);
  }
  return out;
}

const COL = {
  min: /^(min|minimum|мін)/i,
  typ: /^(typ|typical|nom|nominal|value|target|номін)/i,
  max: /^(max|maximum|макс)/i,
  unit: /^(unit|units|од)/i,
};

/** Rows of one spec table -> [name, value] pairs such as ["Vin min", "18 V"]. */
function tableToRows(rows) {
  const out = [];
  const header = rows[0].map((h) => h.trim());
  const idx = {};
  header.forEach((h, i) => {
    for (const [k, re] of Object.entries(COL)) if (idx[k] === undefined && re.test(h)) idx[k] = i;
  });
  const hasColumns = idx.min !== undefined || idx.max !== undefined || idx.typ !== undefined;
  const body = hasColumns ? rows.slice(1) : rows;
  for (const r of body) {
    const name = r[0];
    if (!name) continue;
    if (!hasColumns) {
      // Two-column "Parameter | Value" table
      if (r.length >= 2) out.push([name, [r[1], r[2]].filter(Boolean).join(' ')]);
      continue;
    }
    const unit = idx.unit !== undefined ? r[idx.unit] ?? '' : '';
    const val = (k) => (idx[k] !== undefined ? (r[idx[k]] ?? '').trim() : '');
    const withUnit = (v) => (unit && !/[a-zA-Z%°µ]/.test(v) ? `${v} ${unit}` : v);
    const isNum = (v) => v && v !== '-' && v !== '—' && /\d/.test(v);
    if (isNum(val('min'))) out.push([`${name} min`, withUnit(val('min'))]);
    if (isNum(val('max'))) out.push([`${name} max`, withUnit(val('max'))]);
    const typ = val('typ');
    if (isNum(typ)) out.push([name, withUnit(typ)]);
    else if (typ && typ !== '-' && typ !== '—') out.push([name, typ]); // text values: "buck", "industrial"
  }
  return out;
}

/**
 * Extract known design parameters from a Confluence page body.
 * @param {string} storageHtml page body in storage representation
 * @returns {Array<[string,string]>} rows for parseParams (unknown names already filtered out)
 */
export function specToRows(storageHtml) {
  const html = String(storageHtml ?? '');
  const rows = [];
  for (const t of tables(html)) rows.push(...tableToRows(t));
  // Paragraphs and list items outside tables: "Efficiency min: 92 %"
  const withoutTables = html.replace(/<table[\s\S]*?<\/table>/gi, '\n');
  const text = withoutTables
    .replace(/<\/(p|li|h\d|div)>/gi, '\n')
    .split('\n')
    .map(decode)
    .filter(Boolean)
    .join('\n');
  rows.push(...extractParamsFromText(text));
  return rows.filter(([k]) => isKnownParam(k));
}

/** Confluence page id from a URL or a bare id ("…/pages/12345/Title", "?pageId=12345", "12345"). */
export function pageIdFrom(ref) {
  const s = String(ref ?? '').trim();
  if (/^\d+$/.test(s)) return s;
  const m = s.match(/\/pages\/(\d+)/) ?? s.match(/[?&]pageId=(\d+)/);
  return m ? m[1] : null;
}

/** Every Confluence page id mentioned in a piece of text (e.g. an issue description). */
export function pageIdsInText(text) {
  const ids = new Set();
  for (const m of String(text ?? '').matchAll(/\/wiki\/[^\s"')]*?(?:\/pages\/(\d+)|pageId=(\d+))/g)) ids.add(m[1] ?? m[2]);
  return [...ids];
}
