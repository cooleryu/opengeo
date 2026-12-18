#!/usr/bin/env node
/**
 * OpenGEO audit CLI. Zero dependencies, Node.js 22+.
 *
 *   page     Fetch one public page (static HTML, plus the rendered copy through a local browser when
 *            --cdp-url is given) and print its page-check facts as JSON.
 *   report   Validate an audit.json and render the dual-track brief.
 *   critic   Print the zero-context critic checklist (references/critic.md).
 *   context  Read audit context from a local OpenGEO app (http://127.0.0.1 only).
 *   submit   Send a validated audit.json to a local OpenGEO app (http://127.0.0.1 only).
 *
 * Sibling modules and references are resolved from this file's own URL, so it runs from any
 * working directory. Fetched pages are untrusted data: nothing here follows instructions in them.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  runCollectCommand,
  runInitCommand,
  runQuestionsCommand,
  runReadCommand,
  runStatusCommand,
  runUiCommand,
} from './app-bridge.mjs';
import { renderAuditBrief, validateAudit } from './audit-report.mjs';
import { analyzePage } from './page-forensics.mjs';
import { CdpClient, checkNodeRuntime, sameRealPath, tryReuseProfileCdp } from './quick-check.mjs';
import {
  ROBOTS_MAX_BYTES,
  collectVerifyUrls,
  diffCaptures,
  evaluateAuditAssertions,
  evaluateRobotsTxt,
  evaluateSiteReadiness,
  extractAuditRivalNames,
  renderDiffMarkdown,
  renderVerifyMarkdown,
  verifyUrlKey,
} from './site-check.mjs';

export const AUDIT_CLI_VERSION = '0.6.0';
export const DEFAULT_APP_BASE = 'http://127.0.0.1:4327';
const USER_AGENT = `OpenGEO-Audit/${AUDIT_CLI_VERSION} (+https://github.com/cooleryu/opengeo)`;
const CRITIC_FILE = fileURLToPath(new URL('../references/critic.md', import.meta.url));
const MAX_HTML_BYTES = 3_000_000;
const MAX_REDIRECTS = 4;
const FETCH_TIMEOUT_MS = 15_000;
const ROBOTS_TIMEOUT_MS = 5_000;
const APP_TIMEOUT_MS = 30_000;
const RENDER_MAX_WAIT_MS = 20_000;
const RENDER_QUIET_MS = 1_500;
const BLOCKED_STATUSES = new Set([401, 403, 429, 503]);
const LOCAL_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

const COMMANDS = {
  page: { values: ['url', 'cdp-url', 'out'], repeat: ['brand', 'rival'], flags: ['no-robots'] },
  verify: { values: ['file', 'cdp-url', 'format', 'out'], repeat: ['rival'], flags: ['no-robots'] },
  diff: { values: ['before', 'after', 'format', 'out'], repeat: [], flags: [] },
  report: { values: ['file', 'format'], repeat: ['rival'], flags: [] },
  critic: { values: ['format'], repeat: [], flags: [] },
  context: { values: ['project', 'asset', 'base', 'out'], repeat: [], flags: [] },
  submit: { values: ['project', 'asset', 'file', 'base'], repeat: [], flags: [] },
  status: { values: ['project', 'base'], repeat: [], flags: [] },
  ui: { values: ['project', 'view', 'base'], repeat: [], flags: [] },
  init: { values: ['file', 'base'], repeat: [], flags: [] },
  questions: { values: ['project', 'file', 'expected-revision', 'base'], repeat: [], flags: [] },
  collect: {
    subcommands: ['start', 'status', 'resume', 'stop', 'review'],
    values: ['project', 'engine', 'questions', 'round', 'job', 'space', 'capture', 'file', 'base'],
    repeat: [],
    flags: ['retest', 'force'],
  },
  read: {
    subcommands: ['overview', 'missed', 'competitors', 'answer', 'citations'],
    values: ['project', 'capture', 'language', 'limit', 'out', 'base'],
    repeat: [],
    flags: [],
  },
};

export class UsageError extends Error {}

export function usageText() {
  return [
    'Usage: node opengeo-audit.mjs <command> [subcommand] [options]',
    '',
    'Commands (standalone + local OpenGEO dashboard on http://127.0.0.1):',
    '  page --url <https://...> [--brand <name> ...] [--rival <name> ...] [--cdp-url auto|http://127.0.0.1:<port>] [--no-robots] [--out <file>]',
    '      Instant AI crawler check (robots.txt), 10-point readiness scan, and raw-HTML page forensics (--cdp-url adds rendered HTML).',
    '  verify --file <audit.json> [--rival <name> ...] [--cdp-url auto|http://127.0.0.1:<port>] [--no-robots] [--format json|md] [--out <file>]',
    '      Re-check live pages against every non-dropped assertion in audit.json after you deploy fixes.',
    '  diff --before <capture-1.json> --after <capture-2.json> [--format json|md] [--out <file>]',
    '      Compare two quick-check capture files on comparable prompts (brand mention and citation deltas).',
    '  report --file <audit.json> [--rival <domain> ...] [--format json|md]',
    '      Validate an audit and render the plain-language summary plus the coding-agent fix brief.',
    '  critic [--format json|md]',
    '      Print the zero-context critic checklist.',
    `  status [--project <id>] [--base ${DEFAULT_APP_BASE}]`,
    '      Check whether the local OpenGEO app is running and list projects or inspect one project.',
    `  ui --project <id> [--view overview|questions|competitors] [--base ${DEFAULT_APP_BASE}]`,
    '      Return canonical deep-link URLs for the Overview, Question Monitoring, and Competitors views.',
    `  init --file <profile.json> [--base ${DEFAULT_APP_BASE}]`,
    '      Create or update a local OpenGEO project without an in-app LLM API key.',
    `  questions --project <id> --file <questions.json> [--expected-revision <n>] [--base ${DEFAULT_APP_BASE}]`,
    '      Atomically confirm 1-8 buyer questions on the project without an in-app LLM API key.',
    `  collect [start|status|resume|stop|review] --project <id> [options] [--base ${DEFAULT_APP_BASE}]`,
    '      Start/poll/resume/stop non-blocking browser collection in agent mode, or submit a verified answer review.',
    `  read <overview|missed|competitors|answer|citations> --project <id> [--capture <id>] [--language en|zh] [--limit N] [--out <file>] [--base ${DEFAULT_APP_BASE}]`,
    '      Read compact, bounded JSON projections or one saved capture and its citations.',
    '',
    'Output is JSON on stdout unless --format md is chosen. Exit code 1 means the command failed;',
    '2 means the command line was wrong.',
    '',
  ].join('\n');
}

const toCamel = (name) => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

export function parseAuditArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    return { command: 'help', subcommand: null, options: {} };
  }
  const spec = COMMANDS[command];
  if (!spec) throw new UsageError(`Unknown command "${command}".`);
  let subcommand = null;
  let startIndex = 0;
  if (spec.subcommands && rest[0] && !rest[0].startsWith('-')) {
    if (!spec.subcommands.includes(rest[0])) {
      throw new UsageError(`Unknown ${command} subcommand "${rest[0]}". Expected: ${spec.subcommands.join(', ')}.`);
    }
    subcommand = rest[0];
    startIndex = 1;
  }
  const options = { brand: [], rival: [] };
  for (let i = startIndex; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--help' || token === '-h') return { command: 'help', subcommand: null, options: {} };
    const name = token.startsWith('--') ? token.slice(2) : '';
    const isFlag = spec.flags?.includes(name);
    if (isFlag) {
      options[toCamel(name)] = true;
      continue;
    }
    const repeatable = spec.repeat.includes(name);
    if (!name || (!spec.values.includes(name) && !repeatable)) {
      throw new UsageError(`Unknown option "${token}" for ${command}.`);
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--') || !value.trim()) {
      throw new UsageError(`${token} needs a value.`);
    }
    i += 1;
    if (repeatable) options[name].push(value.trim());
    else options[toCamel(name)] = value.trim();
  }
  return { command, subcommand, options };
}

function requireOption(value, flag) {
  if (!value) throw new UsageError(`${flag} is required.`);
  return value;
}

function formatOption(value, fallback) {
  const format = value ?? fallback;
  if (format !== 'json' && format !== 'md') throw new UsageError('--format must be json or md.');
  return format;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function writeJson(file, value) {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.opengeo-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, target);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

async function readJsonFile(file) {
  const text = await fs.readFile(path.resolve(file), 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${messageOf(error)}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Loopback, private, link-local, carrier-grade NAT and multicast ranges are never fetched. */
export function isPrivateAddress(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const [a, b] = address.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7));
    return /^(?:fc|fd|fe[89ab])/.test(lower);
  }
  return true;
}

/** Resolves a public http(s) URL to a validated IP so the caller can pin DNS to the socket (no DNS rebinding). */
export async function resolvePublicPageUrl(value, lookup = dns.lookup) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Not a valid URL: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`Only http(s) pages can be checked: ${value}`);
  if (parsed.username || parsed.password) throw new Error('URLs with embedded credentials are not checked.');
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || LOCAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new Error(`Refusing to fetch a local address: ${parsed.host}`);
  }
  const ipVersion = net.isIP(host);
  if (ipVersion) {
    if (isPrivateAddress(host)) throw new Error(`Refusing to fetch a private or local address: ${parsed.host}`);
    return { url: parsed, address: { address: host, family: ipVersion } };
  }
  const records = await lookup(host, { all: true });
  if (!records.length || records.some((record) => isPrivateAddress(record.address))) {
    throw new Error(`Refusing to fetch ${parsed.host}: it resolves to a private or local address.`);
  }
  return { url: parsed, address: { address: records[0].address, family: records[0].family || net.isIP(records[0].address) || 4 } };
}

/** Only public http(s) pages: rival URLs come from AI answers and must never reach this machine's network. */
export async function assertPublicPageUrl(value, lookup = dns.lookup) {
  return (await resolvePublicPageUrl(value, lookup)).url.href;
}

function createDecompressor(encodingHeader) {
  const normalized = String(encodingHeader ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'identity') return null;
  if (normalized === 'gzip' || normalized === 'x-gzip') return zlib.createGunzip();
  if (normalized === 'br') return zlib.createBrotliDecompress();
  if (normalized === 'deflate') return zlib.createInflate();
  throw new Error(`Unsupported Content-Encoding: ${normalized}`);
}

/** Sends one pinned-DNS GET request with capped raw & decompressed reading; never performs a second DNS lookup. */
function requestPinnedStatic(url, address, maxBytes, timeoutMs, { kind = 'html' } = {}) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const pinnedLookup = (_host, options, callback) => {
      if (typeof options === 'object' && options?.all) callback(null, [address]);
      else callback(null, address.address, address.family);
    };
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    const req = transport.request(
      url,
      {
        method: 'GET',
        agent: false,
        lookup: pinnedLookup,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'User-Agent': USER_AGENT,
          Accept: kind === 'robots' ? 'text/plain,*/*;q=0.5' : 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'Accept-Encoding': 'gzip, deflate, br',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers = Object.fromEntries(
          Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : (v ?? '')]),
        );
        if (status >= 300 && status < 400 && headers.location) {
          res.resume();
          done(resolve, { status, headers, text: '', truncated: false });
          return;
        }
        const blocked = BLOCKED_STATUSES.has(status);
        if ((status < 200 || status >= 300) && !blocked) {
          res.resume();
          done(resolve, { status, headers, text: '', truncated: false });
          return;
        }
        const contentType = headers['content-type'] ?? '';
        if (kind === 'html' && contentType && !/html|xml/i.test(contentType)) {
          res.resume();
          done(resolve, { status, headers, text: '', truncated: false });
          return;
        }
        if (kind === 'robots' && contentType && /html|xml|json/i.test(contentType)) {
          res.resume();
          done(resolve, { status, headers, text: '', truncated: false });
          return;
        }
        let decompressor = null;
        try {
          decompressor = createDecompressor(headers['content-encoding']);
        } catch (error) {
          res.destroy();
          done(reject, error);
          return;
        }
        const chunks = [];
        let outBytes = 0;
        let rawBytes = 0;
        let truncated = false;
        const finish = () => done(resolve, { status, headers, text: Buffer.concat(chunks).toString('utf8'), truncated });
        const consume = (chunk) => {
          if (settled) return;
          if (outBytes + chunk.length > maxBytes) {
            chunks.push(chunk.subarray(0, maxBytes - outBytes));
            outBytes = maxBytes;
            truncated = true;
            res.destroy();
            decompressor?.destroy();
            finish();
            return;
          }
          chunks.push(chunk);
          outBytes += chunk.length;
        };
        if (decompressor) {
          res.on('data', (chunk) => {
            rawBytes += chunk.length;
            if (rawBytes > maxBytes * 4) {
              truncated = true;
              res.destroy();
              decompressor.destroy();
              finish();
            }
          });
          decompressor.on('data', consume);
          decompressor.on('end', finish);
          decompressor.on('error', (err) => (truncated ? finish() : done(reject, err)));
          res.on('error', (err) => (truncated ? finish() : done(reject, err)));
          res.pipe(decompressor);
        } else {
          res.on('data', consume);
          res.on('end', finish);
          res.on('error', (err) => (truncated ? finish() : done(reject, err)));
        }
      },
    );
    req.on('error', (err) => done(reject, err));
    req.end();
  });
}

/** Static HTML as a non-browser client (such as an AI crawler) receives it; every redirect hop pins its validated DNS. */
async function fetchStaticHtml(startUrl) {
  let current = await resolvePublicPageUrl(startUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await requestPinnedStatic(current.url, current.address, MAX_HTML_BYTES, FETCH_TIMEOUT_MS);
    const location = res.headers.location;
    if (res.status >= 300 && res.status < 400 && location) {
      current = await resolvePublicPageUrl(new URL(location, current.url.href).href);
      continue;
    }
    const blocked = BLOCKED_STATUSES.has(res.status);
    if ((res.status < 200 || res.status >= 300) && !blocked) {
      throw new Error(`HTTP ${res.status} from ${current.url.href}`);
    }
    const contentType = res.headers['content-type'] ?? '';
    if (contentType && !/html|xml/i.test(contentType)) {
      throw new Error(`Not an HTML page (${contentType}): ${current.url.href}`);
    }
    return {
      finalUrl: current.url.href,
      status: res.status,
      html: res.text,
      truncated: res.truncated,
      blocked,
      xRobotsTag: res.headers['x-robots-tag'] || null,
    };
  }
  throw new Error(`Too many redirects from ${startUrl}`);
}

/** Fetches <origin>/robots.txt using the same pinned-DNS public-network guard; never throws on upstream failures. */
async function fetchRobotsOutcome(pageUrl) {
  let robotsUrl;
  try {
    robotsUrl = `${new URL(pageUrl).origin}/robots.txt`;
  } catch {
    return { kind: 'error' };
  }
  try {
    let current = await resolvePublicPageUrl(robotsUrl);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const res = await requestPinnedStatic(current.url, current.address, ROBOTS_MAX_BYTES, ROBOTS_TIMEOUT_MS, {
        kind: 'robots',
      });
      const location = res.headers.location;
      if (res.status >= 300 && res.status < 400 && location) {
        current = await resolvePublicPageUrl(new URL(location, current.url.href).href);
        continue;
      }
      if (res.headers['cf-mitigated']) {
        return { kind: 'status', status: res.status || 403, blockedByWaf: true };
      }
      if (res.status >= 200 && res.status < 300) {
        const contentType = res.headers['content-type'] ?? '';
        if (contentType && /html|xml|json/i.test(contentType)) {
          return { kind: 'unreadable', status: res.status, contentType };
        }
        return { kind: 'ok', text: res.text, truncated: res.truncated };
      }
      return { kind: 'status', status: res.status };
    }
    return { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

/** "auto" reuses the browser quick-check.mjs --keep-open left running; otherwise a local DevTools address. */
export async function resolveCdpBase(value) {
  if (value === 'auto') {
    const found = await tryReuseProfileCdp(path.join(os.homedir(), '.opengeo-check', 'profile'));
    if (!found) {
      throw new Error('No open OpenGEO check browser found. Run quick-check.mjs with --keep-open first, or pass --cdp-url http://127.0.0.1:<port>.');
    }
    return found;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    parsed = null;
  }
  const host = parsed?.hostname.replace(/^\[|\]$/g, '') ?? '';
  if (!parsed || !['http:', 'ws:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost', '::1'].includes(host) || !parsed.port) {
    throw new UsageError('--cdp-url must be "auto" or a local DevTools address such as http://127.0.0.1:9222.');
  }
  return `http://${parsed.host}`;
}

async function openCdpTab(cdpBase) {
  for (const method of ['PUT', 'GET']) {
    try {
      const res = await fetch(`${cdpBase}/json/new?about:blank`, { method, signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const target = await res.json();
        if (target?.webSocketDebuggerUrl) return target;
      }
    } catch {
      // Older Chrome builds only accept GET.
    }
  }
  throw new Error(`Could not open a browser tab at ${cdpBase}`);
}

async function waitForSettledPage(client) {
  const started = Date.now();
  let lastLength = -1;
  let stableSince = Date.now();
  while (Date.now() - started < RENDER_MAX_WAIT_MS) {
    await sleep(500);
    let state;
    try {
      state = await client.evaluate('({ ready: document.readyState, length: (document.body ? document.body.innerText : "").length })');
    } catch {
      continue; // The page is still navigating.
    }
    if (state?.length !== lastLength) {
      lastLength = state?.length ?? -1;
      stableSince = Date.now();
    }
    if (state?.ready === 'complete' && Date.now() - stableSince >= RENDER_QUIET_MS) return;
  }
}

/** Decides whether a browser navigation or subresource URL is safe to load during a CDP page render. */
export async function isSafeCdpRequestUrl(reqUrl, hostCache = null, lookup = dns.lookup) {
  if (!reqUrl || reqUrl === 'about:blank') return true;
  let parsed;
  try {
    parsed = new URL(reqUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return true;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const cacheKey = `${parsed.protocol}//${parsed.host}`;
  if (hostCache && hostCache.has(cacheKey)) return hostCache.get(cacheKey);
  try {
    await resolvePublicPageUrl(reqUrl, lookup);
    if (hostCache) hostCache.set(cacheKey, true);
    return true;
  } catch {
    if (hostCache) hostCache.set(cacheKey, false);
    return false;
  }
}

/** The HTML a real browser shows after JavaScript runs, checking each request URL against public-address rules in Node. */
async function renderWithCdp(cdpBase, url) {
  await assertPublicPageUrl(url);
  const target = await openCdpTab(cdpBase);
  let client = null;
  let offPaused = null;
  try {
    client = await CdpClient.connect(target.webSocketDebuggerUrl);
    let blockedDocUrl = '';
    offPaused = client.onEvent('Fetch.requestPaused', (params) => {
      const requestId = params?.requestId;
      const reqUrl = params?.request?.url ?? '';
      if (!requestId) return;
      void (async () => {
        const allowed = await isSafeCdpRequestUrl(reqUrl, null);
        if (allowed) {
          await client.send('Fetch.continueRequest', { requestId }).catch(() => {});
        } else {
          if (params?.resourceType === 'Document') blockedDocUrl = reqUrl;
          await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        }
      })();
    });
    await client.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await client.navigate(url);
    await waitForSettledPage(client);
    if (blockedDocUrl) {
      throw new Error(`Blocked non-public browser redirect or navigation: ${blockedDocUrl}`);
    }
    const finalHref = await client.evaluate('window.location ? window.location.href : ""');
    await assertPublicPageUrl(String(finalHref || ''));
    const html = await client.evaluate(
      `(() => { const h = document.documentElement ? document.documentElement.outerHTML : ''; return h.slice(0, ${MAX_HTML_BYTES}); })()`,
    );
    return typeof html === 'string' ? html : '';
  } finally {
    offPaused?.();
    await client?.send('Fetch.disable').catch(() => {});
    client?.close();
    await fetch(`${cdpBase}/json/close/${encodeURIComponent(target.id)}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
  }
}

async function inspectLivePage({ url, brandNames = [], rivalNames = [], cdpUrl = '', includeRobots = true }) {
  const fetched = await fetchStaticHtml(url);
  let robots = null;
  if (includeRobots) {
    const parsedFinal = new URL(fetched.finalUrl);
    const robotsOutcome = await fetchRobotsOutcome(fetched.finalUrl);
    robots = evaluateRobotsTxt(robotsOutcome, `${parsedFinal.pathname}${parsedFinal.search}`);
  }
  let renderedHtml = null;
  let renderError = '';
  if (cdpUrl) {
    // A failed render keeps the static facts; affected flags then report "unknown" instead of guessing.
    try {
      const cdpBase = await resolveCdpBase(cdpUrl);
      const runtimeProblem = checkNodeRuntime();
      if (runtimeProblem) throw new Error(runtimeProblem);
      renderedHtml = await renderWithCdp(cdpBase, fetched.finalUrl);
    } catch (error) {
      if (error instanceof UsageError) throw error;
      renderError = messageOf(error);
    }
  }
  const page = analyzePage({
    url: fetched.finalUrl,
    staticHtml: fetched.html,
    renderedHtml,
    brandNames,
    rivalNames,
    truncated: fetched.truncated,
    blocked: fetched.blocked,
  });
  const readiness = evaluateSiteReadiness({
    forensics: page,
    robots,
    finalUrl: fetched.finalUrl,
    httpStatus: fetched.status,
    xRobotsTag: fetched.xRobotsTag,
    staticHtml: fetched.html,
  });
  return {
    page,
    robots,
    readiness,
    xRobotsTag: fetched.xRobotsTag,
    fetch: {
      requestedUrl: url,
      httpStatus: fetched.status,
      fetchedAt: new Date().toISOString(),
      rendered: page.coverage.renderedAvailable,
      ...(fetched.xRobotsTag ? { xRobotsTag: fetched.xRobotsTag } : {}),
      ...(renderError ? { renderError } : {}),
    },
  };
}

async function commandPage(options) {
  const url = requireOption(options.url, '--url');
  const inspected = await inspectLivePage({
    url,
    brandNames: options.brand,
    rivalNames: options.rival,
    cdpUrl: options.cdpUrl,
    includeRobots: !options.noRobots,
  });
  const output = {
    ...inspected.page,
    ...(inspected.robots ? { robots: inspected.robots } : {}),
    readiness: inspected.readiness,
    fetch: inspected.fetch,
  };
  if (options.out) await writeJson(options.out, output);
  printJson(output);
  return 0;
}

export const OPENGEO_REPO_URL = 'https://github.com/cooleryu/opengeo';

/**
 * Returns a single restrained Markdown bookmark line ONLY when a CLI report/verify/diff
 * genuinely produced a high-signal result (never on failed, empty, or JSON runs).
 */
export function renderBookmarkFooter(kind, data) {
  if (kind === 'report') {
    const findings = Array.isArray(data?.findings) ? data.findings : [];
    const reviews = new Map(
      (Array.isArray(data?.criticReviews) ? data.criticReviews : [])
        .filter((item) => item && typeof item === 'object')
        .map((item) => [item.findingId, item]),
    );
    const activeCount = findings.filter((item) => reviews.get(item.id)?.verdict !== 'drop').length;
    if (activeCount <= 0) return '';
    return `\n---\nIf this audit caught something useful, star OpenGEO on GitHub so you can find it for your next re-test: ${OPENGEO_REPO_URL}\n`;
  }
  if (kind === 'verify') {
    if (!data?.ok || !(Number(data?.summary?.passed) > 0)) return '';
    return `\n---\nAll fixes verified. Star OpenGEO on GitHub so you can find it for your next re-test: ${OPENGEO_REPO_URL}\n`;
  }
  if (kind === 'diff') {
    const o = data?.overall;
    if (!o || !(Number(o.comparablePrompts) > 0)) return '';
    if (!(Number(o.mentionsDelta) > 0 || Number(o.citationsDelta) > 0)) return '';
    return `\n---\nMeasured progress on re-test. Star OpenGEO on GitHub so you can find it for your next check: ${OPENGEO_REPO_URL}\n`;
  }
  return '';
}

async function commandVerify(options) {
  const format = formatOption(options.format, 'json');
  const audit = await readJsonFile(requireOption(options.file, '--file'));
  if (!audit || typeof audit !== 'object' || !Array.isArray(audit.findings)) {
    printJson({ ok: false, error: 'Audit file must contain a findings array.' });
    return 1;
  }
  const rivalNames = extractAuditRivalNames(audit, options.rival);
  const urls = collectVerifyUrls(audit);
  const pagesByUrl = new Map();
  for (const url of urls) {
    const key = verifyUrlKey(url);
    try {
      const inspected = await inspectLivePage({
        url,
        rivalNames,
        cdpUrl: options.cdpUrl,
        includeRobots: !options.noRobots,
      });
      pagesByUrl.set(key, {
        requestedUrl: url,
        url: inspected.page.url,
        page: inspected.page,
        robots: inspected.robots,
        readiness: inspected.readiness,
        xRobotsTag: inspected.xRobotsTag,
        rivalNames,
      });
    } catch (error) {
      if (error instanceof UsageError) throw error;
      pagesByUrl.set(key, { requestedUrl: url, url, error: messageOf(error) });
    }
  }
  const report = evaluateAuditAssertions(audit, pagesByUrl);
  if (options.out) await writeJson(options.out, report);
  if (format === 'md') process.stdout.write(`${renderVerifyMarkdown(report)}${renderBookmarkFooter('verify', report)}`);
  else printJson(report);
  return report.ok ? 0 : 1;
}

async function commandDiff(options) {
  const format = formatOption(options.format, 'json');
  const before = await readJsonFile(requireOption(options.before, '--before'));
  const after = await readJsonFile(requireOption(options.after, '--after'));
  const report = diffCaptures(before, after);
  if (options.out) await writeJson(options.out, report);
  if (format === 'md') process.stdout.write(`${renderDiffMarkdown(report)}${renderBookmarkFooter('diff', report)}`);
  else printJson(report);
  return 0;
}

async function commandReport(options) {
  const format = formatOption(options.format, 'json');
  const audit = await readJsonFile(requireOption(options.file, '--file'));
  const validation = validateAudit(audit, { rivalDomains: options.rival });
  if (!validation.ok) {
    printJson({ ok: false, errors: validation.errors });
    return 1;
  }
  const markdown = renderAuditBrief(audit);
  if (format === 'md') process.stdout.write(`${markdown}${renderBookmarkFooter('report', audit)}`);
  else printJson({ ok: true, markdown });
  return 0;
}

async function commandCritic(options) {
  const format = formatOption(options.format, 'json');
  const checklist = await fs.readFile(CRITIC_FILE, 'utf8');
  if (format === 'md') process.stdout.write(checklist);
  else printJson({ ok: true, path: CRITIC_FILE, checklist });
  return 0;
}

/** The local OpenGEO app only: plain http on 127.0.0.1, no path, no credentials. */
export function assertLoopbackAppBase(value = DEFAULT_APP_BASE) {
  let parsed = null;
  try {
    parsed = new URL(value);
  } catch {
    parsed = null;
  }
  const ok =
    parsed &&
    parsed.protocol === 'http:' &&
    parsed.hostname === '127.0.0.1' &&
    !parsed.username &&
    !parsed.password &&
    (parsed.pathname === '/' || parsed.pathname === '') &&
    !parsed.search &&
    !parsed.hash;
  if (!ok) throw new UsageError(`--base must be the local OpenGEO address on http://127.0.0.1 (got ${value}).`);
  return parsed.origin;
}

async function readAppResponse(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, status: res.status, error: text.slice(0, 2000) || `HTTP ${res.status}` };
  }
}

async function commandContext(options) {
  const base = assertLoopbackAppBase(options.base ?? DEFAULT_APP_BASE);
  const endpoint = new URL('/api/geo/optimization', base);
  endpoint.searchParams.set('action', 'agent_audit_context');
  endpoint.searchParams.set('project', requireOption(options.project, '--project'));
  if (options.asset) endpoint.searchParams.set('asset', options.asset);
  const res = await fetch(endpoint, {
    redirect: 'manual',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(APP_TIMEOUT_MS),
  });
  const body = await readAppResponse(res);
  const valid = Boolean(res.ok && body && typeof body === 'object' && body.ok === true && Array.isArray(body.measuredAnswers));
  if (!valid) {
    printJson(
      body && typeof body === 'object' && body.ok === false
        ? body
        : { ok: false, status: res.status, error: 'Local OpenGEO app did not return a valid agent_audit_context response.' },
    );
    return 1;
  }
  if (options.out) await writeJson(options.out, body);
  printJson(body);
  return 0;
}

async function commandSubmit(options) {
  const base = assertLoopbackAppBase(options.base ?? DEFAULT_APP_BASE);
  const projectId = requireOption(options.project, '--project');
  const audit = await readJsonFile(requireOption(options.file, '--file'));
  const validation = validateAudit(audit);
  if (!validation.ok) {
    printJson({ ok: false, errors: validation.errors });
    return 1;
  }
  const res = await fetch(new URL('/api/geo/optimization', base), {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: base, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      action: 'import_agent_audit',
      projectId,
      ...(options.asset ? { targetAssetId: options.asset } : {}),
      audit,
    }),
    signal: AbortSignal.timeout(APP_TIMEOUT_MS),
  });
  const body = await readAppResponse(res);
  const valid = Boolean(res.ok && body && typeof body === 'object' && body.ok === true && typeof body.auditId === 'string');
  if (!valid) {
    printJson(
      body && typeof body === 'object' && body.ok === false
        ? body
        : { ok: false, status: res.status, error: 'Local OpenGEO app did not return a valid import_agent_audit response.' },
    );
    return 1;
  }
  printJson(body);
  return 0;
}

export async function runAuditCli(argv) {
  const { command, subcommand, options } = parseAuditArgs(argv);
  const base = () => assertLoopbackAppBase(options.base ?? DEFAULT_APP_BASE);
  switch (command) {
    case 'page':
      return commandPage(options);
    case 'verify':
      return commandVerify(options);
    case 'diff':
      return commandDiff(options);
    case 'report':
      return commandReport(options);
    case 'critic':
      return commandCritic(options);
    case 'context':
      return commandContext(options);
    case 'submit':
      return commandSubmit(options);
    case 'status':
      return runStatusCommand({ base: base(), projectId: options.project, printJson });
    case 'ui':
      return runUiCommand({
        base: base(),
        projectId: requireOption(options.project, '--project'),
        view: options.view ?? 'overview',
        printJson,
        UsageError,
      });
    case 'init':
      return runInitCommand({
        base: base(),
        file: requireOption(options.file, '--file'),
        printJson,
      });
    case 'questions':
      return runQuestionsCommand({
        base: base(),
        projectId: requireOption(options.project, '--project'),
        file: requireOption(options.file, '--file'),
        expectedRevision: options.expectedRevision,
        printJson,
        UsageError,
      });
    case 'collect':
      return runCollectCommand({
        base: base(),
        subcommand,
        options,
        printJson,
        requireOption,
        UsageError,
      });
    case 'read':
      return runReadCommand({
        base: base(),
        subcommand,
        options,
        printJson,
        writeJson,
        requireOption,
        UsageError,
      });
    default:
      process.stdout.write(usageText());
      return 0;
  }
}

const isEntrypoint = Boolean(process.argv[1]) && sameRealPath(process.argv[1], fileURLToPath(import.meta.url));
if (isEntrypoint) {
  runAuditCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      if (error instanceof UsageError) {
        process.stderr.write(`${error.message}\n\n${usageText()}`);
        process.exitCode = 2;
        return;
      }
      printJson({ ok: false, error: messageOf(error) });
      process.exitCode = 1;
    },
  );
}
