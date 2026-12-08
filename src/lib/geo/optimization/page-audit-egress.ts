import { isIP } from 'node:net';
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

export interface GuardedPlaywrightRoute {
  request(): { url(): string; method(): string };
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fetch(options?: { url?: string; method?: string; maxRedirects?: number }): Promise<{
    status(): number;
    headers(): Record<string, string>;
    dispose?(): Promise<void>;
  }>;
  fulfill(options: { response: unknown }): Promise<void>;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_EGRESS_REDIRECTS = 3;

/**
 * Handles a single Playwright route using `route.fetch({ maxRedirects: 0 })` in a bounded loop,
 * re-validating every 3xx `Location` hop against `isPublicEgressRequestUrl` before fulfilling.
 * Prevents Chromium from following server redirects to loopback/RFC1918/metadata endpoints.
 */
export async function handleGuardedPlaywrightRoute(
  route: GuardedPlaywrightRoute,
  hostCache: Map<string, boolean>,
  options?: { lookup?: PublicHostLookup; maxRedirects?: number },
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

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (!(await isPublicEgressRequestUrl(currentUrl, hostCache, lookup))) {
        await route.abort('blockedbyclient');
        return;
      }
      const response = await route.fetch({
        url: currentUrl,
        ...(hop > 0 ? { method } : {}),
        maxRedirects: 0,
      });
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

/** Installs the redirect-aware public-egress route guard on a Playwright Page. */
export async function installPublicEgressRoute(page: import('playwright').Page): Promise<void> {
  const hostCache = new Map<string, boolean>();
  await page.route('**/*', async (route) => {
    await handleGuardedPlaywrightRoute(route as unknown as GuardedPlaywrightRoute, hostCache);
  });
}
