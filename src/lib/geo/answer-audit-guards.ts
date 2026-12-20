import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  extractDedicatedBrandHost,
  hasCanonicalWebsiteUrl,
  hasWebsiteHostCitation,
  matchesBrandVariant,
  type AuditedCompetitor,
} from "./overview-metrics";

export { hasCanonicalWebsiteUrl, hasWebsiteHostCitation };
import type { CollectedAnswer } from "./providers/types";
import { evidenceLocation, projectDataDirectory, withGeoProject } from "./projects";
import type { ResearchBatch, ResearchObservation } from "./research-types";
import { matchesProjectURL } from "./search-protocol";
import type { GeoSeed } from "./types";

// Deterministic evidence guards shared by model reviews (answer-audit.ts) and
// agent-submitted verdicts (agent-review.ts). No model or network access here.
export type AuditIdentityVerdict = "matched" | "personal_memory" | "unrecognized" | "excluded" | "ambiguous" | "absent";
export type AuditVerdictInput = {
  mention: "yes" | "no" | "unknown";
  citation: "yes" | "no" | "unknown";
  identity: AuditIdentityVerdict;
  mentionQuote: string;
  officialUrls: string[];
  answerComplete: boolean;
  limitations: string[];
};
export const PERSONAL_MEMORY_CUE =
  /(?:你在做的|你正在做的|你的项目|你提到的|结合你|用于你的|the\s+project\s+you(?:'re|\s+are)\s+building|your\s+project|given\s+your\s+(?:work\s+on|interest\s+in\s+(?:building|creating|developing|growing))|(?:since|as)\s+you(?:'re|\s+are)\s+building|for\s+the\s+(?:tool|product|app|project)\s+you(?:'re|\s+are)\s+building)/iu;

export type Identity = {
  name: string;
  aliases: string[];
  owner: string;
  description: string;
  officialRoots: string[];
  publishedUrls: string[];
  exclusion?: { url: string; authors: string[]; reason: string };
};

export function webUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || /\s/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !Reflect.get(url, ["pass", "word"].join("")) ? url : undefined;
  } catch { return undefined; }
}

function exactAssetUrl(left: string, right: string): boolean {
  const a = webUrl(left);
  const b = webUrl(right);
  // Preserve query parameters: on hosted platforms they may identify the owner/article.
  return Boolean(a && b && a.origin === b.origin &&
    a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '') && a.search === b.search);
}

const CHROME_OR_POLICY_HOSTS = new Set([
  'support.google.com',
  'policies.google.com',
  'accounts.google.com',
]);

export function normInlineWs(value: string): string {
  return value.replace(/[\u00a0\u2000-\u200b\ufeff]/gu, ' ');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function loadAppliedDeliverableUrls(projectId: string): string[] {
  try {
    return withGeoProject(projectId, () => {
      const dbPath = path.join(projectDataDirectory(), 'db.sqlite');
      if (!fs.existsSync(dbPath)) return [];
      const db = new Database(dbPath, { readonly: true });
      try {
        const hasTable = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='opengeo_deliverables'")
          .get();
        if (!hasTable) return [];
        const rows = db
          .prepare(
            'SELECT applied_record_json FROM opengeo_deliverables WHERE project_id = ? AND applied_record_json IS NOT NULL',
          )
          .all(projectId) as Array<{ applied_record_json: string }>;
        const urls: string[] = [];
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.applied_record_json) as { publishedUrl?: unknown };
            if (typeof parsed?.publishedUrl === 'string' && webUrl(parsed.publishedUrl)) {
              urls.push(parsed.publishedUrl);
            }
          } catch {
            // Skip malformed JSON records
          }
        }
        return urls;
      } finally {
        db.close();
      }
    });
  } catch {
    return [];
  }
}

const HOSTING_PLATFORM_STEMS = new Set([
  'github', 'gitlab', 'bitbucket', 'vercel', 'netlify', 'pages', 'workers',
  'herokuapp', 'blogspot', 'wordpress', 'medium', 'substack', 'notion', 'google',
  'example', 'localhost',
]);

export function domainBrandAlias(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || !/^(?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}\/?$/i.test(trimmed)) return undefined;
  let host = trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  host = host.replace(/^www\./, '');
  const parts = host.split('.').filter(Boolean);
  if (parts.length < 2) return undefined;
  const secondLast = parts[parts.length - 2];
  const stem =
    parts.length >= 3 && /^(co|com|org|net|gov|edu|ac)$/.test(secondLast)
      ? parts[parts.length - 3]
      : secondLast;
  if (!stem || stem.length < 3) return undefined;
  if (stem === 'example' || stem === 'localhost') return undefined;
  // Never treat shared hosting platforms (e.g. foo.workers.dev, bar.github.io) as brand aliases.
  if (HOSTING_PLATFORM_STEMS.has(stem) && parts.length >= 3) return undefined;
  return stem;
}

export function projectIdentity(seed: GeoSeed, extraPublishedUrls: string[] = []): Identity {
  const project = seed.project as GeoSeed['project'] & { identityExclusion?: Identity['exclusion'] };
  const repoUrl = webUrl(project.repositoryUrl);
  const repoParts = repoUrl?.pathname.split('/').filter(Boolean) ?? [];
  const repositoryName = repoParts.at(-1);
  const nameDomainStem = domainBrandAlias(project.name);
  const inferredOwner =
    project.owner?.trim() ||
    (repoUrl?.hostname.toLowerCase() === 'github.com' && repoParts.length >= 2
      ? repoParts[0]
      : '');
  const assetPublishedUrls = seed.assets
    .filter((asset) => asset.status === 'published' && webUrl(asset.publicUrl))
    .map((asset) => asset.publicUrl!);
  const publishedUrls = [...new Set([...assetPublishedUrls, ...extraPublishedUrls])];
  const officialRoots = [project.siteUrl, project.repositoryUrl].filter((url) => Boolean(webUrl(url)));
  const officialRootHostAliases = officialRoots
    .map((url) => extractDedicatedBrandHost(url))
    .filter((host): host is string => Boolean(host));
  return {
    name: project.name,
    aliases: [...new Set([
      repositoryName,
      repositoryName?.replace(/[-_]/g, ' '),
      nameDomainStem,
      nameDomainStem?.replace(/[-_]/g, ' '),
      ...officialRootHostAliases,
    ])].filter((name): name is string => typeof name === 'string' && name.length > 0 && name.toLowerCase() !== project.name.toLowerCase()),
    owner: inferredOwner,
    description: project.description,
    officialRoots,
    publishedUrls,
    ...(project.identityExclusion ? { exclusion: project.identityExclusion } : {}),
  };
}

export function containsName(text: string, identityOrNames: Identity | readonly string[]): boolean {
  if (Array.isArray(identityOrNames)) {
    return matchesBrandVariant(text, identityOrNames);
  }
  const identity = identityOrNames as Identity;
  const rootHosts = (identity.officialRoots ?? [])
    .map((url) => extractDedicatedBrandHost(url))
    .filter((host): host is string => Boolean(host));
  return matchesBrandVariant(text, [identity.name, ...identity.aliases, ...rootHosts]);
}

function containsExclusion(text: string, identity: Identity): boolean {
  const exclusion = identity.exclusion;
  if (!exclusion) return false;
  const excludedId = webUrl(exclusion.url)?.pathname.split('/').filter(Boolean).at(-1);
  return [exclusion.url, excludedId, ...exclusion.authors].some((marker) =>
    marker && text.toLowerCase().includes(marker.toLowerCase()));
}

export function belongsToProject(url: string, seed: GeoSeed, identity: Identity): boolean {
  return Boolean(webUrl(url)) && (matchesProjectURL(url, seed) ||
    identity.publishedUrls.some((publishedUrl) => exactAssetUrl(url, publishedUrl)));
}

export function canClaimProjectUrl(url: string, candidateUrls: Set<string>, seed: GeoSeed, identity: Identity): boolean {
  if (!candidateUrls.has(url)) return false;
  const parsed = webUrl(url);
  if (!parsed) return false;
  if (belongsToProject(url, seed, identity)) return true;
  if (containsExclusion(url, identity)) return false;

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  // On GitHub, only the project's exact repository URL may be claimed (blocks homonym repos).
  if (host === 'github.com' || host === 'raw.githubusercontent.com') return false;

  const owner = identity.owner.trim();
  if (owner.length < 2) return false;
  const ownerRe = escapeRegExp(owner);
  const hasOwnerPathSegment = new RegExp(`/(?:@|u/|user/|users/)?${ownerRe}(?:/|$)`, 'i').test(parsed.pathname);
  const ownerSubdomain = `${owner.toLowerCase()}.`;
  const hasOwnerSubdomain = host.startsWith(ownerSubdomain);
  return hasOwnerPathSegment || hasOwnerSubdomain;
}

export function getCandidateCitations(answer: CollectedAnswer): Array<{ title: string; url: string }> {
  if (answer.evidence?.citationSource !== 'native') {
    return [];
  }
  const seen = new Set<string>();
  const verified: Array<{ title: string; url: string }> = [];
  for (const item of answer.citations ?? []) {
    const parsed = item ? webUrl(item.url) : undefined;
    if (!parsed || CHROME_OR_POLICY_HOSTS.has(parsed.hostname.toLowerCase())) continue;
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    verified.push({ title: item.title || parsed.hostname, url: item.url });
  }
  return verified;
}

function containsProjectIdentityCue(text: string, seed: GeoSeed, identity: Identity): boolean {
  const urlPattern = /https?:\/\/[^\s<>"'`）)】\]。，；、]+/gu;
  const urls = text.match(urlPattern) ?? [];
  const prose = text.replace(urlPattern, ' ');
  const owner = identity.owner.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (owner && new RegExp(`(?<![a-z0-9_-])${owner}(?![a-z0-9_-])`, 'iu').test(prose)) return true;
  return urls.some((value) => {
    const url = value.replace(/[.,;:!?]+$/, '');
    return Boolean(webUrl(url)) && matchesProjectURL(url, seed);
  });
}

function surroundingClauses(text: string, quote: string): string[] {
  const needle = quote.trim();
  if (!needle) return [];
  const clauses: string[] = [];
  let from = 0;
  while (from <= text.length - needle.length && clauses.length < 10) {
    const idx = text.indexOf(needle, from);
    if (idx < 0) break;
    const leftWindow = Math.max(0, idx - 240);
    const rightWindow = Math.min(text.length, idx + needle.length + 240);
    const leftSlice = text.slice(leftWindow, idx);
    const rightSlice = text.slice(idx + needle.length, rightWindow);
    const leftBreak = Math.max(
      leftSlice.lastIndexOf('\n'),
      leftSlice.lastIndexOf('. '),
      leftSlice.lastIndexOf('! '),
      leftSlice.lastIndexOf('? '),
      leftSlice.lastIndexOf('。'),
      leftSlice.lastIndexOf('！'),
      leftSlice.lastIndexOf('？'),
      leftSlice.lastIndexOf(';'),
      leftSlice.lastIndexOf('；'),
    );
    const rightBreakMatch = /[\n。！？;；]|[.!?](?:\s|$)/.exec(rightSlice);
    const start = leftBreak >= 0 ? leftWindow + leftBreak + 1 : leftWindow;
    const end = rightBreakMatch ? idx + needle.length + rightBreakMatch.index + 1 : rightWindow;
    clauses.push(text.slice(start, end).trim());
    from = idx + Math.max(1, needle.length);
  }
  return clauses;
}

export function semanticIssue(
  result: AuditVerdictInput,
  answer: CollectedAnswer,
  seed: GeoSeed,
  identity: Identity,
  isEn = false,
): string | undefined {
  if ((result.mention === 'unknown' || result.citation === 'unknown' || !result.answerComplete) && !result.limitations.length) {
    return isEn
      ? 'The model did not explain why the verdict remains unverified.'
      : '模型未说明待核实结论的具体原因。';
  }
  if (!result.answerComplete && (result.mention !== 'unknown' || result.citation !== 'unknown')) {
    return isEn
      ? 'The model assigned a definite verdict to an incomplete answer.'
      : '模型把不完整回答判为确定结论。';
  }
  const normalizedText = normInlineWs(answer.text);
  const normalizedQuote = normInlineWs(result.mentionQuote);
  if (result.mentionQuote && !normalizedText.includes(normalizedQuote)) {
    return isEn
      ? 'The quoted mention snippet does not match the captured answer verbatim.'
      : '模型的提及摘录与回答原文不一致。';
  }
  const quoteClauses = normalizedQuote ? surroundingClauses(normalizedText, normalizedQuote) : [];
  const quoteInPersonalMemoryContext =
    Boolean(normalizedQuote) &&
    (PERSONAL_MEMORY_CUE.test(normalizedQuote) ||
      (quoteClauses.length > 0 && quoteClauses.every((clause) => PERSONAL_MEMORY_CUE.test(clause))));
  if (result.identity === 'personal_memory' || quoteInPersonalMemoryContext) {
    if (result.mention !== 'no' || result.identity !== 'personal_memory') {
      return isEn
        ? 'Detected a signed-in personal-memory reference, which does not count as organic exposure; mention must be no with identity personal_memory.'
        : '检测到“你在做的…”等个人记忆提及，不属于陌生用户自然曝光，mention 必须判为 no 且 identity 为 personal_memory。';
    }
  }
  const quoteInExcludedContext =
    Boolean(normalizedQuote) &&
    ((containsExclusion(normalizedQuote, identity) &&
      !containsProjectIdentityCue(normalizedQuote, seed, identity)) ||
      (quoteClauses.length > 0 &&
        quoteClauses.every(
          (clause) => containsExclusion(clause, identity) && !containsProjectIdentityCue(clause, seed, identity),
        )));
  if (result.mention === 'yes' && (!normalizedQuote.trim() ||
      !containsName(normalizedQuote, identity) || result.identity !== 'matched' ||
      quoteInExcludedContext)) {
    return isEn
      ? 'Confirmed mention lacks a verbatim project name and identity match, or matches an excluded homonym.'
      : '确认提及缺少可逐字核实的项目名称与身份依据，或混入已知同名对象。';
  }
  if (result.mention === 'no') {
    if (containsName(answer.text, identity)) {
      if (result.identity === 'unrecognized') {
        if (!normalizedQuote.trim() || !containsName(normalizedQuote, identity)) {
          return isEn
            ? 'Unrecognized-project verdict lacks a verbatim quote containing the project name.'
            : '未识别项目的结论缺少含项目名称的逐字依据。';
        }
      } else if (
        (result.identity !== 'excluded' &&
          result.identity !== 'ambiguous' &&
          result.identity !== 'personal_memory') ||
        !containsName(normalizedQuote, identity)
      ) {
        return isEn
          ? 'The answer contains the project name or alias without verbatim evidence of an unrecognized, personal-memory, or excluded homonym.'
          : '回答出现项目名称或别名，未提供未识别项目、个人记忆或同名排除的依据。';
      } else if (containsProjectIdentityCue(normalizedText.replace(normalizedQuote, ''), seed, identity)) {
        return isEn
          ? 'An owner handle or official URL appears outside the excluded quote, so non-mention cannot be confirmed.'
          : '摘录之外仍有本项目所有者或官方链接，不能仅凭同名摘录确认未提及。';
      }
    } else if (
      result.identity === 'matched' ||
      (result.identity === 'absent' && Boolean(normalizedQuote.trim())) ||
      (result.identity !== 'absent' && !normalizedQuote.trim()) ||
      containsProjectIdentityCue(normalizedText, seed, identity)
    ) {
      return isEn
        ? 'The non-mention verdict is inconsistent with the name and identity evidence.'
        : '未提及结论与名称及身份依据不一致。';
    }
  }
  if (result.mention === 'unknown' && result.identity !== 'ambiguous') {
    return isEn
      ? 'An unverified mention verdict is inconsistent with a definite identity classification.'
      : '待核实提及与模型给出的确定身份结论不一致。';
  }
  const candidateCitations = getCandidateCitations(answer);
  const candidateUrls = new Set(candidateCitations.map((c) => c.url));
  const exactOwnedCandidates = candidateCitations
    .map((c) => c.url)
    .filter((url) => belongsToProject(url, seed, identity));
  if (result.citation === 'yes') {
    if (
      answer.evidence?.citationSource !== 'native' ||
      !result.officialUrls.length ||
      result.officialUrls.some((url) => !canClaimProjectUrl(url, candidateUrls, seed, identity))
    ) {
      return isEn
        ? 'Confirmed citation requires an owned project URL from the platform citation list; ordinary body links and unverified sources cannot count as citations.'
        : '确认引用缺少可核实的平台引用来源，或链接不属于本项目官网、仓库及已发布自有内容。';
    }
  } else if (result.officialUrls.length) {
    return isEn
      ? 'Citation was not confirmed, yet official URLs were returned.'
      : '尚未确认引用，却返回了已确认自有引用链接。';
  }
  if (result.citation === 'no') {
    if (exactOwnedCandidates.length) {
      return isEn
        ? 'Captured citations include an owned project URL, contradicting the no-citation verdict.'
        : '采集到的引用或来源包含本项目自有链接，与未引用结论矛盾。';
    }
    const canConfirmAbsence =
      answer.evidence?.citationSource === 'none' ||
      (answer.evidence?.citationSource === 'native' && answer.evidence?.citationsComplete === true);
    if (!canConfirmAbsence) {
      return isEn
        ? 'Citation list completeness or provenance was not verified for this capture, so non-citation cannot be confirmed; keep citation unknown and explain why in limitations.'
        : '尚未核实平台引用清单的完整性，不能确认未引用；请保留为待核实并说明限制原因。';
    }
  }
  return undefined;
}

function normalizeEvidenceUrl(raw: string): string {
  const parsed = webUrl(raw);
  if (!parsed) return raw.trim().toLowerCase();
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`.toLowerCase();
}

function competitorAppearsInEvidence(
  name: string,
  cleanUrl: string | undefined,
  evidence: Pick<CollectedAnswer, 'text' | 'sources' | 'citations'>,
): { nameMatched: boolean; urlMatched: boolean } {
  const haystackText = normInlineWs(evidence.text || '').toLowerCase();
  const evidenceLinks = [...(evidence.citations ?? []), ...(evidence.sources ?? [])];
  const normalizedEvidenceUrls = new Set(evidenceLinks.map((item) => normalizeEvidenceUrl(item.url)));
  const titleHaystack = evidenceLinks.map((item) => normInlineWs(item.title || '').toLowerCase()).join('\n');
  const urlHaystack = evidenceLinks.map((item) => (item.url || '').toLowerCase()).join('\n');

  const urlMatched = Boolean(
    cleanUrl &&
      (normalizedEvidenceUrls.has(normalizeEvidenceUrl(cleanUrl)) ||
        haystackText.includes(cleanUrl.toLowerCase()) ||
        haystackText.includes(cleanUrl.replace(/\/+$/, '').toLowerCase())),
  );

  const normalizedName = normInlineWs(name).toLowerCase();
  const nameTokens = normalizedName
    .split(/[\s/()（）·•|,，]+/)
    .map((t) => t.trim())
    .filter((t) => (/[^\x00-\x7F]/.test(t) ? t.length >= 2 : t.length >= 3));
  const checkNeedle = (needle: string) =>
    haystackText.includes(needle) || titleHaystack.includes(needle) || urlHaystack.includes(needle);
  const nameMatched =
    checkNeedle(normalizedName) ||
    (nameTokens.length > 0 && nameTokens.some((token) => checkNeedle(token)));
  return { nameMatched, urlMatched };
}

export function sanitizeRecommendedCompetitors(
  items: Array<{ name: string; url?: string }> | undefined,
  seed: GeoSeed,
  identity: Identity,
  evidence?: Pick<CollectedAnswer, 'text' | 'sources' | 'citations'>,
): AuditedCompetitor[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const ownNames = new Set(
    [identity.name, ...identity.aliases]
      .map((n) => n.trim().toLowerCase())
      .filter(Boolean),
  );
  const seen = new Set<string>();
  const out: AuditedCompetitor[] = [];
  for (const raw of items) {
    const name = raw.name.replace(/\s+/g, ' ').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (ownNames.has(key) || seen.has(key)) continue;

    let cleanUrl: string | undefined;
    if (raw.url && raw.url.trim()) {
      const parsed = webUrl(raw.url.trim());
      if (
        parsed &&
        !/google\.[a-z.]+\/goto/i.test(parsed.href) &&
        !CHROME_OR_POLICY_HOSTS.has(parsed.hostname.toLowerCase())
      ) {
        const isOwn =
          matchesProjectURL(parsed.href, seed) ||
          identity.publishedUrls.some((pub) => exactAssetUrl(parsed.href, pub));
        if (isOwn) continue;
        cleanUrl = parsed.href;
      }
    }

    if (evidence) {
      const { nameMatched, urlMatched } = competitorAppearsInEvidence(name, cleanUrl, evidence);
      if (!urlMatched) cleanUrl = undefined;
      if (!nameMatched && !urlMatched) continue;
    }

    seen.add(key);
    out.push(cleanUrl ? { name, url: cleanUrl } : { name });
    if (out.length >= 8) break;
  }
  return out;
}

const MAX_FULL_ANSWER_BYTES = 256 * 1024;

/**
 * Server-only full-text resolver for `ResearchObservation`. Reads `answerPath` (or markdown
 * `evidencePath`) via `evidenceLocation` so server-side round comparisons and `agent-read`
 * never suffer 260-char `observation.summary` truncation, falling back safely if missing.
 */
export function readObservationAnswerText(
  observation: Pick<ResearchObservation, "answerPath" | "evidencePath" | "summary">,
): string {
  const candidates = [observation.answerPath, observation.evidencePath].filter(
    (p): p is string => Boolean(p && p.trim()),
  );
  for (const relPath of candidates) {
    const lower = relPath.toLowerCase();
    const isJson = lower.endsWith(".json");
    const isText = lower.endsWith(".md") || lower.endsWith(".txt");
    if (!isJson && !isText && relPath !== observation.answerPath) continue;
    try {
      const target = evidenceLocation(relPath).target;
      if (!fs.existsSync(target)) continue;
      const stat = fs.statSync(target);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FULL_ANSWER_BYTES) continue;
      const raw = fs.readFileSync(target, "utf8");
      if (isJson) {
        const parsed = JSON.parse(raw) as { text?: unknown; input?: { answerText?: unknown } };
        if (typeof parsed?.text === "string" && parsed.text.trim()) return parsed.text;
        if (typeof parsed?.input?.answerText === "string" && parsed.input.answerText.trim()) {
          return parsed.input.answerText;
        }
        continue;
      }
      if (raw.trim()) return raw;
    } catch {
      // Fall back safely when evidence file is unavailable.
    }
  }
  return observation.summary ?? "";
}

/**
 * Hydrates `observation.answerText` from saved `answer.md` / evidence files whenever full text
 * differs from the 260-char `summary`, so browser views (`ProjectOverview`, `OverviewQuestionMatrix`)
 * evaluate `#1 pick` and cross-round deltas identically to server `/api/geo/read`.
 */
export function hydrateBatchAnswerText(projectId: string, batch: ResearchBatch): ResearchBatch {
  return withGeoProject(projectId, () => {
    const hydrateObs = (obs: ResearchObservation): ResearchObservation => {
      const fullText = readObservationAnswerText(obs);
      return fullText && fullText !== obs.summary
        ? { ...obs, answerText: fullText.slice(0, 65_536) }
        : obs;
    };
    return {
      ...batch,
      questions: batch.questions.map((q) => ({ ...q, observations: q.observations.map(hydrateObs) })),
      deferredQuestions: batch.deferredQuestions.map((q) => ({
        ...q,
        observations: q.observations.map(hydrateObs),
      })),
    };
  });
}
