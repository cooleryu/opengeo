#!/usr/bin/env node
/**
 * OpenGEO audit CLI. Zero dependencies, Node.js 22+.
 *
 *   page     Fetch one public page (static HTML, plus the rendered copy through a local browser when
 *            --cdp-url is given) and print its page-check facts as JSON.
 *   report   Validate an audit.json and render the dual-track brief.
 *   critic   Print the zero-context critic checklist (references/critic.md).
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
import {
  GITHUB_API_MAX_BYTES,
  GITHUB_HTML_MAX_BYTES,
  GITHUB_README_MAX_BYTES,
  GITHUB_RELEASE_PROBE_TIMEOUT_MS,
  classifyGitHubUrl,
  evaluateGitHubRepo,
  parseGitHubHtmlFallback,
  parseGitHubReleaseRedirect,
  renderRepoAuditMarkdown,
} from './github-repo.mjs';
import { analyzePage, isBotChallenge } from './page-forensics.mjs';
import { CdpClient, checkNodeRuntime, sameRealPath, tryReuseProfileCdp } from './quick-check.mjs';
import {
  ROBOTS_MAX_BYTES,
  collectVerifyUrls,
  diffCaptures,
  evaluateAuditAssertions,
  evaluateRobotsTxt,
  evaluateSiteReadiness,
  extractAuditRivalNames,
  mergeRobotsHops,
  renderDiffMarkdown,
  renderReadinessMarkdown,
  renderVerifyMarkdown,
  verifyUrlKey,
} from './site-check.mjs';
import { detectVendorSignals } from './vendor-signals.mjs';

export const AUDIT_CLI_VERSION = '0.6.0';
export const DEFAULT_APP_BASE = 'http://127.0.0.1:4327';
const USER_AGENT = `OpenGEO-Audit/${AUDIT_CLI_VERSION} (+https://github.com/cooleryu/opengeo)`;
const CRITIC_FILE = fileURLToPath(new URL('../references/critic.md', import.meta.url));
const MAX_HTML_BYTES = 3_000_000;
const MAX_REDIRECTS = 4;
const FETCH_TIMEOUT_MS = 15_000;
const GITHUB_TIMEOUT_MS = 8_000;
const ROBOTS_TIMEOUT_MS = 5_000;
const RENDER_MAX_WAIT_MS = 20_000;
const RENDER_QUIET_MS = 1_500;
/** Error statuses whose body is read, because it may be a bot challenge page. */
const CHALLENGE_BODY_STATUSES = new Set([403, 429, 503]);
const CHALLENGE_HEADERS = ['cf-mitigated', 'x-amzn-waf-action'];
const LOCAL_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

const COMMANDS = {
  page: { values: ['url', 'mode', 'format', 'cdp-url', 'out'], repeat: ['brand', 'rival'], flags: ['no-robots'] },
  repo: { values: ['url', 'format', 'out'], repeat: [], flags: [] },
  verify: { values: ['file', 'cdp-url', 'format', 'out'], repeat: ['rival'], flags: ['no-robots'] },
  diff: { values: ['before', 'after', 'format', 'out'], repeat: [], flags: [] },
  report: { values: ['file', 'format'], repeat: ['rival'], flags: [] },
  critic: { values: ['format'], repeat: [], flags: [] },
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
    '  page --url <https://...> [--mode auto|repo|page] [--brand <name> ...] [--rival <name> ...] [--cdp-url auto|http://127.0.0.1:<port>] [--no-robots] [--format json|md] [--out <file>]',
    '      Instant AI crawler check (robots.txt), 14-check readiness split by ChatGPT and Google AI, and raw-HTML page forensics (--cdp-url adds rendered HTML). Automatically switches to GitHub repo mode for github.com/<owner>/<repo> URLs.',
    '  repo --url <https://github.com/owner/repo> [--format json|md] [--out <file>]',
    '      Developer-native AI visibility audit for a public GitHub repository (About description, Topics, custom domain, License, Releases, README H1, first-paragraph value prop, and quickstart).',
    '  verify --file <audit.json> [--rival <name> ...] [--cdp-url auto|http://127.0.0.1:<port>] [--no-robots] [--format json|md] [--out <file>]',
    '      Re-check live pages against every non-dropped assertion in audit.json after you deploy fixes.',
    '  diff --before <capture-1.json> --after <capture-2.json> [--format json|md] [--out <file>]',
    '      Compare two quick-check capture files on comparable prompts (Brand Mentioned, #1 Pick, and Site Cited rates).',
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
    '--version, -v prints the version. --help, -h prints this help.',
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
  if (command === '--version' || command === '-v') return { command: 'version', subcommand: null, options: {} };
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
    if (token === '--version' || token === '-v') return { command: 'version', subcommand: null, options: {} };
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

/** Sends one pinned-DNS request with capped raw & decompressed reading; never performs a second DNS lookup. */
function requestPinnedStatic(url, address, maxBytes, timeoutMs, { kind = 'html', method = 'GET', extraHeaders = {} } = {}) {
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
    const defaultAccept =
      kind === 'robots'
        ? 'text/plain,*/*;q=0.5'
        : kind === 'json'
          ? 'application/vnd.github+json, application/json;q=0.9'
          : kind === 'raw'
            ? 'application/vnd.github.raw+json, text/plain;q=0.9, */*;q=0.5'
            : 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5';
    const req = transport.request(
      url,
      {
        method,
        agent: false,
        lookup: pinnedLookup,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'User-Agent': USER_AGENT,
          Accept: defaultAccept,
          'Accept-Encoding': 'gzip, deflate, br',
          ...extraHeaders,
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers = Object.fromEntries(
          Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : (v ?? '')]),
        );
        if (kind === 'redirect') {
          if (method === 'HEAD' || (status >= 300 && status < 400)) {
            res.resume();
          } else {
            res.destroy();
          }
          done(resolve, { status, headers, text: '', truncated: false });
          return;
        }
        if (status >= 300 && status < 400 && headers.location) {
          res.resume();
          done(resolve, { status, headers, text: '', truncated: false });
          return;
        }
        if ((status < 200 || status >= 300) && !CHALLENGE_BODY_STATUSES.has(status)) {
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

export class HttpStatusError extends Error {
  constructor(status, finalUrl, redirectChain = [finalUrl]) {
    super(`HTTP ${status} from ${finalUrl}`);
    this.status = status;
    this.finalUrl = finalUrl;
    this.redirectChain = redirectChain;
  }
}

const isSuccess = (status) => status >= 200 && status < 300;

/**
 * Static HTML as a non-browser client (such as an AI crawler) receives it; every redirect hop pins its validated DNS.
 * An error status throws HttpStatusError unless the response is a recognizable bot challenge.
 */
async function fetchStaticHtml(startUrl, { request = requestPinnedStatic, lookup } = {}) {
  let current = await resolvePublicPageUrl(startUrl, lookup);
  const redirectChain = [current.url.href];
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await request(current.url, current.address, MAX_HTML_BYTES, FETCH_TIMEOUT_MS);
    const location = res.headers.location;
    if (res.status >= 300 && res.status < 400 && location) {
      current = await resolvePublicPageUrl(new URL(location, current.url.href).href, lookup);
      redirectChain.push(current.url.href);
      continue;
    }
    const blocked = isBotChallenge({ status: res.status, headers: res.headers, html: res.text });
    if (!isSuccess(res.status) && !blocked) {
      throw new HttpStatusError(res.status, current.url.href, redirectChain);
    }
    const contentType = res.headers['content-type'] ?? '';
    if (!blocked && contentType && !/html|xml/i.test(contentType)) {
      throw new Error(`Not an HTML page (${contentType}): ${current.url.href}`);
    }
    return {
      finalUrl: current.url.href,
      redirectChain,
      status: res.status,
      html: res.text,
      truncated: res.truncated,
      blocked,
      xRobotsTag: res.headers['x-robots-tag'] || null,
      linkHeader: res.headers.link || null,
      challengeHeader: CHALLENGE_HEADERS.map((name) => res.headers[name] && `${name}: ${res.headers[name]}`).find(Boolean) || null,
    };
  }
  throw new Error(`Too many redirects from ${startUrl}`);
}

/** Fetches <origin>/robots.txt using the same pinned-DNS public-network guard; never throws on upstream failures. */
async function fetchRobotsOutcome(origin, { request = requestPinnedStatic, lookup } = {}) {
  try {
    let current = await resolvePublicPageUrl(`${origin}/robots.txt`, lookup);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const res = await request(current.url, current.address, ROBOTS_MAX_BYTES, ROBOTS_TIMEOUT_MS, {
        kind: 'robots',
      });
      const location = res.headers.location;
      if (res.status >= 300 && res.status < 400 && location) {
        current = await resolvePublicPageUrl(new URL(location, current.url.href).href, lookup);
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

/** Checks every URL a crawler has to request to reach the page, reading each site's robots.txt once. */
async function robotsForChain(redirectChain, deps) {
  const outcomes = new Map();
  for (const { origin } of redirectChain.map((url) => new URL(url))) {
    if (!outcomes.has(origin)) outcomes.set(origin, fetchRobotsOutcome(origin, deps));
  }
  const hops = redirectChain.map(async (url) => {
    const { origin, pathname, search } = new URL(url);
    return { url, robots: evaluateRobotsTxt(await outcomes.get(origin), `${pathname}${search}`) };
  });
  return mergeRobotsHops(await Promise.all(hops));
}

/** What an error response still tells: no page copy, but crawlers hit the same status and the same robots.txt. */
async function inspectHttpError(error, includeRobots, deps) {
  const robots = includeRobots ? await robotsForChain(error.redirectChain, deps) : null;
  return { robots, readiness: evaluateSiteReadiness({ robots, finalUrl: error.finalUrl, httpStatus: error.status }) };
}

const chainField = (redirectChain) => (redirectChain.length > 1 ? { redirectChain } : {});

async function inspectLivePage({ url, brandNames = [], rivalNames = [], cdpUrl = '', includeRobots = true }, deps = {}) {
  const fetched = await fetchStaticHtml(url, deps);
  const robots = includeRobots ? await robotsForChain(fetched.redirectChain, deps) : null;
  let renderedHtml = null;
  let renderError = '';
  if (cdpUrl) {
    // A failed render keeps the static facts; affected flags then report "unknown" instead of guessing.
    try {
      if (deps.renderHtml) {
        renderedHtml = await deps.renderHtml(fetched.finalUrl, cdpUrl);
      } else {
        const cdpBase = await resolveCdpBase(cdpUrl);
        const runtimeProblem = checkNodeRuntime();
        if (runtimeProblem) throw new Error(runtimeProblem);
        renderedHtml = await renderWithCdp(cdpBase, fetched.finalUrl);
      }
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
    linkHeader: fetched.linkHeader,
    staticHtml: fetched.html,
    challenged: fetched.blocked,
  });
  const vendorHtml = page.coverage.renderedAvailable
    ? renderedHtml
    : page.coverage.blocked
      ? null
      : fetched.html;
  return {
    page,
    robots,
    readiness,
    // null = a bot wall hid the page, so nothing is known about who runs it.
    vendorSignals: vendorHtml === null
      ? null
      : detectVendorSignals(vendorHtml, new URL(fetched.finalUrl).hostname),
    xRobotsTag: fetched.xRobotsTag,
    fetch: {
      requestedUrl: url,
      ...chainField(fetched.redirectChain),
      httpStatus: fetched.status,
      fetchedAt: new Date().toISOString(),
      rendered: page.coverage.renderedAvailable,
      ...(fetched.challengeHeader ? { challengeHeader: fetched.challengeHeader } : {}),
      ...(fetched.xRobotsTag ? { xRobotsTag: fetched.xRobotsTag } : {}),
      ...(renderError ? { renderError } : {}),
    },
  };
}

/** Builds extra request headers for GitHub fetches, attaching GITHUB_TOKEN strictly to https://api.github.com (port 443). */
export function buildGitHubRequestHeaders(url, { accept = '', githubToken = '' } = {}) {
  const parsed = url instanceof URL ? url : new URL(String(url));
  const isSecureGitHubApi =
    parsed.protocol === 'https:' &&
    parsed.hostname.toLowerCase() === 'api.github.com' &&
    (!parsed.port || parsed.port === '443');
  const extraHeaders = {};
  if (accept) extraHeaders.Accept = accept;
  if (isSecureGitHubApi) {
    extraHeaders['X-GitHub-Api-Version'] = '2022-11-28';
    const trimmedToken = String(githubToken ?? '').trim();
    if (trimmedToken) extraHeaders.Authorization = `Bearer ${trimmedToken}`;
  }
  return extraHeaders;
}

function raceDeadline(startOrPromise, deadlineMs, label) {
  const initialRemainingMs = Math.floor(deadlineMs - Date.now());
  if (initialRemainingMs <= 0) {
    if (typeof startOrPromise !== 'function') {
      Promise.resolve(startOrPromise).catch(() => {});
    }
    return Promise.reject(new Error(`Timed out fetching ${label}`));
  }
  let promise;
  try {
    promise = Promise.resolve(
      typeof startOrPromise === 'function' ? startOrPromise(initialRemainingMs) : startOrPromise,
    );
  } catch (syncError) {
    return Promise.reject(syncError);
  }
  promise.catch(() => {});
  const remainingMs = Math.floor(deadlineMs - Date.now());
  if (remainingMs <= 0) {
    return Promise.reject(new Error(`Timed out fetching ${label}`));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out after ${remainingMs}ms (${label})`));
    }, remainingMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(error);
      },
    );
  });
}

function isTrustedGitHubResourceUrl(parsedUrl) {
  const host = parsedUrl.hostname.toLowerCase();
  return (
    parsedUrl.protocol === 'https:' &&
    (!parsedUrl.port || parsedUrl.port === '443') &&
    !parsedUrl.username &&
    !parsedUrl.password &&
    (host === 'github.com' ||
      host.endsWith('.github.com') ||
      host === 'githubusercontent.com' ||
      host.endsWith('.githubusercontent.com'))
  );
}

function resolveEffectiveParsedRepo(parsed, candidateUrl) {
  if (!candidateUrl || !/^https:\/\//i.test(String(candidateUrl).trim())) return parsed;
  const cls = classifyGitHubUrl(candidateUrl);
  if (cls.kind !== 'repo') return parsed;
  return {
    owner: cls.parsed.owner,
    repo: cls.parsed.repo,
    slug: cls.parsed.slug,
    canonicalUrl: cls.parsed.canonicalUrl,
    ref: parsed.ref,
    monorepoSubpath: parsed.monorepoSubpath,
  };
}

function parseApiLatestReleaseOutcome(releaseRes) {
  if (releaseRes.status === 404) {
    return { known: true, hasRelease: false, latestReleaseTag: null };
  }
  if (releaseRes.status >= 200 && releaseRes.status < 300 && releaseRes.text) {
    try {
      const relJson = JSON.parse(releaseRes.text);
      if (relJson && typeof relJson === 'object' && !Array.isArray(relJson)) {
        if (relJson.draft === true || relJson.prerelease === true) {
          return { known: false, hasRelease: null, latestReleaseTag: null };
        }
        const rawTag = typeof relJson.tag_name === 'string' ? relJson.tag_name.trim() : '';
        const cleanTag =
          rawTag && !/[\u0000-\u001f\u007f\\]/.test(rawTag) && !rawTag.split('/').some((s) => !s || s === '.' || s === '..')
            ? rawTag.slice(0, 128)
            : null;
        return { known: true, hasRelease: true, latestReleaseTag: cleanTag };
      }
    } catch {
      // Malformed JSON on 200: only treat as known on non-fallback API path if needed; let HTML fallback probe verify.
      return { known: false, hasRelease: null, latestReleaseTag: null };
    }
  }
  return { known: false, hasRelease: null, latestReleaseTag: null };
}

/** Fetches a public GitHub API, raw README, or fallback HTML page with pinned DNS; never leaks GITHUB_TOKEN off https://api.github.com. */
export async function fetchPinnedGitHubResource(
  startUrl,
  {
    kind = 'json',
    method = 'GET',
    maxBytes = GITHUB_API_MAX_BYTES,
    timeoutMs = GITHUB_TIMEOUT_MS,
    accept = '',
    githubToken = '',
    redirect = 'follow',
    followRedirects = redirect !== 'manual',
    request = requestPinnedStatic,
    lookup = dns.lookup,
  } = {},
) {
  const deadlineMs = Date.now() + timeoutMs;
  let current = await raceDeadline(() => resolvePublicPageUrl(startUrl, lookup), deadlineMs, startUrl);
  if (!followRedirects) {
    const host = current.url.hostname.toLowerCase();
    if (
      current.url.protocol !== 'https:' ||
      (host !== 'github.com' && host !== 'www.github.com') ||
      (current.url.port && current.url.port !== '443')
    ) {
      throw new Error(`Refusing non-GitHub release redirect probe: ${startUrl}`);
    }
  } else if (!isTrustedGitHubResourceUrl(current.url)) {
    throw new Error(`Refusing untrusted GitHub resource target: ${startUrl}`);
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const extraHeaders = buildGitHubRequestHeaders(current.url, { accept, githubToken });
    const res = await raceDeadline(
      (remMs) =>
        request(current.url, current.address, maxBytes, remMs, {
          kind,
          method,
          extraHeaders,
        }),
      deadlineMs,
      current.url.href,
    );
    const location = res.headers.location;
    if (followRedirects && res.status >= 300 && res.status < 400 && location) {
      const nextUrl = new URL(location, current.url.href);
      if (!isTrustedGitHubResourceUrl(nextUrl)) {
        throw new Error(`Refusing off-GitHub or insecure redirect from ${current.url.href} to ${nextUrl.href}`);
      }
      current = await raceDeadline(() => resolvePublicPageUrl(nextUrl.href, lookup), deadlineMs, nextUrl.href);
      continue;
    }
    return {
      finalUrl: current.url.href,
      status: res.status,
      headers: res.headers,
      text: res.text,
      truncated: res.truncated,
    };
  }
  throw new Error(`Too many redirects from ${startUrl}`);
}

function encodePathSegments(subpath) {
  return String(subpath ?? '')
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/');
}

/**
 * Fetches public GitHub metadata + README (falling back to HTML scraping on API 403/429 rate limits)
 * and evaluates developer-native AI visibility readiness. Supports injectable `fetchResource` for offline tests.
 */
export async function inspectGitHubRepo(url, deps = {}) {
  const classification = classifyGitHubUrl(url);
  if (classification.kind === 'not_github') {
    throw new UsageError(`Not a GitHub repository URL: ${url}. Pass https://github.com/<owner>/<repo>.`);
  }
  if (classification.kind === 'unsupported_github_path') {
    throw new UsageError(classification.message);
  }
  const { parsed } = classification;
  const fetchResource = deps.fetchResource ?? fetchPinnedGitHubResource;
  const githubToken = String(deps.githubToken ?? process.env.GITHUB_TOKEN ?? '').trim();
  const fetchedAt = (deps.now ? deps.now() : new Date()).toISOString();

  const ownerEnc = encodeURIComponent(parsed.owner);
  const repoEnc = encodeURIComponent(parsed.repo);
  const apiBase = `https://api.github.com/repos/${ownerEnc}/${repoEnc}`;

  const safeFetch = async (targetUrl, opts) => {
    try {
      return await fetchResource(targetUrl, { ...opts, githubToken });
    } catch (error) {
      return { status: 0, headers: {}, text: '', truncated: false, error: messageOf(error) };
    }
  };

  const repoReq = safeFetch(apiBase, {
    kind: 'json',
    maxBytes: GITHUB_API_MAX_BYTES,
    accept: 'application/vnd.github+json',
  });

  const subpathReadmeUrl = parsed.monorepoSubpath
    ? `${apiBase}/contents/${encodePathSegments(parsed.monorepoSubpath)}/README.md${parsed.ref ? `?ref=${encodeURIComponent(parsed.ref)}` : ''}`
    : null;
  const rootReadmeUrl = `${apiBase}/readme${parsed.ref ? `?ref=${encodeURIComponent(parsed.ref)}` : ''}`;

  const readmeReq = (async () => {
    let subpathStatus = null;
    if (subpathReadmeUrl) {
      const subRes = await safeFetch(subpathReadmeUrl, {
        kind: 'raw',
        maxBytes: GITHUB_README_MAX_BYTES,
        accept: 'application/vnd.github.raw+json',
      });
      subpathStatus = subRes.status;
      if (subRes.status >= 200 && subRes.status < 300 && subRes.text) {
        return { res: subRes, monorepoReadmeUsed: true, subpathStatus };
      }
    }
    const rootRes = await safeFetch(rootReadmeUrl, {
      kind: 'raw',
      maxBytes: GITHUB_README_MAX_BYTES,
      accept: 'application/vnd.github.raw+json',
    });
    return { res: rootRes, monorepoReadmeUsed: false, subpathStatus };
  })();

  const releaseReq = safeFetch(`${apiBase}/releases/latest`, {
    kind: 'json',
    maxBytes: GITHUB_API_MAX_BYTES,
    accept: 'application/vnd.github+json',
  });

  const [repoRes, readmeOutcome, releaseRes] = await Promise.all([repoReq, readmeReq, releaseReq]);

  if (repoRes.status === 404) {
    return {
      ok: false,
      mode: 'github_repo',
      status: 'not_found',
      repo: {
        owner: parsed.owner,
        repo: parsed.repo,
        slug: parsed.slug,
        canonicalUrl: parsed.canonicalUrl,
        monorepoSubpath: parsed.monorepoSubpath,
      },
      error: `GitHub repository not found or private: ${parsed.owner}/${parsed.repo}`,
      fetch: { requestedUrl: url, canonicalUrl: parsed.canonicalUrl, fetchedAt, source: 'github_api', httpStatus: 404 },
    };
  }

  // Rate-limited (403/429) or transient GitHub API failure -> fall back to public HTML page.
  if (repoRes.status === 403 || repoRes.status === 429 || repoRes.status === 0 || repoRes.status >= 500) {
    const htmlRes = await safeFetch(parsed.canonicalUrl, {
      kind: 'html',
      maxBytes: GITHUB_HTML_MAX_BYTES,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
    });
    if (htmlRes.status === 404) {
      return {
        ok: false,
        mode: 'github_repo',
        status: 'not_found',
        repo: {
          owner: parsed.owner,
          repo: parsed.repo,
          slug: parsed.slug,
          canonicalUrl: parsed.canonicalUrl,
          monorepoSubpath: parsed.monorepoSubpath,
        },
        error: `GitHub repository not found or private: ${parsed.owner}/${parsed.repo}`,
        fetch: {
          requestedUrl: url,
          canonicalUrl: parsed.canonicalUrl,
          fetchedAt,
          source: 'html_fallback',
          httpStatus: 404,
        },
      };
    }
    if (htmlRes.status < 200 || htmlRes.status >= 300 || !htmlRes.text) {
      return {
        ok: false,
        mode: 'github_repo',
        status: 'fetch_error',
        repo: {
          owner: parsed.owner,
          repo: parsed.repo,
          slug: parsed.slug,
          canonicalUrl: parsed.canonicalUrl,
          monorepoSubpath: parsed.monorepoSubpath,
        },
        error:
          repoRes.status === 403 || repoRes.status === 429
            ? `GitHub API rate limit (HTTP ${repoRes.status}) and HTML fallback failed (HTTP ${htmlRes.status || 'network error'}). Set GITHUB_TOKEN to raise the GitHub API limit.`
            : `Failed to fetch GitHub repository metadata (API HTTP ${repoRes.status || 'network error'}, HTML HTTP ${htmlRes.status || 'network error'}).`,
        fetch: {
          requestedUrl: url,
          canonicalUrl: parsed.canonicalUrl,
          fetchedAt,
          source: 'html_fallback',
          httpStatus: htmlRes.status || repoRes.status,
        },
      };
    }
    const effectiveParsed = resolveEffectiveParsedRepo(parsed, htmlRes.finalUrl);
    const fallback = parseGitHubHtmlFallback(htmlRes.text, effectiveParsed, { aliasRepo: parsed });
    const apiReadmeOk =
      readmeOutcome.res.status >= 200 && readmeOutcome.res.status < 300 && Boolean(readmeOutcome.res.text);
    const apiReleaseOutcome = parseApiLatestReleaseOutcome(releaseRes);

    let readmeText = fallback.readmeText;
    let monorepoReadmeUsed = false;
    let readmeTruncated = Boolean((htmlRes.truncated || fallback.embeddedDataTruncated) && !fallback.readmeComplete);
    let hasRelease = apiReleaseOutcome.known ? apiReleaseOutcome.hasRelease : fallback.hasRelease;
    let latestReleaseTag = apiReleaseOutcome.known ? apiReleaseOutcome.latestReleaseTag : fallback.latestReleaseTag;

    const effOwnerEnc = encodeURIComponent(effectiveParsed.owner);
    const effRepoEnc = encodeURIComponent(effectiveParsed.repo);
    const rawRef = encodeURIComponent(effectiveParsed.ref || fallback.htmlDefaultBranch || 'HEAD');
    const explicitNonDefaultRef =
      Boolean(effectiveParsed.ref) &&
      (!fallback.htmlDefaultBranch || effectiveParsed.ref !== fallback.htmlDefaultBranch);

    const readmeFollowupReq = (async () => {
      if (effectiveParsed.monorepoSubpath) {
        if (apiReadmeOk && readmeOutcome.monorepoReadmeUsed) {
          readmeText = readmeOutcome.res.text;
          monorepoReadmeUsed = true;
          readmeTruncated = Boolean(readmeOutcome.res.truncated);
          return;
        }
        if (readmeOutcome.subpathStatus !== 404) {
          const rawSubUrl = `https://raw.githubusercontent.com/${effOwnerEnc}/${effRepoEnc}/${rawRef}/${encodePathSegments(effectiveParsed.monorepoSubpath)}/README.md`;
          const rawSubRes = await safeFetch(rawSubUrl, {
            kind: 'raw',
            maxBytes: GITHUB_README_MAX_BYTES,
            accept: 'text/plain,*/*;q=0.5',
          });
          if (rawSubRes.status >= 200 && rawSubRes.status < 300 && rawSubRes.text) {
            readmeText = rawSubRes.text;
            monorepoReadmeUsed = true;
            readmeTruncated = Boolean(rawSubRes.truncated);
            return;
          }
        }
      }
      // Prefer a succeeded 200 OK companion API root README (lossless 128 KiB Markdown & exact `?ref=`) over default-branch HTML README.
      if (apiReadmeOk) {
        readmeText = readmeOutcome.res.text;
        monorepoReadmeUsed = Boolean(readmeOutcome.monorepoReadmeUsed);
        readmeTruncated = Boolean(readmeOutcome.res.truncated);
        return;
      }
      if (
        !readmeText ||
        ((htmlRes.truncated || fallback.embeddedDataTruncated) && !fallback.readmeComplete) ||
        explicitNonDefaultRef
      ) {
        const rawRootUrl = `https://raw.githubusercontent.com/${effOwnerEnc}/${effRepoEnc}/${rawRef}/README.md`;
        const rawRootRes = await safeFetch(rawRootUrl, {
          kind: 'raw',
          maxBytes: GITHUB_README_MAX_BYTES,
          accept: 'text/plain,*/*;q=0.5',
        });
        if (rawRootRes.status >= 200 && rawRootRes.status < 300 && rawRootRes.text) {
          readmeText = rawRootRes.text;
          readmeTruncated = Boolean(rawRootRes.truncated);
        }
      }
    })();

    const releaseProbeReq = (async () => {
      if (apiReleaseOutcome.known || hasRelease || latestReleaseTag) return;
      const releaseLatestUrl = `https://github.com/${effOwnerEnc}/${effRepoEnc}/releases/latest`;
      const relProbeRes = await safeFetch(releaseLatestUrl, {
        kind: 'redirect',
        redirect: 'manual',
        followRedirects: false,
        maxBytes: 0,
        timeoutMs: GITHUB_RELEASE_PROBE_TIMEOUT_MS,
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      });
      const parsedRel = parseGitHubReleaseRedirect(
        relProbeRes.status,
        relProbeRes.headers?.location,
        effectiveParsed,
        { baseUrl: releaseLatestUrl, aliasRepo: parsed },
      );
      if (parsedRel.hasRelease === true) {
        hasRelease = true;
        latestReleaseTag = parsedRel.latestReleaseTag;
      } else if (parsedRel.hasRelease === false) {
        hasRelease = false;
        latestReleaseTag = null;
      } else {
        hasRelease = fallback.releaseCount === 0 ? false : null;
        latestReleaseTag = null;
      }
    })();

    await Promise.all([readmeFollowupReq, releaseProbeReq]);

    const evaluated = evaluateGitHubRepo({
      parsed: effectiveParsed,
      metadata: fallback.metadata,
      readmeText,
      hasRelease,
      latestReleaseTag,
      source: 'html_fallback',
      monorepoReadmeUsed,
    });
    return {
      ...evaluated,
      fetch: {
        requestedUrl: url,
        canonicalUrl: effectiveParsed.canonicalUrl,
        fetchedAt,
        source: 'html_fallback',
        apiStatus: repoRes.status,
        httpStatus: htmlRes.status,
        readmeTruncated,
        ...(fallback.embeddedDataTruncated ? { embeddedDataTruncated: true } : {}),
      },
    };
  }

  if (repoRes.status < 200 || repoRes.status >= 300) {
    return {
      ok: false,
      mode: 'github_repo',
      status: 'fetch_error',
      repo: {
        owner: parsed.owner,
        repo: parsed.repo,
        slug: parsed.slug,
        canonicalUrl: parsed.canonicalUrl,
        monorepoSubpath: parsed.monorepoSubpath,
      },
      error: `GitHub API returned HTTP ${repoRes.status} for ${parsed.owner}/${parsed.repo}.`,
      fetch: {
        requestedUrl: url,
        canonicalUrl: parsed.canonicalUrl,
        fetchedAt,
        source: 'github_api',
        httpStatus: repoRes.status,
      },
    };
  }

  let repoJson;
  try {
    repoJson = JSON.parse(repoRes.text);
  } catch {
    return {
      ok: false,
      mode: 'github_repo',
      status: 'fetch_error',
      repo: {
        owner: parsed.owner,
        repo: parsed.repo,
        slug: parsed.slug,
        canonicalUrl: parsed.canonicalUrl,
        monorepoSubpath: parsed.monorepoSubpath,
      },
      error: `GitHub API returned malformed JSON for ${parsed.owner}/${parsed.repo}.`,
      fetch: {
        requestedUrl: url,
        canonicalUrl: parsed.canonicalUrl,
        fetchedAt,
        source: 'github_api',
        httpStatus: repoRes.status,
      },
    };
  }

  let effectiveApiParsed = parsed;
  if (typeof repoJson.full_name === 'string' && repoJson.full_name.includes('/')) {
    const parts = repoJson.full_name.trim().split('/');
    if (parts.length === 2 && parts[0] && parts[1]) {
      effectiveApiParsed = resolveEffectiveParsedRepo(
        parsed,
        `https://github.com/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`,
      );
    }
  }
  const apiOwnerEnc = encodeURIComponent(effectiveApiParsed.owner);
  const apiRepoEnc = encodeURIComponent(effectiveApiParsed.repo);

  const defaultBranch = typeof repoJson.default_branch === 'string' ? repoJson.default_branch : 'main';
  let readmeText = readmeOutcome.res.status >= 200 && readmeOutcome.res.status < 300 ? readmeOutcome.res.text : '';
  let monorepoReadmeUsed = readmeOutcome.monorepoReadmeUsed;
  let readmeTruncated = Boolean(readmeOutcome.res.truncated);

  // If README endpoint returned rate-limit/error while metadata succeeded, try raw.githubusercontent.com once.
  if (!readmeText && readmeOutcome.res.status !== 404) {
    const rawBranch = encodeURIComponent(effectiveApiParsed.ref || defaultBranch);
    if (effectiveApiParsed.monorepoSubpath) {
      const rawSubUrl = `https://raw.githubusercontent.com/${apiOwnerEnc}/${apiRepoEnc}/${rawBranch}/${encodePathSegments(effectiveApiParsed.monorepoSubpath)}/README.md`;
      const rawSub = await safeFetch(rawSubUrl, { kind: 'raw', maxBytes: GITHUB_README_MAX_BYTES });
      if (rawSub.status >= 200 && rawSub.status < 300 && rawSub.text) {
        readmeText = rawSub.text;
        monorepoReadmeUsed = true;
        readmeTruncated = Boolean(rawSub.truncated);
      }
    }
    if (!readmeText) {
      const rawRootUrl = `https://raw.githubusercontent.com/${apiOwnerEnc}/${apiRepoEnc}/${rawBranch}/README.md`;
      const rawRoot = await safeFetch(rawRootUrl, { kind: 'raw', maxBytes: GITHUB_README_MAX_BYTES });
      if (rawRoot.status >= 200 && rawRoot.status < 300 && rawRoot.text) {
        readmeText = rawRoot.text;
        readmeTruncated = Boolean(rawRoot.truncated);
      }
    }
  }

  const apiRelease = parseApiLatestReleaseOutcome(releaseRes);
  const hasRelease = apiRelease.known ? apiRelease.hasRelease : null;
  const latestReleaseTag = apiRelease.known ? apiRelease.latestReleaseTag : null;

  const evaluated = evaluateGitHubRepo({
    parsed: effectiveApiParsed,
    metadata: {
      fullName: `${effectiveApiParsed.owner}/${effectiveApiParsed.repo}`,
      name: effectiveApiParsed.repo,
      description: repoJson.description || '',
      homepage: repoJson.homepage || '',
      topics: Array.isArray(repoJson.topics) ? repoJson.topics : [],
      language: repoJson.language ?? null,
      licenseSpdx: repoJson.license?.spdx_id ?? null,
      stars: typeof repoJson.stargazers_count === 'number' ? repoJson.stargazers_count : null,
      forks: typeof repoJson.forks_count === 'number' ? repoJson.forks_count : null,
      archived: Boolean(repoJson.archived),
      isFork: Boolean(repoJson.fork),
      defaultBranch,
    },
    readmeText,
    hasRelease,
    latestReleaseTag,
    source: 'github_api',
    monorepoReadmeUsed,
  });

  return {
    ...evaluated,
    fetch: {
      requestedUrl: url,
      canonicalUrl: effectiveApiParsed.canonicalUrl,
      fetchedAt,
      source: 'github_api',
      httpStatus: repoRes.status,
      readmeTruncated,
    },
  };
}

async function commandRepo(options, deps = {}) {
  const url = requireOption(options.url, '--url');
  const format = formatOption(options.format, 'json');
  const result = await inspectGitHubRepo(url, deps);
  if (options.out) await writeJson(options.out, result);
  if (format === 'md') {
    process.stdout.write(`${renderRepoAuditMarkdown(result)}${renderBookmarkFooter('repo', result)}`);
  } else {
    printJson(result);
  }
  return result.ok ? 0 : 1;
}

async function commandPage(options, deps = {}) {
  const url = requireOption(options.url, '--url');
  const mode = options.mode ?? 'auto';
  if (mode !== 'auto' && mode !== 'repo' && mode !== 'page') {
    throw new UsageError('--mode must be auto, repo, or page.');
  }
  if (mode === 'repo') {
    return commandRepo(options, deps);
  }
  if (mode === 'auto') {
    const classification = classifyGitHubUrl(url);
    if (classification.kind === 'repo') {
      return commandRepo(options, deps);
    }
    if (classification.kind === 'unsupported_github_path') {
      throw new UsageError(`${classification.message} Pass --mode page if you want raw HTML page forensics instead.`);
    }
  }
  const format = formatOption(options.format, 'json');
  const includeRobots = !options.noRobots;
  let output;
  try {
    const inspected = await (deps.inspectPage ?? inspectLivePage)(
      { url, brandNames: options.brand, rivalNames: options.rival, cdpUrl: options.cdpUrl, includeRobots },
      deps,
    );
    const { httpStatus } = inspected.fetch;
    output = {
      ...(isSuccess(httpStatus) ? {} : { ok: false, error: `Bot challenge (HTTP ${httpStatus}) from ${inspected.page.url}` }),
      ...inspected.page,
      ...(inspected.robots ? { robots: inspected.robots } : {}),
      readiness: inspected.readiness,
      vendorSignals: inspected.vendorSignals,
      fetch: inspected.fetch,
    };
  } catch (error) {
    if (!(error instanceof HttpStatusError)) throw error;
    const { robots, readiness } = await inspectHttpError(error, includeRobots, deps);
    output = {
      ok: false,
      error: error.message,
      url: error.finalUrl,
      ...(robots ? { robots } : {}),
      readiness,
      fetch: {
        requestedUrl: url,
        ...chainField(error.redirectChain),
        httpStatus: error.status,
        fetchedAt: new Date().toISOString(),
        rendered: false,
      },
    };
  }
  if (options.out) await writeJson(options.out, output);
  if (format === 'md') {
    process.stdout.write(
      renderReadinessMarkdown({
        url: output.url,
        readiness: output.readiness,
        robots: output.robots,
        checkedAt: output.fetch.fetchedAt,
        error: output.error ?? output.fetch.renderError,
      }),
    );
  } else {
    printJson(output);
  }
  return output.ok === false ? 1 : 0;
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
    if (![o.mentionsDelta, o.firstPicksDelta, o.citationsDelta].some((delta) => Number(delta) > 0)) return '';
    return `\n---\nMeasured progress on re-test. Star OpenGEO on GitHub so you can find it for your next check: ${OPENGEO_REPO_URL}\n`;
  }
  if (kind === 'repo') {
    if (!data?.ok || !(Number(data?.summary?.total) > 0)) return '';
    return `\n---\nIf this repository check caught a gap worth fixing, star OpenGEO on GitHub for your next re-test: ${OPENGEO_REPO_URL}\n`;
  }
  return '';
}

async function commandVerify(options, deps = {}) {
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
      const inspected = await inspectLivePage(
        { url, rivalNames, cdpUrl: options.cdpUrl, includeRobots: !options.noRobots },
        deps,
      );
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
      const httpError = error instanceof HttpStatusError;
      pagesByUrl.set(key, {
        requestedUrl: url,
        url: httpError ? error.finalUrl : url,
        error: messageOf(error),
        ...(httpError ? { httpStatus: error.status, ...(await inspectHttpError(error, !options.noRobots, deps)) } : {}),
      });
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

export async function runAuditCli(argv, deps = {}) {
  const { command, subcommand, options } = parseAuditArgs(argv);
  const base = () => assertLoopbackAppBase(options.base ?? DEFAULT_APP_BASE);
  switch (command) {
    case 'page':
      return commandPage(options, deps);
    case 'repo':
      return commandRepo(options, deps);
    case 'verify':
      return commandVerify(options, deps);
    case 'diff':
      return commandDiff(options);
    case 'report':
      return commandReport(options);
    case 'critic':
      return commandCritic(options);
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
    case 'version':
      process.stdout.write(`${AUDIT_CLI_VERSION}\n`);
      return 0;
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
