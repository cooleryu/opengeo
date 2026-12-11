import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { loadProjectSeed } from '../project-data';
import { PublicSourceError, readPublicSource } from '../project-public-source';
import { evidenceLocation, projectDataDirectory, withGeoProject } from '../projects';
import type { GeoAsset } from '../types';
import {
  assertPublicPlaywrightUrl,
  installPublicEgressRoute,
  isPublicRenderableUrl,
  resolvePublicPlaywrightStartUrl,
} from './page-audit-egress';
import { hasStaticPricePlaceholder } from './shared-audit';

export {
  assertPublicPlaywrightUrl,
  installPublicEgressRoute,
  isPublicRenderableUrl,
  resolvePublicPlaywrightStartUrl,
};

/** One same-site page the auditor may use as evidence that a fact already exists. */
export interface SiteFactsPage {
  url: string;
  title: string;
  headings: string[];
  facts: string[];
}

export type SiteFactsReader = (url: string, signal?: AbortSignal) => Promise<{ url: string; text: string }>;

export function auditShotsDirectory(projectId: string): string {
  return withGeoProject(projectId, () => path.join(projectDataDirectory(), 'audit-shots'));
}

export function isLiveWebUrl(url?: string | null): boolean {
  if (!isPublicRenderableUrl(url)) return false;
  try {
    const host = new URL(url!).hostname.toLowerCase().replace(/^www\./, '');
    return host !== 'github.com';
  } catch {
    return false;
  }
}

export function normalizeUrlStem(url?: string | null): string {
  if (!url) return '';
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(www\.)?/, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
}

export function formatPublicUrlLabel(url: string, fallback = ''): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes('github.com')) {
      const m = parsed.pathname.match(/\/blob\/[^/]+\/(.+)$/);
      if (m) return decodeURIComponent(m[1]);
    }
    return `${parsed.hostname.replace(/^www\./i, '')}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return fallback || url;
  }
}

/** Prices, percentages and stat counters worth keeping even when short ("$19/mo", "20% off", "+2", "30+", "10x"). */
const PRICE_OR_METRIC_RE =
  /[$€£¥]\s?\d|\d\s?%|\/\s?(?:mo|month|yr|year|user|seat|member)\b|\bper\s+(?:month|user|seat|member|year)\b|^(?:\+\d[\d.,]*|\d[\d.,]*\s?[+xX])$/i;
const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'i', 'img', 'ins',
  'kbd', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr',
]);

/** Text of an element whose children are inline, adding a space only where two words would collide. */
function inlineText(node: Element): string {
  let out = '';
  let prevWasElement = false;
  node.childNodes.forEach((child) => {
    const isElement = child.nodeType === 1;
    const text = child.textContent ?? '';
    if (!text) return;
    if (isElement && prevWasElement && out && !/\s$/.test(out) && !/^\s/.test(text)) {
      const glued = /[$€£¥(\[/]$/.test(out) || /^[/.,;:!?%)\]]/.test(text);
      if (!glued) out += ' ';
    }
    out += text;
    prevWasElement = isElement;
  });
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Deterministic HTML-to-structured-Markdown extractor for arbitrary public websites (SaaS / docs / landing pages).
 * Keeps H1-H3 section boundaries (H4-H6 become `####` lines), paragraphs, list items, tables and short
 * price lines so `parsePageSections` works identically to repo docs.
 */
export function extractStructuredMarkdownFromHtml(html: string, pageUrl: string): string {
  const dom = new JSDOM(html, { url: pageUrl });
  const doc = dom.window.document;

  doc
    .querySelectorAll('script, style, noscript, svg, iframe, template, [aria-hidden="true"]')
    .forEach((el) => el.remove());

  // Strip nav/cookie chrome outside main content if a clean <main> exists
  const mainEl = doc.querySelector('main') ?? doc.querySelector('article') ?? doc.body;
  if (!mainEl) return '';

  const blocks: string[] = [];
  const pushBlock = (text: string) => {
    const cleaned = text.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length < 2) return;
    // Suppress only immediate consecutive duplicates so repeated features across pricing tiers survive.
    if (blocks.length > 0 && blocks[blocks.length - 1].toLowerCase() === cleaned.toLowerCase()) return;
    blocks.push(cleaned);
  };

  const titleText = doc.title?.trim();
  const firstH1 = mainEl.querySelector('h1')?.textContent?.replace(/\s+/g, ' ').trim();
  if (!firstH1 && titleText) {
    pushBlock(`# ${titleText}`);
  }

  const walk = (node: Element) => {
    const tag = node.tagName.toLowerCase();
    if (['nav', 'footer', 'aside', 'form', 'dialog', 'button'].includes(tag)) return;

    if (tag === 'h1') {
      const txt = node.textContent?.replace(/\s+/g, ' ').trim() || '';
      if (txt) pushBlock(`# ${txt}`);
      return;
    }
    if (tag === 'h2') {
      const txt = node.textContent?.replace(/\s+/g, ' ').trim() || '';
      if (txt) pushBlock(`## ${txt}`);
      return;
    }
    if (tag === 'h3') {
      const txt = node.textContent?.replace(/\s+/g, ' ').trim() || '';
      if (txt) pushBlock(`### ${txt}`);
      return;
    }
    if (/^h[4-6]$/.test(tag)) {
      const txt = node.textContent?.replace(/\s+/g, ' ').trim() || '';
      if (txt) pushBlock(`#### ${txt}`);
      return;
    }
    if (tag === 'table') {
      const rows = Array.from(node.querySelectorAll('tr'))
        .map((tr) =>
          Array.from(tr.querySelectorAll('th, td'))
            .map((cell) => (cell.textContent || '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim())
            .filter((cell, idx, arr) => cell.length > 0 || arr.some(Boolean)),
        )
        .filter((cells) => cells.length >= 2 && cells.some(Boolean));
      if (rows.length >= 2) {
        const colCount = Math.max(...rows.map((r) => r.length));
        const padRow = (r: string[]) =>
          `| ${Array.from({ length: colCount }, (_, i) => r[i] || '-').join(' | ')} |`;
        const tableLines = [
          padRow(rows[0]),
          `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`,
          ...rows.slice(1).map(padRow),
        ];
        blocks.push(tableLines.join('\n'));
      }
      return;
    }
    if (tag === 'p' || tag === 'blockquote' || tag === 'pre') {
      const txt = node.textContent?.replace(/\s+/g, ' ').trim() || '';
      if (txt.length >= 12 || PRICE_OR_METRIC_RE.test(txt)) pushBlock(txt);
      return;
    }
    if (tag === 'li') {
      if (node.querySelector('p, h1, h2, h3, h4, h5, h6, ul, ol')) {
        Array.from(node.children).forEach(walk);
        return;
      }
      const txt = inlineText(node);
      if (txt.length >= 8 || PRICE_OR_METRIC_RE.test(txt)) pushBlock(`- ${txt}`);
      return;
    }

    const children = Array.from(node.children);
    if (children.length === 0) {
      const txt = node.textContent?.replace(/\s+/g, ' ').trim() || '';
      const isLinkOrLabel = tag === 'a' || tag === 'label';
      const isQuietTag = tag === 'span' || tag === 'small';
      const priceLine = txt.length <= 40 && PRICE_OR_METRIC_RE.test(txt);
      if (!isLinkOrLabel && ((txt.length >= 24 && !isQuietTag) || priceLine)) {
        pushBlock(txt);
      }
      return;
    }
    // A container of inline pieces (e.g. <div><span>$19</span><span>/mo</span></div>) is one line of text.
    const childTags = children.map((child) => child.tagName.toLowerCase());
    if (
      tag !== 'a' &&
      tag !== 'label' &&
      childTags.every((childTag) => INLINE_TAGS.has(childTag)) &&
      !childTags.every((childTag) => childTag === 'a')
    ) {
      const txt = inlineText(node);
      if (txt.length >= 12 || PRICE_OR_METRIC_RE.test(txt)) pushBlock(txt);
      return;
    }
    for (const child of children) {
      walk(child);
    }
  };

  walk(mainEl);
  return blocks.join('\n\n').slice(0, 60_000);
}

/** A live page that came back as real sections, not a login wall or an empty JS shell. */
export function isStructuredLiveMarkdown(markdown: string): boolean {
  const text = markdown.trim();
  return text.length >= 400 && (text.match(/^##\s+\S/gm)?.length ?? 0) >= 2;
}

/**
 * Which copy to audit for a live page: the fresh fetch when it has real structure, otherwise the
 * stored copy, otherwise whatever the fetch returned.
 */
export function chooseAuditContent(live: string, stored: string): { markdown: string; source: 'live' | 'snapshot' } {
  if (isStructuredLiveMarkdown(live)) return { markdown: live.trim(), source: 'live' };
  if (stored.trim()) return { markdown: stored.trim(), source: 'snapshot' };
  return { markdown: live.trim(), source: 'live' };
}

const AUDIT_SNAPSHOT_DIR = 'live-page-snapshots';

/** Saves the exact page text an audit read; returns its path relative to the project data directory. */
export function writeAuditContentSnapshot(projectId: string, auditId: string, markdown: string): string | null {
  try {
    return withGeoProject(projectId, () => {
      const relative = `${AUDIT_SNAPSHOT_DIR}/audit-${auditId.replace(/[^\w-]/g, '')}.md`;
      const file = path.join(projectDataDirectory(), relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${markdown.trim()}\n`, 'utf8');
      return relative;
    });
  } catch {
    return null;
  }
}

/** Reads an audit's saved page copy; only files inside the project's snapshot folder are accepted. */
export function readAuditContentSnapshot(projectId: string, relativeFile?: string | null): string | null {
  if (!relativeFile) return null;
  return withGeoProject(projectId, () => {
    const folder = path.resolve(projectDataDirectory(), AUDIT_SNAPSHOT_DIR);
    const file = path.resolve(projectDataDirectory(), relativeFile);
    if (!file.startsWith(`${folder}${path.sep}`) || !fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, 'utf8');
    return text.trim() ? text : null;
  });
}

function liveSnapshotCachePath(projectId: string, url: string): string {
  const hash = createHash('sha256').update(url.trim()).digest('hex').slice(0, 16);
  return withGeoProject(projectId, () =>
    path.join(projectDataDirectory(), 'live-page-snapshots', `${hash}.md`),
  );
}

/** One live page as it was read: the audit text plus the raw HTML a page check needs. */
export interface LiveWebPage {
  markdown: string;
  /** Markdown extracted strictly from static HTML before any JS render; lets static-placeholder anchors verify cleanly. */
  staticMarkdown: string;
  /** HTML a non-browser client received; empty when that fetch failed or the text came from cache. */
  staticHtml: string;
  /** HTML after JavaScript ran in the guarded browser; null when no render happened. */
  renderedHtml: string | null;
  /** The static copy was too large to read whole. */
  truncated: boolean;
  /** The static copy could not be read (login wall, bot block, timeout or HTTP error). */
  blocked: boolean;
  /** Final address after redirects. */
  url: string;
}

/**
 * Reads a public page once: static HTML first, then one render in a guarded headless browser when
 * the static text is thin or heading-less, shows blank price slots, or the caller needs the
 * rendered copy. Private addresses and bad redirects are never rendered.
 */
export async function fetchLiveWebPage(
  projectId: string,
  url: string,
  options?: { forceRefresh?: boolean; signal?: AbortSignal; requireRendered?: boolean },
): Promise<LiveWebPage> {
  const pageResult = (markdown: string, extra: Partial<LiveWebPage> = {}): LiveWebPage => ({
    markdown: markdown.trim(),
    staticMarkdown: '',
    staticHtml: '',
    renderedHtml: null,
    truncated: false,
    blocked: false,
    url,
    ...extra,
  });
  if (options?.signal?.aborted) {
    throw new Error('Aborted');
  }
  if (!isPublicRenderableUrl(url)) {
    return pageResult('');
  }
  const cacheFile = liveSnapshotCachePath(projectId, url);
  if (!options?.forceRefresh && !options?.requireRendered && fs.existsSync(cacheFile)) {
    const stat = fs.statSync(cacheFile);
    if (Date.now() - stat.mtimeMs < 15 * 60_000) {
      const cached = fs.readFileSync(cacheFile, 'utf8').trim();
      if (cached.length >= 160) return pageResult(cached);
    }
  }

  let extracted = '';
  let staticMarkdown = '';
  let resolvedUrl = url;
  let staticHtml = '';
  let renderedHtml: string | null = null;
  let truncated = false;
  let blocked = false;
  try {
    const source = await readPublicSource(url, {
      maxBytes: 2_500_000,
      timeoutMs: 12_000,
      maxRedirects: 3,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      signal: options?.signal,
    });
    resolvedUrl = source.url || url;
    staticHtml = source.text;
    extracted = extractStructuredMarkdownFromHtml(staticHtml, resolvedUrl);
    staticMarkdown = extracted.trim();
  } catch (err) {
    if (options?.signal?.aborted) throw err;
    const reason = err instanceof PublicSourceError ? err.params?.reason : undefined;
    // Never fall through to Playwright when readPublicSource blocked an SSRF or bad redirect.
    if (reason === 'private_address' || reason === 'bad_redirect') {
      return pageResult('');
    }
    // Fall through to guarded Playwright fallback for JS-rendered SPAs or strict endpoints
    truncated = reason === 'too_large';
    blocked = !truncated;
  }

  if (options?.signal?.aborted) {
    throw new Error('Aborted');
  }

  // Thin or heading-less HTML usually means a JS-rendered page; blank price slots fill in only after JS.
  const needsRender =
    options?.requireRendered ||
    extracted.length < 1_500 ||
    !/^##\s+\S/m.test(extracted) ||
    hasStaticPricePlaceholder(staticHtml);
  if (needsRender) {
    const safeUrl =
      resolvedUrl !== url
        ? await assertPublicPlaywrightUrl(resolvedUrl)
        : await resolvePublicPlaywrightStartUrl(url, options?.signal);
    if (!safeUrl || options?.signal?.aborted) {
      if (options?.signal?.aborted) throw new Error('Aborted');
      return pageResult(extracted, { staticMarkdown, staticHtml, truncated, blocked, url: resolvedUrl });
    }
    let browser: { close: () => Promise<void> } | null = null;
    try {
      const pw = await import('playwright');
      let launched: Awaited<ReturnType<typeof pw.chromium.launch>> | null = null;
      for (const launchOpts of [
        { headless: true },
        { headless: true, channel: 'chrome' as const },
        { headless: true, channel: 'msedge' as const },
      ]) {
        if (options?.signal?.aborted) break;
        try {
          launched = await pw.chromium.launch(launchOpts);
          browser = launched;
          break;
        } catch {
          // Try next channel
        }
      }
      if (launched && !options?.signal?.aborted) {
        const context = await launched.newContext({
          viewport: { width: 1280, height: 900 },
          serviceWorkers: 'block',
        });
        await installPublicEgressRoute(context);
        const page = await context.newPage();
        await page.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 18_000 });
        if (options?.signal?.aborted) throw new Error('Aborted');
        await page.waitForTimeout(1000);
        if (options?.signal?.aborted) throw new Error('Aborted');
        const html = await page.content();
        renderedHtml = html;
        const pwExtracted = extractStructuredMarkdownFromHtml(html, page.url() || safeUrl);
        const gainsStructure = isStructuredLiveMarkdown(pwExtracted) && !isStructuredLiveMarkdown(extracted);
        if (gainsStructure || pwExtracted.length > extracted.length) {
          extracted = pwExtracted;
        }
      }
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      // Keep best-effort extracted content
    } finally {
      await browser?.close().catch(() => {});
    }
  }

  if (options?.signal?.aborted) {
    throw new Error('Aborted');
  }
  if (extracted.trim()) {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, `${extracted.trim()}\n`, 'utf8');
  }
  return pageResult(extracted, { staticMarkdown, staticHtml, renderedHtml, truncated, blocked, url: resolvedUrl });
}

/** The audit text of a live page; see `fetchLiveWebPage` for the raw HTML as well. */
export async function fetchLiveWebPageMarkdown(
  projectId: string,
  url: string,
  options?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<string> {
  return (await fetchLiveWebPage(projectId, url, options)).markdown;
}

/**
 * Pages buyers check before choosing, best first; matched against URL path segments or link text.
 * Privacy and security pages come last: they are read so nobody reports them missing, not to rank.
 */
const KEY_LINK_WORDS = [
  'pricing', 'plans', 'integrations', 'features', 'docs', 'use-cases', 'customers', 'privacy', 'security',
];
const TRUST_LINK_WORDS = new Set(['privacy', 'security']);
const EXCLUDED_SITE_LINK_SEGMENTS = new Set([
  'blog', 'news', 'press', 'careers', 'jobs', 'legal', 'terms', 'login', 'signin', 'signup',
]);

function siteHost(url?: string | null): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Same-site links to the pages buyers check most (pricing, plans, integrations, …), best first. */
export function extractKeySiteLinks(html: string, baseUrl: string, limit = 3): string[] {
  const host = siteHost(baseUrl);
  if (!host) return [];
  const self = normalizeUrlStem(baseUrl);
  const doc = new JSDOM(html, { url: baseUrl }).window.document;
  const best = new Map<string, { href: string; rank: number; depth: number }>();
  for (const anchor of Array.from(doc.querySelectorAll('a[href]'))) {
    let url: URL;
    try {
      url = new URL(anchor.getAttribute('href') ?? '', baseUrl);
    } catch {
      continue;
    }
    if (!['http:', 'https:'].includes(url.protocol) || siteHost(url.href) !== host) continue;
    url.hash = '';
    url.search = '';
    const stem = normalizeUrlStem(url.href);
    if (!stem || stem === self) continue;
    const segments = url.pathname.toLowerCase().split('/').filter(Boolean);
    const label = (anchor.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const rank = KEY_LINK_WORDS.findIndex(
      (word) =>
        segments.some((seg) => seg === word || seg.startsWith(`${word}-`)) ||
        label === word.replace('-', ' '),
    );
    if (rank < 0) continue;
    // "/legal/privacy" is still the privacy policy; other legal, blog and account pages stay out.
    const trustPage = TRUST_LINK_WORDS.has(KEY_LINK_WORDS[rank]);
    if (segments.some((seg) => EXCLUDED_SITE_LINK_SEGMENTS.has(seg) && !(trustPage && seg === 'legal'))) continue;
    const prev = best.get(stem);
    if (!prev || rank < prev.rank || (rank === prev.rank && segments.length < prev.depth)) {
      best.set(stem, { href: url.href, rank, depth: segments.length });
    }
  }
  return [...best.values()]
    .sort((a, b) => a.rank - b.rank || a.depth - b.depth)
    .slice(0, limit)
    .map((entry) => entry.href);
}

/** Headings (max 12) and about `budget` characters of fact lines, preferring prices, lists and table rows. */
export function summarizePageFacts(markdown: string, budget = 1_000): { headings: string[]; facts: string[] } {
  const headings: string[] = [];
  const candidates: Array<{ text: string; score: number; order: number }> = [];
  const seen = new Set<string>();
  markdown
    .replace(/\r\n/g, '\n')
    .split('\n')
    .forEach((raw, order) => {
      const line = raw.trim();
      if (!line || /^\|?\s*:?-{3,}/.test(line)) return;
      const heading = line.match(/^#{1,6}\s+(.+)$/);
      if (heading) {
        if (headings.length < 12) headings.push(heading[1].trim().slice(0, 120));
        return;
      }
      const text = line.replace(/^[-*+]\s+/, '').replace(/\s+/g, ' ').slice(0, 240);
      if (text.length < 12 && !PRICE_OR_METRIC_RE.test(text)) return;
      if (seen.has(text.toLowerCase())) return;
      seen.add(text.toLowerCase());
      const score = (PRICE_OR_METRIC_RE.test(text) ? 2 : 0) + (/^[-*+|]/.test(line) ? 1 : 0);
      candidates.push({ text, score, order });
    });
  const picked: typeof candidates = [];
  let used = 0;
  for (const candidate of [...candidates].sort((a, b) => b.score - a.score || a.order - b.order)) {
    if (used + candidate.text.length > budget) continue;
    picked.push(candidate);
    used += candidate.text.length;
  }
  return { headings, facts: picked.sort((a, b) => a.order - b.order).map((c) => c.text) };
}

/** Stored text of any project asset: its saved snapshot file, else the stored excerpt. */
function readStoredAssetText(projectId: string, asset: GeoAsset): string {
  if (asset.sourcePath) {
    try {
      const file = withGeoProject(projectId, () => evidenceLocation(asset.sourcePath).target);
      if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
    } catch {
      // Fall back to the stored excerpt below.
    }
  }
  return asset.markdown ?? '';
}

const defaultSiteFactsReader: SiteFactsReader = (url, signal) =>
  readPublicSource(url, { maxBytes: 1_500_000, timeoutMs: 8_000, maxRedirects: 3, accept: 'text/html, text/plain;q=0.8', signal });

/**
 * Facts from other pages of the same site, so the auditor never reports as missing something the
 * site already says elsewhere. Saved pages are matched by site address regardless of their
 * ownership label (sub-pages are often saved as research documents). Up to `maxLinkedPages` key
 * pages linked from the target are read through the guarded public fetcher. Never throws.
 */
export async function buildSiteFacts(
  projectId: string,
  options: {
    targetUrl: string;
    assets?: GeoAsset[];
    reader?: SiteFactsReader;
    maxSavedPages?: number;
    maxLinkedPages?: number;
    signal?: AbortSignal;
  },
): Promise<SiteFactsPage[]> {
  const host = siteHost(options.targetUrl);
  if (!host) return [];
  const pages: SiteFactsPage[] = [];
  const covered = new Set<string>([normalizeUrlStem(options.targetUrl)]);

  // Fetch linked high-priority pages live FIRST so stale onboarding snapshots never shadow current pricing/plans.
  const maxLinked = options.maxLinkedPages ?? 4;
  if (maxLinked > 0 && !options.signal?.aborted) {
    const reader = options.reader ?? defaultSiteFactsReader;
    try {
      const home = await reader(options.targetUrl, options.signal);
      if (options.signal?.aborted) return [];
      const links = extractKeySiteLinks(home.text, home.url || options.targetUrl, 10)
        .filter((link) => !covered.has(normalizeUrlStem(link)))
        .slice(0, maxLinked);
      const settled = await Promise.allSettled(
        links.map(async (link) => {
          if (options.signal?.aborted) return null;
          const page = await reader(link, options.signal);
          if (siteHost(page.url || link) !== host) return null;
          const markdown = /<(?:html|body|main|div|p)\b/i.test(page.text)
            ? extractStructuredMarkdownFromHtml(page.text, page.url || link)
            : page.text;
          const title = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() || formatPublicUrlLabel(link);
          return { url: link, title: title.slice(0, 160), ...summarizePageFacts(markdown) };
        }),
      );
      for (const result of settled) {
        if (result.status === 'fulfilled' && result.value?.facts.length) {
          covered.add(normalizeUrlStem(result.value.url));
          pages.push(result.value);
        }
      }
    } catch {
      // Fall back cleanly to saved assets below.
    }
  }

  // Supplement with saved same-site assets for pages not fetched live above.
  try {
    const assets = options.assets ?? loadProjectSeed(projectId).assets;
    let savedAdded = 0;
    for (const asset of assets) {
      if (savedAdded >= (options.maxSavedPages ?? 6)) break;
      if (!asset.publicUrl || siteHost(asset.publicUrl) !== host) continue;
      const stem = normalizeUrlStem(asset.publicUrl);
      if (covered.has(stem)) continue;
      const summary = summarizePageFacts(readStoredAssetText(projectId, asset));
      if (!summary.facts.length) continue;
      covered.add(stem);
      savedAdded += 1;
      const dateNote = asset.publishedAt ? ` (saved ${asset.publishedAt.slice(0, 10)})` : '';
      pages.push({ url: asset.publicUrl, title: `${asset.title.slice(0, 140)}${dateNote}`, ...summary });
    }
  } catch {
    // Saved pages are a bonus; keep going without them.
  }

  return pages;
}
