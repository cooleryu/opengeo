#!/usr/bin/env node
/**
 * OpenGEO AI Search Visibility Quick Check: zero-dependency local browser capture.
 *
 * Uses Node.js 22+ built-ins (fetch + WebSocket) and the Chrome DevTools Protocol (CDP)
 * to run 1-3 buyer prompts in a visible Chrome / Edge / Chromium / Brave window and
 * capture the AI answer text with [L1]..[Ln] link markers for your coding agent to
 * audit brand mentions vs. official site citations.
 *
 * Guardrails:
 * - Hard cap of 3 prompts per run (low-frequency self-audit only).
 * - By default launches a visible browser with an isolated profile
 *   (~/.opengeo-check/profile) and never opens your everyday Chrome profile.
 *   --cdp-url instead attaches to whatever browser you point it at: the script then
 *   drives and reads the tab it opens there (or, with --resume, the paused tab).
 * - Never bypasses login screens, CAPTCHAs, or anti-bot challenges; it stops and
 *   hands control to the human. Pacing delays keep the request rate low and let
 *   pages load; they do not disguise automation.
 * - Strips URL credentials and secret query parameters from captured links and
 *   reads only main content (never chat sidebars).
 * - Resolves opaque HTTPS Google /goto citation links with one non-following GET
 *   (redirect: 'manual', honest User-Agent) strictly to read the Location header
 *   and identify the real cited domain (pass --no-resolve-redirects to disable).
 * - Saves progress to the capture file after every answer, and again on errors or
 *   SIGINT / SIGTERM, so finished captures survive timeouts.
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
export const DEFAULT_WAITS = Object.freeze({ minWaitMs: 8000, quietMs: 6000, maxWaitMs: 75000 });
export const REDIRECT_LOOKUP_USER_AGENT =
  'OpenGEO-QuickCheck/0.3 (+https://github.com/cooleryu/opengeo)';

const ANSWER_PREVIEW_CHARS = 4000;
const ANSWER_LINKS_LIMIT = 30;
const PAGE_PREVIEW_CHARS = 2000;
const PAGE_LINKS_LIMIT = 20;
// Google UI languages whose AI Overview heading splitGoogleAiOverview() recognizes.
const AI_OVERVIEW_HEADING_LANGS = new Set(['en', 'zh']);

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

export function isTemporaryChatUrl(urlString) {
  try {
    const u = new URL(urlString);
    return isChatGptHost(u.hostname) && u.searchParams.get('temporary-chat') === 'true';
  } catch {
    return false;
  }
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
// Pacing only: short pauses let pages load and keep the request rate low.
const jitter = (minMs, maxMs) =>
  sleep(minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1)));

export function shellQuote(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function checkNodeRuntime({
  version = process.versions.node,
  hasWebSocket = typeof WebSocket === 'function',
} = {}) {
  const major = Number(String(version || '').split('.')[0]);
  if (!Number.isFinite(major) || major < 22 || !hasWebSocket) {
    return `Node.js 22+ is required for built-in WebSocket support (found ${version || 'unknown'}). Install a current Node.js LTS and run again.`;
  }
  return null;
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
    '  --engine <name>       chatgpt | google | both (default: both; both runs every Google prompt first)',
    '  --language <lang>     Optional Google UI language (auto, en, zh, ja, de, etc.; default: auto)',
    '  --brand <name>        Optional brand name for a naive answer-text mention hint',
    '  --domain <host/path>  Official domain or repo path; repeatable (e.g. example.com and github.com/owner/repo)',
    '  --cdp-url <url>       Attach to an open Chrome/Edge CDP endpoint (e.g. http://127.0.0.1:9222)',
    '  --target-id <id>      Attach to a specific CDP tab ID from a paused handoff',
    '  --resume              Read the paused tab on --cdp-url without re-navigating or re-typing',
    '  --profile-dir <dir>   Isolated browser profile directory (default: ~/.opengeo-check/profile)',
    '  --out <path>          Capture JSON file (default: new private temp dir); existing captures are merged',
    `  --min-wait-ms <ms>    Minimum settle wait after submitting a prompt (default: ${DEFAULT_WAITS.minWaitMs})`,
    `  --quiet-ms <ms>       Required stable period before reading page (default: ${DEFAULT_WAITS.quietMs})`,
    `  --max-wait-ms <ms>    Maximum wait for an answer to finish (default: ${DEFAULT_WAITS.maxWaitMs})`,
    '  --keep-open             Keep the launched browser window open after finishing',
    '  --no-resolve-redirects  Skip reading Location headers on Google /goto citation links',
    '  --interactive           On sign-in / verification, wait for Enter in this terminal instead of exiting',
    '  --help                  Show this help message',
    '',
    'Environment: OPENGEO_CHROME_BIN=<path> picks a specific Chrome/Edge/Chromium/Brave binary.',
    'Exit codes: 0 ok, 1 error, 2 needs human handoff (run resumeCommand), 130/143 interrupted.',
  ].join('\n');
}

export function parseCliArgs(argv) {
  const queries = [];
  const domains = [];
  const opts = {
    engine: 'both',
    language: 'auto',
    brand: '',
    cdpUrl: '',
    targetId: '',
    resume: false,
    profileDir: path.join(os.homedir(), '.opengeo-check', 'profile'),
    out: '',
    minWaitMs: DEFAULT_WAITS.minWaitMs,
    quietMs: DEFAULT_WAITS.quietMs,
    maxWaitMs: DEFAULT_WAITS.maxWaitMs,
    keepOpen: false,
    resolveRedirects: true,
    interactive: false,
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
    if (token === '--interactive') {
      opts.interactive = true;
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
      case 'domain': {
        const trimmed = val.trim();
        if (trimmed && !domains.includes(trimmed)) domains.push(trimmed);
        break;
      }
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

  // `domain` keeps the first target for single-domain callers.
  const finalize = () => ({ ...opts, queries, domains, domain: domains[0] || '' });
  if (opts.help) return finalize();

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
        `Quick check is limited to ${MAX_PROMPTS} prompts per run (received ${queries.length}). For larger prompt sets, use the full OpenGEO workbench: https://github.com/cooleryu/opengeo`,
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

  return finalize();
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

export function normalizeOfficialTargets(domainOrDomains) {
  const list = Array.isArray(domainOrDomains) ? domainOrDomains : [domainOrDomains];
  return [...new Set(list.map((d) => String(d || '').trim()).filter(Boolean))];
}

export function isOfficialForAny(candidateUrl, targets) {
  return normalizeOfficialTargets(targets).some((t) => isOfficialUrl(candidateUrl, t));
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
            headers: { 'User-Agent': REDIRECT_LOOKUP_USER_AGENT },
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
    // Zero-width, directional marks, and bidi embedding / override / isolate controls.
    .replace(/[\u200b-\u200f\ufeff\u202a-\u202e\u2066-\u2069]/g, '')
    // Unicode Tag characters can smuggle invisible instructions into agent context.
    .replace(/[\u{E0000}-\u{E007F}]/gu, '')
    .replace(/\n?\[Highlight (?:start|end)\]\n?/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function splitGoogleAiOverview(pageText) {
  const text = String(pageText || '');
  // Simplified-Chinese Google UI labels are written as escapes so plugin/ stays free of CJK text.
  const headingRe = /(?:^|\n)[ \t]*(?:AI Overview|AI \u6982\u89c8)[ \t]*(?:\n|$)/i;
  const boundaryRe =
    /(?:^|\n)[ \t]*(?:Web results|Search Results|\u7f51\u9875\u641c\u7d22\u7ed3\u679c|\u641c\u7d22\u7ed3\u679c)[ \t]*(?:\n|$)/i;

  const headerMatch = headingRe.exec(text);
  if (!headerMatch) {
    return { hasAiOverview: false, aiOverviewText: '', organicText: text };
  }

  // If an organic results section starts before the heading (e.g. an organic snippet mentioning
  // "AI Overview"), there is no standalone AI Overview above Web results.
  const preText = text.slice(0, headerMatch.index);
  if (/(?:^|\n)[ \t]*(?:Web results|\u7f51\u9875\u641c\u7d22\u7ed3\u679c)[ \t]*(?:\n|$)/i.test(preText)) {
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
  const disclaimerMatch =
    /(?:AI responses may include mistakes|AI \u56de\u7b54\u53ef\u80fd\u5305\u542b\u9519\u8bef)[^\n]*/i.exec(afterHeader);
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

/** Best-effort Google UI language: <html lang>, then ?hl=, then the --language option. */
export function resolveGoogleUiLanguage({ pageLang = '', pageUrl = '', language = '' } = {}) {
  const fromPage = String(pageLang || '').trim().toLowerCase();
  if (fromPage) return fromPage;
  try {
    const hl = new URL(pageUrl).searchParams.get('hl');
    if (hl && hl.trim()) return hl.trim().toLowerCase();
  } catch {
    // ignore
  }
  const fromOption = String(language || '').trim().toLowerCase();
  return fromOption && fromOption !== 'auto' ? fromOption : '';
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
      sample.includes('verifying your request') ||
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

function linksReferencedIn(text, links) {
  const nums = new Set();
  for (const m of String(text || '').matchAll(/\[L(\d+)\]/g)) {
    nums.add(Number(m[1]));
  }
  return links.filter((l) => nums.has(l.n));
}

function isCitationCandidate(url) {
  // Unresolved Google /goto links are still citations; we just could not read their target.
  if (isOpaqueGoogleGoto(url)) return true;
  const host = extractRegistrableDomain(url);
  return Boolean(host) && !INTERNAL_IGNORE_HOSTS.has(host) && !isGenuineGoogleSearchHost(host);
}

function removeFirstOccurrence(text, needle) {
  if (!needle) return text;
  const idx = text.indexOf(needle);
  return idx < 0 ? text : `${text.slice(0, idx)}${text.slice(idx + needle.length)}`;
}

/**
 * answerScope:
 * - 'assistant'   ChatGPT reply nodes after the latest user message (prompt bubble excluded)
 * - 'page'        ChatGPT fallback: whole main region minus the first copy of the prompt
 * - 'ai_overview' Google AI Overview block only (organic results excluded)
 * - 'none'        Google SERP in EN/ZH with no AI Overview
 * - 'unknown'     Google page where an AI Overview cannot be checked (other UI language, non-SERP)
 */
export function summarizeCapture({
  engine,
  query,
  language,
  brand = '',
  domain = '',
  domains,
  snapshot,
  answerComplete = null,
}) {
  const allLinks = Array.isArray(snapshot?.links) ? snapshot.links : [];
  const pageText = String(snapshot?.pageText || '');
  const pageUrl = sanitizeUrl(snapshot?.pageUrl || '') || '';
  const officialTargets = normalizeOfficialTargets([...(domains || []), domain]);
  const queryText = String(query || '');

  let aiOverviewDetected = null;
  let answerScope = 'page';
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
      answerScope = 'ai_overview';
      evalText = split.aiOverviewText;
      evalLinks = linksReferencedIn(evalText, allLinks);
    } else {
      const uiLang = resolveGoogleUiLanguage({ pageLang: snapshot?.pageLang, pageUrl, language })
        .split(/[-_]/)[0];
      if (isGoogleSerp && AI_OVERVIEW_HEADING_LANGS.has(uiLang)) {
        aiOverviewDetected = false;
        answerScope = 'none';
      } else {
        // We only recognize EN / ZH headings, so absence elsewhere is unknown, not zero.
        aiOverviewDetected = null;
        answerScope = 'unknown';
      }
      evalText = '';
      evalLinks = [];
    }
  } else {
    const assistantText = String(snapshot?.assistantText || '');
    if (assistantText.trim()) {
      answerScope = 'assistant';
      evalText = assistantText;
      evalLinks = linksReferencedIn(assistantText, allLinks);
    } else {
      answerScope = 'page';
      evalText = removeFirstOccurrence(pageText, queryText);
      evalLinks = allLinks;
    }
  }

  const hasAnswer = answerScope !== 'none' && answerScope !== 'unknown';
  const answerLinks = evalLinks.filter((l) => isCitationCandidate(l.url));
  const officialLinks = officialTargets.length
    ? evalLinks.filter((l) => isOfficialForAny(l.url, officialTargets))
    : [];

  const externalMap = new Map();
  for (const link of evalLinks) {
    const host = extractRegistrableDomain(link.url);
    if (!host || INTERNAL_IGNORE_HOSTS.has(host) || isGenuineGoogleSearchHost(host)) continue;
    if (officialTargets.length && isOfficialForAny(link.url, officialTargets)) continue;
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

  const brandLower = String(brand || '').toLowerCase();
  const brandHint =
    brandLower && hasAnswer && evalText ? evalText.toLowerCase().includes(brandLower) : null;

  let citationsPresent = null;
  if (hasAnswer) citationsPresent = answerLinks.length > 0;
  else if (answerScope === 'none') citationsPresent = false;

  return {
    engine,
    query,
    language,
    capturedAt: new Date().toISOString(),
    pageUrl,
    title: snapshot?.title || '',
    aiOverviewDetected,
    answerScope,
    answerComplete: typeof answerComplete === 'boolean' ? answerComplete : null,
    answerText: hasAnswer ? evalText : '',
    answerLinks: answerLinks.map((l) => ({ n: l.n, text: l.text, url: l.url })),
    pageTextLength: pageText.length,
    totalVisibleLinks: allLinks.length,
    officialDomainChecked: officialTargets.length ? officialTargets.join(', ') : null,
    officialLinkMatches: officialLinks.map((l) => ({ n: l.n, text: l.text, url: l.url })),
    brandHintInPageText: brandHint,
    queryContainsBrand: Boolean(brandLower) && queryText.toLowerCase().includes(brandLower),
    citationsPresent,
    externalDomains,
    pageText,
    links: allLinks,
  };
}

/** Concise per-capture view for stdout; the full text and links stay in the capture file. */
export function compactCaptureResult(r) {
  const answerText = String(r?.answerText || '');
  const answerLinks = Array.isArray(r?.answerLinks) ? r.answerLinks : [];
  const pageText = String(r?.pageText || '');
  const links = Array.isArray(r?.links) ? r.links : [];
  return {
    engine: r.engine,
    query: r.query,
    capturedAt: r.capturedAt,
    pageUrl: r.pageUrl,
    title: r.title,
    ...(r.engine === 'google' ? { aiOverviewDetected: r.aiOverviewDetected ?? null } : {}),
    answerScope: r.answerScope ?? null,
    answerComplete: r.answerComplete ?? null,
    brandHintInPageText: r.brandHintInPageText ?? null,
    queryContainsBrand: Boolean(r.queryContainsBrand),
    citationsPresent: r.citationsPresent ?? null,
    officialDomainChecked: r.officialDomainChecked ?? null,
    officialLinkMatches: r.officialLinkMatches || [],
    externalDomains: (r.externalDomains || []).slice(0, 10),
    answerText: answerText.slice(0, ANSWER_PREVIEW_CHARS),
    answerTextTruncated: answerText.length > ANSWER_PREVIEW_CHARS,
    answerLinks: answerLinks.slice(0, ANSWER_LINKS_LIMIT),
    answerLinksTruncated: answerLinks.length > ANSWER_LINKS_LIMIT,
    pageTextLength: r.pageTextLength ?? pageText.length,
    pageTextTruncated: pageText.length > PAGE_PREVIEW_CHARS,
    pageTextPreview: pageText.slice(0, PAGE_PREVIEW_CHARS),
    totalVisibleLinks: r.totalVisibleLinks ?? links.length,
    links: links.slice(0, PAGE_LINKS_LIMIT),
    linksTruncated: links.length > PAGE_LINKS_LIMIT,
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
  let assistantText = '';
  let assistantNodeCount = 0;
  try {
    pageText = root.innerText || root.textContent || '';
    // ChatGPT: keep only reply nodes after the latest user message, so the prompt bubble
    // never counts as a brand mention.
    const roleNodes = [...document.querySelectorAll('[data-message-author-role]')]
      .filter((el) => !(el.parentElement && el.parentElement.closest('[data-message-author-role]')));
    let lastUser = -1;
    roleNodes.forEach((el, i) => {
      if (el.getAttribute('data-message-author-role') === 'user') lastUser = i;
    });
    const answerNodes = roleNodes
      .slice(lastUser + 1)
      .filter((el) => el.getAttribute('data-message-author-role') === 'assistant');
    assistantNodeCount = answerNodes.length;
    assistantText = answerNodes.map((el) => el.innerText || el.textContent || '').join('\\n\\n');
  } finally {
    for (const mark of marks) mark.remove();
  }
  const signInVisible = [...document.querySelectorAll('a, button, [role="button"]')].some((el) =>
    visible(el) && /^(log in|sign in|\\u767b\\u5f55)$/i.test((el.innerText || el.textContent || '').trim())
  );
  return {
    pageUrl: cleanUrl(document.location.href),
    pageLang: (document.documentElement.getAttribute('lang') || '').slice(0, 20),
    title: (document.title || '').slice(0, 300),
    pageText: pageText.slice(0, 200000),
    assistantText: assistantText.slice(0, 200000),
    assistantNodeCount,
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
    .some((el) => visible(el) && /\\bstop\\b|\\u505c\\u6b62|generating|\\u751f\\u6210\\u4e2d/i.test(el.getAttribute('aria-label') || ''));
  return { length: (root.innerText || root.textContent || '').length, busy };
})()`;

const SIGN_IN_EXPR = `(() => {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  return [...document.querySelectorAll('a, button, [role="button"]')].some((el) =>
    visible(el) && /^(log in|sign in|\\u767b\\u5f55)$/i.test((el.innerText || el.textContent || '').trim())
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

export class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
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
        return;
      }
      if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of [...this.listeners.get(msg.method)]) {
          try {
            fn(msg.params ?? {});
          } catch {
            // Isolate event listener errors from the CDP message loop.
          }
        }
      }
    });
    ws.addEventListener('close', () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket closed unexpectedly'));
      }
      this.pending.clear();
      this.listeners.clear();
    });
  }

  onEvent(method, listener) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(method);
    };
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
        `Browser exited immediately (code ${exitCode ?? 'unknown'}) before exposing CDP. Common causes: another browser window already uses this profile directory; no graphical display (headless Linux, SSH, WSL, containers); or a snap-packaged Chromium that cannot write hidden home folders (set OPENGEO_CHROME_BIN to a non-snap browser or pass --profile-dir).`,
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
    if (engine === 'chatgpt' && attached && !targetId) {
      // Never read one of the user's own ChatGPT conversations: only temporary chats qualify.
      const temporary = pages.find(
        (p) => engineCfg.matchesUrl(p.url || '') && isTemporaryChatUrl(p.url || ''),
      );
      if (temporary) return temporary;
      throw new Error(
        `No open ChatGPT temporary-chat tab found at ${cdpUrl}. Pass --target-id from the handoff JSON so the script reads the paused tab, not one of your own conversations.`,
      );
    }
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

async function openBrowserSession(opts, { onSpawn } = {}) {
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
  onSpawn?.(child);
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
    // readline swallows Ctrl+C by default; forward it so the SIGINT handler can save progress.
    rl.on('SIGINT', () => {
      rl.close();
      process.emit('SIGINT', 'SIGINT');
    });
    rl.question(`\n${promptMsg}\nPress Enter here when ready: `, () => {
      rl.close();
      resolve();
    });
  });
}

async function runSingleCapture(client, item, opts, { resume = false } = {}) {
  const engineCfg = ENGINES[item.engine];

  if (!resume) {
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

  const answerComplete = await waitForQuietPage(client, {
    minWaitMs: resume ? Math.min(2000, opts.maxWaitMs) : opts.minWaitMs,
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
    title: cleanCapturedText(snapshot.title),
    pageText: cleanCapturedText(snapshot.pageText),
    assistantText: cleanCapturedText(snapshot.assistantText),
    links: resolvedLinks.map((l) => ({ ...l, text: cleanCapturedText(l.text) })),
  };

  return {
    capture: summarizeCapture({
      engine: item.engine,
      query: item.query,
      language: opts.language,
      brand: opts.brand,
      domain: opts.domain,
      domains: opts.domains,
      snapshot: cleanedSnapshot,
      answerComplete,
    }),
  };
}

export function buildResumeCommand({ scriptPath, item, cdpUrl, targetId, submitted, opts = {}, outPath }) {
  const waitFlags = [];
  for (const [flag, key] of [
    ['--min-wait-ms', 'minWaitMs'],
    ['--quiet-ms', 'quietMs'],
    ['--max-wait-ms', 'maxWaitMs'],
  ]) {
    const value = opts[key];
    if (Number.isFinite(value) && value !== DEFAULT_WAITS[key]) {
      waitFlags.push(flag, shellQuote(String(value)));
    }
  }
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
    ...normalizeOfficialTargets([...(opts.domains || []), opts.domain]).flatMap((d) => [
      '--domain',
      shellQuote(d),
    ]),
    ...waitFlags,
    ...(opts.resolveRedirects === false ? ['--no-resolve-redirects'] : []),
    ...(outPath ? ['--out', shellQuote(outPath)] : []),
  ];
  return parts.join(' ');
}

function isQueueItem(item) {
  return (
    Boolean(item) &&
    typeof item === 'object' &&
    Object.hasOwn(ENGINES, item.engine) &&
    typeof item.query === 'string' &&
    item.query.trim().length > 0
  );
}

const toQueueItem = ({ engine, query }) => ({ engine, query });

/** Google first: every Google prompt runs before any ChatGPT prompt (no login needed). */
export function buildRunQueue(opts) {
  if (opts.resume) {
    return [{ engine: opts.engine, query: opts.queries?.[0] || '(resumed tab)', resume: true }];
  }
  const engines = opts.engine === 'both' ? ['google', 'chatgpt'] : [opts.engine];
  const queue = [];
  for (const engine of engines) {
    for (const query of opts.queries) {
      queue.push({ engine, query, resume: false });
    }
  }
  return queue;
}

/**
 * When the CLI re-runs exactly the item a handoff paused on, with the same --out file,
 * append that file's pendingQueue so the resume finishes the whole original check.
 */
export function planRunQueue(opts, existing = null) {
  const queue = buildRunQueue(opts);
  const handoffItem = existing?.handoffItem;
  const pending = Array.isArray(existing?.pendingQueue)
    ? existing.pendingQueue.filter(isQueueItem).slice(0, MAX_PROMPTS * 2)
    : [];
  if (
    existing?.status === 'partial' &&
    isQueueItem(handoffItem) &&
    pending.length > 0 &&
    queue.length === 1 &&
    queue[0].engine === handoffItem.engine &&
    queue[0].query === handoffItem.query
  ) {
    return [...queue, ...pending.map((item) => ({ ...toQueueItem(item), resume: false }))];
  }
  return queue;
}

/** Reads a previous capture file (partial or ok). Returns null if missing or not a capture file. */
export function readCaptureFile(filePath) {
  if (!filePath) return null;
  let raw;
  try {
    raw = JSON.parse(fsSync.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || !['partial', 'ok'].includes(raw.status) || !Array.isArray(raw.results)) {
    return null;
  }
  return {
    status: raw.status,
    results: raw.results.filter(
      (r) => r && typeof r === 'object' && typeof r.engine === 'string' && typeof r.query === 'string',
    ),
    pendingQueue: Array.isArray(raw.pendingQueue) ? raw.pendingQueue.filter(isQueueItem).map(toQueueItem) : [],
    handoffItem: isQueueItem(raw.handoffItem) ? toQueueItem(raw.handoffItem) : null,
  };
}

/** Newer captures replace older ones for the same engine + prompt; order is preserved. */
export function mergeCaptureResults(existing, incoming) {
  const merged = Array.isArray(existing) ? [...existing] : [];
  for (const capture of Array.isArray(incoming) ? incoming : []) {
    const idx = merged.findIndex((r) => r.engine === capture.engine && r.query === capture.query);
    if (idx >= 0) merged[idx] = capture;
    else merged.push(capture);
  }
  return merged;
}

/** Atomic, owner-only write so a killed process never leaves a half-written file. */
export function writeCaptureFile(outPath, { status, results, pendingQueue = [], handoffItem = null }) {
  fsSync.mkdirSync(path.dirname(outPath), { recursive: true });
  const payload = {
    status,
    capturedAt: new Date().toISOString(),
    results,
    pendingQueue: pendingQueue.filter(isQueueItem).map(toQueueItem),
    ...(isQueueItem(handoffItem) ? { handoffItem: toQueueItem(handoffItem) } : {}),
  };
  const tmpPath = `${outPath}.${process.pid}.tmp`;
  fsSync.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  fsSync.renameSync(tmpPath, outPath);
}

function closeOwnedBrowser(state) {
  if (state.ownedChild) {
    killChildProcess(state.ownedChild);
    state.ownedChild = null;
  }
  if (state.ownedPortFile) {
    try {
      fsSync.rmSync(state.ownedPortFile, { force: true });
    } catch {
      // ignore
    }
    state.ownedPortFile = '';
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usageText());
    return;
  }
  // Fail before launching a browser window on unsupported runtimes.
  const runtimeProblem = checkNodeRuntime();
  if (runtimeProblem) throw new Error(runtimeProblem);

  const existing = opts.out ? readCaptureFile(opts.out) : null;
  if (opts.out && !existing && fsSync.existsSync(opts.out)) {
    throw new Error(`--out ${opts.out} already exists and is not an OpenGEO capture file; choose another path.`);
  }
  const outPath =
    opts.out ||
    path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-quick-check-')), 'capture.json');
  const queue = planRunQueue(opts, existing);
  const state = {
    queue,
    idx: 0,
    results: existing ? [...existing.results] : [],
    newCaptures: 0,
    keepBrowserOpen: opts.keepOpen,
    ownedChild: null,
    ownedPortFile: '',
    done: false,
  };
  // Printed first so the path is known even if the host kills this command before it finishes.
  process.stderr.write(`[opengeo] capture file: ${outPath}\n`);

  const pendingFromCurrent = () => queue.slice(state.idx).map(toQueueItem);
  const flushPartial = () => {
    if (!state.newCaptures) return;
    try {
      writeCaptureFile(outPath, { status: 'partial', results: state.results, pendingQueue: queue.slice(state.idx) });
    } catch {
      // best effort
    }
  };
  const onSignal = (signal) => {
    if (state.done) return;
    state.done = true;
    flushPartial();
    if (!state.keepBrowserOpen) closeOwnedBrowser(state);
    console.log(
      JSON.stringify(
        {
          status: 'interrupted',
          signal,
          captureFile: fsSync.existsSync(outPath) ? outPath : null,
          completedCaptures: state.results.length,
          pendingQueue: pendingFromCurrent(),
        },
        null,
        2,
      ),
    );
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  let client = null;
  try {
    const session = await openBrowserSession(opts, {
      onSpawn: (child) => {
        state.ownedChild = child;
      },
    });
    if (session.owned) state.ownedPortFile = session.portFile;

    const target = await getPageTarget(session.cdpUrl, {
      preferExisting: Boolean(queue[0]?.resume),
      targetId: opts.targetId,
      engine: queue[0]?.engine || '',
      attached: session.attached,
    });
    client = await CdpClient.connect(target.webSocketDebuggerUrl);

    const lastRunByEngine = {};
    for (; state.idx < queue.length; state.idx++) {
      const item = queue[state.idx];
      const last = lastRunByEngine[item.engine];
      const cooldown = ENGINES[item.engine].cooldownMs;
      if (last && Date.now() - last < cooldown) {
        await sleep(cooldown - (Date.now() - last));
      }

      let outcome = await runSingleCapture(client, item, opts, { resume: item.resume });

      while (outcome.handoff) {
        const { reason, detail, submitted } = outcome.handoff;
        if (opts.interactive && process.stdin.isTTY) {
          await waitForEnter(
            `[HUMAN ACTION REQUIRED] ${detail} Please complete it in the open browser window.`,
          );
          outcome = await runSingleCapture(client, item, opts, {
            resume: Boolean(submitted) || item.resume,
          });
          continue;
        }

        // Non-interactive (default): save progress plus the remaining queue, then hand off.
        state.keepBrowserOpen = true;
        state.done = true;
        const pendingQueue = queue.slice(state.idx + 1);
        writeCaptureFile(outPath, {
          status: 'partial',
          results: state.results,
          pendingQueue,
          handoffItem: item,
        });
        const resumeCommand = buildResumeCommand({
          scriptPath: fileURLToPath(import.meta.url),
          item,
          cdpUrl: session.cdpUrl,
          targetId: target.id || '',
          submitted: Boolean(submitted),
          opts,
          outPath,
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
              completedCaptures: state.results.length,
              captureFile: outPath,
              remainingAfterResume: pendingQueue.map(toQueueItem),
            },
            null,
            2,
          ),
        );
        process.exitCode = 2;
        return;
      }

      lastRunByEngine[item.engine] = Date.now();
      state.results = mergeCaptureResults(state.results, [outcome.capture]);
      state.newCaptures += 1;
      writeCaptureFile(outPath, {
        status: 'partial',
        results: state.results,
        pendingQueue: queue.slice(state.idx + 1),
      });
    }

    state.done = true;
    writeCaptureFile(outPath, { status: 'ok', results: state.results, pendingQueue: [] });

    // Concise stdout summary for agent consumption (full raw text & links live in captureFile).
    console.log(
      JSON.stringify(
        {
          status: 'ok',
          captureFile: outPath,
          totalCaptures: state.results.length,
          results: state.results.map(compactCaptureResult),
        },
        null,
        2,
      ),
    );
  } catch (err) {
    state.done = true;
    flushPartial();
    const error = err instanceof Error ? err : new Error(String(err));
    error.runDetails = {
      captureFile: fsSync.existsSync(outPath) ? outPath : null,
      completedCaptures: state.results.length,
      pendingQueue: pendingFromCurrent(),
    };
    throw error;
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    client?.close();
    if (!state.keepBrowserOpen) closeOwnedBrowser(state);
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
    console.log(
      JSON.stringify(
        {
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          ...(err?.runDetails || {}),
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  });
}
