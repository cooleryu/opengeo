import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { AgentApiError, agentOpenUrl, zodIssueDetail } from './agent-api';
import {
  loadAppliedDeliverableUrls,
  projectIdentity,
  sanitizeRecommendedCompetitors,
  semanticIssue,
  type AuditIdentityVerdict,
} from './answer-audit-guards';
import { readAnswerAuditData, saveAnswerAudit } from './answer-audit-store';
import {
  browserObservationSchema,
  ingestBrowserObservation,
  isCaptureId,
  readCapture,
  type Capture,
} from './browser-collection';
import { withProjectDb } from './db';
import type { AnswerAuditRecord } from './overview-metrics';
import type { CollectedAnswer } from './providers/types';
import { resolveGeoProject, withGeoProject } from './projects';
import { getResearchBatch, getResearchRun } from './research-store';
import type { ResearchBatch, ResearchObservation } from './research-types';
import { getSeed } from './seed';

// Stored evidence follows the observation language, like model reviews. The zh values are
// written as escapes; decoded they read "Original text saved, awaiting review.",
// "Web search result; no AI answer to review." and "Quote: ".
const TEXT = {
  pending: {
    en: 'Answer saved without model analysis; awaiting review by your coding agent.',
    zh: '已保存原文，等待审核。',
  },
  notApplicable: {
    en: 'This record is a standard web search result with no AI answer to review.',
    zh: '网页搜索结果，没有可审核的 AI 回答。',
  },
  quote: { en: 'Quote: ', zh: '原文：' },
};

function auditBase(projectId: string, batchId: string, questionId: string, observation: ResearchObservation) {
  return {
    projectId,
    batchId,
    questionId,
    engine: observation.engine,
    language: observation.language,
    recordedAt: observation.recordedAt,
    evidencePath: observation.answerPath ?? observation.evidencePath,
    schemaVersion: 1 as const,
  };
}

function isSearchRow(observation: ResearchObservation): boolean {
  return observation.entryType === 'web_search' || observation.entryType === 'api_search' ||
    (!observation.entryType && observation.engine === 'google');
}

/** Agent mode: keep the capture reviewable without any model call. Verdicts stay unknown. */
export function deferAgentReview(batch: ResearchBatch, questionId: string, observation: ResearchObservation): AnswerAuditRecord {
  const search = isSearchRow(observation);
  const message = (search ? TEXT.notApplicable : TEXT.pending)[observation.language === 'en' ? 'en' : 'zh'];
  const record: AnswerAuditRecord = {
    ...auditBase(batch.projectId, batch.id, questionId, observation),
    reviewedAt: new Date().toISOString(),
    method: 'unavailable',
    analysisStatus: search ? 'not_applicable' : 'needs_review',
    mention: 'unknown',
    citation: 'unknown',
    mentionEvidence: message,
    citationEvidence: message,
    officialUrls: [],
    answerComplete: false,
    limitations: [message],
  };
  saveAnswerAudit(record);
  return record;
}

function compactAudit(audit: AnswerAuditRecord | null | undefined) {
  if (!audit) return null;
  return {
    method: audit.method ?? null,
    analysisStatus: audit.analysisStatus ?? null,
    mention: audit.mention,
    citation: audit.citation,
    officialUrls: audit.officialUrls,
    ...(audit.recommendedCompetitors !== undefined ? { recommendedCompetitors: audit.recommendedCompetitors } : {}),
    reviewedAt: audit.reviewedAt ?? null,
  };
}

export const isAgentReviewRequest = (payload: unknown): boolean =>
  Boolean(payload && typeof payload === 'object' && (payload as { action?: unknown }).action === 'submit_agent_review');

/** Mode switches are stripped before the strict capture schema; omitting both keeps the default model review. */
export function agentCaptureMode(payload: unknown): { mode: 'default' | 'agent_deferred'; capture: unknown } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { mode: 'default', capture: payload };
  const { analysisMode, skipModelAnalysis, ...capture } = payload as Record<string, unknown>;
  if (analysisMode === undefined && skipModelAnalysis === undefined) return { mode: 'default', capture: payload };
  if ((analysisMode !== undefined && analysisMode !== 'agent_deferred' && analysisMode !== 'model') ||
      (skipModelAnalysis !== undefined && typeof skipModelAnalysis !== 'boolean') ||
      (analysisMode === 'model' && skipModelAnalysis === true)) {
    throw new AgentApiError('invalid_request', 400, 'analysisMode must be "agent_deferred" (or skipModelAnalysis: true); omit both for the default model review.');
  }
  return { mode: analysisMode === 'agent_deferred' || skipModelAnalysis === true ? 'agent_deferred' : 'default', capture };
}

/** English, field-level errors for agent callers before the shared ingestion path runs. */
function preflightCapture(value: unknown): { projectId: string; questionId: string } {
  const parsed = browserObservationSchema.safeParse(value);
  if (!parsed.success) throw new AgentApiError('invalid_request', 400, zodIssueDetail(parsed.error));
  const input = parsed.data;
  withGeoProject(resolveGeoProject(input.projectId), () => {
    const batch = getResearchBatch(input.projectId, input.batchId);
    const question = batch?.questions.find((item) => item.id === input.questionId && item.decision === 'search_now');
    if (!batch || !question || question[input.language] !== input.query) {
      throw new AgentApiError('stale_request', 409, 'The capture must match a confirmed question of this project and its exact wording in that language; read the active batch with GET /api/geo/read?view=overview.');
    }
  });
  return input;
}

/** Save raw browser evidence and a pending review. Never runs the in-app model, even if configured. */
export async function ingestAgentDeferredObservation(value: unknown) {
  const input = preflightCapture(value);
  const result = await ingestBrowserObservation(value, { review: deferAgentReview });
  const { observation, audit, run } = result;
  return {
    ok: true as const,
    analysisMode: 'agent_deferred' as const,
    projectId: input.projectId,
    captureId: result.captureId,
    duplicate: result.duplicate,
    status: result.status,
    questionId: input.questionId,
    batchId: result.batch?.id ?? null,
    observationId: observation?.id ?? null,
    engine: observation?.engine ?? null,
    language: observation?.language ?? null,
    entryType: observation?.entryType ?? null,
    recordedAt: observation?.recordedAt ?? null,
    evidencePath: observation?.evidencePath ?? null,
    answerPath: observation?.answerPath ?? null,
    citationSource: result.citationSource,
    reviewRequired: audit?.analysisStatus === 'needs_review' || audit?.analysisStatus === 'failed',
    audit: compactAudit(audit),
    runStatus: run?.status ?? null,
    openUrl: agentOpenUrl(input.projectId),
  };
}

const note = z.string().trim().min(1).max(1200);
const reviewSchema = z.object({
  action: z.literal('submit_agent_review'),
  projectId: z.string().min(1).max(200),
  captureId: z.string().refine(isCaptureId, 'invalid capture id'),
  mention: z.enum(['yes', 'no', 'unknown']),
  citation: z.enum(['yes', 'no', 'unknown']),
  identity: z.enum(['matched', 'personal_memory', 'unrecognized', 'excluded', 'ambiguous', 'absent']).optional(),
  mentionQuote: z.string().max(1600).optional(),
  citationUrls: z.array(z.string().min(1).max(2048)).max(40).optional(),
  recommendedCompetitors: z.array(z.object({
    name: z.string().trim().min(1).max(120),
    url: z.string().trim().max(2048).optional(),
  }).strict()).max(8).optional(),
  reason: note,
  mentionEvidence: note.optional(),
  citationEvidence: note.optional(),
  limitations: z.array(note).max(12).optional(),
  notes: note.optional(),
  uiLanguage: z.enum(['en', 'zh']).optional(),
}).strict();
type ReviewInput = z.infer<typeof reviewSchema>;

/** Rebuild the answer exactly as the default model review sees it, from the immutable capture. */
function capturedAnswer(saved: Capture['input']): CollectedAnswer {
  return {
    text: saved.answerText,
    citations: saved.citationSource === 'native' ? (saved.citations ?? saved.sources) : [],
    sources: saved.sources,
    evidence: {
      answerComplete: saved.answerComplete,
      citationsComplete: saved.citationsComplete,
      citationSource: saved.citationSource,
    },
    searchPerformed: saved.conditions.searchMode !== 'off',
    usage: {},
    ...(saved.conditions.model ? { model: saved.conditions.model } : {}),
  };
}

function defaultIdentity(input: ReviewInput): AuditIdentityVerdict {
  if (input.mention === 'yes') return 'matched';
  if (input.mention === 'unknown') return 'ambiguous';
  return 'absent';
}

/**
 * Stricter than the model path on purpose: only URLs from the native citation panel can be a
 * confirmed citation, and "no" needs a citation record whose completeness was verified.
 */
function citationIssue(input: ReviewInput, officialUrls: string[], saved: Capture['input'], answer: CollectedAnswer): string | undefined {
  if (input.citation === 'yes') {
    const native = new Set(saved.citationSource === 'native' ? answer.citations.map((item) => item.url) : []);
    if (!officialUrls.length || officialUrls.some((url) => !native.has(url))) {
      return 'A confirmed citation needs owned URLs copied verbatim from the native citation panel; body links and unverified sources cannot be promoted to citation "yes".';
    }
  }
  if (input.citation === 'no' && (!saved.citationsComplete || saved.citationSource === 'unknown')) {
    return 'Citation completeness was not verified for this capture, so citation "no" cannot be confirmed; keep "unknown" and say why in limitations.';
  }
  return undefined;
}

const VERDICT_FIELDS = ['mention', 'citation', 'mentionEvidence', 'citationEvidence', 'officialUrls',
  'recommendedCompetitors', 'answerComplete', 'analysisStatus', 'limitations'] as const;
function sameVerdict(left: AnswerAuditRecord, right: AnswerAuditRecord): boolean {
  return VERDICT_FIELDS.every((field) => isDeepStrictEqual(left[field], right[field]));
}

function sameObservation(left: AnswerAuditRecord, right: AnswerAuditRecord): boolean {
  return left.questionId === right.questionId && left.engine === right.engine && left.language === right.language &&
    left.recordedAt === right.recordedAt && left.evidencePath === right.evidencePath;
}

/**
 * Shared review-completion predicate used by both agent-read pendingReview and
 * reconcileBrowserRun(). An explicit agent verdict settles the review queue and
 * closes a partial run even when mention or citation remains honestly "unknown".
 */
export function isAuditReviewSettled(audit: AnswerAuditRecord | undefined): boolean {
  if (!audit) return false;
  if (audit.analysisStatus === 'complete' || audit.analysisStatus === 'not_applicable') return true;
  if (audit.method === 'agent' && audit.analysisStatus !== 'failed') return true;
  return audit.analysisStatus === undefined && audit.answerComplete && audit.mention !== 'unknown' && audit.citation !== 'unknown';
}

/**
 * A browser run ends `partial` while its answer awaits review. Once every observation of the run
 * has a settled review, mark it completed. This is the only finished-run transition allowed here.
 */
function reconcileBrowserRun(projectId: string, batchId: string, captureId: string): string | null {
  const runId = `browser-${captureId}`;
  const run = getResearchRun(projectId, runId);
  if (!run || run.status !== 'partial') return run?.status ?? null;
  const batch = getResearchBatch(projectId, batchId);
  const audits = readAnswerAuditData(projectId, batchId).records;
  const observations = batch ? [...batch.questions, ...batch.deferredQuestions].flatMap((question) =>
    question.observations.filter((item) => item.runId === runId)
      .map((item) => auditBase(projectId, batchId, question.id, item))) : [];
  const settled = observations.length > 0 && observations.every((expected) => {
    const audit = audits.find((item) => sameObservation(item, expected as AnswerAuditRecord));
    return isAuditReviewSettled(audit);
  });
  if (!settled) return run.status;
  const now = new Date().toISOString();
  const { error: _error, ...rest } = run;
  const next = { ...rest, status: 'completed' as const, updatedAt: now, completedAt: run.completedAt ?? now };
  withProjectDb(projectId, (db, id) => {
    db.prepare("UPDATE geo_research_runs SET status = 'completed', payload = ?, updated_at = ? WHERE project_id = ? AND id = ? AND status = 'partial'")
      .run(JSON.stringify(next), now, id, runId);
  });
  return 'completed';
}

/**
 * Validate and persist a verdict from the user's coding agent. Every observation fact comes from
 * the saved capture, never from the caller; the same deterministic guards as model reviews apply.
 */
export function submitAgentReview(body: unknown) {
  const parsed = reviewSchema.safeParse(body);
  if (!parsed.success) throw new AgentApiError('invalid_request', 400, zodIssueDetail(parsed.error));
  const input = parsed.data;
  const projectId = resolveGeoProject(input.projectId);
  return withGeoProject(projectId, () => {
    const capture = readCapture(input.captureId);
    if (!capture) throw new AgentApiError('invalid_request', 404, `Capture "${input.captureId}" was not found in this project.`);
    const saved = capture.input;
    if (saved.projectId !== projectId) throw new AgentApiError('invalid_request', 400, 'This capture belongs to a different project.');
    if (saved.entryType !== 'web_answer') {
      throw new AgentApiError('invalid_request', 400, 'This capture is an organic web search result with no AI answer; mention and citation verdicts do not apply.');
    }
    const batch = getResearchBatch(projectId, saved.batchId);
    const observation = batch && [...batch.questions, ...batch.deferredQuestions]
      .find((question) => question.id === saved.questionId)?.observations
      .find((item) => item.id === `browser:${saved.captureId}`);
    if (!batch || !observation) {
      throw new AgentApiError('stale_request', 409, 'The capture file exists but its observation was not recorded; post the capture again with analysisMode "agent_deferred".');
    }
    const answer = capturedAnswer(saved);
    const seed = getSeed();
    const identity = projectIdentity(seed, loadAppliedDeliverableUrls(projectId));
    const officialUrls = [...new Set(input.citationUrls ?? [])];
    const settled = saved.answerComplete && input.mention !== 'unknown' && input.citation !== 'unknown';
    const limitations = [...(input.limitations ?? []), ...(input.notes ? [input.notes] : [])];
    if (!settled && !limitations.length) limitations.push(input.reason);
    const issue = citationIssue(input, officialUrls, saved, answer) ?? semanticIssue({
      mention: input.mention,
      citation: input.citation,
      identity: input.identity ?? defaultIdentity(input),
      mentionQuote: input.mentionQuote ?? '',
      officialUrls,
      answerComplete: saved.answerComplete,
      limitations,
    }, answer, seed, identity, true);
    if (issue) throw new AgentApiError('invalid_request', 400, issue);

    const quote = input.mentionQuote ?? '';
    const mentionEvidence = input.mentionEvidence ?? input.reason;
    const competitors = input.recommendedCompetitors === undefined ? undefined
      : sanitizeRecommendedCompetitors(input.recommendedCompetitors, seed, identity, answer);
    const record: AnswerAuditRecord = {
      ...auditBase(projectId, batch.id, saved.questionId, observation),
      reviewedAt: new Date().toISOString(),
      method: 'agent',
      analysisStatus: settled ? 'complete' : 'needs_review',
      mention: input.mention,
      citation: input.citation,
      mentionEvidence: quote
        ? `${mentionEvidence}\n${TEXT.quote[observation.language === 'en' ? 'en' : 'zh']}${quote}`
        : mentionEvidence,
      citationEvidence: input.citationEvidence ?? input.reason,
      officialUrls,
      ...(competitors !== undefined ? { recommendedCompetitors: competitors } : {}),
      answerComplete: saved.answerComplete,
      limitations,
    };
    const current = readAnswerAuditData(projectId, batch.id).records.find((audit) => sameObservation(audit, record));
    // A replay of the same verdict keeps the existing revision instead of appending a duplicate.
    const duplicate = Boolean(current && current.method === 'agent' && sameVerdict(current, record));
    if (!duplicate) saveAnswerAudit(record);
    return {
      ok: true as const,
      projectId,
      captureId: saved.captureId,
      questionId: saved.questionId,
      duplicate,
      audit: compactAudit(duplicate ? current : record),
      runStatus: reconcileBrowserRun(projectId, batch.id, saved.captureId),
      openUrl: agentOpenUrl(projectId),
    };
  });
}
