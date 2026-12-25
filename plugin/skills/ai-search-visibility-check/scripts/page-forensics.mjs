/**
 * Page forensics: facts about one public page, read from its raw HTML.
 *
 * Pure module. The standalone skill runs it through `opengeo-audit.mjs page`.
 * It does no I/O, never touches `process`, has no dependencies and no top-level
 * side effects: callers fetch the HTML (static, and optionally rendered by a browser) and pass it in.
 *
 * Parsing is deliberately small and regex based. Anything it cannot confirm is reported with
 * status `unknown` instead of being guessed, and nothing here judges whether a fact is good or bad.
 */

/**
 * @typedef {'price_blank_in_static' | 'content_only_after_js' | 'no_jsonld' | 'noindex' | 'canonical_elsewhere' | 'table_names_rival'} ForensicsFlagCode
 * @typedef {{ code: ForensicsFlagCode, status: 'detected' | 'unknown', evidence: string }} ForensicsFlag
 * @typedef {'heading' | 'list' | 'comparison' | 'body'} EntityMentionContext
 * @typedef {{
 *   name: string,
 *   role: 'brand' | 'rival',
 *   mentioned: boolean,
 *   count: number,
 *   contexts: EntityMentionContext[],
 *   firstExcerpt: string,
 * }} EntityMention
 * @typedef {{ lang: string, href: string }} HreflangLink
 * @typedef {{ title: string, metaDescription: string, canonical: string, robots: string, hreflang: HreflangLink[] }} PageHead
 * @typedef {{ renderedAvailable: boolean, truncated: boolean, blocked: boolean, structureSource: 'static' | 'rendered' }} ForensicsCoverage
 * @typedef {{
 *   validBlocks: number,
 *   invalidBlocks: number,
 *   entityTypes: string[],
 *   organizationNodes: number,
 *   sameAsCount: number,
 * }} JsonLdFacts
 * @typedef {{
 *   robotsMeta: { name: string, content: string }[],
 *   dataNosnippetHero: boolean,
 *   canonicals: string[],
 *   h1: string[],
 *   mainTextUnits: number,
 *   jsonLd: JsonLdFacts,
 * }} CopySignals
 * @typedef {{
 *   url: string,
 *   head: PageHead,
 *   jsonLdTypes: string[],
 *   h1: string[],
 *   h2: string[],
 *   wordCount: { static: number, rendered: number | null },
 *   firstBlocks: string[],
 *   priceLines: { static: string[], rendered: string[] | null },
 *   entityMentions: EntityMention[],
 *   coverage: ForensicsCoverage,
 *   signals: { static: CopySignals, rendered: CopySignals | null },
 *   flags: ForensicsFlag[],
 * }} PageForensicsResult
 * @typedef {{
 *   url: string,
 *   staticHtml: string,
 *   renderedHtml?: string | null,
 *   brandNames?: string[],
 *   rivalNames?: string[],
 *   truncated?: boolean,
 *   blocked?: boolean,
 * }} AnalyzePageInput
 */

/** @type {readonly ForensicsFlagCode[]} */
export const FORENSICS_FLAG_CODES = Object.freeze([
  'price_blank_in_static',
  'content_only_after_js',
  'no_jsonld',
  'noindex',
  'canonical_elsewhere',
  'table_names_rival',
]);

const MAX_HTML_CHARS = 5_000_000;
const MAX_TEXT = 200;
const MAX_FIRST_BLOCKS = 8;
const MAX_H1 = 5;
const MAX_H2 = 20;
const MAX_PRICE_LINES = 12;
const MAX_JSONLD_TYPES = 20;
const MAX_HREFLANG = 20;
const MAX_RIVALS = 12;
const MAX_ENTITIES = 20;
const MAX_RIVAL_FLAGS = 5;
const MAX_LIST_ITEMS = 600;
const LIST_ITEM_RE = /<li\b[^>]*>([\s\S]*?)(?=<\/li\s*>|<li\b|<\/[uo]l\s*>|$)/gi;
/** A <main> with fewer words than this is likely a shell; fall back to the whole body. */
const MAIN_MIN_WORDS = 50;
/** Static HTML this thin, beside a rendered copy at least 3x larger, means content arrives by JavaScript. */
const THIN_STATIC_WORDS = 200;
const RICH_RENDERED_WORDS = 300;
/** Below this, structure (headings, first blocks) is read from the rendered copy when one exists. */
const EMPTY_STATIC_WORDS = 30;

const INLINE_MARK = '\x01';
const HEADING_MARK = '\x02';

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  hellip: '…', euro: '€', pound: '£', yen: '¥', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  middot: '·', bull: '•', copy: '©', reg: '®', trade: '™', times: '×',
};

const RAW_TEXT_ELEMENTS_RE =
  /<(script|style|noscript|template|svg|iframe|object|textarea|select|title|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const CHROME_ELEMENTS_RE = /<(nav|footer)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const HEADER_ELEMENT_RE = /<header\b[^>]*>[\s\S]*?<\/header\s*>/gi;
const HEADING_RE =/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi;
const CELL_END_RE = /<\/t[dh]\s*>/gi;
const BLOCK_TAG_RE =
  /<\/?(?:address|article|aside|blockquote|br|button|caption|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|header|hr|label|legend|li|main|nav|ol|option|p|pre|section|summary|table|tbody|tfoot|thead|tr|ul)\b[^>]*>/gi;
const ANY_TAG_RE = /<[^>]*>/g;
const WORD_RE = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

/** A real amount: "$19", "€ 9.99", "19 USD". */
const REAL_PRICE_RE = /[$€£¥]\s?\d|\b\d[\d,.]*\s?(?:USD|EUR|GBP)\b/i;
/** A price slot rendered without its amount: "— / month", "-- / month", "- / mo", "$ / month". */
const BLANK_PRICE_RE =
  /(?:^|[^\w$€£¥.,])[$€£¥]?\s?(?:—|–|-{1,3}|…|\.{2,3}|\?{1,3}|x{2,3}|_{2,})\s*(?:\/|per\b)\s*(?:mo|mon|month|yr|year|annum|user|seat|member|license)s?\b|[$€£¥]\s*(?:\/|per\b)\s*(?:mo|mon|month|yr|year|annum|user|seat|member|license)s?\b/i;
/** A block that is only a billing period ("/ month"); blank unless the block before ends in an amount. */
const BARE_PERIOD_RE = /^(?:\/|per\b)\s*(?:mo|mon|month|yr|year|annum|user|seat|member)s?\b\.?$/i;
const ENDS_WITH_AMOUNT_RE = /(?:[$€£¥]\s?\d[\d,.]*|\d)\s*$/;
const AMOUNT_RE = /[$€£¥]\s?(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s?(?:USD|EUR|GBP)\b/gi;

const BOT_WALL_RE =
  /\b(?:just a moment|attention required|access denied|verify you are human|are you a robot|checking your browser|enable javascript and cookies)\b/i;
/** Statuses bot walls answer with. The status alone proves nothing: maintenance pages use 503 too. */
const CHALLENGE_STATUSES = new Set([403, 429, 503]);
/** Markup that only challenge pages carry; checked only on those statuses. */
const CHALLENGE_MARKUP_RE = /\b_cf_chl_opt\b|\bcf-chl-|captcha-delivery\.com|\bpx-captcha\b|_Incapsula_Resource/i;
const CAPTCHA_RE = /\bcaptcha\b/i;
/** "none" counts only as its own directive, never as the value in "max-image-preview:none". */
const NOINDEX_RE = /(?<!:\s*)\b(?:noindex|none)\b/i;
const COMPARISON_HEADING_RE =
  /\bvs\.?(?=\s|$)|\bversus\b|\bcompar|\balternatives?\b|\bside[\s-]by[\s-]side\b|\bhead[\s-]to[\s-]head\b/i;
/** A class, id, aria-label or data-* value that marks a comparison block: "compare-grid", "plan-vs", "side-by-side". */
const COMPARISON_ATTR_RE = /(?:^|[^a-z0-9])(?:compar\w*|vs|versus|side-?by-?side|head-?to-?head)(?=$|[^a-z0-9])/i;
const CONTAINER_OPEN_RE = /<(section|div|article|aside|ul|ol|dl)\b([^>]*)>/gi;
const MAX_CONTAINER_CHARS = 60_000;
const MAX_COMPARISON_CONTAINERS = 20;

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function clip(value, max = MAX_TEXT) {
  const text = oneLine(value);
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function dedupe(values) {
  return [...new Set(values)];
}

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

function parseAttributes(source) {
  const attrs = Object.create(null);
  const re = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(source))) {
    const name = match[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

function tagsNamed(html, tag) {
  const re = new RegExp(`<${tag}\\b([^>]*)>`, 'gi');
  const out = [];
  let match;
  while ((match = re.exec(html))) out.push(parseAttributes(match[1]));
  return out;
}

function resolveUrl(href, base) {
  const value = oneLine(href);
  if (!value) return '';
  try {
    return new URL(value, base || undefined).href;
  } catch {
    return value;
  }
}

/** Host plus path, ignoring scheme, "www.", query, hash and trailing slashes. Empty for non-http(s). */
export function pageUrlKey(value) {
  try {
    const parsed = new URL(String(value ?? ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.hostname.toLowerCase().replace(/^www\./, '')}${pathname}`;
  } catch {
    return '';
  }
}

function countWords(text) {
  return text.match(WORD_RE)?.length ?? 0;
}

/** Joins text split by inline tags the way a browser shows it: "$19" + "/mo" -> "$19/mo", "Pro" + "$19" -> "Pro $19". */
function glueInline(text) {
  return text.replace(/\x01+/g, (run, offset, whole) => {
    const prev = whole[offset - 1] ?? '';
    const next = whole[offset + run.length] ?? '';
    if (run.length < 2 || !prev || !next || /\s/.test(prev) || /\s/.test(next)) return '';
    if (/[$€£¥([/]/.test(prev) || /[/.,;:!?%)\]]/.test(next)) return '';
    return ' ';
  });
}

/** Visible text as ordered blocks; headings keep their level, table rows become "a | b | c". */
function toBlocks(fragment) {
  const marked = fragment
    .replace(/\s+/g, ' ')
    .replace(HEADING_RE, (_, level, inner) => {
      const text = inner.replace(/<br\b[^>]*>/gi, ' ').replace(ANY_TAG_RE, INLINE_MARK);
      return `\n${HEADING_MARK}${level}${text}\n`;
    })
    .replace(CELL_END_RE, ' | ')
    .replace(BLOCK_TAG_RE, '\n')
    .replace(ANY_TAG_RE, INLINE_MARK);
  const blocks = [];
  for (const rawLine of decodeEntities(marked).split('\n')) {
    let line = rawLine;
    let level = 0;
    if (line.startsWith(HEADING_MARK)) {
      level = Number(line[1]) || 0;
      line = line.slice(2);
    }
    const text = glueInline(line)
      .replace(/\s+/g, ' ')
      .replace(/^(?:\s*\|)+|(?:\s*\|)+\s*$/g, '')
      .trim();
    if (text) blocks.push({ text, level });
  }
  return blocks;
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/** Removes elements explicitly marked hidden or aria-hidden="true" so hidden blocks do not trigger visible-content checks. */
function stripHiddenElements(html) {
  const openRe = /<([a-z][a-z0-9-]*)\b([^>]*)>/gi;
  let out = '';
  let cursor = 0;
  let match;
  while ((match = openRe.exec(html))) {
    const tag = match[1].toLowerCase();
    const attrSource = match[2];
    if (VOID_TAGS.has(tag) || /\/\s*$/.test(attrSource)) continue;
    if (!/\b(?:hidden|aria-hidden)\b/i.test(attrSource)) continue;
    const attrs = parseAttributes(attrSource);
    const isHidden =
      ('hidden' in attrs && attrs.hidden.toLowerCase() !== 'false') ||
      (attrs['aria-hidden'] ?? '').toLowerCase() === 'true';
    if (!isHidden) continue;
    out += html.slice(cursor, match.index);
    const afterOpen = match.index + match[0].length;
    const closeRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    closeRe.lastIndex = afterOpen;
    let depth = 1;
    let inner;
    let end = html.length;
    while ((inner = closeRe.exec(html))) {
      depth += inner[1] ? -1 : 1;
      if (depth === 0) {
        end = inner.index + inner[0].length;
        break;
      }
    }
    out += ' ';
    cursor = end;
    openRe.lastIndex = end;
  }
  return out + html.slice(cursor);
}

/**
 * Body content without scripts, styles, navigation, footers or hidden blocks; prefers <main> when it holds real
 * content. Next to a <main>, a <header> outside it is site chrome; without a <main> it may hold the hero, so it stays.
 */
function contentFragment(html) {
  const cleaned = stripHiddenElements(html.replace(/<!--[\s\S]*?-->/g, ' ').replace(RAW_TEXT_ELEMENTS_RE, ' '));
  const bodyOpen = /<body\b[^>]*>/i.exec(cleaned);
  const body = (bodyOpen ? cleaned.slice(bodyOpen.index + bodyOpen[0].length) : cleaned).replace(
    /<\/body\s*>[\s\S]*$/i,
    '',
  );
  const withoutChrome = (fragment) => fragment.replace(CHROME_ELEMENTS_RE, ' ');
  const main = /<main\b[^>]*>([\s\S]*)<\/main\s*>/i.exec(body);
  if (main) {
    const mainFragment = withoutChrome(main[1]);
    const mainWords = toBlocks(mainFragment).reduce((sum, block) => sum + countWords(block.text), 0);
    if (mainWords >= MAIN_MIN_WORDS) return mainFragment;
    const before = body.slice(0, main.index).replace(HEADER_ELEMENT_RE, ' ');
    const after = body.slice(main.index + main[0].length).replace(HEADER_ELEMENT_RE, ' ');
    return withoutChrome(`${before}${main[0]}${after}`);
  }
  return withoutChrome(body);
}

function readView(html) {
  const fragment = contentFragment(html);
  const blocks = toBlocks(fragment);
  const text = blocks.map((block) => block.text).join('\n');
  return { fragment, blocks, text, words: countWords(text) };
}

function readHead(html, pageUrl) {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, ' ');
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head\s*>/i.exec(withoutComments);
  const scope = headMatch ? headMatch[1] : withoutComments;
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(scope);
  const metas = tagsNamed(scope, 'meta');
  const metaContent = (name) =>
    metas.find((attrs) => (attrs.name ?? '').toLowerCase() === name)?.content ?? '';
  const metaAll = (name) =>
    dedupe(
      metas
        .filter((attrs) => (attrs.name ?? '').toLowerCase() === name)
        .map((attrs) => oneLine(attrs.content))
        .filter(Boolean),
    ).join(', ');
  const links = tagsNamed(scope, 'link');
  const relHas = (attrs, rel) => (attrs.rel ?? '').toLowerCase().split(/\s+/).includes(rel);
  const canonical = links.find((attrs) => relHas(attrs, 'canonical') && attrs.href)?.href ?? '';
  const hreflang = links
    .filter((attrs) => relHas(attrs, 'alternate') && attrs.hreflang && attrs.href)
    .slice(0, MAX_HREFLANG)
    .map((attrs) => ({ lang: oneLine(attrs.hreflang), href: resolveUrl(attrs.href, pageUrl) }));
  return {
    title: clip(decodeEntities(titleMatch ? titleMatch[1].replace(ANY_TAG_RE, ' ') : ''), 300),
    metaDescription: clip(metaContent('description'), 500),
    canonical: resolveUrl(canonical, pageUrl),
    robots: clip(metaAll('robots'), 200),
    hreflang,
  };
}

function collectJsonLdTypes(node, out, depth) {
  if (depth > 3 || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectJsonLdTypes(item, out, depth + 1);
    return;
  }
  const type = node['@type'];
  for (const value of Array.isArray(type) ? type : [type]) {
    if (typeof value === 'string' && value.trim()) out.push(clip(value, 80));
  }
  if (Array.isArray(node['@graph'])) {
    for (const item of node['@graph']) collectJsonLdTypes(item, out, depth + 1);
  }
}

const ROBOTS_META_NAMES = new Set(['robots', 'googlebot', 'oai-searchbot']);
const MAX_ROBOTS_META = 16;
const MAX_CANONICALS = 20;
const MAX_JSONLD_DEPTH = 8;
const MAX_JSONLD_ITEMS = 50;
const HERO_CHARS = 60_000;
const HERO_TAG_RE = /<(?:main|header|section|h1|div)\b([^>]*)>/gi;
const NON_CONTENT_RE = /<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
/** Scripts written without spaces: each character is one unit, so such pages are not read as nearly empty. */
const DENSE_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
/** Thai has no spaces between words; about four characters make one unit. */
const THAI_RE = /[\u0E01-\u0E5B]/g;
const THAI_CHARS_PER_UNIT = 4;
const JSONLD_CHILD_KEYS = ['@graph', 'publisher', 'author', 'mainEntity', 'about', 'itemReviewed', 'brand', 'offers'];
/** Lowercase schema.org type to its canonical spelling, for entities that identify a company, product or service. */
const CORE_ENTITY_TYPES = new Map(
  [
    'Organization', 'Corporation', 'Product', 'SoftwareApplication', 'WebApplication', 'MobileApplication',
    'Service', 'LocalBusiness', 'OnlineBusiness', 'OnlineStore',
  ].map((type) => [type.toLowerCase(), type]),
);
const ORGANIZATION_TYPES = new Set(['organization', 'corporation', 'localbusiness', 'onlinebusiness']);

function countTextUnits(text) {
  const dense = text.match(DENSE_SCRIPT_RE)?.length ?? 0;
  const thai = Math.ceil((text.match(THAI_RE)?.length ?? 0) / THAI_CHARS_PER_UNIT);
  return dense + thai + countWords(text.replace(DENSE_SCRIPT_RE, ' ').replace(THAI_RE, ' '));
}

function isHttpUrl(value) {
  try {
    return /^https?:$/.test(new URL(value.trim()).protocol);
  } catch {
    return false;
  }
}

function visitJsonLdNode(node, facts, depth) {
  if (depth > MAX_JSONLD_DEPTH || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, MAX_JSONLD_ITEMS)) visitJsonLdNode(item, facts, depth + 1);
    return;
  }
  let isOrganization = false;
  for (const raw of [node['@type']].flat()) {
    if (typeof raw !== 'string') continue;
    const type = raw.split(/[/#:]/).pop().trim().toLowerCase();
    if (CORE_ENTITY_TYPES.has(type)) facts.entityTypes.add(CORE_ENTITY_TYPES.get(type));
    if (ORGANIZATION_TYPES.has(type)) isOrganization = true;
  }
  if (isOrganization) {
    facts.organizationNodes += 1;
    facts.sameAsCount += [node.sameAs].flat().filter((link) => typeof link === 'string' && isHttpUrl(link)).length;
  }
  for (const key of JSONLD_CHILD_KEYS) visitJsonLdNode(node[key], facts, depth + 1);
}

/**
 * Search-control, canonical, heading and schema facts for one copy of the page. Kept per copy because
 * engines read different ones: some crawlers only see the static HTML, others also run JavaScript.
 */
function readCopySignals(html, view, jsonLd) {
  const markup = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(NON_CONTENT_RE, ' ');
  const hero = markup.slice(0, HERO_CHARS).replace(CHROME_ELEMENTS_RE, ' ');
  return {
    robotsMeta: tagsNamed(markup, 'meta')
      .map((attrs) => ({ name: oneLine(attrs.name).toLowerCase(), content: clip(attrs.content) }))
      .filter((meta) => ROBOTS_META_NAMES.has(meta.name) && meta.content)
      .slice(0, MAX_ROBOTS_META),
    dataNosnippetHero: [...hero.matchAll(HERO_TAG_RE)].some((match) => 'data-nosnippet' in parseAttributes(match[1])),
    canonicals: tagsNamed(markup, 'link')
      .filter((attrs) => (attrs.rel ?? '').toLowerCase().split(/\s+/).includes('canonical'))
      .map((attrs) => oneLine(attrs.href))
      .slice(0, MAX_CANONICALS),
    h1: toBlocks(markup)
      .filter((block) => block.level === 1)
      .map((block) => clip(block.text, 160))
      .slice(0, MAX_H1),
    mainTextUnits: countTextUnits(view.text),
    jsonLd,
  };
}

/** Types from every live <script type="application/ld+json"> block; commented-out scripts are skipped. */
function readJsonLd(html) {
  const types = [];
  const found = { entityTypes: new Set(), organizationNodes: 0, sameAsCount: 0 };
  let valid = 0;
  let invalid = 0;
  const re = /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match;
  while ((match = re.exec(html))) {
    if (match[1] === undefined) continue; // Skipped HTML comment.
    if (!/application\/ld\+json/i.test(parseAttributes(match[1]).type ?? '')) continue;
    const raw = match[2]
      .trim()
      .replace(/^<!--|-->$/g, '')
      .replace(/^\/\/\s*<!\[CDATA\[|\/\/\s*\]\]>$/g, '')
      .trim();
    try {
      const parsed = JSON.parse(raw);
      valid += 1;
      collectJsonLdTypes(parsed, types, 0);
      visitJsonLdNode(parsed, found, 0);
    } catch {
      invalid += 1;
    }
  }
  return {
    types: dedupe(types),
    invalid,
    facts: { validBlocks: valid, invalidBlocks: invalid, ...found, entityTypes: [...found.entityTypes] },
  };
}

/** Price lines in reading order; a bare "/ month" right after an amount joins that line. */
function priceFacts(blocks) {
  const lines = [];
  const real = [];
  const placeholders = [];
  let lastAmountBlock = -1;
  blocks.forEach(({ text }, index) => {
    if (text.length > 160) return;
    if (BARE_PERIOD_RE.test(text)) {
      if (lastAmountBlock === index - 1 && lines.length) {
        const joined = clip(`${lines[lines.length - 1]} ${text}`);
        lines[lines.length - 1] = joined;
        real[real.length - 1] = joined;
      } else {
        placeholders.push(clip(text));
        lines.push(clip(text));
      }
      return;
    }
    if (BLANK_PRICE_RE.test(text)) {
      placeholders.push(clip(text));
      lines.push(clip(text));
      return;
    }
    if (REAL_PRICE_RE.test(text)) {
      real.push(clip(text));
      lines.push(clip(text));
      if (ENDS_WITH_AMOUNT_RE.test(text)) lastAmountBlock = index;
    }
  });
  return { lines, real, placeholders };
}

function amountsIn(lines) {
  const amounts = new Set();
  for (const line of lines) {
    for (const match of line.matchAll(AMOUNT_RE)) {
      const value = Number((match[1] ?? match[2] ?? '').replace(/,/g, ''));
      if (Number.isFinite(value)) amounts.add(String(value));
    }
  }
  return amounts;
}

function looksBlocked(title, view) {
  return view.words < 200 && (BOT_WALL_RE.test(title) || BOT_WALL_RE.test(view.text.slice(0, 1000)));
}

/**
 * True when a response is a bot challenge and not an ordinary HTTP error: a vendor header says so, or an error
 * status comes with a recognizable challenge page.
 * @param {{ status: number, headers?: Record<string, string>, html?: string }} response
 * @returns {boolean}
 */
export function isBotChallenge({ status, headers = {}, html = '' }) {
  if (/challenge/i.test(headers['cf-mitigated'] ?? '')) return true;
  if (/challenge|captcha/i.test(headers['x-amzn-waf-action'] ?? '')) return true;
  if (!CHALLENGE_STATUSES.has(status)) return false;
  if (CHALLENGE_MARKUP_RE.test(html)) return true;
  const { title } = readHead(html, '');
  const view = readView(html);
  return looksBlocked(title, view) || (view.words < 200 && CAPTCHA_RE.test(`${title}\n${view.text.slice(0, 1000)}`));
}

/** The noindex directives ChatGPT search or Google acts on; only Google also reads the rendered copy. */
function noindexDirectives(signals) {
  const rendered = (signals.rendered?.robotsMeta ?? []).filter((meta) => meta.name !== 'oai-searchbot');
  const found = [...signals.static.robotsMeta, ...rendered].filter((meta) => NOINDEX_RE.test(meta.content));
  return dedupe(found.map((meta) => `${meta.name}="${meta.content}"`));
}

function flag(code, status, evidence) {
  return { code, status, evidence: clip(evidence, 300) };
}

function priceFlag({ staticView, staticPrices, renderedPrices, truncated, blocked }) {
  const placeholder = staticPrices.placeholders[0];
  if (blocked) {
    return placeholder
      ? [flag('price_blank_in_static', 'unknown', `Static HTML shows "${placeholder}", but the page looked blocked, so this is unconfirmed.`)]
      : [];
  }
  if (!renderedPrices) {
    return placeholder
      ? [flag('price_blank_in_static', 'unknown', `Static HTML shows "${placeholder}"; no rendered copy was provided to confirm whether real prices load later.`)]
      : [];
  }
  const staticAmounts = amountsIn(staticView.blocks.map((block) => block.text));
  const missing = [...amountsIn(renderedPrices.real)].filter((amount) => !staticAmounts.has(amount));
  const placeholderFilled =
    Boolean(placeholder) &&
    renderedPrices.real.length > 0 &&
    (renderedPrices.placeholders.length < staticPrices.placeholders.length ||
      renderedPrices.real.length > staticPrices.real.length);
  const shown =
    renderedPrices.real.find((line) => [...amountsIn([line])].some((amount) => missing.includes(amount))) ??
    renderedPrices.real[0];
  if ((missing.length || placeholderFilled) && truncated) {
    return [flag('price_blank_in_static', 'unknown', `The static HTML was cut off, so prices such as "${shown}" may sit past the cut.`)];
  }
  if (placeholderFilled || (missing.length && (placeholder || staticPrices.real.length === 0))) {
    const before = placeholder ? `"${placeholder}"` : 'no prices';
    return [flag('price_blank_in_static', 'detected', `Static HTML shows ${before}; after JavaScript runs the page shows "${shown}".`)];
  }
  if (placeholder && !renderedPrices.real.length) {
    return [flag('price_blank_in_static', 'unknown', `Static HTML shows "${placeholder}" and the rendered copy showed no prices either.`)];
  }
  return [];
}

function contentFlag({ staticView, renderedView, renderedBlocked, truncated, blocked }) {
  const before = staticView.words;
  if (!renderedView) {
    const reason = renderedBlocked
      ? 'the rendered copy looked blocked'
      : blocked
        ? 'the static copy looked blocked and no rendered copy was provided'
        : truncated
          ? 'the static copy was cut off and no rendered copy was provided'
          : 'no rendered copy was provided';
    return [
      flag(
        'content_only_after_js',
        'unknown',
        `${before} words in the static HTML; ${reason}, so JavaScript-only content gaps cannot be ruled out.`,
      ),
    ];
  }
  const after = renderedView.words;
  if (!(before < THIN_STATIC_WORDS && after >= RICH_RENDERED_WORDS && after >= before * 3)) return [];
  // A blocked or cut-off static copy is thin for that reason, not because content waits for JavaScript.
  const note = blocked ? ' (the static copy looked blocked)' : truncated ? ' (the static copy was cut off)' : '';
  return [flag('content_only_after_js', truncated || blocked ? 'unknown' : 'detected', `${before} words in the static HTML vs ${after} words after JavaScript runs${note}.`)];
}

function jsonLdFlag({ jsonLdTypes, invalidBlocks, truncated, blocked, renderedAvailable }) {
  if (jsonLdTypes.length) return [];
  if (blocked) return [flag('no_jsonld', 'unknown', 'The page looked blocked, so structured data could not be checked.')];
  if (truncated && !renderedAvailable) {
    return [flag('no_jsonld', 'unknown', 'The static HTML was cut off, so structured data could not be fully checked.')];
  }
  if (invalidBlocks) return [flag('no_jsonld', 'unknown', `${invalidBlocks} JSON-LD block(s) could not be parsed.`)];
  return [flag('no_jsonld', 'detected', 'No application/ld+json structured data found in the page HTML.')];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const SHARED_PLATFORM_HOSTS = Object.freeze([
  'github.com', 'gitlab.com', 'bitbucket.org', 'npmjs.com', 'pypi.org',
  'reddit.com', 'redd.it', 'youtube.com', 'youtu.be', 'wikipedia.org',
  'medium.com', 'substack.com', 'dev.to', 'hashnode.dev',
  'g2.com', 'capterra.com', 'trustradius.com', 'trustpilot.com', 'getapp.com', 'softwareadvice.com',
  'producthunt.com', 'alternativeto.net', 'news.ycombinator.com', 'slashdot.org',
  'linkedin.com', 'x.com', 'twitter.com', 'facebook.com', 'instagram.com', 'tiktok.com',
  'quora.com', 'stackoverflow.com', 'stackexchange.com',
  'play.google.com', 'apps.apple.com', 'chromewebstore.google.com',
  'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'notion.site', 'github.io',
  'w3.org', 'schema.org', 'mozilla.org',
]);

/**
 * True when a hostname belongs to a multi-tenant code, community, review, or docs platform
 * rather than a single vendor's own product domain.
 * @param {string} host
 * @returns {boolean}
 */
export function isSharedPlatformHost(host) {
  const clean = String(host ?? '').trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (!clean) return false;
  return SHARED_PLATFORM_HOSTS.some((item) => clean === item || clean.endsWith(`.${item}`));
}

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const ASCII_ALNUM_RE = /^[A-Za-z0-9]+$/;

function alnumKey(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function splitBrandParts(rawName) {
  const clean = oneLine(rawName);
  if (clean.length < 2 || clean.length > 80) return [];
  const explicit = clean.split(/[\s._/-]+/).filter(Boolean);
  if (explicit.length >= 2) return explicit.map((part) => part.toLowerCase());
  const single = explicit[0] ?? clean;
  if (ASCII_ALNUM_RE.test(single)) {
    const suffixAcronym = /^([A-Za-z0-9][a-z0-9]+)([A-Z]{2,})$/.exec(single);
    if (suffixAcronym) return [suffixAcronym[1].toLowerCase(), suffixAcronym[2].toLowerCase()];
    const prefixAcronym = /^([A-Z]{2,})([A-Z][a-z]{2,})$/.exec(single);
    if (prefixAcronym) return [prefixAcronym[1].toLowerCase(), prefixAcronym[2].toLowerCase()];
  }
  return [single.toLowerCase()];
}

function compileBoundedBrandPattern(body, { shortAscii = false, hasCjk = false, startsWithDot = false, global = false } = {}) {
  const flags = global ? 'giu' : 'iu';
  if (hasCjk) return new RegExp(body, flags);
  const nonAsciiWord = /[^\x00-\x7F]/.test(body);
  const left = nonAsciiWord
    ? '(?<![\\p{L}\\p{N}])'
    : shortAscii && !startsWithDot
      ? '(?<![A-Za-z0-9./@-])'
      : '(?<![A-Za-z0-9])';
  const right = nonAsciiWord ? '(?![\\p{L}\\p{N}])' : '(?![A-Za-z0-9])';
  return new RegExp(`${left}${body}${right}`, flags);
}

/**
 * Builds boundary-safe regexes for a brand name plus optional official domain targets, covering
 * spacing/hyphen/dot/acronym variations (e.g. Otterly.AI <-> OtterlyAI, Peec AI <-> Peec.ai)
 * while preventing short-word substring noise (e.g. "Arc" inside "search", "AI" inside ".ai").
 * @param {string} brand
 * @param {string[]} [domains]
 * @param {{ global?: boolean }} [options]
 * @returns {RegExp[]}
 */
export function buildBrandVariantRegexes(brand, domains = [], options = {}) {
  const clean = oneLine(brand);
  if (clean.length < 2 || clean.length > 80) return [];
  const global = Boolean(options?.global);
  const startsWithDot = clean.startsWith('.');
  const patterns = new Map();
  const addPattern = (body, meta) => {
    const key = `${body}::${meta.shortAscii ? '1' : '0'}::${meta.hasCjk ? '1' : '0'}`;
    if (!patterns.has(key)) patterns.set(key, compileBoundedBrandPattern(body, { ...meta, startsWithDot, global }));
  };

  const parts = splitBrandParts(clean);
  if (parts.length >= 2) {
    const prefix = startsWithDot ? '\\.' : '';
    const joined = `${prefix}${parts.map(escapeRegExp).join('[\\s._-]*')}`;
    addPattern(joined, { shortAscii: false, hasCjk: CJK_SCRIPT_RE.test(clean) });
  } else if (parts.length === 1) {
    const token = parts[0];
    const hasCjk = CJK_SCRIPT_RE.test(token);
    const shortAscii = !hasCjk && ASCII_ALNUM_RE.test(token) && token.length <= 3;
    const prefix = startsWithDot ? '\\.' : '';
    addPattern(`${prefix}${escapeRegExp(token)}`, { shortAscii, hasCjk });
  }

  const brandAlnum = alnumKey(clean);
  for (const rawDomain of Array.isArray(domains) ? domains : []) {
    const trimmed = oneLine(rawDomain);
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    } catch {
      continue;
    }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    const pathname = parsed.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
    if (!host) continue;
    if (pathname) {
      if (pathname.includes('/')) {
        addPattern(escapeRegExp(pathname), { shortAscii: false, hasCjk: false });
      }
      continue;
    }
    if (isSharedPlatformHost(host)) continue;
    addPattern(escapeRegExp(host), { shortAscii: false, hasCjk: false });
    const labels = host.split('.').filter(Boolean);
    const hostAlnum = alnumKey(host);
    if (labels.length >= 2 && brandAlnum && (brandAlnum === hostAlnum || (labels.length === 2 && brandAlnum === labels[0]))) {
      addPattern(labels.map(escapeRegExp).join('[\\s._-]*'), { shortAscii: false, hasCjk: false });
    }
  }

  return [...patterns.values()];
}

/**
 * True when `text` mentions `brand` (or one of its spacing/hyphen/domain-stem variants).
 * @param {string} text
 * @param {string} brand
 * @param {string[]} [domains]
 * @returns {boolean}
 */
export function matchesBrandText(text, brand, domains = []) {
  const hay = String(text ?? '');
  if (!hay || !oneLine(brand)) return false;
  return buildBrandVariantRegexes(brand, domains).some((re) => re.test(hay));
}

function rivalMatchers(names) {
  const cleaned = (Array.isArray(names) ? names : [])
    .map((name) => oneLine(name))
    .filter((name) => name.length >= 2 && name.length <= 80);
  return dedupe(cleaned)
    .slice(0, MAX_RIVALS)
    .flatMap((name) => {
      const re = buildBrandVariantRegexes(name)[0];
      return re ? [{ name, re }] : [];
    });
}

function entityMatchers(brandNames, rivalNames) {
  const seen = new Set();
  const out = [];
  const add = (rawNames, role) => {
    for (const raw of Array.isArray(rawNames) ? rawNames : []) {
      if (out.length >= MAX_ENTITIES) return;
      const name = oneLine(raw);
      if (name.length < 2 || name.length > 80) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      const re = buildBrandVariantRegexes(name)[0];
      const globalRe = buildBrandVariantRegexes(name, [], { global: true })[0];
      if (!re || !globalRe) continue;
      seen.add(key);
      out.push({
        name,
        role,
        re,
        globalRe,
      });
    }
  };
  add(brandNames, 'brand');
  add(rivalNames, 'rival');
  return out;
}

function extractListItemTexts(fragment) {
  const texts = [];
  let count = 0;
  for (const match of fragment.matchAll(LIST_ITEM_RE)) {
    if (count >= MAX_LIST_ITEMS) break;
    count += 1;
    const itemText = toBlocks(match[1]).map((block) => block.text).join(' ');
    if (itemText) texts.push(itemText);
  }
  return texts;
}

function scanEntityView(view, matchers) {
  const comparisonFound = new Map();
  collectRivalMentions(view, matchers, comparisonFound);
  const listTexts = extractListItemTexts(view.fragment);
  const perName = new Map();

  for (const matcher of matchers) {
    let count = 0;
    const contexts = new Set();
    let firstExcerpt = '';

    for (const block of view.blocks) {
      matcher.globalRe.lastIndex = 0;
      const hits = block.text.match(matcher.globalRe);
      if (!hits || !hits.length) continue;
      count += hits.length;
      if (!firstExcerpt) firstExcerpt = clip(block.text, 160);
      if (block.level > 0) contexts.add('heading');
      else contexts.add('body');
    }

    for (const itemText of listTexts) {
      if (matcher.re.test(itemText)) {
        contexts.add('list');
        if (!firstExcerpt) firstExcerpt = clip(itemText, 160);
        break;
      }
    }

    if (comparisonFound.has(matcher.name)) {
      contexts.add('comparison');
      if (!firstExcerpt) firstExcerpt = clip(comparisonFound.get(matcher.name), 160);
    }

    perName.set(matcher.name, { count, contexts, firstExcerpt });
  }
  return perName;
}

/**
 * Reports where each requested brand or rival appears across headings, list items, comparison blocks,
 * and visible body copy so third-party listicle/directory presence checks work without paid APIs.
 */
function collectEntityMentions(staticView, renderedView, brandNames, rivalNames, blocked) {
  const matchers = entityMatchers(brandNames, rivalNames);
  if (!matchers.length || blocked) return [];
  const staticScan = scanEntityView(staticView, matchers);
  const renderedScan = renderedView ? scanEntityView(renderedView, matchers) : null;
  const order = ['comparison', 'heading', 'list', 'body'];

  return matchers.map((matcher) => {
    const s = staticScan.get(matcher.name);
    const r = renderedScan?.get(matcher.name);
    const count = Math.max(s?.count ?? 0, r?.count ?? 0);
    const mergedContexts = new Set([...(s?.contexts ?? []), ...(r?.contexts ?? [])]);
    const contexts = order.filter((ctx) => mergedContexts.has(ctx));
    const firstExcerpt = s?.firstExcerpt || r?.firstExcerpt || '';
    return {
      name: matcher.name,
      role: matcher.role,
      mentioned: count > 0 || contexts.length > 0,
      count,
      contexts,
      firstExcerpt,
    };
  });
}

function isComparisonContainer(attrSource) {
  if (!attrSource || !attrSource.trim()) return false;
  return Object.entries(parseAttributes(attrSource)).some(
    ([name, value]) =>
      (name === 'role' && (value.toLowerCase() === 'table' || value.toLowerCase() === 'grid')) ||
      ((name === 'class' || name === 'id' || name === 'aria-label' || name.startsWith('data-')) &&
        COMPARISON_ATTR_RE.test(value)),
  );
}

/** Inner HTML of the element opened just before `start`, found by counting same-name tags; capped in size. */
function containerInner(html, tag, start) {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  re.lastIndex = start;
  let depth = 1;
  let match;
  while ((match = re.exec(html)) && match.index - start <= MAX_CONTAINER_CHARS) {
    depth += match[1] ? -1 : 1;
    if (depth === 0) return html.slice(start, match.index);
  }
  return html.slice(start, start + MAX_CONTAINER_CHARS);
}

/**
 * Records the first table row, comparison grid cell, or comparison-section line that names each rival.
 * Grids are div/section blocks marked as comparisons by class, id, aria-label or data-* values, so
 * modern side-by-side layouts count like tables. No win/loss judgment.
 */
function collectRivalMentions(view, matchers, found) {
  const check = (text, where) => {
    for (const matcher of matchers) {
      if (!found.has(matcher.name) && matcher.re.test(text)) found.set(matcher.name, `${where}: ${clip(text, 160)}`);
    }
  };
  for (const table of view.fragment.match(/<table\b[\s\S]*?<\/table\s*>/gi) ?? []) {
    for (const row of toBlocks(table)) check(row.text, 'table');
  }
  let containers = 0;
  for (const open of view.fragment.matchAll(CONTAINER_OPEN_RE)) {
    if (containers >= MAX_COMPARISON_CONTAINERS) break;
    if (!isComparisonContainer(open[2])) continue;
    containers += 1;
    const inner = containerInner(view.fragment, open[1], open.index + open[0].length);
    for (const block of toBlocks(inner)) check(block.text, 'comparison grid');
  }
  view.blocks.forEach((block, index) => {
    if (!block.level || !COMPARISON_HEADING_RE.test(block.text)) return;
    for (let j = index; j < Math.min(view.blocks.length, index + 30); j += 1) {
      if (j > index && view.blocks[j].level && view.blocks[j].level <= block.level) break;
      check(view.blocks[j].text, 'comparison section');
    }
  });
}

function headingTexts(blocks, level, max) {
  return dedupe(blocks.filter((block) => block.level === level).map((block) => clip(block.text, 160))).slice(0, max);
}

function firstBlocks(blocks) {
  const out = [];
  for (const { text, level } of blocks) {
    if (out.length >= MAX_FIRST_BLOCKS) break;
    if (countWords(text) < 2 && !REAL_PRICE_RE.test(text) && !BLANK_PRICE_RE.test(text)) continue;
    out.push(clip(level ? `${'#'.repeat(level)} ${text}` : text));
  }
  return out;
}

/**
 * Facts about one page from its static HTML and, when given, the HTML a browser rendered.
 * @param {AnalyzePageInput} input
 * @returns {PageForensicsResult}
 */
export function analyzePage(input) {
  const url = oneLine(input?.url);
  let staticHtml = typeof input?.staticHtml === 'string' ? input.staticHtml : '';
  let truncated = Boolean(input?.truncated);
  if (staticHtml.length > MAX_HTML_CHARS) {
    staticHtml = staticHtml.slice(0, MAX_HTML_CHARS);
    truncated = true;
  }
  const renderedHtml =
    typeof input?.renderedHtml === 'string' && input.renderedHtml.trim()
      ? input.renderedHtml.slice(0, MAX_HTML_CHARS)
      : null;

  const head = readHead(staticHtml, url);
  const staticView = readView(staticHtml);
  const blocked = Boolean(input?.blocked) || looksBlocked(head.title, staticView);
  const candidateRendered = renderedHtml ? readView(renderedHtml) : null;
  const renderedView =
    candidateRendered && !looksBlocked(readHead(renderedHtml, url).title, candidateRendered) ? candidateRendered : null;
  const renderedBlocked = Boolean(candidateRendered && !renderedView);
  const renderedAvailable = Boolean(renderedView);
  const structureSource = renderedView && staticView.words < EMPTY_STATIC_WORDS ? 'rendered' : 'static';
  const structure = structureSource === 'rendered' ? renderedView : staticView;

  const staticLd = readJsonLd(staticHtml);
  const renderedLd = renderedView ? readJsonLd(renderedHtml) : { types: [], invalid: 0 };
  const jsonLdTypes = dedupe([...staticLd.types, ...renderedLd.types]).slice(0, MAX_JSONLD_TYPES);
  const staticPrices = priceFacts(staticView.blocks);
  const renderedPrices = renderedView ? priceFacts(renderedView.blocks) : null;

  const flags = [
    ...priceFlag({ staticView, staticPrices, renderedPrices, truncated, blocked }),
    ...contentFlag({ staticView, renderedView, renderedBlocked, truncated, blocked }),
    ...jsonLdFlag({
      jsonLdTypes,
      invalidBlocks: staticLd.invalid + renderedLd.invalid,
      truncated,
      blocked,
      renderedAvailable,
    }),
  ];
  const signals = {
    static: readCopySignals(staticHtml, staticView, staticLd.facts),
    rendered: renderedView ? readCopySignals(renderedHtml, renderedView, renderedLd.facts) : null,
  };
  const noindex = blocked ? [] : noindexDirectives(signals);
  if (noindex.length) flags.push(flag('noindex', 'detected', `Robots meta: ${noindex.join(', ')}`));
  const canonicalKey = pageUrlKey(head.canonical);
  const pageKey = pageUrlKey(url);
  if (!blocked && canonicalKey && pageKey && canonicalKey !== pageKey) {
    flags.push(flag('canonical_elsewhere', 'detected', `Canonical points to ${head.canonical}`));
  }
  const matchers = rivalMatchers(input?.rivalNames);
  if (!blocked && matchers.length) {
    const found = new Map();
    collectRivalMentions(staticView, matchers, found);
    if (renderedView) collectRivalMentions(renderedView, matchers, found);
    for (const [name, evidence] of [...found].slice(0, MAX_RIVAL_FLAGS)) {
      flags.push(flag('table_names_rival', 'detected', `${name} (${evidence})`));
    }
    if (found.size === 0 && staticView.words < EMPTY_STATIC_WORDS && !renderedAvailable) {
      const reason = renderedBlocked
        ? 'the rendered copy looked blocked'
        : 'no rendered copy was provided';
      flags.push(
        flag(
          'table_names_rival',
          'unknown',
          `Static HTML has only ${staticView.words} words and ${reason}, so comparison tables could not be checked.`,
        ),
      );
    }
  }
  const entityMentions = collectEntityMentions(
    staticView,
    renderedView,
    input?.brandNames,
    input?.rivalNames,
    blocked,
  );

  return {
    url,
    head: {
      title: head.title,
      metaDescription: head.metaDescription,
      canonical: head.canonical,
      robots: head.robots,
      hreflang: head.hreflang,
    },
    jsonLdTypes,
    h1: headingTexts(structure.blocks, 1, MAX_H1),
    h2: headingTexts(structure.blocks, 2, MAX_H2),
    wordCount: { static: staticView.words, rendered: renderedView ? renderedView.words : null },
    firstBlocks: firstBlocks(structure.blocks),
    priceLines: {
      static: staticPrices.lines.slice(0, MAX_PRICE_LINES),
      rendered: renderedPrices ? renderedPrices.lines.slice(0, MAX_PRICE_LINES) : null,
    },
    entityMentions,
    coverage: { renderedAvailable, truncated, blocked, structureSource },
    signals,
    flags,
  };
}

/**
 * True when the static HTML shows a price slot without its amount ("-- / month"), so a caller
 * knows a rendered copy is needed even when the static page otherwise looks complete.
 * @param {string} staticHtml
 * @returns {boolean}
 */
export function hasStaticPricePlaceholder(staticHtml) {
  const html = typeof staticHtml === 'string' ? staticHtml.slice(0, MAX_HTML_CHARS) : '';
  return priceFacts(readView(html).blocks).placeholders.length > 0;
}
