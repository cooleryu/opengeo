import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { loadProjectSeed } from '../project-data';
import { normalizeProjectEntryUrl } from '../project-onboarding-store';
import { isPublicProjectAddress, lookupPublicProjectHost } from '../project-public-network';
import { readPublicSource } from '../project-public-source';
import { evidenceLocation, projectDataDirectory, withGeoProject } from '../projects';
import type { GeoAsset } from '../types';

/** One same-site page the auditor may use as evidence that a fact already exists. */
export interface SiteFactsPage {
  url: string;
  title: string;
  headings: string[];
  facts: string[];
}

export type SiteFactsReader = (url: string) => Promise<{ url: string; text: string }>;

export function auditShotsDirectory(projectId: string): string {
  return withGeoProject(projectId, () => path.join(projectDataDirectory(), 'audit-shots'));
}

export function isPublicRenderableUrl(url?: string | null): boolean {
  if (!url) return false;
  try {
    const normalized = new URL(normalizeProjectEntryUrl(url));
    if (!['http:', 'https:'].includes(normalized.protocol)) return false;
    const host = normalized.hostname.toLowerCase().replace(/^www\./, '');
    return host !== 'raw.githubusercontent.com';
  } catch {
    return false;
  }
}

/** Validates that a URL targets a public, globally routable HTTP(S) host via DNS/IP checks. */
export async function assertPublicPlaywrightUrl(rawUrl: string): Promise<string | null> {
  if (!isPublicRenderableUrl(rawUrl)) return null;
  try {
    const normalized = normalizeProjectEntryUrl(rawUrl);
    const parsed = new URL(normalized);
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookupPublicProjectHost(host);
    if (!addrs.length || addrs.some((a) => !isPublicProjectAddress(a.address))) return null;
    return rawUrl.trim();
  } catch {
    return null;
  }
}

/** Blocks private/loopback/metadata hosts and non-web schemes for all Playwright requests and redirects. */
export async function installPublicEgressRoute(page: import('playwright').Page): Promise<void> {
  const hostCache = new Map<string, boolean>();
  const isHostPublic = async (raw: string): Promise<boolean> => {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return true;
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (parsed.username || parsed.password) return false;
      const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (!host) return false;
      const cached = hostCache.get(host);
      if (cached !== undefined) return cached;
      if (isIP(host)) {
        const ok = isPublicProjectAddress(host);
        hostCache.set(host, ok);
        return ok;
      }
      normalizeProjectEntryUrl(raw);
      const addrs = await lookupPublicProjectHost(host);
      const ok = addrs.length > 0 && addrs.every((a) => isPublicProjectAddress(a.address));
      hostCache.set(host, ok);
      return ok;
    } catch {
      return false;
    }
  };
  await page.route('**/*', async (route) => {
    const reqUrl = route.request().url();
    if (await isHostPublic(reqUrl)) {
      await route.continue();
    } else {
      await route.abort('blockedbyclient');
    }
  });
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

export async function fetchLiveWebPageMarkdown(
  projectId: string,
  url: string,
  options?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<string> {
  if (options?.signal?.aborted) {
    throw new Error('Aborted');
  }
  if (!isPublicRenderableUrl(url)) {
    return '';
  }
  const cacheFile = liveSnapshotCachePath(projectId, url);
  if (!options?.forceRefresh && fs.existsSync(cacheFile)) {
    const stat = fs.statSync(cacheFile);
    if (Date.now() - stat.mtimeMs < 15 * 60_000) {
      const cached = fs.readFileSync(cacheFile, 'utf8').trim();
      if (cached.length >= 160) return cached;
    }
  }

  let extracted = '';
  try {
    const source = await readPublicSource(url, {
      maxBytes: 2_500_000,
      timeoutMs: 12_000,
      maxRedirects: 3,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      signal: options?.signal,
    });
    extracted = extractStructuredMarkdownFromHtml(source.text, source.url || url);
  } catch (err) {
    if (options?.signal?.aborted) throw err;
    // Fall through to guarded Playwright fallback for JS-rendered SPAs or strict endpoints
  }

  if (options?.signal?.aborted) {
    throw new Error('Aborted');
  }

  // Thin or heading-less HTML usually means a JS-rendered page: render it once in a guarded browser.
  if (extracted.length < 1_500 || !/^##\s+\S/m.test(extracted)) {
    const safeUrl = await assertPublicPlaywrightUrl(url);
    if (!safeUrl || options?.signal?.aborted) {
      if (options?.signal?.aborted) throw new Error('Aborted');
      return extracted.trim();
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
          break;
        } catch {
          // Try next channel
        }
      }
      if (launched && !options?.signal?.aborted) {
        browser = launched;
        const page = await launched.newPage({ viewport: { width: 1280, height: 900 } });
        await installPublicEgressRoute(page);
        await page.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 18_000 });
        if (options?.signal?.aborted) throw new Error('Aborted');
        await page.waitForTimeout(1000);
        if (options?.signal?.aborted) throw new Error('Aborted');
        const renderedHtml = await page.content();
        const pwExtracted = extractStructuredMarkdownFromHtml(renderedHtml, page.url() || safeUrl);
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
  return extracted.trim();
}

/** Pages buyers check before choosing, best first; matched against URL path segments or link text. */
const KEY_LINK_WORDS = ['pricing', 'plans', 'integrations', 'features', 'docs', 'use-cases', 'customers'];
const EXCLUDED_SITE_LINK_SEGMENTS = new Set([
  'blog', 'news', 'press', 'careers', 'jobs', 'legal', 'privacy', 'terms', 'login', 'signin', 'signup',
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
    if (segments.some((seg) => EXCLUDED_SITE_LINK_SEGMENTS.has(seg))) continue;
    const label = (anchor.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const rank = KEY_LINK_WORDS.findIndex(
      (word) =>
        segments.some((seg) => seg === word || seg.startsWith(`${word}-`)) ||
        label === word.replace('-', ' '),
    );
    if (rank < 0) continue;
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

const defaultSiteFactsReader: SiteFactsReader = (url) =>
  readPublicSource(url, { maxBytes: 1_500_000, timeoutMs: 8_000, maxRedirects: 3, accept: 'text/html, text/plain;q=0.8' });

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
  const maxLinked = options.maxLinkedPages ?? 3;
  if (maxLinked > 0 && !options.signal?.aborted) {
    const reader = options.reader ?? defaultSiteFactsReader;
    try {
      const home = await reader(options.targetUrl);
      const links = extractKeySiteLinks(home.text, home.url || options.targetUrl, 10)
        .filter((link) => !covered.has(normalizeUrlStem(link)))
        .slice(0, maxLinked);
      const settled = await Promise.allSettled(
        links.map(async (link) => {
          const page = await reader(link);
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
