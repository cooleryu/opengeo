import {
  evaluateRobotsTxt,
  ROBOTS_MAX_BYTES,
} from '../../../plugin/skills/ai-search-visibility-check/scripts/site-check.mjs';
import { loadProjectSeed } from './project-data';

export interface RobotsCheckResult {
  checked: boolean;
  origin: string | null;
  /** The path and query the rules were applied to: the project URL, not always the site root. */
  path: string;
  robotsUrl: string | null;
  /** `missing` means no robots.txt, so everything is allowed; `unavailable` means crawler access is unknown. */
  status: 'parsed' | 'missing' | 'unavailable';
  /** True when robots.txt is over the 500 KiB limit crawlers read, so its rules were not judged. */
  truncated: boolean;
  /** Tier 1 live AI search and user-triggered retrieval crawlers blocked at `path`. */
  blockedSearchBots: string[];
  /** Tier 2 training crawlers and control tokens blocked at `path` (policy choice; does not block search citations). */
  blockedTrainingBots: string[];
  /** True when `/robots.txt` itself returned HTTP 403 or a Cloudflare WAF mitigation header. */
  robotsBlockedByWaf: boolean;
}

const CRAWLERS = [
  ...['OAI-SearchBot', 'ChatGPT-User', 'PerplexityBot', 'Perplexity-User', 'Claude-SearchBot', 'Claude-User', 'Googlebot', 'Bingbot']
    .map((token) => ({ id: token.toLowerCase(), token, group: 'answers' })),
  ...['GPTBot', 'ClaudeBot', 'Google-Extended', 'CCBot']
    .map((token) => ({ id: token.toLowerCase(), token, group: 'training' })),
];

const SHARED_PLATFORM_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'gitlab.com',
  'bitbucket.org',
  'npmjs.com',
  'www.npmjs.com',
  'pypi.org',
  'huggingface.co',
  'dev.to',
  'medium.com',
  'substack.com',
  'notion.site',
  'x.com',
  'twitter.com',
  'reddit.com',
  'www.reddit.com',
  'youtube.com',
  'www.youtube.com',
]);

const PRIVATE_IPV4_RE =
  /^(?:10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

function isPublicWebsiteHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!host || !host.includes('.')) return false;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) {
    return false;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || PRIVATE_IPV4_RE.test(host)) {
    return false;
  }
  if (host.includes(':') || host.startsWith('[')) return false;
  if (SHARED_PLATFORM_HOSTS.has(host)) return false;
  return true;
}

function resolveCheckableWebsiteUrl(urls: Array<string | undefined | null>): URL | null {
  for (const raw of urls) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      const parsed = new URL(raw.trim());
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        continue;
      }
      if (isPublicWebsiteHost(parsed.hostname)) return parsed;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Picks the first standalone public website origin (skipping local IPs and shared code/blog hosts).
 */
export function resolveCheckableWebsiteOrigin(urls: Array<string | undefined | null>): string | null {
  return resolveCheckableWebsiteUrl(urls)?.origin ?? null;
}

/**
 * Applies robots.txt to one path with the plugin's RFC 9309 parser, so the dashboard and the CLI agree, and separates
 * Tier 1 AI search/retrieval crawlers from Tier 2 model-training crawlers / control tokens.
 */
export function analyzeAiBotsInRobotsTxt(robotsContent: string, path = '/'): {
  blockedSearchBots: string[];
  blockedTrainingBots: string[];
} {
  const report = evaluateRobotsTxt({ kind: 'ok', text: robotsContent }, path, CRAWLERS);
  return { blockedSearchBots: report.blockedAnswerBots, blockedTrainingBots: report.blockedTrainingBots };
}

/**
 * Tier 1 AI search/retrieval bots blocked at `path`. Training-only blocks (`GPTBot`, `ClaudeBot`,
 * `Google-Extended`, `CCBot`) are excluded so sites opting out of model training do not trigger
 * search-visibility warnings.
 */
export function findBlockedAiBotsInRobotsTxt(robotsContent: string, path = '/'): string[] {
  return analyzeAiBotsInRobotsTxt(robotsContent, path).blockedSearchBots;
}

/**
 * Detects whether fetching `/robots.txt` itself was blocked by an edge WAF
 * (`HTTP 403` or Cloudflare's `cf-mitigated` challenge/block header).
 */
export function isRobotsResponseWafBlocked(
  status: number,
  cfMitigatedHeader: string | null | undefined,
): boolean {
  return status === 403 || Boolean(cfMitigatedHeader && cfMitigatedHeader.trim());
}

const CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_ROBOTS_REDIRECTS = 5;
const robotsCache = new Map<string, { at: number; result: RobotsCheckResult }>();

async function readCapped(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: '', truncated: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: Buffer.concat(chunks).toString('utf8'), truncated: false };
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { text: '', truncated: true };
    }
    chunks.push(value);
  }
}

/** Reads the robots.txt that applies to `target` and judges it for that URL's path. Never throws. */
export async function checkRobotsForUrl(target: URL, request: typeof fetch = fetch): Promise<RobotsCheckResult> {
  const path = `${target.pathname}${target.search}`;
  let robotsUrl = `${target.origin}/robots.txt`;
  const judge = (
    outcome: Parameters<typeof evaluateRobotsTxt>[0],
    extra: { checked?: boolean; robotsBlockedByWaf?: boolean } = {},
  ): RobotsCheckResult => {
    const report = evaluateRobotsTxt(outcome, path, CRAWLERS);
    return {
      checked: extra.checked ?? true,
      origin: target.origin,
      path,
      robotsUrl,
      status: report.source as RobotsCheckResult['status'],
      truncated: report.truncated ?? false,
      blockedSearchBots: report.blockedAnswerBots,
      blockedTrainingBots: report.blockedTrainingBots,
      robotsBlockedByWaf: extra.robotsBlockedByWaf ?? false,
    };
  };

  try {
    for (let hop = 0; hop <= MAX_ROBOTS_REDIRECTS; hop += 1) {
      const response = await request(robotsUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(3500),
        headers: { Accept: 'text/plain,*/*;q=0.5' },
      });
      const { status } = response;
      const location = response.headers.get('location');
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        const next = resolveCheckableWebsiteUrl([new URL(location, robotsUrl).href]);
        if (!next) return judge({ kind: 'status', status });
        robotsUrl = next.href;
        continue;
      }
      if (isRobotsResponseWafBlocked(status, response.headers.get('cf-mitigated'))) {
        return judge({ kind: 'status', status, blockedByWaf: true }, { robotsBlockedByWaf: true });
      }
      if (!response.ok) return judge({ kind: 'status', status });
      const { text, truncated } = await readCapped(response, ROBOTS_MAX_BYTES);
      const contentType = response.headers.get('content-type') || '';
      if (/html|xml|json/i.test(contentType) || /^\s*<(?:!doctype|html)\b/i.test(text)) {
        return judge({ kind: 'unreadable', status, contentType });
      }
      return judge({ kind: 'ok', text, truncated });
    }
    return judge({ kind: 'error' });
  } catch {
    return judge({ kind: 'error' }, { checked: false });
  }
}

export async function checkProjectRobotsTxt(projectId: string): Promise<RobotsCheckResult> {
  const seed = loadProjectSeed(projectId);
  const ownedAssetUrls = seed.assets
    .filter((asset) => asset.ownership !== 'external' && asset.publicUrl)
    .map((asset) => asset.publicUrl);
  const target = resolveCheckableWebsiteUrl([
    seed.project.siteUrl,
    ...ownedAssetUrls,
    seed.project.repositoryUrl,
  ]);
  if (!target) {
    return {
      checked: false,
      origin: null,
      path: '/',
      robotsUrl: null,
      status: 'unavailable',
      truncated: false,
      blockedSearchBots: [],
      blockedTrainingBots: [],
      robotsBlockedByWaf: false,
    };
  }

  const key = `${target.origin}${target.pathname}${target.search}`;
  const cached = robotsCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.result;
  const result = await checkRobotsForUrl(target);
  robotsCache.set(key, { at: Date.now(), result });
  return result;
}
