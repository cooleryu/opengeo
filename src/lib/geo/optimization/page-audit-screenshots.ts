import fs from 'node:fs';
import path from 'node:path';
import type { HumanProgressStep } from '../../agent-hub';
import { resolveProjectUiLanguage } from '../i18n';
import { loadProjectSeed } from '../project-data';
import {
  auditShotsDirectory,
  installPublicEgressRoute,
  isPublicRenderableUrl,
  resolvePublicPlaywrightStartUrl,
} from './page-audit-web';

export interface ScreenshotTargetFinding {
  id: string;
  anchorQuote: string;
  sectionHeading: string;
  screenshotFile?: string;
  screenshotMatch?: 'quote' | 'heading';
}

/** Screenshot text matching: the same folding as quote checks, lower-cased with spaces collapsed. */
export function normalizeScreenshotText(value: string): string {
  return value
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[‐‑‒–—―]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** A finding's anchor as it reads on the rendered page: no Markdown, HTML or list markers. */
export function cleanScreenshotQuote(anchorQuote: string): string {
  return anchorQuote
    .replace(/<[^>]+>/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(^|\n)\s*(?:[-+]|\d+[.)])\s+/g, '$1')
    .replace(/[`*_#>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

/**
 * Text to look for on the rendered page, in order: the quote's first 40 characters, its first 24,
 * its last 40, then the section heading.
 */
export function buildScreenshotNeedles(
  anchorQuote: string,
  sectionHeading: string,
): Array<{ text: string; kind: 'quote' | 'heading' }> {
  const quote = normalizeScreenshotText(cleanScreenshotQuote(anchorQuote));
  const heading = normalizeScreenshotText(
    sectionHeading.replace(/^Opening\s*\/\s*|^顶部介绍\s*·\s*/i, '').replace(/^#+\s*/, ''),
  );
  const needles: Array<{ text: string; kind: 'quote' | 'heading' }> = [];
  const add = (text: string, kind: 'quote' | 'heading') => {
    const clean = text.trim();
    if (clean.length >= 4 && !needles.some((n) => n.text === clean)) needles.push({ text: clean, kind });
  };
  if (quote.length >= 24) add(quote.slice(0, 40), 'quote');
  if (quote.length >= 12) add(quote.slice(0, Math.min(24, quote.length)), 'quote');
  if (quote.length > 40) add(quote.slice(-40), 'quote');
  add(heading, 'heading');
  return needles;
}

/**
 * Best-effort live DOM section screenshot capture for BOTH public websites (`siteUrl`)
 * AND rendered GitHub repo / README pages (`github.com/...`).
 * Highlights the exact matched DOM block with a crisp amber dashed frame and crops cleanly.
 * Never throws or fails an audit if Playwright/network is unavailable.
 */
export async function captureLiveWebSectionScreenshots(
  projectId: string,
  auditId: string,
  targetUrl: string,
  findings: ScreenshotTargetFinding[],
  onProgress?: (step: HumanProgressStep) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!isPublicRenderableUrl(targetUrl) || !findings.length || signal?.aborted) return;
  const isGitHub = /(?:^|\.)github\.com$/i.test(new URL(targetUrl).hostname);
  const renderUrl = isGitHub
    ? targetUrl.replace(/\/blob\/[^/]+\/README\.md$/i, '')
    : targetUrl;
  const safeUrl = await resolvePublicPlaywrightStartUrl(renderUrl, signal);
  if (!safeUrl || signal?.aborted) return;

  let browser: { close: () => Promise<void> } | null = null;
  try {
    let uiLanguage: 'en' | 'zh' = 'zh';
    try {
      uiLanguage = resolveProjectUiLanguage(loadProjectSeed(projectId).project);
    } catch {
      // Keep the default wording when the project cannot be loaded.
    }
    onProgress?.({
      at: new Date().toISOString(),
      agentId: 'page-section-auditor',
      kind: 'tool',
      message: uiLanguage === 'en'
        ? 'Opening the live page to find each section and capture a highlighted screenshot…'
        : '正在打开线上页面定位对应区块并截取局部高亮图…',
    });
    const pw = await import('playwright');
    let launched: Awaited<ReturnType<typeof pw.chromium.launch>> | null = null;
    for (const launchOpts of [
      { headless: true },
      { headless: true, channel: 'chrome' as const },
      { headless: true, channel: 'msedge' as const },
    ]) {
      if (signal?.aborted) return;
      try {
        launched = await pw.chromium.launch(launchOpts);
        browser = launched;
        break;
      } catch {
        // Try next available system Chromium channel
      }
    }
    if (!launched || signal?.aborted) return;
    const context = await launched.newContext({
      viewport: { width: 1280, height: 900 },
      deviceScaleFactor: 2,
      serviceWorkers: 'block',
    });
    await installPublicEgressRoute(context);
    const page = await context.newPage();

    await page.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 18_000 });
    if (signal?.aborted) return;
    if (isGitHub) {
      await page.waitForSelector('article.markdown-body', { timeout: 10_000 }).catch(() => {});
    }
    await page.waitForTimeout(800);
    if (signal?.aborted) return;
    // Scroll once through the page so lazily rendered sections exist before we search for text.
    await page
      .evaluate(async () => {
        const step = Math.max(400, Math.floor(window.innerHeight * 0.9));
        const limit = Math.min(document.body?.scrollHeight ?? 0, 24_000);
        for (let y = 0; y < limit; y += step) {
          window.scrollTo(0, y);
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        window.scrollTo(0, 0);
      })
      .catch(() => {});
    await page.waitForTimeout(300);

    const outDir = auditShotsDirectory(projectId);
    fs.mkdirSync(outDir, { recursive: true });

    for (const finding of findings) {
      if (signal?.aborted) return;
      // Ordered search texts: quote prefix(40) -> prefix(24) -> suffix(40) -> section heading.
      const needles = buildScreenshotNeedles(finding.anchorQuote, finding.sectionHeading);
      if (!needles.length) continue;
      const headingHint = normalizeScreenshotText(
        finding.sectionHeading.replace(/^Opening\s*\/\s*|^顶部介绍\s*·\s*/i, '').replace(/^#+\s*/, ''),
      );

      const box = await page.evaluate(
        ({ needles: searchTexts, ghMode, headingText }) => {
          document.querySelectorAll('[data-opengeo-audit-ring]').forEach((el) => {
            const htmlEl = el as HTMLElement;
            htmlEl.style.outline = '';
            htmlEl.style.outlineOffset = '';
            htmlEl.style.boxShadow = '';
            htmlEl.style.backgroundColor = '';
            htmlEl.style.borderRadius = '';
            htmlEl.removeAttribute('data-opengeo-audit-ring');
          });

          const root: ParentNode =
            ghMode && document.querySelector('article.markdown-body')
              ? document.querySelector('article.markdown-body')!
              : document;

          const selector = ghMode
            ? 'p, table, li, pre, blockquote, div[align], h1, h2, h3, h4'
            : 'section, header, main > div, article, table, ul, ol, h1, h2, h3, h4, p';
          const candidates = Array.from(root.querySelectorAll(selector));

          // Locate the finding's heading Y position (if present) so repeated quotes prefer the right section.
          let headingTop: number | null = null;
          let headingContainer: Element | null = null;
          if (headingText && headingText.length >= 4) {
            for (const h of Array.from(root.querySelectorAll('h1, h2, h3, h4'))) {
              const hTxt = (h.textContent || '')
                .replace(/[\u200B-\u200D\uFEFF]/g, '')
                .replace(/\u00A0/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .toLowerCase();
              if (hTxt && hTxt.includes(headingText)) {
                const hr = h.getBoundingClientRect();
                if (hr.width > 20 && hr.height > 8) {
                  headingTop = hr.top + window.scrollY;
                  headingContainer = h.closest('section, article, main > div');
                  break;
                }
              }
            }
          }

          // Avoid named inner functions inside page.evaluate so tsx/esbuild keepNames never injects __name().
          let best: HTMLElement | null = null;
          let matchedBy: 'quote' | 'heading' = 'quote';
          for (const needle of searchTexts) {
            if (needle.text.length < 4) continue;
            let tightest: HTMLElement | null = null;
            let bestInSection = false;
            let bestArea = Infinity;
            let bestDist = Infinity;
            for (const el of candidates) {
              const htmlEl = el as HTMLElement;
              const rect = htmlEl.getBoundingClientRect();
              if (rect.width < 100 || rect.height < 18 || rect.height > 1200) continue;
              const txt = (htmlEl.innerText || '')
                .replace(/[\u200B-\u200D\uFEFF]/g, '')
                .replace(/\u00A0/g, ' ')
                .replace(/[‘’‚′]/g, "'")
                .replace(/[“”„″]/g, '"')
                .replace(/[‐‑‒–—―]/g, '-')
                .replace(/\s+/g, ' ')
                .trim()
                .toLowerCase();
              if (!txt || !txt.includes(needle.text)) continue;
              const area = rect.width * rect.height;
              const elTop = rect.top + window.scrollY;
              const inSection = Boolean(
                (headingContainer && headingContainer.contains(htmlEl)) ||
                  (headingTop !== null && elTop >= headingTop - 40 && elTop <= headingTop + 1400),
              );
              const dist = headingTop !== null ? Math.abs(elTop - headingTop) : 0;
              const betterScope = inSection && !bestInSection;
              const sameScope = inSection === bestInSection;
              const betterFit =
                sameScope && (area < bestArea || (Math.abs(area - bestArea) < 400 && dist < bestDist));
              if (betterScope || betterFit) {
                bestInSection = inSection;
                bestArea = area;
                bestDist = dist;
                tightest = htmlEl;
              }
            }
            if (tightest) {
              best = tightest;
              matchedBy = needle.kind;
              break;
            }
          }

          if (!best) return null;
          const found: HTMLElement = best;

          // On non-GitHub sites, step up to immediate card/section wrapper when matching a short heading
          const target =
            !ghMode &&
            found.tagName.match(/^H[1-4]$/) &&
            found.parentElement &&
            found.parentElement.getBoundingClientRect().height < 520
              ? found.parentElement
              : found;

          target.scrollIntoView({ behavior: 'instant', block: 'center' });
          target.setAttribute('data-opengeo-audit-ring', '1');
          // Calm amber dashed highlight for existing page gap (distinct from forest-green suggested edit!)
          target.style.outline = '2px dashed #d97706';
          target.style.outlineOffset = '5px';
          target.style.borderRadius = '8px';
          target.style.backgroundColor = 'rgba(254, 243, 199, 0.36)';
          target.style.boxShadow = '0 0 0 6px rgba(217, 119, 6, 0.11)';

          const r = target.getBoundingClientRect();
          const rootRect =
            ghMode && root instanceof HTMLElement ? root.getBoundingClientRect() : null;
          // Generous wide surrounding context so users immediately recognize where on the real page this lives
          const padTop = found.tagName.match(/^H[1-4]$/) ? 110 : 145;
          const padBottom = found.tagName.match(/^H[1-4]$/) ? 220 : 145;
          const left = rootRect
            ? Math.max(0, Math.floor(rootRect.left - 36))
            : 20;
          const right = rootRect
            ? Math.min(1280, Math.ceil(rootRect.right + 36))
            : 1260;
          // Near the top of page, include the top chrome / hero header naturally
          const top = r.top < 240 && window.scrollY < 180 ? 0 : Math.max(0, Math.floor(r.top - padTop));
          const idealHeight = Math.ceil(r.height + padTop + padBottom);
          const height = Math.min(540, Math.max(300, idealHeight));
          return {
            x: left,
            y: top,
            width: Math.max(480, right - left),
            height: Math.min(height, 900 - top),
            matchedBy,
          };
        },
        { needles, ghMode: isGitHub, headingText: headingHint },
      ).catch(() => null);

      // Keep the crop inside the 1280x900 viewport; skip slivers rather than saving a broken image.
      const clip = box
        ? {
            x: Math.max(0, Math.min(box.x, 1279)),
            y: Math.max(0, Math.min(box.y, 899)),
            width: 0,
            height: 0,
          }
        : null;
      if (box && clip) {
        clip.width = Math.min(box.width, 1280 - clip.x);
        clip.height = Math.min(box.height, 900 - clip.y);
      }
      if (box && clip && clip.width >= 200 && clip.height >= 120) {
        const safeAuditId = auditId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/\.{2,}/g, '_');
        const safeFindingId = finding.id.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/\.{2,}/g, '_');
        const filename = `${safeAuditId}-${safeFindingId}.png`;
        const resolvedRoot = path.resolve(outDir);
        const resolvedShot = path.resolve(resolvedRoot, filename);
        if (resolvedShot.startsWith(`${resolvedRoot}${path.sep}`)) {
          try {
            await page.screenshot({ path: resolvedShot, clip });
            finding.screenshotFile = filename;
            finding.screenshotMatch = box.matchedBy;
          } catch {
            // One failed crop must not stop the remaining findings.
          }
        }
      }
    }
  } catch {
    // Best-effort visual enhancement: silently fall back to highlighted text anchor preview
  } finally {
    await browser?.close().catch(() => {});
  }
}
