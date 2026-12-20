import type { CompetitorComparison } from './competitor-types';
import type { ResearchBatch, ResearchEngine, ResearchObservation, ResearchQuestion } from './research-types';
import type { ResearchRow } from './research-view';

/** Reasoning levels older audits may carry from the retired ChatGPT-subscription analysis. */
export const AUDIT_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AuditReasoningEffort = (typeof AUDIT_REASONING_EFFORTS)[number];

export type AuditedCompetitor = { name: string; url?: string };

export type AnswerAuditRecord = {
  observationId?: string;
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
  if (!observation) return false;
  if (
    !row.key.startsWith(`${audit.batchId}:${row.question.id}:${row.engine}:${observation.language}:`) ||
    audit.questionId !== row.question.id ||
    audit.engine !== row.engine ||
    audit.engine !== observation.engine ||
    audit.language !== observation.language
  ) return false;
  if (audit.observationId) return Boolean(observation.id && audit.observationId === observation.id);
  return audit.recordedAt === observation.recordedAt && audit.evidencePath === answerPath(observation);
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
        (q) =>
          q.id === row.question.id &&
          q.observations.some((c) =>
            observation.id && c.id
              ? c.id === observation.id
              : c.engine === observation.engine && c.language === observation.language &&
                c.recordedAt === observation.recordedAt && answerPath(c) === answerPath(observation),
          ),
      );
    const batchAudits = belongsToBatch
      ? audits.filter((a) => a.projectId === batch.projectId && a.batchId === batch.id)
      : [];
    const exactIdMatches = observation?.id
      ? batchAudits.filter((a) => Boolean(a.observationId) && auditMatchesRow(row, a))
      : [];
    const matching = exactIdMatches.length > 0 ? exactIdMatches : batchAudits.filter((a) => auditMatchesRow(row, a));
    return matching.length === 1 ? { ...original, audit: matching[0] } : original;
  });
}

function questionAverage(samples: { questionId: string; value: number }[]): number | null {
  const questions = new Map<string, { sum: number; count: number }>();
  for (const sample of samples) {
    const question = questions.get(sample.questionId) ?? { sum: 0, count: 0 };
    question.sum += sample.value;
    question.count += 1;
    questions.set(sample.questionId, question);
  }
  if (!questions.size) return null;
  return (([...questions.values()].reduce((sum, q) => sum + q.sum / q.count, 0) / questions.size) * 100);
}

/** Classify the acquired surface, not the vendor name. Old imports lack entryType. */
export function isAiAnswerRow(row: ResearchRow): boolean {
  const entry = row.observation?.entryType;
  if (entry) return entry === 'web_answer' || entry === 'api_answer';
  return row.engine === 'chatgpt';
}

export function summarizeMetric(rows: AuditedResearchRow[], metric: 'mention' | 'citation'): MetricSummary {
  return summarizeMetricVerdicts(rows.filter(isAiAnswerRow).map((row) => ({
    questionId: row.question.id,
    verdict: !row.observation ? null :
      row.audit?.answerComplete && auditMatchesRow(row, row.audit) ? row.audit[metric] : 'unknown',
  })));
}

/** Shared question weighting for observed verdicts; null means not measured. */
export function summarizeMetricVerdicts(
  rows: { questionId: string; verdict: 'yes' | 'no' | 'unknown' | null }[],
): MetricSummary {
  const summary: MetricSummary = {
    rate: null, minimumRate: null, yes: 0, no: 0, unknown: 0, completed: 0, unmeasured: 0,
    questions: new Set(rows.map((row) => row.questionId)).size,
  };
  const samples: { questionId: string; value: number }[] = [];
  for (const row of rows) {
    if (row.verdict === null) { summary.unmeasured += 1; continue; }
    summary.completed += 1;
    summary[row.verdict] += 1;
    samples.push({ questionId: row.questionId, value: row.verdict === 'yes' ? 1 : 0 });
  }
  summary.minimumRate = questionAverage(samples);
  summary.rate = summary.unknown ? null : summary.minimumRate;
  return summary;
}

export function getOverviewComparison(
  rows: AuditedResearchRow[],
  comparison: CompetitorComparison | null,
): OverviewComparison {
  const measured = rows.filter((row) => row.engine === 'chatgpt' && row.observation);
  const result: OverviewComparison = {
    ownRate: null, targetRate: null, share: null, paired: 0,
    completed: measured.length, questions: new Set(measured.map((row) => row.question.id)).size, reason: null,
  };
  if (!comparison?.target) return { ...result, reason: '尚未设置对标对象' };
  if (!measured.length) return { ...result, reason: '尚无已测 ChatGPT 回答' };

  const own: { questionId: string; value: number }[] = [];
  const target: { questionId: string; value: number }[] = [];
  const reasons = new Set<string>();
  for (const row of measured) {
    const audit = row.audit;
    const observation = row.observation!;
    if (!audit || !audit.answerComplete || !auditMatchesRow(row, audit) || audit.mention === 'unknown') {
      reasons.add('自身提及尚未完成原文核对');
      continue;
    }
    if (audit.projectId !== comparison.projectId || audit.batchId !== comparison.batch?.id) {
      reasons.add('项目或批次不匹配');
      continue;
    }
    const pairs = comparison.rows.filter(
      (c) => c.engine === 'chatgpt' && c.questionId === row.question.id && c.language === observation.language &&
        c.recordedAt === observation.recordedAt && (c.answerPath ?? c.evidencePath) === answerPath(observation),
    );
    if (pairs.length !== 1) { reasons.add('缺少同一时间、语言与原文的唯一对照记录'); continue; }
    const pair = pairs[0];
    if (!pair.answerAvailable || pair.ownMention.status === 'unknown' || pair.targetMention.status === 'unknown') {
      reasons.add('双方提及尚未完成原文核对');
      continue;
    }
    const ownMentioned = pair.ownMention.status === 'matched';
    if (ownMentioned !== (audit.mention === 'yes')) { reasons.add('自身提及的审核结果与对照记录不一致'); continue; }
    result.paired += 1;
    own.push({ questionId: row.question.id, value: ownMentioned ? 1 : 0 });
    target.push({ questionId: row.question.id, value: pair.targetMention.status === 'matched' ? 1 : 0 });
  }
  if (result.paired !== measured.length) {
    return { ...result, reason: `${measured.length - result.paired} 条已测回答无法配对：${[...reasons].join('；')}` };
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

const REPOSITORY_ONLY_HOSTS = new Set(['github.com', 'raw.githubusercontent.com', 'gitlab.com', 'bitbucket.org']);

function parseCleanHttpUrl(rawUrl: string | null | undefined): URL | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/u.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password
      ? parsed : undefined;
  } catch { return undefined; }
}

/** True when `siteUrl` points to a canonical website host rather than a code repository host. */
export function hasCanonicalWebsiteUrl(siteUrl: string | null | undefined): boolean {
  const parsed = parseCleanHttpUrl(siteUrl);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  return host.includes('.') && !REPOSITORY_ONLY_HOSTS.has(host);
}

/**
 * Distinguishes direct canonical `siteUrl` website-host citations from GitHub/repository
 * or third-party author-profile citations so losing `https://acme.com` while keeping
 * `https://github.com/acme/repo` is never masked.
 */
export function hasWebsiteHostCitation(
  officialUrls: readonly string[] | null | undefined,
  siteUrl: string | null | undefined,
): boolean {
  if (!officialUrls?.length) return false;
  const parsedSite = parseCleanHttpUrl(siteUrl);
  if (!parsedSite) return false;
  const siteHost = parsedSite.hostname.toLowerCase().replace(/^www\./, '');
  if (!siteHost.includes('.') || REPOSITORY_ONLY_HOSTS.has(siteHost)) return false;
  const isShared = SHARED_OR_RESERVED_HOSTS.has(siteHost) || SHARED_HOST_SUFFIXES.some((s) => siteHost.endsWith(s));
  const sitePathPrefix = parsedSite.pathname.replace(/\/+$/, '');
  return officialUrls.some((candidateRaw) => {
    const candidate = parseCleanHttpUrl(candidateRaw);
    if (!candidate) return false;
    const candidateHost = candidate.hostname.toLowerCase().replace(/^www\./, '');
    const hostOk = isShared ? candidateHost === siteHost : candidateHost === siteHost || candidateHost.endsWith(`.${siteHost}`);
    if (!hostOk) return false;
    if (!sitePathPrefix) return true;
    const candidatePath = candidate.pathname.replace(/\/+$/, '');
    return candidatePath === sitePathPrefix || candidatePath.startsWith(`${sitePathPrefix}/`);
  });
}

/**
 * Extracts a dedicated root-domain hostname (e.g. `otterly.ai` from `https://www.otterly.ai/`)
 * while rejecting subpath URLs (such as GitHub repos or fixture subpaths) and shared hosting platforms.
 */
export function extractDedicatedBrandHost(rawUrl: string | null | undefined): string | undefined {
  const parsed = parseCleanHttpUrl(rawUrl);
  if (!parsed || parsed.pathname.replace(/\/+$/, '') !== '') return undefined;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (!host.includes('.') || SHARED_OR_RESERVED_HOSTS.has(host)) return undefined;
  if (SHARED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return undefined;
  const parts = host.split('.').filter(Boolean);
  const stem = parts.length >= 3 && /^(co|com|org|net|gov|edu|ac)$/.test(parts[parts.length - 2])
    ? parts[parts.length - 3] : parts[parts.length - 2];
  return stem && stem.length >= 2 ? host : undefined;
}

function splitSafeBrandParts(token: string): string[] {
  const pieces = token.split(/(?<=[A-Za-z0-9][a-z])(?=[A-Z][A-Za-z0-9])|(?<=[A-Z]{2})(?=[A-Z][a-z])/g);
  return pieces.length > 1 && pieces.every((piece) => piece.length >= 2) ? pieces : [token];
}

function buildAsciiBrandRegex(clean: string): RegExp {
  const alnumLen = clean.replace(/[^a-z0-9]/gi, '').length;
  const leftGuard = alnumLen <= 3 ? '(?<![a-z0-9_./@-])' : '(?<![a-z0-9_])';
  const rightGuard = alnumLen <= 3 ? '(?![a-z0-9_@-]|\\.[a-z0-9])' : '(?![a-z0-9_])';
  const genericDomainMatch = /^([a-z0-9-]+)\.(com|org|net|edu|gov|co\.uk)$/i.exec(clean);
  if (genericDomainMatch) {
    const stemParts = genericDomainMatch[1].split(/[-_]+/).filter(Boolean).flatMap(splitSafeBrandParts);
    const stemPattern = stemParts.map(escapeBrandRegExp).join('[\\s._-]*');
    return new RegExp(`${leftGuard}${stemPattern}\\.${escapeBrandRegExp(genericDomainMatch[2])}${rightGuard}`, 'iu');
  }
  const parts = clean.split(/[\s._-]+/).filter(Boolean).flatMap(splitSafeBrandParts);
  let body = '';
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) body += parts[i - 1].length >= 2 && parts[i].length >= 2 ? '[\\s._-]*' : '[\\s._-]+';
    body += escapeBrandRegExp(parts[i]);
  }
  return new RegExp(`${leftGuard}${body}${rightGuard}`, 'iu');
}

export function findFirstBrandVariantOffset(text: string, name: string): number {
  if (!text || !name) return -1;
  const clean = name.trim();
  if (clean.length < 2) return -1;
  if (/[^\x00-\x7F]/.test(clean)) {
    const exactIdx = text.toLowerCase().indexOf(clean.toLowerCase());
    if (exactIdx >= 0) return exactIdx;
    const chunks = clean.split(/[\s._-]+/).filter(Boolean);
    if (chunks.length > 1) {
      const m = new RegExp(chunks.map(escapeBrandRegExp).join('[\\s._-]*'), 'iu').exec(text);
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
  'chatgpt', 'openai', 'google', 'google ai', 'google ai overview', 'google ai overviews',
  'google search', 'gemini', 'google gemini', 'bing', 'copilot', 'perplexity', 'claude', 'anthropic', 'deepseek',
]);

export type FirstPickProjectIdentity = {
  name?: string | null;
  aliases?: readonly string[];
  siteUrl?: string | null;
  repositoryUrl?: string | null;
};

export type AuditFirstPickResult = {
  isOwnFirstPick: boolean;
  topRival: string | null;
  firstPick: string | null;
};

function collectOwnBrandAliases(project?: FirstPickProjectIdentity | null): string[] {
  if (!project) return [];
  const out: string[] = [];
  if (project.name?.trim()) out.push(project.name.trim());
  for (const alias of project.aliases ?? []) if (alias?.trim()) out.push(alias.trim());
  const siteHost = extractDedicatedBrandHost(project.siteUrl);
  if (siteHost) out.push(siteHost);
  const repoUrl = parseCleanHttpUrl(project.repositoryUrl);
  if (repoUrl?.hostname.toLowerCase() === 'github.com') {
    const repoSlug = repoUrl.pathname.split('/').filter(Boolean).at(-1)?.replace(/\.git$/i, '');
    if (repoSlug && repoSlug.length >= 2) {
      out.push(repoSlug);
      if (/[-_]/.test(repoSlug)) out.push(repoSlug.replace(/[-_]+/g, ' '));
    }
  }
  return [...new Set(out)];
}

export function isIgnoredPlatformName(raw: string): boolean {
  const normalized = raw.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  return IGNORED_PLATFORM_COMPETITORS.has(normalized);
}

const FIRST_ORDINAL_LINE_RE = /(?:^|\n)\s*(?:#{1,6}\s+)?(?:(?:[-•]|\*{1,2})\s*)?(?:#1\b|1(?:[.)]\s+|、))/;
const FIRST_ORDINAL_QUOTE_RE = /^\s*(?:#{1,6}\s+)?(?:(?:[-•]|\*{1,2})\s*)?(?:#1\b|1(?:[.)]\s+|、))/;
const NON_FIRST_ORDINAL_RE = /^\s*(?:#{1,6}\s+)?(?:(?:[-•]|\*{1,2})\s*)?(?:#[2-9]\b|[2-9](?:[.)]\s+|、))/;
const EN_NEGATION_BEFORE_BRAND_RE =
  /(?:\b(?:avoid|avoiding|skip|skipping|stay\s+away\s+from|steer\s+clear\s+of|rule\s+out|pass\s+on|rather\s+than|instead\s+of|unlike)\b|\b(?:do\s+not|don't|cannot|can't|would\s+not|wouldn't|never|not)\s+(?:recommend|suggest|advise|endorse|choose|pick|use)\b|(?:^|[\s,;:(])not\s+$)/i;
const ZH_NEGATION_BEFORE_BRAND_RE =
  /(?:不推荐|不建议|避免(?:使用|选择)?|避开|跳过|切勿(?:使用|选择)?|不要(?:用|选|使用|选择)|别(?:用|选)|并非首选|而非|而不是)/;
const EN_NEGATION_AFTER_BRAND_RE =
  /(?:^\s*(?:is|are|was|were)?\s*(?:not\s+(?:recommended|advised|suitable|a\s+good\s+fit|ideal|ready|maintained)|unsuitable|ill-suited|deprecated|discontinued|abandoned|unmaintained)\b|\b(?:do\s+not|don't|cannot|can't|would\s+not|wouldn't)\s+recommend\b)/i;
const ZH_NEGATION_AFTER_BRAND_RE = /(?:不推荐|不建议(?:使用|选择)?|不适合|并不适合|已停更|已废弃|已停止维护|不值得推荐)/;
const BROAD_SOLE_BRAND_REJECTION_RE =
  /(?:\b(?:do\s+not|don't|cannot|can't|would\s+not|wouldn't|never)\s+recommend\b|\bnot\s+recommended\b|不推荐|不建议使用|已停更|已停止维护)/i;
const POSITIVE_RECOMMENDATION_RE =
  /(?:\b(?:recommend|recommended|top\s+(?:pick|choice|option|recommendation|tool)|best\s+(?:choice|option|pick|tool|fit|overall)|first\s+choice|go-to|standout|leading|ideal\s+(?:choice|option|tool|for)|start\s+with|worth\s+(?:choosing|using|considering))\b|首推|首选|推荐|建议(?:使用|选择|优先)|最佳|最适合|优先考虑|值得(?:选择|使用))/i;
const INCIDENTAL_LEAD_QUALIFIER_RE =
  /(?:\b(?:aside\s+from|other\s+than|besides|except|mention(?:ed)?\s+in\s+passing|also\s+mention(?:ed)?)\b|除了|顺带|偶尔提到)/i;

function earliestBrandMatch(text: string, names: readonly string[]): { offset: number; length: number } | null {
  let best: { offset: number; length: number } | null = null;
  for (const name of names) {
    const clean = name.trim();
    const idx = findFirstBrandVariantOffset(text, clean);
    if (idx >= 0 && (!best || idx < best.offset)) best = { offset: idx, length: clean.length };
  }
  return best;
}

function earliestBrandOffset(text: string, names: readonly string[]): number {
  return earliestBrandMatch(text, names)?.offset ?? -1;
}

function lineContainingOffset(text: string, offset: number): string {
  if (!text || offset < 0) return '';
  const lineStart = text.lastIndexOf('\n', offset);
  const lineEnd = text.indexOf('\n', offset);
  return text.slice(lineStart + 1, lineEnd >= 0 ? lineEnd : text.length);
}

function isBrandNegatedAt(text: string, match: { offset: number; length: number }, soleBrand: boolean): boolean {
  const beforeWindow = text.slice(Math.max(0, match.offset - 72), match.offset);
  const immediateBefore = beforeWindow.split(/[.!?\n。！？]|[,;，；]|\b(?:but|while|whereas|however|instead)\b|[但而]/i).pop() ?? '';
  if (EN_NEGATION_BEFORE_BRAND_RE.test(immediateBefore) || ZH_NEGATION_BEFORE_BRAND_RE.test(immediateBefore)) return true;
  const afterWindow = text.slice(match.offset + match.length, Math.min(text.length, match.offset + match.length + 96));
  const immediateAfter = afterWindow.split(/[.!?\n。！？]|\b(?:but|while|whereas|however)\b|[，,]?\s*(?:但|不过|而)/i)[0] ?? '';
  if (EN_NEGATION_AFTER_BRAND_RE.test(immediateAfter) || ZH_NEGATION_AFTER_BRAND_RE.test(immediateAfter)) return true;
  return soleBrand && BROAD_SOLE_BRAND_REJECTION_RE.test(text);
}

function hasNonFirstOrdinalPosition(text: string, ownOffset: number, mentionQuote: string): boolean {
  if (mentionQuote && NON_FIRST_ORDINAL_RE.test(mentionQuote)) return true;
  return Boolean(text && ownOffset >= 0 && NON_FIRST_ORDINAL_RE.test(lineContainingOffset(text, ownOffset)));
}

function hasPrimaryPositivePositioning(params: {
  text: string;
  ownMatch: { offset: number; length: number } | null;
  mentionQuote: string;
  quoteMatch: { offset: number; length: number } | null;
  explicitZeroCompetitors: boolean;
}): boolean {
  const { text, ownMatch, mentionQuote, quoteMatch, explicitZeroCompetitors } = params;
  if (!ownMatch && !quoteMatch) return false;
  if (mentionQuote && FIRST_ORDINAL_QUOTE_RE.test(mentionQuote)) return true;
  if (text && ownMatch) {
    const linePrefix = lineContainingOffset(text, ownMatch.offset);
    if (FIRST_ORDINAL_QUOTE_RE.test(linePrefix) || FIRST_ORDINAL_LINE_RE.test(text.slice(0, ownMatch.offset + 4))) return true;
    if (ownMatch.offset <= 80 && !INCIDENTAL_LEAD_QUALIFIER_RE.test(text.slice(0, ownMatch.offset))) return true;
  }
  if (!text && mentionQuote && quoteMatch && quoteMatch.offset <= 40 &&
      !INCIDENTAL_LEAD_QUALIFIER_RE.test(mentionQuote.slice(0, quoteMatch.offset))) return true;
  if (explicitZeroCompetitors) {
    const checkFeaturedLine = (source: string, offset: number) => {
      const line = lineContainingOffset(source, offset);
      const beforeInLine = line.slice(0, Math.max(0, offset - (source.lastIndexOf('\n', offset) + 1)));
      return /^\s*(?:#{1,6}\s+|(?:[-*•]\s+)?\*\*)\s*$/.test(beforeInLine);
    };
    if ((text && ownMatch && checkFeaturedLine(text, ownMatch.offset)) ||
        (mentionQuote && quoteMatch && checkFeaturedLine(mentionQuote, quoteMatch.offset))) return true;
    const clause = text && ownMatch
      ? text.slice(Math.max(0, ownMatch.offset - 80), Math.min(text.length, ownMatch.offset + ownMatch.length + 120))
      : mentionQuote;
    if (clause && POSITIVE_RECOMMENDATION_RE.test(clause) && !INCIDENTAL_LEAD_QUALIFIER_RE.test(clause)) return true;
  }
  return false;
}

export function resolveAuditFirstPick(input: {
  audit?: Pick<AnswerAuditRecord, 'mention' | 'mentionEvidence' | 'recommendedCompetitors' | 'answerComplete'> | null;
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
    .map((item) => ({ name: (item?.name ?? '').replace(/\s+/g, ' ').trim(), host: extractDedicatedBrandHost(item?.url) }))
    .filter((item) => item.name.length > 0 && !isIgnoredPlatformName(item.name) &&
      !ownAliases.some((own) => matchesBrandVariant(item.name, own) || matchesBrandVariant(own, item.name)));
  const text = (answerText ?? '').trim();
  const findEarliestRival = (haystack: string): { name: string; offset: number } | null => {
    if (!haystack) return null;
    let best: { name: string; offset: number } | null = null;
    for (const rival of rivals) {
      const offset = earliestBrandOffset(haystack, rival.host ? [rival.name, rival.host] : [rival.name]);
      if (offset >= 0 && (!best || offset < best.offset)) best = { name: rival.name, offset };
    }
    return best;
  };
  if (audit.mention === 'no') {
    if (!rivals.length) return { isOwnFirstPick: false, topRival: null, firstPick: null };
    const top = findEarliestRival(text)?.name ?? rivals[0].name;
    return { isOwnFirstPick: false, topRival: top, firstPick: top };
  }

  const quoteExec = /(?:^|\n)(?:Quote:\s*|原文：)([\s\S]+)$/.exec(audit.mentionEvidence || '');
  const mentionQuote = quoteExec ? quoteExec[1].trim() : '';
  let ownMatch = text && ownAliases.length ? earliestBrandMatch(text, ownAliases) : null;
  const quoteMatch = mentionQuote && ownAliases.length ? earliestBrandMatch(mentionQuote, ownAliases) : null;
  if (!ownMatch && text && mentionQuote) {
    const qIdx = text.indexOf(mentionQuote);
    if (qIdx >= 0) {
      ownMatch = { offset: qIdx + (quoteMatch ? quoteMatch.offset : 0), length: quoteMatch ? quoteMatch.length : mentionQuote.length };
    }
  }
  const ownOffset = ownMatch?.offset ?? -1;
  const soleBrand = audit.recommendedCompetitors !== undefined && rivals.length === 0;
  const negated = Boolean((text && ownMatch && isBrandNegatedAt(text, ownMatch, soleBrand)) ||
    (mentionQuote && (quoteMatch ? isBrandNegatedAt(mentionQuote, quoteMatch, soleBrand) : soleBrand && BROAD_SOLE_BRAND_REJECTION_RE.test(mentionQuote))));
  const earliestRival = findEarliestRival(text);

  if (negated || hasNonFirstOrdinalPosition(text, ownOffset, mentionQuote)) {
    const top = earliestRival?.name ?? rivals[0]?.name ?? null;
    return { isOwnFirstPick: false, topRival: top, firstPick: top };
  }
  if (soleBrand) {
    return hasPrimaryPositivePositioning({ text, ownMatch, mentionQuote, quoteMatch, explicitZeroCompetitors: true })
      ? { isOwnFirstPick: true, topRival: null, firstPick: ownLabel }
      : { isOwnFirstPick: false, topRival: null, firstPick: null };
  }
  if (ownOffset >= 0 && earliestRival) {
    return ownOffset <= earliestRival.offset
      ? { isOwnFirstPick: true, topRival: null, firstPick: ownLabel }
      : { isOwnFirstPick: false, topRival: earliestRival.name, firstPick: earliestRival.name };
  }
  if (ownOffset >= 0 && !earliestRival) {
    if (rivals.length > 0 || hasPrimaryPositivePositioning({ text, ownMatch, mentionQuote, quoteMatch, explicitZeroCompetitors: false })) {
      return { isOwnFirstPick: true, topRival: null, firstPick: ownLabel };
    }
    return { isOwnFirstPick: false, topRival: null, firstPick: null };
  }
  if (earliestRival && ownOffset < 0) {
    return { isOwnFirstPick: false, topRival: earliestRival.name, firstPick: earliestRival.name };
  }
  if (mentionQuote) {
    const rivalInQuote = findEarliestRival(mentionQuote);
    const ownInQuote = quoteMatch?.offset ?? -1;
    if (rivalInQuote && (ownInQuote < 0 || rivalInQuote.offset < ownInQuote)) {
      return { isOwnFirstPick: false, topRival: rivalInQuote.name, firstPick: rivalInQuote.name };
    }
    if (FIRST_ORDINAL_QUOTE_RE.test(mentionQuote)) return { isOwnFirstPick: true, topRival: null, firstPick: ownLabel };
  }
  if (rivals.length > 0) return { isOwnFirstPick: false, topRival: rivals[0].name, firstPick: rivals[0].name };
  return { isOwnFirstPick: false, topRival: null, firstPick: null };
}

export type RetestStage = 'missed' | 'mentioned' | 'cited' | 'first_pick';
export type ShippedQuestionTarget = { targetLabel: string; shippedAt: string; questionIds: readonly string[] };
export type QuestionRetestAttribution = {
  targetLabel: string; shippedAt: string; capturedAt: string;
  beforeStage: RetestStage; afterStage: RetestStage;
  beforeHits: number; beforeTotal: number; afterHits: number; afterTotal: number; improved: boolean;
};

/** @deprecated Replaced by `visibility-comparison.ts` zero-bookkeeping round comparison. */
export function resolveQuestionRetestAttribution(_input: {
  question: ResearchQuestion; batchId: string; projectId: string; engines: readonly ResearchEngine[];
  language: 'en' | 'zh'; audits: readonly AnswerAuditRecord[]; shippedTargets: readonly ShippedQuestionTarget[];
  project?: FirstPickProjectIdentity | null; isBrand?: boolean;
}): QuestionRetestAttribution | null {
  return null;
}
