import { loadProjectSeed } from './project-data';

export interface RobotsCheckResult {
  checked: boolean;
  origin: string | null;
  robotsUrl: string | null;
  /** Backward-compatible alias for Tier 1 AI search/retrieval crawlers blocked at `/`. */
  blockedBots: string[];
  /** Tier 1 live AI search and user-triggered retrieval crawlers blocked at `/`. */
  blockedSearchBots: string[];
  /** Tier 2 training crawlers and control tokens blocked at `/` (policy choice; does not block search citations). */
  blockedTrainingBots: string[];
  /** True when `/robots.txt` itself returned HTTP 403 or a Cloudflare WAF mitigation header. */
  robotsBlockedByWaf: boolean;
}

const SEARCH_CRAWLER_BOTS = [
  { token: 'oai-searchbot', label: 'OAI-SearchBot' },
  { token: 'chatgpt-user', label: 'ChatGPT-User' },
  { token: 'perplexitybot', label: 'PerplexityBot' },
  { token: 'perplexity-user', label: 'Perplexity-User' },
  { token: 'claude-searchbot', label: 'Claude-SearchBot' },
  { token: 'claude-user', label: 'Claude-User' },
  { token: 'googlebot', label: 'Googlebot' },
  { token: 'bingbot', label: 'Bingbot' },
] as const;

const TRAINING_CRAWLER_BOTS = [
  { token: 'gptbot', label: 'GPTBot' },
  { token: 'claudebot', label: 'ClaudeBot' },
  { token: 'google-extended', label: 'Google-Extended' },
] as const;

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

/**
 * Picks the first standalone public website origin (skipping local IPs and shared code/blog hosts).
 */
export function resolveCheckableWebsiteOrigin(urls: Array<string | undefined | null>): string | null {
  for (const raw of urls) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      const parsed = new URL(raw.trim());
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        continue;
      }
      if (!isPublicWebsiteHost(parsed.hostname)) continue;
      return parsed.origin;
    } catch {
      continue;
    }
  }
  return null;
}

interface RobotsGroup {
  agents: string[];
  allowRoot: boolean;
  disallowRoot: boolean;
}

function isRootPathRule(value: string): boolean {
  const clean = value.trim();
  return clean === '/' || clean === '/*';
}

function parseRobotsGroups(robotsContent: string): RobotsGroup[] {
  const lines = robotsContent.replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let seenRuleDirective = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) {
      if (current && seenRuleDirective) {
        groups.push(current);
        current = null;
        seenRuleDirective = false;
      }
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === 'user-agent') {
      if (current && seenRuleDirective) {
        groups.push(current);
        current = null;
        seenRuleDirective = false;
      }
      if (!current) current = { agents: [], allowRoot: false, disallowRoot: false };
      if (value) current.agents.push(value.toLowerCase());
    } else if (field === 'disallow' || field === 'allow') {
      if (!current) continue;
      seenRuleDirective = true;
      if (field === 'disallow' && isRootPathRule(value)) {
        current.disallowRoot = true;
      } else if (field === 'allow' && isRootPathRule(value)) {
        current.allowRoot = true;
      }
    }
  }
  if (current) groups.push(current);
  return groups;
}

function findBlockedFromList(
  groups: RobotsGroup[],
  bots: readonly { token: string; label: string }[],
): string[] {
  const wildcardGroups = groups.filter((g) => g.agents.includes('*'));
  const blocked: string[] = [];

  for (const bot of bots) {
    const specificGroups = groups.filter((g) => g.agents.some((ua) => ua === bot.token));
    const applicable = specificGroups.length > 0 ? specificGroups : wildcardGroups;
    if (!applicable.length) continue;
    const allowRoot = applicable.some((g) => g.allowRoot);
    const disallowRoot = applicable.some((g) => g.disallowRoot);
    if (disallowRoot && !allowRoot) {
      blocked.push(bot.label);
    }
  }

  return blocked;
}

/**
 * Evaluates RFC-9309 group rules and separates Tier 1 AI search/retrieval crawlers
 * from Tier 2 model-training crawlers / control tokens.
 */
export function analyzeAiBotsInRobotsTxt(robotsContent: string): {
  blockedSearchBots: string[];
  blockedTrainingBots: string[];
} {
  const groups = parseRobotsGroups(robotsContent);
  return {
    blockedSearchBots: findBlockedFromList(groups, SEARCH_CRAWLER_BOTS),
    blockedTrainingBots: findBlockedFromList(groups, TRAINING_CRAWLER_BOTS),
  };
}

/**
 * Evaluates RFC-9309 group rules to find Tier 1 AI search/retrieval bots blocked at `/`.
 * Training-only blocks (`GPTBot`, `ClaudeBot`, `Google-Extended`) are excluded so
 * sites opting out of model training do not trigger search-visibility warnings.
 */
export function findBlockedAiBotsInRobotsTxt(robotsContent: string): string[] {
  return analyzeAiBotsInRobotsTxt(robotsContent).blockedSearchBots;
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
const robotsCache = new Map<string, { at: number; result: RobotsCheckResult }>();

function emptyRobotsResult(
  partial: Pick<RobotsCheckResult, 'checked' | 'origin' | 'robotsUrl'> & {
    robotsBlockedByWaf?: boolean;
  },
): RobotsCheckResult {
  return {
    checked: partial.checked,
    origin: partial.origin,
    robotsUrl: partial.robotsUrl,
    blockedBots: [],
    blockedSearchBots: [],
    blockedTrainingBots: [],
    robotsBlockedByWaf: partial.robotsBlockedByWaf ?? false,
  };
}

export async function checkProjectRobotsTxt(projectId: string): Promise<RobotsCheckResult> {
  const seed = loadProjectSeed(projectId);
  const ownedAssetUrls = seed.assets
    .filter((asset) => asset.ownership !== 'external' && asset.publicUrl)
    .map((asset) => asset.publicUrl);
  const origin = resolveCheckableWebsiteOrigin([
    seed.project.siteUrl,
    ...ownedAssetUrls,
    seed.project.repositoryUrl,
  ]);
  if (!origin) {
    return emptyRobotsResult({ checked: false, origin: null, robotsUrl: null });
  }

  const cached = robotsCache.get(origin);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.result;
  }

  let robotsUrl = `${origin}/robots.txt`;
  try {
    let response = await fetch(robotsUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(3500),
      headers: { Accept: 'text/plain,*/*;q=0.5' },
    });

    if ([301, 302, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (location) {
        const resolved = new URL(location, robotsUrl).href;
        const safeOrigin = resolveCheckableWebsiteOrigin([resolved]);
        if (safeOrigin && new URL(resolved).pathname.endsWith('/robots.txt')) {
          robotsUrl = resolved;
          response = await fetch(robotsUrl, {
            redirect: 'manual',
            signal: AbortSignal.timeout(3500),
            headers: { Accept: 'text/plain,*/*;q=0.5' },
          });
        }
      }
    }

    if (isRobotsResponseWafBlocked(response.status, response.headers.get('cf-mitigated'))) {
      const wafBlocked = emptyRobotsResult({
        checked: true,
        origin,
        robotsUrl,
        robotsBlockedByWaf: true,
      });
      robotsCache.set(origin, { at: Date.now(), result: wafBlocked });
      return wafBlocked;
    }

    if (!response.ok) {
      const miss = emptyRobotsResult({ checked: true, origin, robotsUrl });
      robotsCache.set(origin, { at: Date.now(), result: miss });
      return miss;
    }

    const contentType = response.headers.get('content-type') || '';
    const text = (await response.text()).slice(0, 64 * 1024);
    if (contentType.includes('text/html') || /^\s*<(?:!doctype|html)\b/i.test(text)) {
      const htmlFallback = emptyRobotsResult({ checked: true, origin, robotsUrl });
      robotsCache.set(origin, { at: Date.now(), result: htmlFallback });
      return htmlFallback;
    }

    const { blockedSearchBots, blockedTrainingBots } = analyzeAiBotsInRobotsTxt(text);
    const result: RobotsCheckResult = {
      checked: true,
      origin,
      robotsUrl,
      blockedBots: blockedSearchBots,
      blockedSearchBots,
      blockedTrainingBots,
      robotsBlockedByWaf: false,
    };
    robotsCache.set(origin, { at: Date.now(), result });
    return result;
  } catch {
    return emptyRobotsResult({ checked: false, origin, robotsUrl });
  }
}
