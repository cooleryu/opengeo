#!/usr/bin/env node
/**
 * OpenGEO AI Search Visibility Quick Check — zero-dependency local browser capture.
 *
 * Uses Node.js 22+ built-ins (fetch + WebSocket) and Chrome DevTools Protocol (CDP)
 * to run 1–3 buyer prompts in your own visible Chrome/Edge browser session and
 * capture the main page text with [L1]..[Ln] link markers for your coding agent
 * to audit brand mentions vs. official site citations.
 *
 * Guardrails:
 * - Hard cap of 3 prompts per run (low-frequency self-audit only).
 * - Visible browser with an isolated profile (~/.opengeo-check/profile); never
 *   reads your default Chrome profile or cookies.
 * - Never bypasses login screens, CAPTCHAs, or anti-bot challenges; pauses and
 *   hands control to the human.
 * - Strips URL credentials and secret query parameters from captured links and
 *   reads only main content (never chat sidebars).
 * - Resolves opaque HTTPS Google /goto citation links via non-following GET
 *   (redirect: 'manual') requests strictly to read the Location header and
 *   identify the real cited domain (pass --no-resolve-redirects to disable).
 */

import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const MAX_PROMPTS = 3;

const SECRET_QUERY_KEY =
  /^(?:auth|authorization|cookie|set-cookie|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|client[_-]?secret|session|session[_-]?id|sid|sig|signature)$/i;

const SECRET_HASH_PATTERN =
  /(?:^|[#&])(?:access[_-]?token|id[_-]?token|refresh[_-]?token|token|api[_-]?key|secret|auth|session[_-]?id)=/i;

const GOOGLE_CCTLD = new Set([
  'com', 'ad', 'ae', 'al', 'am', 'as', 'at', 'az', 'ba', 'be', 'bf', 'bg', 'bi', 'bj', 'bs', 'bt', 'by',
  'ca', 'cat', 'cd', 'cf', 'cg', 'ch', 'ci', 'cl', 'cm', 'cn', 'cv', 'cz', 'de', 'dj', 'dk', 'dm', 'dz',
  'ee', 'es', 'fi', 'fm', 'fr', 'ga', 'ge', 'gg', 'gl', 'gm', 'gr', 'gy', 'hn', 'hr', 'ht', 'hu', 'ie',
  'im', 'iq', 'is', 'it', 'je', 'jo', 'kg', 'ki', 'kz', 'la', 'li', 'lk', 'lt', 'lu', 'lv', 'md', 'me',
  'mg', 'mk', 'ml', 'mn', 'mu', 'mv', 'mw', 'ne', 'nl', 'no', 'nr', 'nu', 'pl', 'pn', 'ps', 'pt', 'ro',
  'rs', 'ru', 'rw', 'sc', 'se', 'sh', 'si', 'sk', 'sm', 'sn', 'so', 'sr', 'st', 'td', 'tg', 'tl', 'tm',
  'tn', 'to', 'tt', 'vg', 'vu', 'ws',
]);

const GOOGLE_SECOND_LEVEL_CCTLD = new Set([
  'co.ao', 'co.bw', 'co.ck', 'co.cr', 'co.id', 'co.il', 'co.in', 'co.jp', 'co.ke', 'co.kr', 'co.ls',
  'co.ma', 'co.mz', 'co.nz', 'co.th', 'co.tz', 'co.ug', 'co.uk', 'co.uz', 'co.ve', 'co.vi', 'co.za',
  'co.zm', 'co.zw', 'com.af', 'com.ag', 'com.ar', 'com.au', 'com.bd', 'com.bh', 'com.bn', 'com.bo',
  'com.br', 'com.bz', 'com.co', 'com.cu', 'com.cy', 'com.do', 'com.ec', 'com.eg', 'com.et', 'com.fj',
  'com.gh', 'com.gi', 'com.gt', 'com.hk', 'com.jm', 'com.kh', 'com.kw', 'com.lb', 'com.ly', 'com.mm',
  'com.mt', 'com.mx', 'com.my', 'com.na', 'com.ng', 'com.ni', 'com.np', 'com.om', 'com.pa', 'com.pe',
  'com.pg', 'com.ph', 'com.pk', 'com.pr', 'com.py', 'com.qa', 'com.sa', 'com.sb', 'com.sg', 'com.sl',
  'com.sv', 'com.tj', 'com.tr', 'com.tw', 'com.ua', 'com.uy', 'com.vc', 'com.vn',
]);

const INTERNAL_IGNORE_HOSTS = new Set([
  'chatgpt.com',
  'chat.openai.com',
  'openai.com',
  'auth.openai.com',
  'google.com',
  'www.google.com',
  'accounts.google.com',
  'support.google.com',
  'policies.google.com',
  'maps.google.com',
  'translate.google.com',
  'webcache.googleusercontent.com',
]);

export function isGenuineGoogleSearchHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^www\./, '');
  if (!h.startsWith('google.')) return false;
  const suffix = h.slice('google.'.length);
  return GOOGLE_CCTLD.has(suffix) || GOOGLE_SECOND_LEVEL_CCTLD.has(suffix);
}

function isChatGptHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return (
    h === 'chatgpt.com' ||
    h.endsWith('.chatgpt.com') ||
    h === 'chat.openai.com' ||
    h === 'auth.openai.com'
  );
}

export const ENGINES = {
  chatgpt: {
    label: 'ChatGPT',
    startUrl: () => 'https://chatgpt.com/?temporary-chat=true',
    matchesUrl: (urlString) => {
      try {
        return isChatGptHost(new URL(urlString).hostname);
      } catch {
        return false;
      }
    },
    requireSignIn: true,
    cooldownMs: 22000,
  },
  google: {
    label: 'Google AI Overview',
    startUrl: (language, query = '') => {
      if (language && language !== 'auto') {
        return `https://www.google.com/?hl=${encodeURIComponent(language)}`;
      }
      // In auto mode, use ?hl=en for Latin/ASCII queries so global users testing English
      // buyer prompts don't get redirected to an unrelated OS locale UI.
      return query && /^[\x20-\x7E\s]+$/.test(query)
        ? 'https://www.google.com/?hl=en'
        : 'https://www.google.com/';
    },
    matchesUrl: (urlString) => {
      try {
        return isGenuineGoogleSearchHost(new URL(urlString).hostname);
      } catch {
        return false;
      }
    },
    requireSignIn: false,
    cooldownMs: 18000,
  },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (minMs, maxMs) =>
  sleep(minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1)));

export function shellQuote(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function usageText() {
  return [
    'OpenGEO AI Search Visibility Quick Check (zero-dependency Node.js 22+ CDP capture)',
    '',
    'Usage:',
    '  node quick-check.mjs --query "best open-source X" [options]',
    '',
    'Options:',
    '  --query <text>        Buyer prompt to check (repeat up to 3 times; required unless --resume)',
    '  --engine <name>       chatgpt | google | both (default: both)',
    '  --language <lang>     Optional Google UI language (auto, en, zh, ja, de, etc.; default: auto)',
    '  --brand <name>        Optional brand name for naive text hint',
    '  --domain <host/path>  Optional official domain or repo path (e.g. getopengeo.com or github.com/owner/repo)',
    '  --cdp-url <url>       Attach to an open Chrome/Edge CDP endpoint (e.g. http://127.0.0.1:9222)',
    '  --target-id <id>      Attach to a specific CDP tab ID from a paused handoff',
    '  --resume              Read the paused tab on --cdp-url without re-navigating or re-typing',
    '  --profile-dir <dir>   Isolated browser profile directory (default: ~/.opengeo-check/profile)',
    '  --out <path>          Write full JSON capture to this file path',
    '  --min-wait-ms <ms>    Minimum settle wait after submitting a prompt (default: 8000)',
    '  --quiet-ms <ms>       Required stable period before reading page (default: 6000)',
    '  --max-wait-ms <ms>    Maximum wait for an answer to finish (default: 120000)',
    '  --keep-open             Keep the launched browser window open after finishing',
    '  --no-resolve-redirects  Skip reading Location headers on Google /goto citation links',
    '  --help                  Show this help message',
  ].join('\n');
}

export function parseCliArgs(argv) {
  const queries = [];
  const opts = {
    engine: 'both',
    language: 'auto',
    brand: '',
    domain: '',
    cdpUrl: '',
    targetId: '',
    resume: false,
    profileDir: path.join(os.homedir(), '.opengeo-check', 'profile'),
    out: '',
    minWaitMs: 8000,
    quietMs: 6000,
    maxWaitMs: 120000,
    keepOpen: false,
    resolveRedirects: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      opts.help = true;
      continue;
    }
    if (token === '--resume') {
      opts.resume = true;
      continue;
    }
    if (token === '--keep-open') {
      opts.keepOpen = true;
      continue;
    }
    if (token === '--no-resolve-redirects') {
      opts.resolveRedirects = false;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`Missing value for --${key}`);
    }
    i++;
    switch (key) {
      case 'query':
      case 'q': {
        const trimmed = val.trim();
        if (trimmed) queries.push(trimmed);
        break;
      }
      case 'engine':
        opts.engine = val.trim().toLowerCase();
        break;
      case 'language':
        opts.language = val.trim().toLowerCase();
        break;
      case 'brand':
        opts.brand = val.trim();
        break;
      case 'domain':
        opts.domain = val.trim();
        break;
      case 'cdp-url':
        opts.cdpUrl = val.trim().replace(/\/+$/, '');
        break;
      case 'target-id':
        opts.targetId = val.trim();
        break;
      case 'profile-dir': {
        const trimmed = val.trim();
        if (!trimmed) throw new Error('--profile-dir must not be empty');
        opts.profileDir = path.resolve(trimmed);
        break;
      }
      case 'out': {
        const trimmed = val.trim();
        if (!trimmed) throw new Error('--out must not be empty');
        opts.out = path.resolve(trimmed);
        break;
      }
      case 'min-wait-ms':
        opts.minWaitMs = Number(val);
        break;
      case 'quiet-ms':
        opts.quietMs = Number(val);
        break;
      case 'max-wait-ms':
        opts.maxWaitMs = Number(val);
        break;
      default:
        throw new Error(`Unknown option: --${key}`);
    }
  }

  if (opts.help) return { ...opts, queries };

  if (!['chatgpt', 'google', 'both'].includes(opts.engine)) {
    throw new Error('--engine must be chatgpt, google, or both');
  }
  if (opts.language !== 'auto' && !/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/i.test(opts.language)) {
    throw new Error('--language must be auto or a valid language code (e.g. en, zh, ja, de)');
  }
  if (opts.resume) {
    if (!opts.cdpUrl) {
      throw new Error('--resume requires --cdp-url from the paused browser session');
    }
    if (opts.engine === 'both') {
      throw new Error('--resume requires --engine chatgpt or --engine google');
    }
    if (queries.length > 1) {
      throw new Error('--resume accepts at most one --query');
    }
  } else {
    if (queries.length === 0) {
      throw new Error('At least one --query is required');
    }
    if (queries.length > MAX_PROMPTS) {
      throw new Error(
        `Quick check is limited to ${MAX_PROMPTS} prompts per run (received ${queries.length}). For larger prompt sets, use the full OpenGEO workbench.`,
      );
    }
  }

  for (const [label, num] of [
    ['--min-wait-ms', opts.minWaitMs],
    ['--quiet-ms', opts.quietMs],
    ['--max-wait-ms', opts.maxWaitMs],
  ]) {
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`${label} must be a non-negative number`);
    }
  }
  if (opts.minWaitMs > opts.maxWaitMs) {
    throw new Error('--min-wait-ms cannot exceed --max-wait-ms');
  }

  return { ...opts, queries };
}

function normalizeHost(host) {
  return String(host || '')
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
}

export function sanitizeUrl(urlString) {
  let u;
  try {
    u = new URL(urlString);
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(u.protocol)) return '';
  if (u.href.length > 16000 || /\s/.test(u.href)) return '';
  u.username = '';
  u.password = '';
  for (const key of [...u.searchParams.keys()]) {
    if (SECRET_QUERY_KEY.test(key)) {
      u.searchParams.delete(key);
    }
  }
  if (u.hash && SECRET_HASH_PATTERN.test(u.hash)) {
    u.hash = '';
  }
  return u.href;
}

/**
 * Checks whether a captured link URL points to the user's official domain or repo path.
 * Preserves shared-host path boundaries (e.g. github.com/owner/repo requires exact host
 * github.com and matches /owner/repo/blob/..., not evil.github.com or /owner/repo-other).
 */
export function isOfficialUrl(candidateUrl, officialTarget) {
  const rawTarget = String(officialTarget || '').trim();
  if (!rawTarget) return false;
  let target;
  let candidate;
  try {
    target = new URL(/^https?:\/\//i.test(rawTarget) ? rawTarget : `https://${rawTarget}`);
    candidate = new URL(candidateUrl);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(candidate.protocol)) return false;

  const targetHost = normalizeHost(target.hostname);
  const candHost = normalizeHost(candidate.hostname);
  const targetPath = target.pathname.replace(/\/+$/, '').toLowerCase();

  if (targetPath) {
    // Path-scoped targets (e.g. github.com/owner/repo) require exact host equality.
    if (candHost !== targetHost) return false;
    const candPath = candidate.pathname.replace(/\/+$/, '').toLowerCase();
    return candPath === targetPath || candPath.startsWith(`${targetPath}/`);
  }

  return candHost === targetHost || candHost.endsWith(`.${targetHost}`);
}

export function extractRegistrableDomain(urlString) {
  try {
    const u = new URL(urlString);
    return normalizeHost(u.hostname);
  } catch {
    return '';
  }
}

export function unwrapDirectRedirect(urlString) {
  try {
    const u = new URL(urlString);
    if (isGenuineGoogleSearchHost(u.hostname) && u.pathname === '/url') {
      const target = u.searchParams.get('q') || u.searchParams.get('url');
      if (target && /^https?:\/\//i.test(target)) {
        return sanitizeUrl(target) || '';
      }
    }
  } catch {
    // ignore
  }
  return sanitizeUrl(urlString) || '';
}

export function isOpaqueGoogleGoto(urlString) {
  try {
    const u = new URL(urlString);
    return (
      u.protocol === 'https:' &&
      !u.port &&
      isGenuineGoogleSearchHost(u.hostname) &&
      u.pathname === '/goto' &&
      Boolean(u.searchParams.get('url'))
    );
  } catch {
    return false;
  }
}

export async function resolveCapturedLinks(links, { fetchImpl = fetch, maxResolve = 25 } = {}) {
  const safeLinks = Array.isArray(links) ? links : [];
  const unwrapped = [];
  for (const l of safeLinks) {
    const cleaned = unwrapDirectRedirect(l.url);
    if (cleaned) unwrapped.push({ n: l.n, text: l.text, url: cleaned });
  }
  if (maxResolve <= 0) return unwrapped;

  const uniqueGoto = [];
  const seen = new Set();
  for (const link of unwrapped) {
    if (isOpaqueGoogleGoto(link.url) && !seen.has(link.url)) {
      seen.add(link.url);
      uniqueGoto.push(link.url);
      if (uniqueGoto.length >= maxResolve) break;
    }
  }
  if (!uniqueGoto.length) return unwrapped;

  const resolvedMap = new Map();
  let cursor = 0;
  const concurrency = Math.min(4, uniqueGoto.length);
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < uniqueGoto.length) {
        const gotoUrl = uniqueGoto[cursor++];
        try {
          const res = await fetchImpl(gotoUrl, {
            method: 'GET',
            redirect: 'manual',
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(4000),
          });
          const loc = res.headers?.get?.('location');
          if (loc) {
            try {
              const resolvedLoc = new URL(loc, gotoUrl).href;
              const finalUrl = unwrapDirectRedirect(resolvedLoc);
              if (finalUrl) resolvedMap.set(gotoUrl, finalUrl);
            } catch {
              // ignore malformed redirect target
            }
          }
          res.body?.cancel?.().catch?.(() => {});
        } catch {
          // keep original goto URL if network resolution fails
        }
      }
    }),
  );

  return unwrapped.map((l) =>
    resolvedMap.has(l.url) ? { n: l.n, text: l.text, url: resolvedMap.get(l.url) } : l,
  );
}

export function cleanCapturedText(raw) {
  return String(raw || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\n?\[Highlight (?:start|end)\]\n?/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function splitGoogleAiOverview(pageText) {
  const text = String(pageText || '');
  const headingRe = /(?:^|\n)[ \t]*(?:AI Overview|AI 概览)[ \t]*(?:\n|$)/i;
  const boundaryRe = /(?:^|\n)[ \t]*(?:Web results|Search Results|网页搜索结果|搜索结果)[ \t]*(?:\n|$)/i;

  const headerMatch = headingRe.exec(text);
  if (!headerMatch) {
    return { hasAiOverview: false, aiOverviewText: '', organicText: text };
  }

  // If an organic results section starts before the heading (e.g. an organic snippet mentioning
  // "AI Overview"), there is no standalone AI Overview above Web results.
  const preText = text.slice(0, headerMatch.index);
  if (/(?:^|\n)[ \t]*(?:Web results|网页搜索结果)[ \t]*(?:\n|$)/i.test(preText)) {
    return { hasAiOverview: false, aiOverviewText: '', organicText: text };
  }

  const afterHeader = text.slice(headerMatch.index).trimStart();
  const afterHeadingLineIdx = afterHeader.indexOf('\n');
  const body = afterHeadingLineIdx >= 0 ? afterHeader.slice(afterHeadingLineIdx) : '';
  const boundaryMatch = boundaryRe.exec(body);
  if (boundaryMatch && afterHeadingLineIdx >= 0) {
    const splitAt = afterHeadingLineIdx + boundaryMatch.index;
    return {
      hasAiOverview: true,
      aiOverviewText: afterHeader.slice(0, splitAt).trim(),
      organicText: afterHeader.slice(splitAt).trim(),
    };
  }
  const disclaimerMatch = /(?:AI responses may include mistakes|AI 回答可能包含错误)[^\n]*/i.exec(afterHeader);
  if (disclaimerMatch) {
    const endIdx = disclaimerMatch.index + disclaimerMatch[0].length;
    return {
      hasAiOverview: true,
      aiOverviewText: afterHeader.slice(0, endIdx).trim(),
      organicText: afterHeader.slice(endIdx).trim(),
    };
  }
  return { hasAiOverview: true, aiOverviewText: afterHeader.trim(), organicText: '' };
}

export function detectRobotCheck({ pageUrl = '', title = '', pageText = '', phase = 'pre' }) {
  const url = String(pageUrl).toLowerCase();
  const t = String(title).toLowerCase();
  const text = String(pageText);
  const sample = text.slice(0, 2500).toLowerCase();

  if (url.includes('/sorry/') || url.includes('google.com/sorry')) {
    return 'Google unusual traffic verification page (/sorry/)';
  }
  if (t.includes('just a moment') || t.includes('attention required')) {
    return 'Browser verification interstitial';
  }
  if (
    sample.includes('our systems have detected unusual traffic') ||
    sample.includes('detected unusual traffic from your computer network')
  ) {
    return 'Human verification / CAPTCHA check detected';
  }

  // Only treat generic verification copy as a gate when the page looks like a short interstitial
  // rather than a real AI answer discussing CAPTCHA / anti-bot tools.
  const looksLikeInterstitial = text.length < 500 && !/\[L\d+\]/.test(text);
  if (looksLikeInterstitial) {
    if (
      sample.includes("i'm not a robot") ||
      sample.includes('verify you are human') ||
      sample.includes('complete the security check') ||
      (phase === 'pre' && sample.includes('recaptcha'))
    ) {
      return 'Human verification / CAPTCHA check detected';
    }
  }
  return null;
}

export function findBrowserBinary({
  platform = process.platform,
  env = process.env,
  existsSync = fsSync.existsSync,
} = {}) {
  const explicit = env.OPENGEO_CHROME_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;

  const candidates = [];
  if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    );
  } else if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.win32.join(root, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium',
    );
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function summarizeCapture({
  engine,
  query,
  language,
  brand = '',
  domain = '',
  snapshot,
}) {
  const allLinks = Array.isArray(snapshot?.links) ? snapshot.links : [];
  const pageText = String(snapshot?.pageText || '');
  const pageUrl = sanitizeUrl(snapshot?.pageUrl || '') || '';

  let aiOverviewDetected = null;
  let evalText = pageText;
  let evalLinks = allLinks;

  if (engine === 'google') {
    let isGoogleSerp = false;
    try {
      const u = new URL(pageUrl);
      isGoogleSerp = isGenuineGoogleSearchHost(u.hostname) && u.pathname.startsWith('/search');
    } catch {
      isGoogleSerp = false;
    }
    const split = splitGoogleAiOverview(pageText);
    if (split.hasAiOverview) {
      aiOverviewDetected = true;
      evalText = split.aiOverviewText;
      const aiLinkNums = new Set();
      for (const m of evalText.matchAll(/\[L(\d+)\]/g)) {
        aiLinkNums.add(Number(m[1]));
      }
      evalLinks = allLinks.filter((l) => aiLinkNums.has(l.n));
    } else if (isGoogleSerp) {
      aiOverviewDetected = false;
      evalText = '';
      evalLinks = [];
    }
  }

  const officialLinks = domain
    ? evalLinks.filter((l) => isOfficialUrl(l.url, domain))
    : [];

  const externalMap = new Map();
  for (const link of evalLinks) {
    const host = extractRegistrableDomain(link.url);
    if (!host || INTERNAL_IGNORE_HOSTS.has(host) || isGenuineGoogleSearchHost(host)) continue;
    if (domain && isOfficialUrl(link.url, domain)) continue;
    if (!externalMap.has(host)) {
      externalMap.set(host, { domain: host, count: 0, sampleUrls: [] });
    }
    const entry = externalMap.get(host);
    entry.count += 1;
    if (entry.sampleUrls.length < 3 && !entry.sampleUrls.includes(link.url)) {
      entry.sampleUrls.push(link.url);
    }
  }

  const externalDomains = [...externalMap.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);

  const brandHint =
    brand && evalText
      ? evalText.toLowerCase().includes(brand.toLowerCase())
      : null;

  return {
    engine,
    query,
    language,
    capturedAt: new Date().toISOString(),
    pageUrl,
    title: snapshot?.title || '',
    aiOverviewDetected,
    pageTextLength: pageText.length,
    totalVisibleLinks: allLinks.length,
    officialDomainChecked: domain || null,
    officialLinkMatches: officialLinks.map((l) => ({ n: l.n, text: l.text, url: l.url })),
    brandHintInPageText: brandHint,
    externalDomains,
    pageText,
    links: allLinks,
  };
}

// Browser-side functions serialized cleanly for Runtime.evaluate.
const CAPTURE_PAGE_EXPR = `(() => {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  const secretKey = ${SECRET_QUERY_KEY.toString()};
  const secretHash = ${SECRET_HASH_PATTERN.toString()};
  const cleanUrl = (raw) => {
    let u;
    try { u = new URL(raw); } catch { return ''; }
    if (!['http:', 'https:'].includes(u.protocol) || u.href.length > 16000 || /\\s/.test(u.href)) return '';
    u.username = '';
    u.password = '';
    for (const k of [...u.searchParams.keys()]) {
      if (secretKey.test(k)) u.searchParams.delete(k);
    }
    if (u.hash && secretHash.test(u.hash)) u.hash = '';
    return u.href;
  };
  const root = document.querySelector('main') || document.querySelector('[role="main"]') || document.body;
  const links = [];
  const marks = [];
  for (const anchor of root.querySelectorAll('a[href]')) {
    if (links.length >= 400) break;
    if (!visible(anchor)) continue;
    const href = cleanUrl(anchor.href);
    if (!href) continue;
    const n = links.length + 1;
    const text = (anchor.getAttribute('aria-label') || anchor.innerText || anchor.textContent || '')
      .replace(/\\s+/g, ' ').trim().slice(0, 300);
    links.push({ n, text, url: href });
    const mark = document.createElement('span');
    mark.textContent = ' [L' + n + ']';
    anchor.after(mark);
    marks.push(mark);
  }
  let pageText = '';
  try {
    pageText = root.innerText || root.textContent || '';
  } finally {
    for (const mark of marks) mark.remove();
  }
  const signInVisible = [...document.querySelectorAll('a, button, [role="button"]')].some((el) =>
    visible(el) && /^(log in|sign in|登录)$/i.test((el.innerText || el.textContent || '').trim())
  );
  return {
    pageUrl: cleanUrl(document.location.href),
    title: (document.title || '').slice(0, 300),
    pageText: pageText.slice(0, 200000),
    links,
    signInVisible,
  };
})()`;

const FIND_INPUT_BOX_EXPR = `(() => {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  const boxes = [...document.querySelectorAll('textarea, [contenteditable="true"], input[type="search"], input[type="text"], input:not([type])')]
    .filter((el) => visible(el) && !el.disabled && !el.readOnly && el.getAttribute('aria-hidden') !== 'true');
  const ranked = boxes
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { el, area: r.width * r.height, x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })
    .filter((b) => b.w > 20 && b.h > 10)
    .sort((a, b) => b.area - a.area);
  if (!ranked.length) return null;
  ranked[0].el.focus();
  return { x: Math.round(ranked[0].x), y: Math.round(ranked[0].y) };
})()`;

const PAGE_ACTIVITY_EXPR = `(() => {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  const root = document.querySelector('main') || document.querySelector('[role="main"]') || document.body;
  const busy = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label], [role="progressbar"][aria-label]')]
    .some((el) => visible(el) && /\\bstop\\b|停止|generating|生成中/i.test(el.getAttribute('aria-label') || ''));
  return { length: (root.innerText || root.textContent || '').length, busy };
})()`;

const SIGN_IN_EXPR = `(() => {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  return [...document.querySelectorAll('a, button, [role="button"]')].some((el) =>
    visible(el) && /^(log in|sign in|登录)$/i.test((el.innerText || el.textContent || '').trim())
  );
})()`;

function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function killChildProcess(child) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid);
  } catch {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
    ws.addEventListener('close', () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket closed unexpectedly'));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl) {
    if (typeof WebSocket !== 'function') {
      throw new Error('Node.js 22+ is required for built-in WebSocket support.');
    }
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting to browser CDP')), 10000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Browser CDP WebSocket error: ${err?.message || 'connection failed'}`));
      });
    });
    const client = new CdpClient(ws);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    return client;
  }

  send(method, params = {}, timeoutMs = 20000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'Page evaluation failed');
    }
    return res?.result?.value;
  }

  async navigate(url) {
    await this.send('Page.navigate', { url }, 30000);
  }

  async clickPoint(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  }

  async insertText(text) {
    await this.send('Input.insertText', { text });
  }

  async pressEnter() {
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForCdpEndpoint(cdpUrl, timeoutMs = 15000, child = null) {
  let childExited = false;
  let exitCode = null;
  if (child) {
    child.once('exit', (code) => {
      childExited = true;
      exitCode = code;
    });
  }
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return await res.json();
    } catch {
      // retry until Chrome starts listening
    }
    if (childExited) {
      throw new Error(
        `Browser exited immediately (code ${exitCode ?? 'unknown'}) before exposing CDP. Another browser window may already be using this profile directory.`,
      );
    }
    await sleep(300);
  }
  throw new Error(`Browser did not expose CDP endpoint at ${cdpUrl} within ${timeoutMs}ms`);
}

const CDP_PORT_FILE = '.opengeo-cdp-port';

export async function tryReuseProfileCdp(profileDir, { fetchImpl = fetch } = {}) {
  for (const fileName of [CDP_PORT_FILE, 'DevToolsActivePort']) {
    let raw = '';
    try {
      raw = await fs.readFile(path.join(profileDir, fileName), 'utf8');
    } catch {
      continue;
    }
    const port = Number(raw.split(/\r?\n/)[0]?.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const cdpUrl = `http://127.0.0.1:${port}`;
    try {
      const res = await fetchImpl(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) continue;
      const info = await res.json();
      if (info && typeof info === 'object' && (info.webSocketDebuggerUrl || info.Browser)) {
        return cdpUrl;
      }
    } catch {
      // stale or non-CDP port
    }
  }
  return null;
}

export async function getPageTarget(
  cdpUrl,
  { preferExisting = false, targetId = '', engine = '', attached = false, fetchImpl = fetch } = {},
) {
  const res = await fetchImpl(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Failed to list browser tabs at ${cdpUrl}`);
  const targets = await res.json();
  const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);

  if (targetId) {
    const exact = pages.find((p) => p.id === targetId);
    if (exact) return exact;
    if (preferExisting) {
      throw new Error(`Paused browser tab (${targetId}) is no longer open at ${cdpUrl}`);
    }
  }

  if (preferExisting) {
    const engineCfg = ENGINES[engine];
    const matched = engineCfg ? pages.find((p) => engineCfg.matchesUrl(p.url || '')) : null;
    if (matched) return matched;
    throw new Error(
      `No open ${engineCfg?.label || engine} tab found at ${cdpUrl} to resume (pass --target-id to select a specific tab).`,
    );
  }

  const blank = pages.find(
    (p) => !p.url || p.url === 'about:blank' || p.url.startsWith('chrome://newtab'),
  );
  if (blank) return blank;

  // Never hijack an existing user tab when attached to an open browser session.
  if (!attached && pages.length) return pages[0];

  let created = null;
  try {
    created = await fetchImpl(`${cdpUrl}/json/new?about:blank`, {
      method: 'PUT',
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    created = null;
  }
  if (!created || !created.ok) {
    created = await fetchImpl(`${cdpUrl}/json/new?about:blank`, {
      method: 'GET',
      signal: AbortSignal.timeout(5000),
    });
  }
  if (!created.ok) throw new Error('Could not open a new browser tab via CDP');
  return await created.json();
}

async function openBrowserSession(opts) {
  if (opts.cdpUrl) {
    await waitForCdpEndpoint(opts.cdpUrl, 8000);
    return { cdpUrl: opts.cdpUrl, child: null, owned: false, attached: true, portFile: '' };
  }

  const reusedCdpUrl = await tryReuseProfileCdp(opts.profileDir);
  if (reusedCdpUrl) {
    return { cdpUrl: reusedCdpUrl, child: null, owned: false, attached: true, portFile: '' };
  }

  const binary = findBrowserBinary();
  if (!binary) {
    throw new Error(
      'No local Chrome, Edge, or Chromium binary found. Install Google Chrome or pass --cdp-url / OPENGEO_CHROME_BIN.',
    );
  }

  await fs.mkdir(opts.profileDir, { recursive: true, mode: 0o700 });
  const port = await allocatePort();
  const cdpUrl = `http://127.0.0.1:${port}`;
  const child = spawn(
    binary,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${opts.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    {
      detached: true,
      stdio: 'ignore',
    },
  );
  child.unref();
  try {
    await waitForCdpEndpoint(cdpUrl, 15000, child);
  } catch (err) {
    killChildProcess(child);
    throw err;
  }
  const portFile = path.join(opts.profileDir, CDP_PORT_FILE);
  await fs.writeFile(portFile, `${port}\n`, { mode: 0o600 }).catch(() => {});
  return { cdpUrl, child, owned: true, attached: false, portFile };
}

async function waitForQuietPage(client, { minWaitMs, quietMs, maxWaitMs }) {
  const started = Date.now();
  let lastLen = -1;
  let quietSince = Date.now();
  while (Date.now() - started < maxWaitMs) {
    await sleep(2000);
    const activity = await client.evaluate(PAGE_ACTIVITY_EXPR).catch(() => ({ length: -1, busy: true }));
    if (activity.busy || activity.length !== lastLen) {
      lastLen = activity.length;
      quietSince = Date.now();
      continue;
    }
    if (Date.now() - started >= minWaitMs && Date.now() - quietSince >= quietMs) {
      return true;
    }
  }
  return false;
}

function waitForEnter(promptMsg) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(`\n${promptMsg}\nPress Enter here when ready: `, () => {
      rl.close();
      resolve();
    });
  });
}

async function runSingleCapture(client, item, opts) {
  const engineCfg = ENGINES[item.engine];

  if (!opts.resume) {
    await client.navigate(engineCfg.startUrl(opts.language, item.query));
    await jitter(2200, 3200);

    // Check sign-in or robot gate before typing anything
    const preSnap = await client.evaluate(CAPTURE_PAGE_EXPR);
    const preRobot = detectRobotCheck({ ...preSnap, phase: 'pre' });
    if (preRobot) {
      return { handoff: { reason: 'robot_check', detail: preRobot, submitted: false } };
    }
    if (engineCfg.requireSignIn && (preSnap.signInVisible || (await client.evaluate(SIGN_IN_EXPR)))) {
      return {
        handoff: {
          reason: 'sign_in',
          detail: `${engineCfg.label} requires sign-in in the open browser window.`,
          submitted: false,
        },
      };
    }

    let box = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      box = await client.evaluate(FIND_INPUT_BOX_EXPR);
      if (box) break;
      await sleep(1200);
    }
    if (!box) {
      const fallbackSnap = await client.evaluate(CAPTURE_PAGE_EXPR);
      const robot = detectRobotCheck({ ...fallbackSnap, phase: 'pre' });
      if (robot) return { handoff: { reason: 'robot_check', detail: robot, submitted: false } };
      throw new Error(`Could not find an editable prompt input on ${engineCfg.label}`);
    }

    await client.clickPoint(box.x, box.y);
    await jitter(450, 950);
    await client.insertText(item.query);
    await jitter(550, 1100);
    await client.pressEnter();
  }

  await waitForQuietPage(client, {
    minWaitMs: opts.resume ? 2000 : opts.minWaitMs,
    quietMs: opts.quietMs,
    maxWaitMs: opts.maxWaitMs,
  });

  const snapshot = await client.evaluate(CAPTURE_PAGE_EXPR);
  const postRobot = detectRobotCheck({ ...snapshot, phase: 'post' });
  if (postRobot) {
    return { handoff: { reason: 'robot_check', detail: postRobot, submitted: true } };
  }
  if (engineCfg.requireSignIn && snapshot.signInVisible && snapshot.pageText.length < 400) {
    return {
      handoff: {
        reason: 'sign_in',
        detail: `${engineCfg.label} requires sign-in before answering.`,
        submitted: false,
      },
    };
  }

  const resolvedLinks = opts.resolveRedirects
    ? await resolveCapturedLinks(snapshot.links)
    : await resolveCapturedLinks(snapshot.links, { maxResolve: 0 });
  const cleanedSnapshot = {
    ...snapshot,
    pageText: cleanCapturedText(snapshot.pageText),
    links: resolvedLinks,
  };

  return {
    capture: summarizeCapture({
      engine: item.engine,
      query: item.query,
      language: opts.language,
      brand: opts.brand,
      domain: opts.domain,
      snapshot: cleanedSnapshot,
    }),
  };
}

export function buildResumeCommand({ scriptPath, item, cdpUrl, targetId, submitted, opts, outPath }) {
  const parts = [
    'node',
    shellQuote(scriptPath),
    '--engine',
    shellQuote(item.engine),
    '--query',
    shellQuote(item.query),
    '--cdp-url',
    shellQuote(cdpUrl),
    ...(targetId ? ['--target-id', shellQuote(targetId)] : []),
    ...(submitted ? ['--resume'] : []),
    ...(opts.language && opts.language !== 'auto' ? ['--language', shellQuote(opts.language)] : []),
    ...(opts.brand ? ['--brand', shellQuote(opts.brand)] : []),
    ...(opts.domain ? ['--domain', shellQuote(opts.domain)] : []),
    ...(outPath ? ['--out', shellQuote(outPath)] : []),
  ];
  return parts.join(' ');
}

async function readExistingPartialResults(outPath) {
  if (!outPath) return [];
  try {
    const raw = JSON.parse(await fs.readFile(outPath, 'utf8'));
    if (raw?.status === 'partial' && Array.isArray(raw.results)) {
      return raw.results;
    }
  } catch {
    // ignore missing or non-partial file
  }
  return [];
}

async function writeCaptureFile(outPath, results, status = 'ok') {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(
    outPath,
    JSON.stringify({ status, capturedAt: new Date().toISOString(), results }, null, 2),
    { mode: 0o600 },
  );
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usageText());
    return;
  }

  // Run Google first so first-time users get instant no-login AI Overview results
  // before hitting ChatGPT's sign-in gate in an isolated profile.
  const engines = opts.engine === 'both' ? ['google', 'chatgpt'] : [opts.engine];
  const queue = [];
  if (opts.resume) {
    queue.push({ engine: opts.engine, query: opts.queries[0] || '(resumed tab)' });
  } else {
    // Alternate engines per query so each platform gets a natural cooldown window.
    for (const query of opts.queries) {
      for (const engine of engines) {
        queue.push({ engine, query });
      }
    }
  }

  const outPath =
    opts.out || path.join(os.tmpdir(), `opengeo-quick-check-${Date.now()}.json`);
  const priorResults = opts.out ? await readExistingPartialResults(opts.out) : [];

  const session = await openBrowserSession(opts);
  let client = null;
  const results = [...priorResults];
  const lastRunByEngine = {};
  let keepBrowserOpen = opts.keepOpen;

  try {
    const target = await getPageTarget(session.cdpUrl, {
      preferExisting: opts.resume,
      targetId: opts.targetId,
      engine: queue[0]?.engine || '',
      attached: session.attached,
    });
    client = await CdpClient.connect(target.webSocketDebuggerUrl);

    for (let idx = 0; idx < queue.length; idx++) {
      const item = queue[idx];
      const last = lastRunByEngine[item.engine];
      const cooldown = ENGINES[item.engine].cooldownMs;
      if (last && Date.now() - last < cooldown) {
        await sleep(cooldown - (Date.now() - last));
      }

      let outcome = await runSingleCapture(client, item, opts);

      while (outcome.handoff) {
        const { reason, detail, submitted } = outcome.handoff;
        if (process.stdin.isTTY) {
          await waitForEnter(
            `[HUMAN ACTION REQUIRED] ${detail} Please complete it in the open Chrome window.`,
          );
          outcome = await runSingleCapture(client, item, {
            ...opts,
            resume: Boolean(submitted) || opts.resume,
          });
        } else {
          keepBrowserOpen = true;
          const savedCaptureFile = results.length > 0 ? outPath : null;
          if (savedCaptureFile) {
            await writeCaptureFile(savedCaptureFile, results, 'partial');
          }
          const resumeOut = opts.out || savedCaptureFile || '';
          const resumeCommand = buildResumeCommand({
            scriptPath: fileURLToPath(import.meta.url),
            item,
            cdpUrl: session.cdpUrl,
            targetId: target.id || '',
            submitted: Boolean(submitted),
            opts,
            outPath: resumeOut,
          });
          console.log(
            JSON.stringify(
              {
                status: 'needs_human_handoff',
                reason,
                submitted: Boolean(submitted),
                engine: item.engine,
                query: item.query,
                detail,
                cdpUrl: session.cdpUrl,
                targetId: target.id || null,
                resumeCommand,
                completedCaptures: results.length,
                captureFile: savedCaptureFile,
                remainingAfterResume: queue.slice(idx + 1),
              },
              null,
              2,
            ),
          );
          process.exitCode = 2;
          return;
        }
      }

      lastRunByEngine[item.engine] = Date.now();
      results.push(outcome.capture);
    }

    await writeCaptureFile(outPath, results, 'ok');

    // Concise stdout summary for agent consumption (full raw text & links live in captureFile).
    const compact = results.map((r) => ({
      engine: r.engine,
      query: r.query,
      pageUrl: r.pageUrl,
      title: r.title,
      ...(r.aiOverviewDetected !== null ? { aiOverviewDetected: r.aiOverviewDetected } : {}),
      pageTextLength: r.pageTextLength,
      totalVisibleLinks: r.totalVisibleLinks,
      brandHintInPageText: r.brandHintInPageText,
      officialDomainChecked: r.officialDomainChecked,
      officialLinkMatches: r.officialLinkMatches,
      externalDomains: r.externalDomains.slice(0, 10),
      links: r.links.slice(0, 40),
      linksTruncated: r.links.length > 40,
      pageTextPreview: r.pageText.slice(0, 4000),
    }));

    console.log(
      JSON.stringify(
        {
          status: 'ok',
          captureFile: outPath,
          totalCaptures: results.length,
          results: compact,
        },
        null,
        2,
      ),
    );
  } finally {
    client?.close();
    if (session.owned && session.child && !keepBrowserOpen) {
      killChildProcess(session.child);
      if (session.portFile) {
        await fs.rm(session.portFile, { force: true }).catch(() => {});
      }
    }
  }
}

export function sameRealPath(a, b) {
  try {
    return fsSync.realpathSync(a) === fsSync.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

const isEntrypoint = Boolean(process.argv[1]) && sameRealPath(process.argv[1], fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    process.exitCode = 1;
  });
}
