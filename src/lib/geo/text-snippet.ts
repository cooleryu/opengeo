/**
 * Tolerant verbatim-snippet matching shared by the search-page reader and the page audit.
 * Folding evens out typographic quotes, dashes, non-breaking spaces and zero-width characters;
 * offsets returned by `findSnippet` always point into the ORIGINAL text.
 */

const LINK_MARK = /[ \t]?\[L(\d+)\]/g;
const A11Y_MARKER = /[ \t]*\[Highlight (?:start|end)\][ \t]*/gi;
const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/;

function foldChar(ch: string): string {
  if (ch === '\u00A0') return ' ';
  if ('‘’‚′'.includes(ch)) return "'";
  if ('“”„″'.includes(ch)) return '"';
  if ('‐‑‒–—―'.includes(ch)) return '-';
  return ch;
}

/** Fold one string (no offset bookkeeping). */
export function fold(value: string): string {
  let out = '';
  for (const ch of value) {
    if (!ZERO_WIDTH.test(ch)) out += foldChar(ch);
  }
  return out;
}

/** Fold while remembering, for every folded UTF-16 unit, its index in the original string. */
function foldWithMap(value: string): { text: string; map: number[] } {
  let text = '';
  const map: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ZERO_WIDTH.test(ch)) continue;
    text += foldChar(ch);
    map.push(i);
  }
  map.push(value.length);
  return { text, map };
}

/**
 * Find a quoted snippet while tolerating whitespace, link marks, a11y highlight markers and
 * typographic quotes. `from` and the returned offsets are positions in the original `text`.
 */
export function findSnippet(text: string, snippet: string, from = 0): { start: number; end: number } | null {
  const tokens = fold(snippet.replace(LINK_MARK, ' ').replace(A11Y_MARKER, ' ')).split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.join(' ').length < 6) return null;
  const pattern = new RegExp(tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'gu');
  const { text: folded, map } = foldWithMap(text);
  let foldedFrom = 0;
  while (foldedFrom < map.length - 1 && map[foldedFrom] < from) foldedFrom += 1;
  pattern.lastIndex = foldedFrom;
  const match = pattern.exec(folded);
  if (!match) return null;
  const lastUnit = match.index + match[0].length - 1;
  return { start: map[match.index], end: map[lastUnit] + 1 };
}

/** Markdown reduced to its visible words, so a quote copied from the rendered page still matches. */
export function stripMarkdownSyntax(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\|/g, ' ');
}

/** True when `snippet` appears verbatim in `text`, either as written or with Markdown syntax removed. */
export function containsSnippet(text: string, snippet: string): boolean {
  if (findSnippet(text, snippet)) return true;
  const plainSnippet = stripMarkdownSyntax(snippet);
  return Boolean(findSnippet(stripMarkdownSyntax(text), plainSnippet));
}
