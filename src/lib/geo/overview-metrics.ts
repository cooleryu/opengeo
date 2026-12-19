import type { CompetitorComparison } from './competitor-types';
import type { ResearchBatch, ResearchEngine, ResearchObservation, ResearchQuestion } from './research-types';
import type { ResearchRow } from './research-view';

/** Reasoning levels older audits may carry from the retired ChatGPT-subscription analysis. */
export const AUDIT_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AuditReasoningEffort = (typeof AUDIT_REASONING_EFFORTS)[number];

export type AuditedCompetitor = {
  name: string;
  url?: string;
};

export type AnswerAuditRecord = {
  projectId: string;
  batchId: string;
  questionId: string;
  engine: ResearchObservation['engine'];
  language: 'zh' | 'en';
  recordedAt: string;
  mention: 'yes' | 'no' | 'unknown';
  citation: 'yes' | 'no' | 'unknown';
  mentionEvidence: string;
  citationEvidence: string;
  officialUrls: string[];
  recommendedCompetitors?: AuditedCompetitor[];
  evidencePath: string;
  answerComplete: boolean;
  schemaVersion?: 1;
  reviewedAt?: string;
  /** `agent`: a verdict submitted by the user's own coding agent and checked by deterministic guards. */
  method?: 'model' | 'legacy' | 'unavailable' | 'agent';
  analysisStatus?: 'complete' | 'needs_review' | 'failed' | 'not_applicable';
  analysisModel?: string;
  reasoningEffort?: AuditReasoningEffort;
  limitations?: string[];
};

export type AuditedResearchRow = ResearchRow & { audit?: AnswerAuditRecord };

export type MetricSummary = {
  /** Percentage, averaged within each measured question, then across questions. */
  rate: number | null;
  /** Confirmed lower bound across all measured answers; unknowns remain unknown. */
  minimumRate: number | null;
  yes: number;
  no: number;
  unknown: number;
  completed: number;
  unmeasured: number;
  questions: number;
};

export type OverviewMetricScopes = Record<string, { mention: MetricSummary; citation: MetricSummary }>;

export type OverviewComparison = {
  /** Percentages with the same question weighting as summarizeMetric. */
  ownRate: number | null;
  targetRate: number | null;
  /** Fraction of the two mention rates, from 0 to 1. */
  share: number | null;
  paired: number;
  completed: number;
  questions: number;
  reason: string | null;
};

function answerPath(observation: ResearchObservation): string {
  return observation.answerPath ?? observation.evidencePath;
}

function auditMatchesRow(row: ResearchRow, audit: AnswerAuditRecord): boolean {
  const observation = row.observation;
  return Boolean(
    observation &&
    row.key.startsWith(
      `${audit.batchId}:${row.question.id}:${row.engine}:${observation.language}:`,
    ) &&
    audit.questionId === row.question.id &&
    audit.engine === row.engine &&
    audit.engine === observation.engine &&
    audit.language === observation.language &&
    audit.recordedAt === observation.recordedAt &&
    audit.evidencePath === answerPath(observation),
  );
}

export function auditRows(
  batch: ResearchBatch,
  rows: ResearchRow[],
  audits: AnswerAuditRecord[],
): AuditedResearchRow[] {
  return rows.map((row) => {
    // Do not carry an audit from a previous render or a different batch forward.
    const { audit: _previousAudit, ...original } = row as AuditedResearchRow;
    const observation = row.observation;
    const belongsToBatch =
      observation &&
      batch.questions.some(
        (question) =>
          question.id === row.question.id &&
          question.observations.some(
            (candidate) =>
              candidate.engine === observation.engine &&
              candidate.language === observation.language &&
              candidate.recordedAt === observation.recordedAt &&
              answerPath(candidate) === answerPath(observation),
          ),
      );
    const matching = belongsToBatch
      ? audits.filter(
          (audit) =>
            audit.projectId === batch.projectId &&
            audit.batchId === batch.id &&
            auditMatchesRow(row, audit),
        )
      : [];
    return matching.length === 1
      ? { ...original, audit: matching[0] }
      : original;
  });
}

function questionAverage(
  samples: { questionId: string; value: number }[],
): number | null {
  const questions = new Map<string, { sum: number; count: number }>();
  for (const sample of samples) {
    const question = questions.get(sample.questionId) ?? { sum: 0, count: 0 };
    question.sum += sample.value;
    question.count += 1;
    questions.set(sample.questionId, question);
  }
  if (!questions.size) return null;
  return (
    ([...questions.values()].reduce(
      (sum, question) => sum + question.sum / question.count,
      0,
    ) /
      questions.size) *
    100
  );
}

/** Classify the acquired surface, not the vendor name. Old imports lack entryType. */
export function isAiAnswerRow(row: ResearchRow): boolean {
  const entry = row.observation?.entryType;
  if (entry) return entry === 'web_answer' || entry === 'api_answer';
  return row.engine === 'chatgpt';
}

export function summarizeMetric(
  rows: AuditedResearchRow[],
  metric: 'mention' | 'citation',
): MetricSummary {
  return summarizeMetricVerdicts(rows.filter(isAiAnswerRow).map((row) => ({
    questionId: row.question.id,
    verdict: !row.observation ? null :
      row.audit?.answerComplete && auditMatchesRow(row, row.audit)
        ? row.audit[metric] : 'unknown',
  })));
}

/** Shared question weighting for observed verdicts; null means not measured. */
export function summarizeMetricVerdicts(
  rows: { questionId: string; verdict: 'yes' | 'no' | 'unknown' | null }[],
): MetricSummary {
  const summary: MetricSummary = {
    rate: null,
    minimumRate: null,
    yes: 0,
    no: 0,
    unknown: 0,
    completed: 0,
    unmeasured: 0,
    questions: new Set(rows.map((row) => row.questionId)).size,
  };
  const samples: { questionId: string; value: number }[] = [];
  for (const row of rows) {
    if (row.verdict === null) {
      summary.unmeasured += 1;
      continue;
    }
    summary.completed += 1;
    const value = row.verdict;
    summary[value] += 1;
    samples.push({
      questionId: row.questionId,
      // Unknown answers contribute no confirmed positives to the lower bound.
      // Their verdict and the exact rate remain unresolved.
      value: value === 'yes' ? 1 : 0,
    });
  }
  // Unmeasured rows remain outside the denominator; unknown measured answers
  // prevent a rate from presenting the known subset as the complete result.
  summary.minimumRate = questionAverage(samples);
  summary.rate = summary.unknown ? null : summary.minimumRate;
  return summary;
}

export function getOverviewComparison(
  rows: AuditedResearchRow[],
  comparison: CompetitorComparison | null,
): OverviewComparison {
  const measured = rows.filter(
    (row) => row.engine === 'chatgpt' && row.observation,
  );
  const result: OverviewComparison = {
    ownRate: null,
    targetRate: null,
    share: null,
    paired: 0,
    completed: measured.length,
    questions: new Set(measured.map((row) => row.question.id)).size,
    reason: null,
  };
  if (!comparison?.target) return { ...result, reason: '尚未设置对标对象' };
  if (!measured.length) return { ...result, reason: '尚无已测 ChatGPT 回答' };

  const own: { questionId: string; value: number }[] = [];
  const target: { questionId: string; value: number }[] = [];
  const reasons = new Set<string>();
  for (const row of measured) {
    const audit = row.audit;
    const observation = row.observation!;
    if (
      !audit ||
      !audit.answerComplete ||
      !auditMatchesRow(row, audit) ||
      audit.mention === 'unknown'
    ) {
      reasons.add('自身提及尚未完成原文核对');
      continue;
    }
    if (
      audit.projectId !== comparison.projectId ||
      audit.batchId !== comparison.batch?.id
    ) {
      reasons.add('项目或批次不匹配');
      continue;
    }
    const pairs = comparison.rows.filter(
      (candidate) =>
        candidate.engine === 'chatgpt' &&
        candidate.questionId === row.question.id &&
        candidate.language === observation.language &&
        candidate.recordedAt === observation.recordedAt &&
        (candidate.answerPath ?? candidate.evidencePath) ===
          answerPath(observation),
    );
    if (pairs.length !== 1) {
      reasons.add('缺少同一时间、语言与原文的唯一对照记录');
      continue;
    }
    const pair = pairs[0];
    if (
      !pair.answerAvailable ||
      pair.ownMention.status === 'unknown' ||
      pair.targetMention.status === 'unknown'
    ) {
      reasons.add('双方提及尚未完成原文核对');
      continue;
    }
    const ownMentioned = pair.ownMention.status === 'matched';
    if (ownMentioned !== (audit.mention === 'yes')) {
      reasons.add('自身提及的审核结果与对照记录不一致');
      continue;
    }
    result.paired += 1;
    own.push({ questionId: row.question.id, value: ownMentioned ? 1 : 0 });
    target.push({
      questionId: row.question.id,
      value: pair.targetMention.status === 'matched' ? 1 : 0,
    });
  }
  if (result.paired !== measured.length) {
    return {
      ...result,
      reason: `${measured.length - result.paired} 条已测回答无法配对：${[...reasons].join('；')}`,
    };
  }
  result.ownRate = questionAverage(own);
  result.targetRate = questionAverage(target);
  const total = result.ownRate! + result.targetRate!;
  result.share = total ? result.ownRate! / total : null;
  result.reason = total ? null : '双方提及率均为 0，无法计算份额';
  return result;
}

function escapeBrandRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SHARED_OR_RESERVED_HOSTS = new Set([
  'github.com', 'raw.githubusercontent.com', 'gitlab.com', 'bitbucket.org',
  'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'github.io', 'gitlab.io',
  'herokuapp.com', 'blogspot.com', 'wordpress.com', 'medium.com', 'substack.com',
  'notion.site', 'notion.so', 'dev.to', 'npmjs.com', 'npm.im', 'pypi.org',
  'web.app', 'firebaseapp.com', 'google.com', 'youtube.com', 'youtu.be',
  'reddit.com', 'x.com', 'twitter.com', 'linkedin.com', 'producthunt.com',
  'example.com', 'example.org', 'example.net', 'localhost',
]);

const SHARED_HOST_SUFFIXES = [
  '.vercel.app', '.netlify.app', '.pages.dev', '.workers.dev', '.github.io',
  '.gitlab.io', '.herokuapp.com', '.blogspot.com', '.wordpress.com',
  '.substack.com', '.notion.site', '.web.app', '.firebaseapp.com',
  '.example.com', '.example.org', '.example.net', '.example', '.test',
  '.invalid', '.localhost',
];

/**
 * Extracts a dedicated root-domain hostname (e.g. `otterly.ai` from `https://www.otterly.ai/`)
 * while rejecting subpath URLs (such as GitHub repos or fixture subpaths) and shared hosting platforms.
 */
export function extractDedicatedBrandHost(rawUrl: string | null | undefined): string | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/u.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      return undefined;
    }
    if (parsed.pathname.replace(/\/+$/, '') !== '') return undefined;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('.') || SHARED_OR_RESERVED_HOSTS.has(host)) return undefined;
    if (SHARED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return undefined;
    const parts = host.split('.').filter(Boolean);
    const stem =
      parts.length >= 3 && /^(co|com|org|net|gov|edu|ac)$/.test(parts[parts.length - 2])
        ? parts[parts.length - 3]
        : parts[parts.length - 2];
    if (!stem || stem.length < 2) return undefined;
    return host;
  } catch {
    return undefined;
  }
}

function splitSafeBrandParts(token: string): string[] {
  const pieces = token.split(/(?<=[A-Za-z0-9][a-z])(?=[A-Z][A-Za-z0-9])|(?<=[A-Z]{2})(?=[A-Z][a-z])/g);
  if (pieces.length <= 1) return [token];
  return pieces.every((piece) => piece.length >= 2) ? pieces : [token];
}

function buildAsciiBrandRegex(clean: string): RegExp {
  const alnumLen = clean.replace(/[^a-z0-9]/gi, '').length;
  const leftGuard = alnumLen <= 3 ? '(?<![a-z0-9_./@-])' : '(?<![a-z0-9_])';
  const rightGuard = alnumLen <= 3 ? '(?![a-z0-9_@-]|\\.[a-z0-9])' : '(?![a-z0-9_])';

  // Standard generic-TLD domains (e.g. acme.com) require a literal dot before the TLD
  // so "acme.com" never matches ordinary prose like "acme com", while brand-TLD domains
  // like "otterly.ai" or "linear.app" match "Otterly.AI", "Otterly AI", and "OtterlyAI".
  const genericDomainMatch = /^([a-z0-9-]+)\.(com|org|net|edu|gov|co\.uk)$/i.exec(clean);
  if (genericDomainMatch) {
    const stemParts = genericDomainMatch[1]
      .split(/[-_]+/)
      .filter(Boolean)
      .flatMap(splitSafeBrandParts);
    const stemPattern = stemParts.map(escapeBrandRegExp).join('[\\s._-]*');
    const tldPattern = escapeBrandRegExp(genericDomainMatch[2]);
    return new RegExp(`${leftGuard}${stemPattern}\\.${tldPattern}${rightGuard}`, 'iu');
  }

  const rawChunks = clean.split(/[\s._-]+/).filter(Boolean);
  const parts = rawChunks.flatMap(splitSafeBrandParts);
  let body = '';
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) {
      const sep = parts[i - 1].length >= 2 && parts[i].length >= 2 ? '[\\s._-]*' : '[\\s._-]+';
      body += sep;
    }
    body += escapeBrandRegExp(parts[i]);
  }
  return new RegExp(`${leftGuard}${body}${rightGuard}`, 'iu');
}

/**
 * Returns the 0-based character offset where `name` (including safe separator and
 * `>=2`-char CamelCase/acronym variants such as `OtterlyAI` <-> `Otterly.AI` / `Otterly AI`,
 * `ElevenLabs` <-> `Eleven Labs`, without splitting 1-char prefixes like `iPhone`/`eBay`/`n8n`
 * and guarding `<=3`-char tokens against URL/TLD/path collisions) first appears in `text`, or `-1`.
 */
export function findFirstBrandVariantOffset(text: string, name: string): number {
  if (!text || !name) return -1;
  const clean = name.trim();
  if (clean.length < 2) return -1;
  if (/[^\x00-\x7F]/.test(clean)) {
    const exactIdx = text.toLowerCase().indexOf(clean.toLowerCase());
    if (exactIdx >= 0) return exactIdx;
    const chunks = clean.split(/[\s._-]+/).filter(Boolean);
    if (chunks.length > 1) {
      const mixedRe = new RegExp(chunks.map(escapeBrandRegExp).join('[\\s._-]*'), 'iu');
      const m = mixedRe.exec(text);
      return m ? m.index : -1;
    }
    return -1;
  }
  if (clean.replace(/[^a-z0-9]/gi, '').length < 2) return -1;
  const match = buildAsciiBrandRegex(clean).exec(text);
  return match ? match.index : -1;
}

export function matchesBrandVariant(text: string, names: string | readonly string[]): boolean {
  const list = typeof names === 'string' ? [names] : names;
  return list.some((candidate) => Boolean(candidate) && findFirstBrandVariantOffset(text, candidate) >= 0);
}

const IGNORED_PLATFORM_COMPETITORS = new Set([
  'chatgpt',
  'openai',
  'google',
  'google ai',
  'google ai overview',
  'google ai overviews',
  'google search',
  'gemini',
  'google gemini',
  'bing',
  'copilot',
  'perplexity',
  'claude',
  'anthropic',
  'deepseek',
]);

export type FirstPickProjectIdentity = {
  name?: string | null;
  aliases?: readonly string[];
  siteUrl?: string | null;
  repositoryUrl?: string | null;
};

export type AuditFirstPickResult = {
  /** True when the project brand is confirmed mentioned AND appeared ahead of every recommended competitor. */
  isOwnFirstPick: boolean;
  /** Name of the #1 rival ranked ahead of the project (or #1 overall when the project was not mentioned), if known. */
  topRival: string | null;
  /** Name of the #1 pick overall (project name or topRival), if resolved. */
  firstPick: string | null;
};

function collectOwnBrandAliases(project?: FirstPickProjectIdentity | null): string[] {
  if (!project) return [];
  const out: string[] = [];
  if (project.name?.trim()) out.push(project.name.trim());
  for (const alias of project.aliases ?? []) {
    if (alias?.trim()) out.push(alias.trim());
  }
  const siteHost = extractDedicatedBrandHost(project.siteUrl);
  if (siteHost) out.push(siteHost);
  if (project.repositoryUrl) {
    try {
      const repoUrl = new URL(project.repositoryUrl.trim());
      if (repoUrl.hostname.toLowerCase() === 'github.com') {
        const repoSlug = repoUrl.pathname.split('/').filter(Boolean).at(-1)?.replace(/\.git$/i, '');
        if (repoSlug && repoSlug.length >= 2) {
          out.push(repoSlug);
          if (/[-_]/.test(repoSlug)) out.push(repoSlug.replace(/[-_]+/g, ' '));
        }
      }
    } catch {
      // Ignore malformed repository URL.
    }
  }
  return [...new Set(out)];
}

export function isIgnoredPlatformName(raw: string): boolean {
  const normalized = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return IGNORED_PLATFORM_COMPETITORS.has(normalized);
}

const FIRST_ORDINAL_LINE_RE =
  /(?:^|\n)\s*(?:#{1,6}\s+)?(?:(?:[-•]|\*{1,2})\s*)?(?:#1\b|1(?:[.)]\s+|、))/;
const FIRST_ORDINAL_QUOTE_RE =
  /^\s*(?:#{1,6}\s+)?(?:(?:[-•]|\*{1,2})\s*)?(?:#1\b|1(?:[.)]\s+|、))/;

function earliestBrandOffset(text: string, names: readonly string[]): number {
  let best = -1;
  for (const name of names) {
    const idx = findFirstBrandVariantOffset(text, name);
    if (idx >= 0 && (best < 0 || idx < best)) {
      best = idx;
    }
  }
  return best;
}

/**
 * Pure read-time `#1 pick` resolver (zero schema changes to `AnswerAuditRecord`):
 * compares first appearance of the project brand / verbatim `mentionQuote` against
 * `recommendedCompetitors` in the answer text while ignoring AI platform names
 * (`ChatGPT` / `Google` / `Gemini`).
 */
export function resolveAuditFirstPick(input: {
  audit?: Pick<
    AnswerAuditRecord,
    'mention' | 'mentionEvidence' | 'recommendedCompetitors' | 'answerComplete'
  > | null;
  answerText?: string | null;
  project?: FirstPickProjectIdentity | null;
}): AuditFirstPickResult {
  const { audit, answerText, project } = input;
  if (!audit || !audit.answerComplete || audit.mention === 'unknown') {
    return { isOwnFirstPick: false, topRival: null, firstPick: null };
  }

  const ownAliases = collectOwnBrandAliases(project);
  const ownLabel = project?.name?.trim() || ownAliases[0] || null;
  const rivals = (audit.recommendedCompetitors ?? [])
    .map((item) => ({
      name: (item?.name ?? '').replace(/\s+/g, ' ').trim(),
      host: extractDedicatedBrandHost(item?.url),
    }))
    .filter(
      (item) =>
        item.name.length > 0 &&
        !isIgnoredPlatformName(item.name) &&
        !ownAliases.some((own) => matchesBrandVariant(item.name, own) || matchesBrandVariant(own, item.name)),
    );

  const text = (answerText ?? '').trim();
  const findEarliestRival = (haystack: string): { name: string; offset: number } | null => {
    if (!haystack) return null;
    let best: { name: string; offset: number } | null = null;
    for (const rival of rivals) {
      const candidates = rival.host ? [rival.name, rival.host] : [rival.name];
      const offset = earliestBrandOffset(haystack, candidates);
      if (offset >= 0 && (!best || offset < best.offset)) {
        best = { name: rival.name, offset };
      }
    }
    return best;
  };

  if (audit.mention === 'no') {
    if (!rivals.length) return { isOwnFirstPick: false, topRival: null, firstPick: null };
    const top = findEarliestRival(text)?.name ?? rivals[0].name;
    return { isOwnFirstPick: false, topRival: top, firstPick: top };
  }

  // Confirmed mention === 'yes'
  if (audit.recommendedCompetitors !== undefined && rivals.length === 0) {
    return { isOwnFirstPick: true, topRival: null, firstPick: ownLabel };
  }

  const quoteMatch = /\n(?:Quote:\s*|原文：)([\s\S]+)$/.exec(audit.mentionEvidence || '');
  const mentionQuote = quoteMatch ? quoteMatch[1].trim() : '';

  let ownOffset = text && ownAliases.length ? earliestBrandOffset(text, ownAliases) : -1;
  if (ownOffset < 0 && text && mentionQuote) {
    const qIdx = text.indexOf(mentionQuote);
    if (qIdx >= 0) {
      const innerBrandOffset = ownAliases.length ? earliestBrandOffset(mentionQuote, ownAliases) : -1;
      ownOffset = qIdx + (innerBrandOffset >= 0 ? innerBrandOffset : 0);
    }
  }

  const earliestRival = findEarliestRival(text);
  if (ownOffset >= 0 && earliestRival) {
    if (ownOffset <= earliestRival.offset) {
      return { isOwnFirstPick: true, topRival: null, firstPick: ownLabel };
    }
    return { isOwnFirstPick: false, topRival: earliestRival.name, firstPick: earliestRival.name };
  }
  if (ownOffset >= 0 && !earliestRival) {
    if (audit.recommendedCompetitors !== undefined) {
      return { isOwnFirstPick: true, topRival: null, firstPick: ownLabel };
    }
    if (ownOffset <= 120 || FIRST_ORDINAL_LINE_RE.test(text.slice(0, ownOffset + 4))) {
      return { isOwnFirstPick: true, topRival: null, firstPick: ownLabel };
    }
    return { isOwnFirstPick: false, topRival: null, firstPick: null };
  }
  if (earliestRival && ownOffset < 0) {
    return { isOwnFirstPick: false, topRival: earliestRival.name, firstPick: earliestRival.name };
  }

  // Neither own brand nor rival matched in `text` (e.g. `answerText` omitted or truncated intro): check `mentionQuote`.
  if (mentionQuote) {
    const rivalInQuote = findEarliestRival(mentionQuote);
    const ownInQuote = ownAliases.length ? earliestBrandOffset(mentionQuote, ownAliases) : -1;
    if (rivalInQuote && (ownInQuote < 0 || rivalInQuote.offset < ownInQuote)) {
      return { isOwnFirstPick: false, topRival: rivalInQuote.name, firstPick: rivalInQuote.name };
    }
    if (FIRST_ORDINAL_QUOTE_RE.test(mentionQuote)) {
      return { isOwnFirstPick: true, topRival: null, firstPick: ownLabel };
    }
  }

  if (rivals.length > 0) {
    return { isOwnFirstPick: false, topRival: rivals[0].name, firstPick: rivals[0].name };
  }
  return { isOwnFirstPick: false, topRival: null, firstPick: null };
}

export type RetestStage = 'missed' | 'mentioned' | 'cited' | 'first_pick';

export type ShippedQuestionTarget = {
  targetLabel: string;
  shippedAt: string;
  questionIds: readonly string[];
};

export type QuestionRetestAttribution = {
  targetLabel: string;
  shippedAt: string;
  capturedAt: string;
  beforeStage: RetestStage;
  afterStage: RetestStage;
  beforeHits: number;
  beforeTotal: number;
  afterHits: number;
  afterTotal: number;
  improved: boolean;
};

const RETEST_STAGE_RANK: Record<RetestStage, number> = {
  missed: 0,
  mentioned: 1,
  cited: 2,
  first_pick: 3,
};

function parseObservationEpoch(obs: Pick<ResearchObservation, 'collectedAt' | 'recordedAt'>): number {
  for (const raw of [obs.collectedAt, obs.recordedAt]) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return Number.NaN;
}

/**
 * Computes per-question `Before -> After` retest delta attributed to a shipped page edit or
 * action card once at least one post-ship observation (`capturedAt > shippedAt`) and a
 * pre-ship baseline (`capturedAt <= shippedAt`) exist for that question.
 */
export function resolveQuestionRetestAttribution(input: {
  question: ResearchQuestion;
  batchId: string;
  projectId: string;
  engines: readonly ResearchEngine[];
  language: 'en' | 'zh';
  audits: readonly AnswerAuditRecord[];
  shippedTargets: readonly ShippedQuestionTarget[];
  project?: FirstPickProjectIdentity | null;
  isBrand?: boolean;
}): QuestionRetestAttribution | null {
  const { question, batchId, projectId, engines, language, audits, shippedTargets, project, isBrand = false } = input;
  const matchingShips = shippedTargets
    .filter((t) => t.questionIds.includes(question.id) && Number.isFinite(Date.parse(t.shippedAt)))
    .sort((a, b) => Date.parse(b.shippedAt) - Date.parse(a.shippedAt));
  if (!matchingShips.length) return null;

  const findAudit = (obs: ResearchObservation): AnswerAuditRecord | undefined => {
    const evPath = answerPath(obs);
    const matches = audits.filter(
      (a) =>
        a.projectId === projectId &&
        a.batchId === batchId &&
        a.questionId === question.id &&
        a.engine === obs.engine &&
        a.language === obs.language &&
        a.recordedAt === obs.recordedAt &&
        a.evidencePath === evPath &&
        a.answerComplete,
    );
    return matches.length === 1 ? matches[0] : undefined;
  };

  const evaluateObs = (obs: ResearchObservation): RetestStage | null => {
    const entry = obs.entryType;
    const isAi = entry ? entry === 'web_answer' || entry === 'api_answer' : obs.engine === 'chatgpt';
    if (!isAi) {
      return obs.status === 'found' ? 'mentioned' : 'missed';
    }
    const audit = findAudit(obs);
    if (!audit || audit.mention === 'unknown') return null;
    if (audit.mention === 'no') {
      return audit.citation === 'yes' ? 'cited' : 'missed';
    }
    if (!isBrand) {
      const fp = resolveAuditFirstPick({ audit, answerText: obs.summary, project });
      if (fp.isOwnFirstPick) return 'first_pick';
    }
    return audit.citation === 'yes' ? 'cited' : 'mentioned';
  };

  for (const ship of matchingShips) {
    const shippedMs = Date.parse(ship.shippedAt);
    let beforeBest: RetestStage = 'missed';
    let afterBest: RetestStage = 'missed';
    let beforeHits = 0;
    let beforeTotal = 0;
    let afterHits = 0;
    let afterTotal = 0;
    let latestPostShipIso = '';
    let latestPostShipMs = Number.NEGATIVE_INFINITY;

    for (const engine of engines) {
      const engineObs = question.observations
        .filter((obs) => obs.engine === engine && obs.language === language)
        .map((obs) => ({ obs, ms: parseObservationEpoch(obs) }))
        .filter((entry) => Number.isFinite(entry.ms))
        .sort((a, b) => a.ms - b.ms);

      let preVerified: { obs: ResearchObservation; ms: number; stage: RetestStage } | null = null;
      const preCandidates = engineObs.filter((e) => e.ms <= shippedMs);
      for (let i = preCandidates.length - 1; i >= 0; i--) {
        const stage = evaluateObs(preCandidates[i].obs);
        if (stage !== null) {
          preVerified = { ...preCandidates[i], stage };
          break;
        }
      }

      let postVerified: { obs: ResearchObservation; ms: number; stage: RetestStage } | null = null;
      const postCandidates = engineObs.filter((e) => e.ms > shippedMs);
      for (let i = postCandidates.length - 1; i >= 0; i--) {
        const stage = evaluateObs(postCandidates[i].obs);
        if (stage !== null) {
          postVerified = { ...postCandidates[i], stage };
          break;
        }
      }

      // Pair observations strictly per engine so single-engine retests never look like regressions.
      if (!preVerified || !postVerified) continue;

      beforeTotal += 1;
      if (preVerified.stage !== 'missed') beforeHits += 1;
      if (RETEST_STAGE_RANK[preVerified.stage] > RETEST_STAGE_RANK[beforeBest]) {
        beforeBest = preVerified.stage;
      }

      afterTotal += 1;
      if (postVerified.stage !== 'missed') afterHits += 1;
      if (RETEST_STAGE_RANK[postVerified.stage] > RETEST_STAGE_RANK[afterBest]) {
        afterBest = postVerified.stage;
      }
      if (postVerified.ms > latestPostShipMs) {
        latestPostShipMs = postVerified.ms;
        latestPostShipIso = postVerified.obs.collectedAt || postVerified.obs.recordedAt;
      }
    }

    if (beforeTotal > 0 && afterTotal > 0 && latestPostShipIso) {
      const improved =
        RETEST_STAGE_RANK[afterBest] > RETEST_STAGE_RANK[beforeBest] ||
        (afterBest === beforeBest && afterHits > beforeHits);
      return {
        targetLabel: ship.targetLabel,
        shippedAt: ship.shippedAt,
        capturedAt: latestPostShipIso,
        beforeStage: beforeBest,
        afterStage: afterBest,
        beforeHits,
        beforeTotal,
        afterHits,
        afterTotal,
        improved,
      };
    }
  }

  return null;
}
