import { isProjectOwnedUrl } from './asset-ownership';
import { humanizeCitedPageTitle } from './outreach/external-page-meta';
import { getBatchResearchEngines } from './research-engines';
import type {
  ResearchBatch,
  ResearchObservation,
  ResearchQuestion,
  ResearchEngine,
} from './research-types';
import {
  extractRegistrableDomainParts,
  parseGitHubRepoUrl,
} from './source-identity';
import type { GeoProject } from './types';

export type ResearchFilter = {
  language: 'zh' | 'en';
  engine: 'all' | ResearchEngine;
  kind: 'all' | 'brand' | 'discovery';
  result: 'all' | 'found' | 'not_observed' | 'unmeasured';
};

export type ResearchRow = {
  key: string;
  question: ResearchQuestion;
  engine: ResearchEngine;
  observation?: ResearchObservation;
};

export interface TopExternalCitedSource {
  key: string;
  label: string;
  url: string;
  questionCount: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isBrandQuestion(question: ResearchQuestion): boolean {
  if (question.category) return question.category === 'brand' || question.category === 'positioning';
  return question.id === 'C01' || question.id === 'R01';
}

/**
 * Classifies whether a prompt directly names the project/brand (`Brand`) vs
 * asks as an unbranded buyer (`Discovery`). Keeps legacy `isBrandQuestion` intact.
 */
export function isBrandPrompt(question: ResearchQuestion, projectName?: string): boolean {
  if (question.category === 'brand') return true;
  if (!question.category && (question.id === 'C01' || question.id === 'R01')) return true;
  const trimmed = (projectName ?? '').trim();
  if (trimmed.length >= 3) {
    const tokenRe = new RegExp(`(^|[^a-z0-9])${escapeRegExp(trimmed)}([^a-z0-9]|$)`, 'i');
    if (tokenRe.test(question.en || '') || tokenRe.test(question.zh || '')) {
      return true;
    }
  }
  return false;
}

const SKIP_INTERNAL_HOST_RE = /(^|\.)(google\.[a-z.]+|chatgpt\.com|openai\.com|bing\.com)$/i;

const MULTI_TENANT_HOSTS = new Set([
  'github.com',
  'reddit.com',
  'dev.to',
  'medium.com',
  'news.ycombinator.com',
  'youtube.com',
  'youtu.be',
  'substack.com',
  'linkedin.com',
  'producthunt.com',
  'alternativeto.net',
  'wikipedia.org',
  'en.wikipedia.org',
  'x.com',
  'twitter.com',
  'npm.im',
  'npmjs.com',
  'pypi.org',
]);

function stripVendorSuffix(raw: string): string {
  const lower = raw.toLowerCase().trim();
  const stripped = lower.replace(/(?:[-_]?(?:hq|co|ai|io|app|dev|labs|inc|official))$/i, '');
  return stripped.length >= 3 ? stripped : lower;
}

function capitalizeBrand(stem: string): string {
  const clean = stem.replace(/[-_]+/g, ' ').trim();
  if (!clean) return stem;
  return clean.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

export function normalizeExternalCitedSource(
  rawUrl: string,
): { key: string; entityKey: string; mergedLabel?: string; label: string; url: string } | null {
  try {
    const u = new URL(rawUrl.trim());
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();
    if (!host || SKIP_INTERNAL_HOST_RE.test(host)) return null;
    if (host === 'github.com' || host.endsWith('.github.com')) {
      if (host !== 'github.com') return null;
      const gh = parseGitHubRepoUrl(rawUrl, { allowSubpaths: true });
      if (!gh) return null;
      const isAwesomeOrList = /awesome|list|directory|curated/i.test(`${gh.owner}/${gh.repo}`);
      const ownerStem = stripVendorSuffix(gh.owner);
      const entityKey =
        !isAwesomeOrList && ownerStem.length >= 4 ? `brand:${ownerStem}` : gh.key;
      return {
        key: gh.key,
        entityKey,
        ...(entityKey.startsWith('brand:')
          ? { mergedLabel: capitalizeBrand(ownerStem) }
          : {}),
        label: `${gh.owner}/${gh.repo}`,
        url: gh.url,
      };
    }

    const domainParts = extractRegistrableDomainParts(host);
    if (!domainParts) return null;

    const isMultiTenant =
      MULTI_TENANT_HOSTS.has(host) ||
      (MULTI_TENANT_HOSTS.has(domainParts.registrableDomain) &&
        domainParts.registrableDomain !== 'substack.com');

    if (!isMultiTenant) {
      const domainStem = stripVendorSuffix(domainParts.sld);
      if (domainStem.length >= 4) {
        return {
          key: domainParts.registrableDomain,
          entityKey: `brand:${domainStem}`,
          mergedLabel: capitalizeBrand(domainStem),
          label: host,
          url: `${u.protocol}//${u.hostname}`,
        };
      }
      return {
        key: domainParts.registrableDomain,
        entityKey: domainParts.registrableDomain,
        label: host,
        url: `${u.protocol}//${u.hostname}`,
      };
    }

    return {
      key: host,
      entityKey: host,
      label: host,
      url: `${u.protocol}//${u.hostname}`,
    };
  } catch {
    return null;
  }
}

function collectCitedSourcesForQuestions(
  questions: ResearchQuestion[],
  engines: ResearchEngine[],
  project: Pick<GeoProject, 'repositoryUrl' | 'siteUrl'> | null | undefined,
  language: 'en' | 'zh' | undefined,
  limit: number,
): TopExternalCitedSource[] {
  const counts = new Map<
    string,
    {
      rawKey: string;
      label: string;
      mergedLabel?: string;
      url: string;
      rawUrls: Set<string>;
      questionIds: Set<string>;
      totalMentions: number;
    }
  >();

  for (const question of questions) {
    for (const engine of engines) {
      const matching = question.observations.filter(
        (obs) =>
          obs.engine === engine &&
          obs.entryType === 'web_answer' &&
          (!language || obs.language === language),
      );
      const fallback =
        matching.length > 0
          ? matching
          : question.observations.filter(
              (obs) => obs.engine === engine && obs.entryType === 'web_answer',
            );
      const latest = getLatestResearchObservation(fallback);
      if (!latest) continue;

      const refs = latest.sources ?? [];
      for (const ref of refs) {
        if (!ref?.url) continue;
        if (project && isProjectOwnedUrl(ref.url, project)) continue;
        const normalized = normalizeExternalCitedSource(ref.url);
        if (!normalized) continue;
        const entry = counts.get(normalized.entityKey);
        if (!entry) {
          counts.set(normalized.entityKey, {
            rawKey: normalized.key,
            label: normalized.label,
            mergedLabel: normalized.mergedLabel,
            url: normalized.url,
            rawUrls: new Set([normalized.url]),
            questionIds: new Set([question.id]),
            totalMentions: 1,
          });
        } else {
          entry.rawUrls.add(normalized.url);
          if (entry.rawUrls.size > 1 && entry.mergedLabel) {
            entry.label = entry.mergedLabel;
            if (!normalized.url.includes('github.com')) {
              if (entry.url.includes('github.com') || normalized.url.length < entry.url.length) {
                entry.url = normalized.url;
              }
            }
          }
          entry.questionIds.add(question.id);
          entry.totalMentions += 1;
        }
      }
    }
  }

  return [...counts.entries()]
    .map(([entityKey, entry]) => ({
      key: entry.rawUrls.size > 1 ? entityKey : entry.rawKey,
      label: entry.label,
      url: entry.url,
      questionCount: entry.questionIds.size,
      totalMentions: entry.totalMentions,
    }))
    .sort((a, b) => b.questionCount - a.questionCount || b.totalMentions - a.totalMentions)
    .slice(0, limit)
    .map(({ key, label, url, questionCount }) => ({ key, label, url, questionCount }));
}

/**
 * Aggregates the top external domains / GitHub repositories currently cited in AI answers
 * (using the latest `web_answer` observation per question/engine) with canonical entity deduplication.
 */
export function extractTopExternalCitedSources(
  batch: ResearchBatch | null | undefined,
  project: Pick<GeoProject, 'repositoryUrl' | 'siteUrl'> | null | undefined,
  language?: 'en' | 'zh',
  limit = 4,
): TopExternalCitedSource[] {
  if (!batch?.questions?.length) return [];
  return collectCitedSourcesForQuestions(
    batch.questions,
    getBatchResearchEngines(batch),
    project,
    language,
    limit,
  );
}

/**
 * Extracts up to `limit` canonical external winners cited on a single prompt's latest web answers.
 */
export function extractQuestionTopWinners(
  question: ResearchQuestion,
  batchOrEngines: ResearchBatch | ResearchEngine[],
  project?: Pick<GeoProject, 'repositoryUrl' | 'siteUrl'> | null,
  language?: 'en' | 'zh',
  limit = 3,
): TopExternalCitedSource[] {
  const engines = Array.isArray(batchOrEngines)
    ? batchOrEngines
    : getBatchResearchEngines(batchOrEngines);
  return collectCitedSourcesForQuestions([question], engines, project, language, limit);
}

export type OutreachPageKind = 'directory' | 'community' | 'roundup' | 'other';

export interface OutreachCitedPage {
  key: string;
  title: string;
  url: string;
  host: string;
  kind: OutreachPageKind;
  score: number;
  questionCount: number;
  questionIds: string[];
  engines: ResearchEngine[];
}

const GENERIC_OUTREACH_TITLES = new Set([
  'website',
  'open',
  'learn more',
  'learn more about ai mode',
  'privacy policy',
  'terms of service',
  'make a legal removal request',
  'cookie policy',
  'help center',
  'sign in',
  'google',
  'chatgpt',
]);

const CHROME_POLICY_HOSTS = new Set([
  'support.google.com',
  'policies.google.com',
  'accounts.google.com',
  'myactivity.google.com',
  'policies.openai.com',
  'help.openai.com',
  'auth.openai.com',
  'platform.openai.com',
  'openai.com',
  'chatgpt.com',
]);

function normalizeOutreachSourceUrl(rawUrl: string): { url: string; host: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }

    const hostname = parsed.hostname.toLowerCase();
    const isGoogleHost = hostname === 'google.com' || hostname.endsWith('.google.com');

    if (isGoogleHost) {
      if (parsed.pathname === '/goto' && parsed.searchParams.get('url')) {
        const inner = parsed.searchParams.get('url')?.trim() ?? '';
        if (/^https?:\/\//i.test(inner)) {
          return normalizeOutreachSourceUrl(inner);
        }
        return {
          url: parsed.toString(),
          host: '',
        };
      }
      return null;
    }

    const bareHost = hostname.replace(/^www\./, '');
    if (CHROME_POLICY_HOSTS.has(hostname) || CHROME_POLICY_HOSTS.has(bareHost)) {
      return null;
    }

    if (parsed.searchParams.get('utm_source') === 'chatgpt.com') {
      parsed.searchParams.delete('utm_source');
    }

    return {
      url: parsed.toString(),
      host: bareHost,
    };
  } catch {
    return null;
  }
}

function classifyOutreachPage(
  title: string,
  url: string,
): { kind: OutreachPageKind; score: number } {
  const haystack = `${title} ${url}`.toLowerCase();

  if (
    /\bgithub topics\b|github\.com\/topics\/|\bawesome-|producthunt\.com|alternativeto\.net|toolify\.ai|theresanaiforthat\.com/i.test(
      haystack,
    )
  ) {
    return { kind: 'directory', score: 4 };
  }

  if (
    /\breddit\b|(?:^|[\s·/])r\/[a-z0-9_]+|news\.ycombinator\.com|hacker news|\bdev\.to\b|stackoverflow\.com|\/discussions|\bi built\b|\bwhat tool do you use\b|\bhow do you track\b/i.test(
      haystack,
    )
  ) {
    return { kind: 'community', score: 4 };
  }

  if (
    /\bbest\b|\btop\s+\d+|\balternatives?\b|\bcompared\b|\bcomparison\b|\bvs\.?\b|\bhow to\b|\bguide\b/i.test(
      haystack,
    )
  ) {
    return { kind: 'roundup', score: 3 };
  }

  return { kind: 'other', score: 1 };
}

function isUsefulOutreachTitle(title: string): boolean {
  const lower = title.toLowerCase();
  if (lower.length < 3) return false;
  if (GENERIC_OUTREACH_TITLES.has(lower)) return false;
  if (
    lower.includes('learn more about ai mode') ||
    lower.includes('make a legal removal request') ||
    lower === 'privacy' ||
    lower === 'terms'
  ) {
    return false;
  }
  return true;
}

export function extractOutreachCitedPages(
  batch: ResearchBatch | null | undefined,
  project?: { repositoryUrl?: string | null; siteUrl?: string | null } | null,
  options?: { questionIds?: string[]; language?: 'en' | 'zh'; limit?: number },
): OutreachCitedPage[] {
  if (!batch?.questions?.length) return [];

  const normalizedProject = project
    ? {
        repositoryUrl: project.repositoryUrl ?? '',
        siteUrl: project.siteUrl ?? '',
      }
    : null;
  const limit = Math.max(1, options?.limit ?? 4);
  const targetIdSet = options?.questionIds?.length
    ? new Set(options.questionIds)
    : null;
  const language = options?.language;

  interface CandidateEntry {
    key: string;
    title: string;
    url: string;
    host: string;
    kind: OutreachPageKind;
    score: number;
    questionIds: Set<string>;
    engines: Set<ResearchEngine>;
  }

  const collectGroup = (
    questions: ResearchQuestion[],
    excludeTitleKeys?: Set<string>,
  ): OutreachCitedPage[] => {
    const byTitle = new Map<string, CandidateEntry>();

    for (const question of questions) {
      for (const obs of question.observations ?? []) {
        if (language && obs.language !== language) continue;
        for (const source of obs.sources ?? []) {
          const title = (source.title ?? '').replace(/\s+/g, ' ').trim();
          if (!isUsefulOutreachTitle(title)) continue;

          const titleKey = title.toLowerCase();
          if (excludeTitleKeys?.has(titleKey)) continue;

          const normalized = normalizeOutreachSourceUrl(source.url ?? '');
          if (!normalized) continue;
          if (normalizedProject && isProjectOwnedUrl(normalized.url, normalizedProject)) continue;

          const classification = classifyOutreachPage(title, normalized.url);
          const existing = byTitle.get(titleKey);
          if (!existing) {
            byTitle.set(titleKey, {
              key: titleKey,
              title,
              url: normalized.url,
              host: normalized.host,
              kind: classification.kind,
              score: classification.score,
              questionIds: new Set([question.id]),
              engines: new Set([obs.engine]),
            });
          } else {
            existing.questionIds.add(question.id);
            existing.engines.add(obs.engine);
            // Prefer a resolved external URL over an opaque google.com/goto redirect
            if (!existing.host && normalized.host) {
              existing.url = normalized.url;
              existing.host = normalized.host;
              const nextClass = classifyOutreachPage(title, normalized.url);
              if (nextClass.score > existing.score) {
                existing.kind = nextClass.kind;
                existing.score = nextClass.score;
              }
            }
          }
        }
      }
    }

    return [...byTitle.values()]
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.questionIds.size - a.questionIds.size ||
          a.title.localeCompare(b.title),
      )
      .map((entry) => ({
        key: entry.key,
        title: entry.title,
        url: entry.url,
        host: entry.host,
        kind: entry.kind,
        score: entry.score,
        questionCount: entry.questionIds.size,
        questionIds: [...entry.questionIds],
        engines: [...entry.engines],
      }));
  };

  if (!targetIdSet) {
    return collectGroup(batch.questions).slice(0, limit);
  }

  const prioritizedQuestions = batch.questions.filter((q) => targetIdSet.has(q.id));
  const primary = collectGroup(prioritizedQuestions).slice(0, limit);
  if (primary.length >= limit) {
    return primary;
  }

  const seenTitleKeys = new Set(primary.map((item) => item.key));
  const restQuestions = batch.questions.filter((q) => !targetIdSet.has(q.id));
  const supplemental = collectGroup(restQuestions, seenTitleKeys).slice(
    0,
    limit - primary.length,
  );
  return [...primary, ...supplemental];
}

export type OverviewGapSourceKind = 'awesome' | 'community' | 'roundup' | 'competitor';

export interface OverviewGapSource {
  key: string;
  title: string;
  subtitle: string;
  url: string;
  kind: OverviewGapSourceKind;
  questionCount: number;
  engines: ResearchEngine[];
  actionHint: 'submit_pr' | 'community_draft' | 'inspect';
}

function inferDisplayHost(host: string, title: string, url: string): string {
  if (host) return host;
  const hay = `${title} ${url}`.toLowerCase();
  if (/\breddit\b|(?:^|[\s·/])r\/[a-z0-9_]+/i.test(hay)) return 'reddit.com';
  if (/\byoutube\b|watch on youtube/i.test(hay)) return 'youtube.com';
  if (/hacker news|news\.ycombinator/i.test(hay)) return 'news.ycombinator.com';
  return 'web';
}

function classifyOverviewGapKind(
  title: string,
  url: string,
  host: string,
): OverviewGapSourceKind {
  const hay = `${title} ${url} ${host}`.toLowerCase();
  if (
    host === 'github.com' &&
    /\/(?:awesome-[^/]+|[^/]*awesome[^/]*|[^/]*curated[^/]*)/i.test(url)
  ) {
    return 'awesome';
  }
  if (
    /\breddit\b|(?:^|[\s·/])r\/[a-z0-9_]+|news\.ycombinator\.com|hacker news|\bdev\.to\b|stackoverflow\.com|\/discussions/i.test(
      hay,
    )
  ) {
    return 'community';
  }
  if (
    /\bbest\b|\btop\s+\d+|\balternatives?\b|\bcompared\b|\bcomparison\b|\bvs\.?\b|\bhow to\b|\bguide\b|watch on youtube/i.test(
      hay,
    )
  ) {
    return 'roundup';
  }
  return 'competitor';
}

function cleanGapTitle(rawTitle: string, url: string, host: string): string {
  const trimmed = rawTitle.replace(/\s+/g, ' ').trim();
  if (host === 'github.com') {
    const gh = parseGitHubRepoUrl(url, { allowSubpaths: true });
    if (gh) return `${gh.owner}/${gh.repo}`;
  }
  if (/^github repository$/i.test(trimmed) && host) return host;
  const readable = humanizeCitedPageTitle(trimmed, url, host);
  return readable.length > 74 ? `${readable.slice(0, 73).trimEnd()}…` : readable;
}

/**
 * Extracts a Peec-style Top-N external citation gap table for Overview:
 * prioritizes actionable third-party targets (Awesome lists, community threads,
 * roundup guides) alongside top cited competitor domains/repos.
 */
export function extractOverviewGapSources(
  batch: ResearchBatch | null | undefined,
  project?: { repositoryUrl?: string | null; siteUrl?: string | null } | null,
  options?: {
    engine?: 'all' | ResearchEngine;
    language?: 'en' | 'zh';
    limit?: number;
  },
): OverviewGapSource[] {
  if (!batch?.questions?.length) return [];

  const limit = Math.max(1, options?.limit ?? 5);
  const targetEngine = options?.engine ?? 'all';
  const engines = targetEngine === 'all' ? getBatchResearchEngines(batch) : [targetEngine];
  const language = options?.language;
  const ownedProject = project ? { repositoryUrl: project.repositoryUrl ?? '', siteUrl: project.siteUrl ?? '' } : null;
  const audits = batch.answerAudits ?? [];
  if (!audits.length) return [];

  const isMissedObservation = (questionId: string, obs: ResearchObservation): boolean => {
    const evPath = obs.answerPath ?? obs.evidencePath;
    const matched = audits.filter(
      (a) =>
        a.projectId === batch.projectId &&
        a.batchId === batch.id &&
        a.questionId === questionId &&
        a.engine === obs.engine &&
        a.language === obs.language &&
        a.recordedAt === obs.recordedAt &&
        a.evidencePath === evPath,
    );
    return matched.length === 1 && matched[0].mention === 'no';
  };

  const map = new Map<
    string,
    {
      key: string;
      title: string;
      subtitle: string;
      url: string;
      kind: OverviewGapSourceKind;
      questionIds: Set<string>;
      engines: Set<ResearchEngine>;
      totalHits: number;
    }
  >();

  for (const question of batch.questions) {
    for (const engine of engines) {
      const matching = question.observations.filter(
        (obs) => obs.engine === engine && obs.entryType === 'web_answer' && (!language || obs.language === language),
      );
      const pool = matching.length > 0
        ? matching
        : question.observations.filter((obs) => obs.engine === engine && obs.entryType === 'web_answer');
      const missedPool = pool.filter((obs) => isMissedObservation(question.id, obs));
      if (!missedPool.length) continue;

      const seenInQuestion = new Set<string>();
      for (const obs of missedPool) {
        for (const ref of obs.sources ?? []) {
        const rawTitle = (ref?.title ?? '').replace(/\s+/g, ' ').trim();
        if (!rawTitle || !isUsefulOutreachTitle(rawTitle)) continue;
        const normalized = normalizeOutreachSourceUrl(ref.url ?? '');
        if (!normalized) continue;
        if (ownedProject && isProjectOwnedUrl(normalized.url, ownedProject)) continue;

        const gh = normalized.host === 'github.com' ? parseGitHubRepoUrl(normalized.url, { allowSubpaths: true }) : null;
        const displayHost = inferDisplayHost(normalized.host, rawTitle, normalized.url);
        const kind = classifyOverviewGapKind(rawTitle, normalized.url, normalized.host);
        const title = cleanGapTitle(rawTitle, normalized.url, normalized.host);

        let dedupKey: string;
        if (gh) {
          dedupKey = gh.key;
        } else if (kind === 'competitor' && normalized.host) {
          dedupKey = `host:${normalized.host}`;
        } else {
          dedupKey = `page:${displayHost}:${title.toLowerCase().slice(0, 56)}`;
        }
        if (seenInQuestion.has(dedupKey)) continue;
        seenInQuestion.add(dedupKey);

        const subtitle = gh ? 'github.com' : displayHost;

        const existing = map.get(dedupKey);
        if (!existing) {
          map.set(dedupKey, {
            key: dedupKey,
            title: kind === 'competitor' && !gh && normalized.host ? normalized.host : title,
            subtitle,
            url: gh ? gh.url : normalized.url,
            kind,
            questionIds: new Set([question.id]),
            engines: new Set([engine]),
            totalHits: 1,
          });
        } else {
          existing.questionIds.add(question.id);
          existing.engines.add(engine);
          existing.totalHits += 1;
          if (!existing.subtitle || existing.subtitle === 'web') {
            existing.subtitle = subtitle;
          }
          if (existing.url.includes('google.com/goto') && !normalized.url.includes('google.com/goto')) {
            existing.url = normalized.url;
          }
        }
        }
      }
    }
  }

  const kindPriority: Record<OverviewGapSourceKind, number> = {
    awesome: 4,
    community: 3,
    roundup: 2,
    competitor: 1,
  };

  return [...map.values()]
    .sort(
      (a, b) =>
        kindPriority[b.kind] - kindPriority[a.kind] ||
        b.questionIds.size - a.questionIds.size ||
        b.engines.size - a.engines.size ||
        b.totalHits - a.totalHits ||
        a.title.localeCompare(b.title),
    )
    .slice(0, limit)
    .map((entry) => ({
      key: entry.key,
      title: entry.title,
      subtitle: entry.subtitle,
      url: entry.url,
      kind: entry.kind,
      questionCount: entry.questionIds.size,
      engines: [...entry.engines],
      actionHint:
        entry.kind === 'awesome'
          ? 'submit_pr'
          : entry.kind === 'community'
            ? 'community_draft'
            : 'inspect',
    }));
}

export function observationTime(observation: Pick<ResearchObservation, 'collectedAt' | 'recordedAt'>): number {
  for (const value of [observation.collectedAt, observation.recordedAt]) {
    if (!value) continue;
    const exact = Date.parse(value);
    if (Number.isFinite(exact)) return exact;
    // Imported records can describe an observation window in prose. Use its
    // dated prefix for ordering while preserving the original uncertainty text.
    const prefix = value.match(
      /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2}))?/,
    );
    if (prefix) return Date.parse(`${prefix[1]}T${prefix[2] || '00:00:00'}Z`);
  }
  return Number.NEGATIVE_INFINITY;
}

export function getLatestResearchObservation(
  observations: ResearchObservation[],
): ResearchObservation | undefined {
  return observations.reduce<ResearchObservation | undefined>(
    (latest, observation) =>
      !latest || observationTime(observation) >= observationTime(latest)
        ? observation
        : latest,
    undefined,
  );
}

export function getResearchRows(
  batch: ResearchBatch,
  filters: ResearchFilter,
  options: { includeHistory?: boolean } = {},
): ResearchRow[] {
  const engines: ResearchRow['engine'][] =
    filters.engine === 'all'
      ? getBatchResearchEngines(batch)
      : [filters.engine];
  const rows: ResearchRow[] = [];

  for (const question of batch.questions) {
    const brand = isBrandQuestion(question);
    if (filters.kind === 'brand' && !brand) continue;
    if (filters.kind === 'discovery' && brand) continue;

    for (const engine of engines) {
      const prefix = `${batch.id}:${question.id}:${engine}:${filters.language}`;
      const matching = question.observations.flatMap((observation, index) =>
        observation.engine === engine &&
        observation.language === filters.language
          ? [{ key: `${prefix}:${index}`, question, engine, observation }]
          : [],
      );
      // A missing record is a display row, never a synthetic observation.
      if (matching.length) {
        // Appended observations retain their original indices for saved links.
        // Current statistics use one latest record per question/language/entry.
        const latest = getLatestResearchObservation(
          matching.map((row) => row.observation),
        );
        rows.push(
          ...(options.includeHistory
            ? matching
            : [matching.findLast((row) => row.observation === latest)!]),
        );
      } else rows.push({ key: `${prefix}:unmeasured`, question, engine });
    }
  }

  return rows.filter(
    (row) =>
      filters.result === 'all' ||
      (row.observation?.status ?? 'unmeasured') === filters.result,
  );
}

export function getResearchMetrics(rows: ResearchRow[]): {
  completed: number;
  found: number;
  unmeasured: number;
  measuredQuestions: number;
  coveredQuestions: number;
  totalQuestions: number;
  rate: number | null;
} {
  let completed = 0;
  let found = 0;
  const questions = new Set<string>();
  const measuredQuestions = new Set<string>();
  const coveredQuestions = new Set<string>();

  for (const row of rows) {
    questions.add(row.question.id);
    if (!row.observation) continue;
    completed += 1;
    measuredQuestions.add(row.question.id);
    if (row.observation.status === 'found') {
      found += 1;
      coveredQuestions.add(row.question.id);
    }
  }

  return {
    completed,
    found,
    unmeasured: rows.length - completed,
    measuredQuestions: measuredQuestions.size,
    coveredQuestions: coveredQuestions.size,
    totalQuestions: questions.size,
    rate: completed ? (found / completed) * 100 : null,
  };
}
