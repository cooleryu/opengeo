import { z } from 'zod';
import { defaultAgentHub, type AgentSpec, type HumanProgressStep, type LLMTransport } from '../../agent-hub';
import { readSharedSkillReference } from '../agent-files';
import { containsSnippet } from '../text-snippet';
import type { PageAuditFinding } from './page-audit';
import { buildSectionExcerpt, type PageSection, type VerifiedCompetitorQuote } from './page-audit-sections';
import type { SiteFactsPage } from './page-audit-web';
import {
  AUDIT_CRITIC_REFERENCE,
  AUDIT_LEVERS,
  CRITIC_REASONS,
  type AuditLever,
  type CriticReason,
  type ForensicsSummary,
  type PageForensicsResult,
} from './shared-audit';

/**
 * Zero-context critic for in-app page audits. A second model reads only raw evidence (the draft
 * findings, page checks of the target and the cited winners, the checked URLs and the target text)
 * against the same `critic.md` checklist the standalone skill uses, never the auditor's own
 * reasoning. Code then applies the verdicts and re-checks every revised anchor word for word.
 */

export type PageAuditLever = AuditLever;
export type PageAuditCriticStatus = 'ok' | 'unavailable' | 'skipped';

export interface PageAuditFindingReview {
  verdict: 'keep' | 'revise' | 'drop';
  reason?: string;
  note?: string;
}

/** One stored critic verdict; the title keeps dropped findings readable after they leave the list. */
export interface PageAuditCriticReview extends PageAuditFindingReview {
  findingId: string;
  title: string;
}

/** Long enough for one careful pass; short enough that a stuck model never holds the audit hostage. */
export const PAGE_AUDIT_CRITIC_TIMEOUT_MS = 45_000;
const SECTION_CHAR_CAP = 2_500;
const TOTAL_SECTION_CHAR_CAP = 14_000;

const reasonEnum = z.enum(CRITIC_REASONS as unknown as [CriticReason, ...CriticReason[]]);
const leverEnum = z.enum(AUDIT_LEVERS as unknown as [AuditLever, ...AuditLever[]]);

const SALVAGED_UNREVIEWED_NOTE = '__salvaged_unreviewed__';

export const pageAuditCriticOutputSchema = z.object({
  criticReviews: z
    .array(
      z.object({
        findingId: z.string().min(1),
        verdict: z.enum(['keep', 'revise', 'drop', 'unreviewed']),
        reason: reasonEnum.nullish(),
        note: z.string().max(800).nullish(),
        /** Optional structured change for `revise`; anchors are re-checked in code before use. */
        revision: z
          .object({
            title: z.string().min(4).max(160).nullish(),
            suggestedDirection: z.string().min(4).max(500).nullish(),
            lever: leverEnum.nullish(),
            sectionId: z.string().max(20).nullish(),
            anchorQuote: z.string().max(600).nullish(),
          })
          .nullish(),
      }),
    )
    .max(20),
});

export type PageAuditCriticOutput = z.infer<typeof pageAuditCriticOutputSchema>;

interface CriticFindingCard {
  id: string;
  title: string;
  lever: AuditLever;
  engines: Array<'chatgpt' | 'google'>;
  section: string;
  anchorQuote: string;
  proposedChange: string;
}

export interface PageAuditCriticAgentInput {
  uiLanguage: 'en' | 'zh';
  findings: CriticFindingCard[];
  targetForensics: PageForensicsResult | null;
  targetSections: Array<{ id: string; heading: string; content: string; truncated?: true }>;
  otherCheckedPages: SiteFactsPage[];
  checkedUrls: string[];
  winnerForensics: ForensicsSummary[];
  answerQuotes: Array<{ engine: string; competitor: string; quote: string }>;
  rawAnswerExcerpts?: Array<{ engine: string; question: string; excerpt: string }>;
}

function capSections(sections: PageSection[]): PageAuditCriticAgentInput['targetSections'] {
  let remaining = TOTAL_SECTION_CHAR_CAP;
  return sections.map((s) => {
    const content = s.content.slice(0, Math.max(0, Math.min(SECTION_CHAR_CAP, remaining)));
    remaining -= content.length;
    return { id: s.id, heading: s.heading, content, ...(content.length < s.content.length ? { truncated: true as const } : {}) };
  });
}

/** Reviews that cannot be used: unknown ids, missing reasons, or a finding reviewed zero or several times. */
export function checkCriticReviews(output: PageAuditCriticOutput, findingIds: string[]): string | null {
  const ids = new Set(findingIds);
  const seen = new Map<string, number>();
  for (const review of output.criticReviews) {
    if (!ids.has(review.findingId)) return `findingId "${review.findingId}" is not one of ${[...ids].join(', ')}`;
    if (review.verdict === 'unreviewed' && review.note !== SALVAGED_UNREVIEWED_NOTE) {
      return `verdict on ${review.findingId} must be keep, revise, or drop`;
    }
    if ((review.verdict === 'revise' || review.verdict === 'drop') && !review.reason) {
      return `${review.verdict} on ${review.findingId} needs a reason`;
    }
    seen.set(review.findingId, (seen.get(review.findingId) ?? 0) + 1);
  }
  const missing = [...ids].find((id) => seen.get(id) !== 1);
  return missing ? `review finding "${missing}" exactly once` : null;
}

export const pageAuditCriticAgent: AgentSpec<PageAuditCriticAgentInput, PageAuditCriticOutput> = {
  id: 'page-audit-critic',
  title: 'Independent audit review',
  titleEn: 'Independent audit review',
  role: 'default',
  maxTurns: 3,
  maxTokens: 4096,
  temperature: 0.1,
  outputSchema: pageAuditCriticOutputSchema,
  buildPrompt(input) {
    const checklist = readSharedSkillReference(AUDIT_CRITIC_REFERENCE);
    const appNotes = [
      'App notes:',
      '- Input fields: `findings` (draft findings without the auditor rationale), `targetForensics` and `targetSections`',
      '  (the audited page), `otherCheckedPages` (facts read from other pages of the same site), `checkedUrls`,',
      '  `winnerForensics` (page checks of rival pages AI answers cited), `answerQuotes`, and `rawAnswerExcerpts`.',
      '- Use ONLY `keep`, `revise`, or `drop` as `verdict`.',
      '- For `revise` you may add `revision` with any of `title`, `suggestedDirection`, `lever`, and `sectionId` plus',
      '  `anchorQuote` copied word for word from `targetSections`. Leave out what should not change.',
      `- Write every \`note\` in ${input.uiLanguage === 'en' ? 'English' : 'Simplified Chinese'}.`,
    ].join('\n');
    return { system: `${checklist}\n\n${appNotes}`, user: JSON.stringify(input, null, 2) };
  },
  validate(output, input) {
    return checkCriticReviews(output, input.findings.map((f) => f.id));
  },
  salvage(output, input) {
    const ids = input.findings.map((f) => f.id);
    const idSet = new Set(ids);
    const seen = new Set<string>();
    const kept = output.criticReviews.filter((review) => {
      if (!idSet.has(review.findingId) || seen.has(review.findingId)) return false;
      if (review.verdict === 'unreviewed') return false;
      if ((review.verdict === 'revise' || review.verdict === 'drop') && !review.reason) return false;
      seen.add(review.findingId);
      return true;
    });
    if (!kept.length) return null;
    // Pad omitted findings with an explicit unreviewed sentinel so AgentHub's post-salvage validate succeeds.
    for (const id of ids) {
      if (!seen.has(id)) {
        kept.push({ findingId: id, verdict: 'unreviewed', note: SALVAGED_UNREVIEWED_NOTE });
      }
    }
    return { criticReviews: kept };
  },
};

defaultAgentHub.register(pageAuditCriticAgent);

const META_SCHEMA_RE =
  /\b(?:meta[\s-]*(?:description|title|keywords?|tags?)|title tag|schema(?:\.org)?|json-?ld|structured data|open ?graph|og:\w+)\b|结构化数据|元描述|元标签|标题标签|开放图谱/i;
const MARKUP_ONLY_RE = /<meta\b|<title\b|application\/ld\+json|"@type"|"@context"/i;
const CONTENT_HINT_RE =
  /\b(?:faq|section|paragraph|copy|heading|h[1-3]|table|pric\w*|definition|sentence|comparison)\b|正文|段落|主标题|小标题|表格|价格|定价|对比|问答|定义|首段|文案|卖点|参数/i;
const STRIP_MARKUP_SNIPPET_RE =
  /<script\b[^>]*application\/ld\+json[^>]*>[\s\S]*?<\/script\s*>|<meta\b[^>]*>|<title\b[^>]*>[\s\S]*?<\/title\s*>/gi;

/** A change to meta tags or structured data only, with no visible copy behind it. */
export function isMetaOrSchemaOnly(finding: { title: string; suggestedDirection?: string; fixAfter?: string }): boolean {
  const change = `${finding.suggestedDirection ?? ''}\n${finding.fixAfter ?? ''}`;
  if (CONTENT_HINT_RE.test(finding.title)) return false;
  if (MARKUP_ONLY_RE.test(change)) {
    const stripped = change.replace(STRIP_MARKUP_SNIPPET_RE, ' ').replace(/\{[\s\S]*?"@context"[\s\S]*?\}/g, ' ');
    if (CONTENT_HINT_RE.test(stripped)) return false;
    return true;
  }
  return META_SCHEMA_RE.test(finding.title) && !CONTENT_HINT_RE.test(change);
}

export const LEVER_GUARDRAIL_NOTE =
  'Meta and schema changes rarely move general ChatGPT recommendations, and no Google AI evidence backs this one, so it is labeled a placebo.';
export const LEVER_GUARDRAIL_NOTE_ZH =
  '只改 meta 标签或结构化数据通常难以带动 ChatGPT 泛问答推荐，且当前缺少 Google AI 实测依据，已标为安慰剂项。';

/**
 * Deterministic lever check: an `on-page` meta or schema tweak backed only by ChatGPT answers is
 * relabeled `placebo` with a note, whatever the model said.
 */
export function applyLeverGuardrail<
  T extends { title: string; lever?: AuditLever; citedEngines: Array<'chatgpt' | 'google'>; review?: PageAuditFindingReview },
>(finding: T, extra: { suggestedDirection?: string; fixAfter?: string; uiLanguage?: 'en' | 'zh' } = {}): T {
  const lever = finding.lever ?? 'on-page';
  const chatgptOnly = finding.citedEngines.length > 0 && !finding.citedEngines.includes('google');
  if (lever !== 'on-page' || !chatgptOnly || !isMetaOrSchemaOnly({ title: finding.title, ...extra })) {
    return finding.lever ? finding : { ...finding, lever };
  }
  const prior = finding.review;
  const guardrailNote = extra.uiLanguage === 'zh' ? LEVER_GUARDRAIL_NOTE_ZH : LEVER_GUARDRAIL_NOTE;
  const note = [prior?.note?.trim(), guardrailNote].filter(Boolean).join(' ');
  const review: PageAuditFindingReview =
    prior && prior.verdict !== 'keep'
      ? { ...prior, note }
      : { verdict: 'revise', reason: 'lever_overclaim', note };
  return { ...finding, lever: 'placebo', review };
}

function guardFinding(finding: PageAuditFinding, uiLanguage: 'en' | 'zh'): PageAuditFinding {
  return applyLeverGuardrail(finding, { suggestedDirection: finding.suggestedDirection, uiLanguage });
}

type CriticRevision = NonNullable<PageAuditCriticOutput['criticReviews'][number]['revision']>;

/** Applies a revise verdict; a revised anchor that is not word for word on the page voids the whole revision. */
export function applyCriticRevision(
  finding: PageAuditFinding,
  revision: CriticRevision | null | undefined,
  sections: PageSection[],
): PageAuditFinding {
  if (!revision) return finding;
  const next: PageAuditFinding = { ...finding };
  if (revision.title?.trim()) next.title = revision.title.trim().slice(0, 160);
  if (revision.suggestedDirection?.trim()) next.suggestedDirection = revision.suggestedDirection.trim().slice(0, 500);
  if (revision.lever) next.lever = revision.lever;
  const movesAnchor = Boolean(revision.anchorQuote?.trim() || revision.sectionId?.trim());
  if (!movesAnchor) return next;
  const section = sections.find((s) => s.id === (revision.sectionId?.trim() || finding.sectionId));
  const quote = revision.anchorQuote?.trim() || finding.anchorQuote;
  if (!section || !quote || !containsSnippet(section.content, quote)) return finding;
  const { excerpt, anchor } = buildSectionExcerpt(section, quote);
  return {
    ...next,
    sectionId: section.id,
    sectionHeading: section.heading,
    startLine: section.startLine,
    endLine: section.endLine,
    sectionExcerpt: excerpt,
    anchorQuote: anchor,
  };
}

export interface RunPageAuditCriticOptions {
  projectId: string;
  findings: PageAuditFinding[];
  targetForensics: PageForensicsResult | null;
  checkedUrls: string[];
  winnerForensics: ForensicsSummary[];
  targetSections: PageSection[];
  targetMarkdown: string;
  uiLanguage: 'en' | 'zh';
  siteFacts?: SiteFactsPage[];
  answerEvidence?: VerifiedCompetitorQuote[];
  rawAnswerExcerpts?: Array<{ engine: string; question: string; excerpt: string }>;
  signal?: AbortSignal;
  transport?: LLMTransport;
  preferredProvider?: 'gemini' | 'deepseek';
  timeoutMs?: number;
  onProgress?: (step: HumanProgressStep) => void;
}

export interface PageAuditCriticResult {
  criticStatus: PageAuditCriticStatus;
  findings: PageAuditFinding[];
  criticReviews: PageAuditCriticReview[];
}

function rejectOnAbort(signal: AbortSignal): { promise: Promise<never>; dispose: () => void } {
  let onAbort = () => {};
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) };
}

/**
 * One bounded review pass over the draft findings. A user cancel is rethrown so nothing is saved;
 * a model error or timeout keeps every finding (unreviewed) and reports `unavailable`, so a
 * finished audit is never thrown away because its reviewer failed.
 */
export async function runPageAuditCritic(options: RunPageAuditCriticOptions): Promise<PageAuditCriticResult> {
  const findings = options.findings.map((f) => (f.lever ? f : { ...f, lever: 'on-page' as const }));
  if (!findings.length) return { criticStatus: 'skipped', findings, criticReviews: [] };
  if (options.signal?.aborted) throw new Error('Aborted');

  const sections = options.targetSections.length ? options.targetSections : [];
  const input: PageAuditCriticAgentInput = {
    uiLanguage: options.uiLanguage,
    findings: findings.map((f) => ({
      id: f.id,
      title: f.title,
      lever: f.lever ?? 'on-page',
      engines: f.citedEngines,
      section: f.sectionHeading,
      anchorQuote: f.anchorQuote,
      proposedChange: f.suggestedDirection,
    })),
    targetForensics: options.targetForensics,
    targetSections: sections.length ? capSections(sections) : [{ id: 'S0', heading: '', content: options.targetMarkdown.slice(0, TOTAL_SECTION_CHAR_CAP) }],
    otherCheckedPages: options.siteFacts ?? [],
    checkedUrls: [...new Set(options.checkedUrls.filter(Boolean))],
    winnerForensics: options.winnerForensics,
    answerQuotes: (options.answerEvidence ?? []).map((q) => ({ engine: q.engine, competitor: q.competitor, quote: q.quote })),
    ...(options.rawAnswerExcerpts?.length ? { rawAnswerExcerpts: options.rawAnswerExcerpts.slice(0, 12) } : {}),
  };

  const timeout = AbortSignal.timeout(options.timeoutMs ?? PAGE_AUDIT_CRITIC_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const guard = rejectOnAbort(signal);
  let output: PageAuditCriticOutput;
  try {
    const run = defaultAgentHub.run(pageAuditCriticAgent, input, {
      projectId: options.projectId,
      transport: options.transport,
      preferredProvider: options.preferredProvider,
      signal,
      uiLanguage: options.uiLanguage,
      // The audit itself succeeded; a failed review is reported by criticStatus, not as an error step.
      onProgress: options.onProgress ? (step) => step.kind !== 'error' && options.onProgress?.(step) : undefined,
    });
    run.catch(() => undefined);
    output = (await Promise.race([run, guard.promise])).output;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return { criticStatus: 'unavailable', findings: findings.map((f) => guardFinding(f, options.uiLanguage)), criticReviews: [] };
  } finally {
    guard.dispose();
  }

  const usableReviews = output.criticReviews.filter((review) => review.verdict !== 'unreviewed');
  const byId = new Map(usableReviews.map((review) => [review.findingId, review]));
  const titles = new Map(findings.map((f) => [f.id, f.title]));
  const criticReviews: PageAuditCriticReview[] = usableReviews.map((review) => ({
    findingId: review.findingId,
    title: titles.get(review.findingId) ?? review.findingId,
    verdict: review.verdict as 'keep' | 'revise' | 'drop',
    ...(review.reason ? { reason: review.reason } : {}),
    ...(review.note?.trim() ? { note: review.note.trim() } : {}),
  }));
  const reviewed = findings.flatMap((finding) => {
    const review = byId.get(finding.id);
    if (!review) return [guardFinding(finding, options.uiLanguage)];
    if (review.verdict === 'drop') return [];
    const applied = review.verdict === 'revise' ? applyCriticRevision(finding, review.revision, sections) : finding;
    // Off-site findings do not belong in the on-page surgical patcher list (mirrors importAgentAudit).
    if (applied.lever === 'off-site') return [];
    const findingReview: PageAuditFindingReview = {
      verdict: review.verdict as 'keep' | 'revise' | 'drop',
      ...(review.reason ? { reason: review.reason } : {}),
      ...(review.note?.trim() ? { note: review.note.trim() } : {}),
    };
    return [guardFinding({ ...applied, review: findingReview }, options.uiLanguage)];
  });
  return { criticStatus: 'ok', findings: reviewed, criticReviews };
}
