import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { isPublicProjectAddress, normalizeProjectEntryUrl } from '../project-onboarding-store';
import { lookupPublicProjectHost, type PublicProjectAddress } from '../project-public-network';

/**
 * Only publicly renderable HTTP(S) URLs on non-private hosts may be opened in a headless
 * Playwright browser for rendering or screenshot capture.
 */
export function isPublicRenderableUrl(url?: string | null): boolean {
  if (!url || !url.trim()) return false;
  try {
    const normalized = new URL(normalizeProjectEntryUrl(url.trim()));
    if (!['http:', 'https:'].includes(normalized.protocol)) return false;
    const host = normalized.hostname.toLowerCase().replace(/^www\./, '');
    return host !== 'raw.githubusercontent.com';
  } catch {
    return false;
  }
}

/**
 * Full SSRF preflight before launching headless Playwright on a target URL:
 * validates scheme/port/credentials and resolves DNS to verify every IP is globally routable.
 */
export async function assertPublicPlaywrightUrl(rawUrl: string): Promise<string | null> {
  if (!isPublicRenderableUrl(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookupPublicProjectHost(host);
    if (!addrs.length || addrs.some((a) => !isPublicProjectAddress(a.address))) return null;
    return rawUrl.trim();
  } catch {
    return null;
  }
}

export type PublicHostLookup = (hostname: string) => Promise<PublicProjectAddress[]>;

/**
 * Validates every Playwright request/redirect URL BEFORE consulting `hostCache` so non-standard
 * ports, credentials, and private/loopback/metadata hosts can never slip past a cached public host.
 */
export async function isPublicEgressRequestUrl(
  raw: string,
  hostCache: Map<string, boolean>,
  lookup: PublicHostLookup = lookupPublicProjectHost,
): Promise<boolean> {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    if (!host || host === 'localhost' || /\.(localhost|local|internal|lan|home|test|invalid)$/i.test(host)) {
      return false;
    }
    const cached = hostCache.get(host);
    if (cached !== undefined) return cached;
    if (isIP(host)) {
      const ok = isPublicProjectAddress(host);
      hostCache.set(host, ok);
      return ok;
    }
    if (!host.includes('.')) {
      hostCache.set(host, false);
      return false;
    }
    const addrs = await lookup(host);
    const ok = addrs.length > 0 && addrs.every((a) => isPublicProjectAddress(a.address));
    hostCache.set(host, ok);
    return ok;
  } catch {
    return false;
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_EGRESS_REDIRECTS = 3;

function headStatusAndLocation(
  url: URL,
  address: PublicProjectAddress,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; location?: string }> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const fixedLookup: LookupFunction = (_hostname, options, cb) => {
      if (typeof options === 'object' && options.all) cb(null, [address]);
      else cb(null, address.address, address.family);
    };
    const req = transport.request(
      url,
      {
        method: 'HEAD',
        agent: false,
        lookup: fixedLookup,
        signal,
        headers: { 'user-agent': 'OpenGEO/1.0 (+https://getopengeo.com)' },
      },
      (res) => {
        res.resume();
        const loc = typeof res.headers.location === 'string' ? res.headers.location : undefined;
        resolve({ status: res.statusCode ?? 0, location: loc });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('close', () => clearTimeout(timer));
    req.end();
  });
}

/**
 * Resolves bounded public navigation redirects via pinned-DNS HEAD probes before calling
 * `page.goto`, so Chromium starts on the true final public origin/path (accurate `document.baseURI`
 * and `page.url()`) and aborts immediately if any redirect hop targets a non-public address.
 */
export async function resolvePublicPlaywrightStartUrl(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const safeInitial = await assertPublicPlaywrightUrl(rawUrl);
  if (!safeInitial || signal?.aborted) return null;
  const hostCache = new Map<string, boolean>();
  let currentUrl = safeInitial;

  for (let hop = 0; hop < MAX_EGRESS_REDIRECTS; hop += 1) {
    if (signal?.aborted) return null;
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      return null;
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    let addrs: PublicProjectAddress[];
    try {
      addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookupPublicProjectHost(host);
    } catch {
      return null;
    }
    if (!addrs.length || addrs.some((a) => !isPublicProjectAddress(a.address))) return null;
    hostCache.set(host.toLowerCase(), true);

    let probe: { status: number; location?: string };
    try {
      probe = await headStatusAndLocation(parsed, addrs[0], 3_500, signal);
    } catch {
      if (signal?.aborted) return null;
      // Server rejected or timed out on HEAD: keep the validated public URL for Playwright navigation.
      return currentUrl;
    }
    if (!REDIRECT_STATUSES.has(probe.status) || !probe.location) {
      return currentUrl;
    }
    let nextUrl: string;
    try {
      nextUrl = new URL(probe.location, currentUrl).toString();
    } catch {
      return null;
    }
    if (!(await isPublicEgressRequestUrl(nextUrl, hostCache))) {
      return null;
    }
    currentUrl = nextUrl;
  }
  return currentUrl;
}

export interface GuardedFetchResponse {
  status(): number;
  headers(): Record<string, string>;
  dispose?(): Promise<void>;
}

export interface GuardedPlaywrightRoute {
  request(): { url(): string; method(): string; headers?(): Record<string, string> };
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fetch(options?: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    maxRedirects?: number;
  }): Promise<GuardedFetchResponse>;
  fulfill(options: { response: unknown }): Promise<void>;
}

export type GuardedRedirectFetcher = (
  url: string,
  options: { method: string; headers?: Record<string, string>; maxRedirects: number },
) => Promise<GuardedFetchResponse>;

const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'origin',
]);
const BODY_HEADERS = new Set([
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
]);

function sanitizeRedirectHeaders(
  rawHeaders: Record<string, string>,
  options: { crossOrigin: boolean; dropBodyHeaders: boolean },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower.startsWith(':')) continue;
    if (options.crossOrigin && CROSS_ORIGIN_SENSITIVE_HEADERS.has(lower)) continue;
    if (options.dropBodyHeaders && BODY_HEADERS.has(lower)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Handles a Playwright route using `maxRedirects: 0` in a bounded loop, re-validating every 3xx
 * `Location` hop against `isPublicEgressRequestUrl`, stripping cross-origin sensitive headers and
 * POST bodies on redirect hops, and fulfilling only the validated final response.
 */
export async function handleGuardedPlaywrightRoute(
  route: GuardedPlaywrightRoute,
  hostCache: Map<string, boolean>,
  options?: { lookup?: PublicHostLookup; maxRedirects?: number; requestFetch?: GuardedRedirectFetcher },
): Promise<void> {
  const req = route.request();
  let currentUrl = req.url();
  if (currentUrl.startsWith('data:') || currentUrl.startsWith('blob:')) {
    await route.continue();
    return;
  }
  const lookup = options?.lookup ?? lookupPublicProjectHost;
  const maxRedirects = options?.maxRedirects ?? MAX_EGRESS_REDIRECTS;
  let method = req.method();
  let initialOrigin = '';
  let crossedOrigin = false;

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (!(await isPublicEgressRequestUrl(currentUrl, hostCache, lookup))) {
        await route.abort('blockedbyclient');
        return;
      }
      const currentOrigin = new URL(currentUrl).origin;
      if (hop === 0) {
        initialOrigin = currentOrigin;
      } else if (currentOrigin !== initialOrigin) {
        crossedOrigin = true;
      }
      let response: GuardedFetchResponse;
      if (hop === 0) {
        response = await route.fetch({ url: currentUrl, maxRedirects: 0 });
      } else {
        // Redirect hops via requestFetch never forward a request body, so always strip body headers
        // (including on 307/308 POST/PUT redirects) and stickily strip auth/cookies once cross-origin.
        const headers = sanitizeRedirectHeaders(req.headers?.() ?? {}, {
          crossOrigin: crossedOrigin,
          dropBodyHeaders: true,
        });
        response = options?.requestFetch
          ? await options.requestFetch(currentUrl, { method, headers, maxRedirects: 0 })
          : await route.fetch({ url: currentUrl, method, headers, maxRedirects: 0 });
      }

      const status = response.status();
      const location = response.headers()['location'];
      if (REDIRECT_STATUSES.has(status) && location) {
        await response.dispose?.();
        if (hop >= maxRedirects) {
          await route.abort('blockedbyclient');
          return;
        }
        try {
          currentUrl = new URL(location, currentUrl).toString();
        } catch {
          await route.abort('blockedbyclient');
          return;
        }
        if ([301, 302, 303].includes(status) && method !== 'GET' && method !== 'HEAD') {
          method = 'GET';
        }
        continue;
      }
      await route.fulfill({ response });
      return;
    }
    await route.abort('blockedbyclient');
  } catch {
    await route.abort('failed').catch(() => {});
  }
}

/**
 * Installs context-wide HTTP(S) redirect-guarded egress routing AND blocks WebSocket upgrades
 * across all pages/popups inside a headless Playwright `BrowserContext`.
 */
export async function installPublicEgressRoute(context: import('playwright').BrowserContext): Promise<void> {
  const hostCache = new Map<string, boolean>();
  const requestFetch: GuardedRedirectFetcher = (url, opts) =>
    context.request.fetch(url, {
      method: opts.method,
      headers: opts.headers,
      maxRedirects: opts.maxRedirects,
    });
  await context.route('**/*', async (route) => {
    await handleGuardedPlaywrightRoute(route as unknown as GuardedPlaywrightRoute, hostCache, {
      requestFetch,
    });
  });
  await context.routeWebSocket('**/*', (ws) => {
    void ws.close();
  });
}
