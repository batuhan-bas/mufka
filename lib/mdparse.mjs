// Pure Markdown parser: source -> mdast syntax tree (https://github.com/syntax-tree/mdast).
// CommonMark plus GitHub Flavored Markdown (tables, task lists, strikethrough,
// autolinks, footnotes) and YAML frontmatter — what Obsidian vaults use. The
// renderer (lib/markdown.mjs) and the block editor's segmentation
// (lib/blocks.mjs) both read this tree, so the preview and the editable ranges
// always agree. Every node carries position.start/end (1-based line, column,
// and 0-based offset into the source). No DOM, no fs.

import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { frontmatter } from 'micromark-extension-frontmatter';
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter';
import { math } from 'micromark-extension-math';
import { mathFromMarkdown } from 'mdast-util-math';

const extensions = [gfm(), frontmatter(['yaml']), math()];
const mdastExtensions = [gfmFromMarkdown(), frontmatterFromMarkdown(['yaml']), mathFromMarkdown()];

// The text of an mdast node and its children, without any markup.
export function plainText(node) {
  if (node.value != null) return node.value;
  return (node.children || []).map(plainText).join('');
}

export function parseMarkdown(src) {
  const text = String(src == null ? '' : src);
  const tree = fromMarkdown(text, { extensions, mdastExtensions });
  keepDollarsAsText(tree, text);
  return tree;
}

// Math is $…$ inline and $$…$$ as a block. As in Obsidian, a single-$ span
// is math only when it does not start or end with a space and no digit
// follows the closing $ — so "$5 and $10" stays text. The rest go back to
// plain text (merged with the text around them).
function keepDollarsAsText(node, src) {
  if (!node.children) return;
  let changed = false;
  for (const child of node.children) {
    const { start, end } = child.position || {};
    if (child.type === 'inlineMath' && src[start.offset + 1] !== '$'
      && (/\s/.test(src[start.offset + 1]) || /\s/.test(src[end.offset - 2]) || /\d/.test(src[end.offset] || ''))) {
      child.type = 'text';
      child.value = src.slice(child.position.start.offset, child.position.end.offset);
      delete child.data;
      changed = true;
    } else keepDollarsAsText(child, src);
  }
  if (!changed) return;
  const merged = [];
  for (const child of node.children) {
    const prev = merged[merged.length - 1];
    if (prev && prev.type === 'text' && child.type === 'text') {
      prev.value += child.value;
      prev.position = { start: prev.position.start, end: child.position.end };
    } else merged.push(child);
  }
  node.children = merged;
}

// Frontmatter YAML as display rows [{ key, value }]. Deliberately small — not a
// YAML parser: top-level `key: value` lines, plus `- item` lines (and inline
// `[a, b]` lists) folded into the previous key. Returns null when the block
// does not look like simple key/value data, so the caller can show it raw.
export function frontmatterRows(yaml) {
  const rows = [];
  for (const line of String(yaml).split('\n')) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    // A plain key (letters, digits, _ . - and spaces), then ':' and a space or end.
    const kv = /^([\p{L}\d_][\p{L}\d_ .-]*):(?:\s+(.*))?$/u.exec(line);
    if (kv) {
      rows.push({ key: kv[1].trim(), value: unquote(stripInlineList((kv[2] || '').trim())) });
      continue;
    }
    const item = /^\s+-\s+(.*)$/.exec(line) || /^-\s+(.*)$/.exec(line);
    if (item && rows.length) {
      const last = rows[rows.length - 1];
      last.value = last.value ? `${last.value}, ${unquote(item[1].trim())}` : unquote(item[1].trim());
      continue;
    }
    return null;
  }
  return rows;
}

function stripInlineList(v) {
  const m = /^\[(.*)\]$/.exec(v);
  return m ? m[1].split(',').map((s) => unquote(s.trim())).filter(Boolean).join(', ') : v;
}

function unquote(v) {
  const m = /^(["'])(.*)\1$/.exec(v);
  return m ? m[2] : v;
}
