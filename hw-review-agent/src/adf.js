// Helpers for Atlassian Document Format (ADF).
// Jira REST API v3 expects rich text (descriptions, comments) as ADF JSON, not plain strings.

/** A text node, optionally bold or linked. */
export const text = (value, { strong = false, href } = {}) => {
  const node = { type: 'text', text: String(value) };
  const marks = [];
  if (strong) marks.push({ type: 'strong' });
  if (href) marks.push({ type: 'link', attrs: { href } });
  if (marks.length) node.marks = marks;
  return node;
};

/** A paragraph made of text nodes (strings are converted automatically). */
export const paragraph = (...parts) => ({
  type: 'paragraph',
  content: parts.filter((p) => p !== null && p !== undefined && p !== '').map((p) => (typeof p === 'string' ? text(p) : p)),
});

/** A bullet list where every item is one paragraph. */
export const bulletList = (items) => ({
  type: 'bulletList',
  content: items.map((item) => ({ type: 'listItem', content: [Array.isArray(item) ? paragraph(...item) : paragraph(item)] })),
});

/** A status lozenge (colours: neutral, purple, blue, red, yellow, green). */
export const status = (label, color) => ({ type: 'status', attrs: { text: label, color } });

/** Wrap block nodes into an ADF document. */
export const doc = (...content) => ({ type: 'doc', version: 1, content: content.filter(Boolean) });

/**
 * Convert an ADF document (e.g. a Jira issue description) into plain text.
 * Paragraphs, headings and list items become lines; table cells are joined with " | ".
 */
export function adfToText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  const children = (node.content ?? []).map(adfToText);
  switch (node.type) {
    case 'text': {
      // Keep link targets so Confluence page links in descriptions can be found.
      const href = (node.marks ?? []).find((m) => m.type === 'link')?.attrs?.href;
      return (node.text ?? '') + (href && href !== node.text ? ` (${href})` : '');
    }
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard':
      return node.attrs?.url ? ` ${node.attrs.url} ` : '';
    case 'hardBreak':
      return '\n';
    case 'paragraph':
    case 'heading':
      return children.join('') + '\n';
    case 'tableRow':
      return '| ' + children.map((c) => c.trim()).join(' | ') + ' |\n';
    case 'tableCell':
    case 'tableHeader':
      return children.join(' ').replace(/\n+/g, ' ');
    default:
      return children.join('');
  }
}
