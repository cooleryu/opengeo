/**
 * App-side entry to the audit core shared with the standalone skill.
 *
 * The skill folder (`plugin/skills/ai-search-visibility-check/`) is the single source of truth:
 * the app imports the same pure, dependency-free modules that the skill's `opengeo-audit.mjs` CLI
 * runs, and their JSDoc types are re-exported here, so a lesson learned in a client audit is one
 * edit that both sides pick up. Only this file knows the relative path into the skill folder.
 */

import type {
  ForensicsCoverage as SummaryCoverage,
  ForensicsFlag as SummaryFlag,
  PageForensicsResult as SummarySource,
} from '../../../../plugin/skills/ai-search-visibility-check/scripts/page-forensics.mjs';

export {
  analyzePage,
  FORENSICS_FLAG_CODES,
  hasStaticPricePlaceholder,
  pageUrlKey,
} from '../../../../plugin/skills/ai-search-visibility-check/scripts/page-forensics.mjs';
export type {
  AnalyzePageInput,
  EntityMention,
  EntityMentionContext,
  ForensicsCoverage,
  ForensicsFlag,
  ForensicsFlagCode,
  HreflangLink,
  PageForensicsResult,
  PageHead,
} from '../../../../plugin/skills/ai-search-visibility-check/scripts/page-forensics.mjs';

export {
  AUDIT_ASSERTION_CHECKS,
  AUDIT_ENGINES,
  AUDIT_EVIDENCE_KINDS,
  AUDIT_LEVERS,
  AUDIT_ORIGINS,
  AUDIT_SCHEMA_VERSION,
  CRITIC_REASONS,
  CRITIC_VERDICTS,
  DEFAULT_BRIEF_LABELS,
  DEFAULT_RETEST_AFTER_DAYS,
  renderAuditBrief,
  validateAudit,
} from '../../../../plugin/skills/ai-search-visibility-check/scripts/audit-report.mjs';
export type {
  AuditAssertion,
  AuditAssertionCheck,
  AuditBriefLabels,
  AuditDeliverables,
  AuditEngine,
  AuditEvidence,
  AuditEvidenceKind,
  AuditFile,
  AuditFinding,
  AuditLever,
  AuditOrigin,
  AuditProvenance,
  AuditValidation,
  CriticReason,
  CriticReview,
  CriticVerdict,
} from '../../../../plugin/skills/ai-search-visibility-check/scripts/audit-report.mjs';

/** File name of the critic checklist, read with `readSharedSkillReference()` from `../agent-files`. */
export const AUDIT_CRITIC_REFERENCE = 'critic.md';

/** A page check cut down to what a reviewer compares across pages; small enough to store and prompt. */
export interface ForensicsSummary {
  url: string;
  title: string;
  h1: string[];
  jsonLdTypes: string[];
  wordCount: { static: number; rendered: number | null };
  flags: SummaryFlag[];
  coverage: SummaryCoverage;
}

export function summarizeForensics(result: SummarySource): ForensicsSummary {
  return {
    url: result.url,
    title: result.head.title,
    h1: result.h1,
    jsonLdTypes: result.jsonLdTypes,
    wordCount: result.wordCount,
    flags: result.flags,
    coverage: result.coverage,
  };
}

const CODE_REPO_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);

const SHARED_MULTI_TENANT_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'gist.github.com',
  'gitlab.com',
  'bitbucket.org',
  'reddit.com',
  'old.reddit.com',
  'dev.to',
  'medium.com',
  'news.ycombinator.com',
  'youtube.com',
  'youtu.be',
  'substack.com',
  'linkedin.com',
  'x.com',
  'twitter.com',
  'wikipedia.org',
  'en.wikipedia.org',
  'npmjs.com',
  'npm.im',
  'pypi.org',
  'crates.io',
  'producthunt.com',
  'alternativeto.net',
  'g2.com',
  'capterra.com',
  'trustpilot.com',
  'stackoverflow.com',
  'schema.org',
  'w3.org',
  'creativecommons.org',
  'opensource.org',
  'spdx.org',
]);

interface ParsedLinkTarget {
  /** Canonical comparison target: either `repo:github.com/owner/repo` or `host:domain.tld`. */
  kind: 'repo' | 'host';
  host: string;
  repoSlug?: string;
  display: string;
}

function parseLinkTarget(raw: string): ParsedLinkTarget | null {
  const trimmed = raw.trim().replace(/[.,;:!?]+$/, '');
  if (!trimmed) return null;

  // Bare `owner/repo` shorthand in rivalDomains/ownDomains
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed) && !trimmed.includes('.com') && !trimmed.includes('.ai') && !trimmed.includes('.io')) {
    const [owner, repoRaw] = trimmed.toLowerCase().split('/');
    const repo = repoRaw.replace(/\.git$/i, '');
    if (owner && repo) {
      const slug = `github.com/${owner}/${repo}`;
      return { kind: 'repo', host: 'github.com', repoSlug: slug, display: slug };
    }
  }

  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(trimmed)
      ? `https://${trimmed}`
      : '';
  if (!candidate) return null;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host || !host.includes('.')) return null;

    if (CODE_REPO_HOSTS.has(host)) {
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length >= 2) {
        const owner = parts[0].toLowerCase();
        const repo = parts[1].toLowerCase().replace(/\.git$/i, '');
        if (owner && repo && owner !== 'topics' && owner !== 'orgs' && owner !== 'search') {
          const slug = `${host}/${owner}/${repo}`;
          return { kind: 'repo', host, repoSlug: slug, display: slug };
        }
      }
      return null;
    }

    if (SHARED_MULTI_TENANT_HOSTS.has(host)) return null;
    return { kind: 'host', host, display: host };
  } catch {
    return null;
  }
}

export function extractOutboundUrls(text: string): string[] {
  if (!text) return [];
  const urls: string[] = [];
  for (const m of text.matchAll(/\[[^\]]*\]\(\s*(https?:\/\/[^\s)]+)(?:\s+[^)]*)?\)/gi)) {
    if (m[1]) urls.push(m[1]);
  }
  for (const m of text.matchAll(/\bhref\s*=\s*["'](https?:\/\/[^"'\s>]+)["']/gi)) {
    if (m[1]) urls.push(m[1]);
  }
  for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]}`]+/gi)) {
    if (m[0]) urls.push(m[0]);
  }
  return urls;
}

function matchesDomainTarget(candidate: ParsedLinkTarget, rule: ParsedLinkTarget): boolean {
  if (rule.kind === 'repo') {
    return candidate.kind === 'repo' && candidate.repoSlug === rule.repoSlug;
  }
  if (candidate.kind !== 'host') return false;
  return candidate.host === rule.host || candidate.host.endsWith(`.${rule.host}`);
}

function extractRegistrableDomainAndStem(
  host: string,
): { registrableDomain: string; stem: string } | null {
  const parts = host.toLowerCase().split('.').filter(Boolean);
  if (parts.length < 2) return null;
  const tld = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  const isCompoundCcTld =
    parts.length >= 3 &&
    tld.length === 2 &&
    /^(?:co|com|org|net|gov|edu|ac)$/.test(secondLast);
  if (isCompoundCcTld) {
    const rawStem = parts[parts.length - 3];
    return {
      registrableDomain: `${rawStem}.${secondLast}.${tld}`,
      stem: rawStem.replace(/[^a-z0-9]+/g, ''),
    };
  }
  return {
    registrableDomain: `${secondLast}.${tld}`,
    stem: secondLast.replace(/[^a-z0-9]+/g, ''),
  };
}

/**
 * Infers additional commercial rival domains from known rival product names when those names
 * match the registrable host stem of an outbound URL in `candidateTexts` or `candidateUrls`
 * (e.g. rival `"Profound"` -> `tryprofound.com`, `"Otterly AI"` -> `otterly.ai`), ignoring
 * shared multi-tenant hosts and `ownDomains`.
 */
export function deriveRivalDomainsFromNames(
  rivalNames: readonly string[],
  candidateTextsOrUrls: readonly string[],
  ownDomains: readonly string[] = [],
): string[] {
  const stems = rivalNames
    .map((raw) =>
      raw
        .toLowerCase()
        .replace(/\b(?:ai|io|hq|app|co|inc|labs|software|tool|tools)\b/g, ' ')
        .replace(/[^a-z0-9]+/g, ''),
    )
    .filter((stem) => stem.length >= 4);
  if (!stems.length) return [];

  const ownRules = ownDomains.map(parseLinkTarget).filter((t): t is ParsedLinkTarget => Boolean(t));
  const derived = new Set<string>();
  for (const chunk of candidateTextsOrUrls) {
    for (const rawUrl of extractOutboundUrls(chunk).concat(/^https?:\/\//i.test(chunk.trim()) ? [chunk.trim()] : [])) {
      const target = parseLinkTarget(rawUrl);
      if (!target || target.kind !== 'host') continue;
      if (ownRules.some((own) => matchesDomainTarget(target, own))) continue;
      const reg = extractRegistrableDomainAndStem(target.host);
      if (!reg || reg.stem.length < 4) continue;
      if (stems.some((stem) => reg.stem === stem || reg.stem.includes(stem))) {
        derived.add(reg.registrableDomain);
      }
    }
  }
  return [...derived];
}

/**
 * Extracts competitor hosts (or `github.com/owner/repo` rival repo slugs) newly linked in
 * `afterText` via bare URLs, HTML `href=`, or Markdown links that were NOT already linked in
 * `beforeText`, ignoring `ownDomains` and shared multi-tenant hosts unless `owner/repo`
 * matches a known rival repository.
 */
export function findAddedCompetitorLinks(
  beforeText: string,
  afterText: string,
  rivalDomains: readonly string[],
  ownDomains: readonly string[] = [],
): string[] {
  if (!afterText || !rivalDomains.length) return [];

  const rivalRules = rivalDomains
    .map(parseLinkTarget)
    .filter((t): t is ParsedLinkTarget => Boolean(t));
  if (!rivalRules.length) return [];

  const ownRules = ownDomains
    .map(parseLinkTarget)
    .filter((t): t is ParsedLinkTarget => Boolean(t));

  const beforeTargets = extractOutboundUrls(beforeText)
    .map(parseLinkTarget)
    .filter((t): t is ParsedLinkTarget => Boolean(t));

  const existingDisplays = new Set(beforeTargets.map((t) => t.display));
  const existingMatchedRules = new Set<string>();
  for (const bt of beforeTargets) {
    for (const rule of rivalRules) {
      if (matchesDomainTarget(bt, rule)) {
        existingMatchedRules.add(`${rule.kind}:${rule.display}`);
      }
    }
  }

  const added: string[] = [];
  const seen = new Set<string>();
  for (const rawUrl of extractOutboundUrls(afterText)) {
    const target = parseLinkTarget(rawUrl);
    if (!target) continue;
    if (ownRules.some((own) => matchesDomainTarget(target, own))) continue;
    if (existingDisplays.has(target.display)) continue;

    const matchedRule = rivalRules.find((rule) => matchesDomainTarget(target, rule));
    if (!matchedRule) continue;
    if (existingMatchedRules.has(`${matchedRule.kind}:${matchedRule.display}`)) continue;

    if (!seen.has(target.display)) {
      seen.add(target.display);
      added.push(target.display);
    }
  }

  return added;
}

/** Finds unresolved `[TODO: ...]` owner-fact placeholders that must be filled or removed before publishing. */
export function findUnresolvedTodoMarkers(text: string): string[] {
  if (!text) return [];
  const hits: string[] = [];
  for (const m of text.matchAll(/\[\s*TODO\s*:[^\]\n]{0,240}\]?/gi)) {
    const cleaned = m[0].trim();
    if (cleaned && !hits.includes(cleaned)) hits.push(cleaned);
  }
  return hits;
}
