import { z } from 'zod';
import { readAgentParameters, readAgentText } from './agent-files';
import { requireGeoModelConnection, type GeoStructuredModel } from './connection-settings';
import { singleRequestModel } from './connection-test';
import { saveAnswerAudit } from './answer-audit-store';
import {
  getCandidateCitations,
  loadAppliedDeliverableUrls,
  projectIdentity,
  sanitizeRecommendedCompetitors,
  semanticIssue,
  webUrl,
} from './answer-audit-guards';
import { withFailureReason } from './model-failure';
import type { AnswerAuditRecord } from './overview-metrics';
import type { CollectedAnswer } from './providers/types';
import type { ResearchBatch, ResearchObservation } from './research-types';
import { withGeoProject } from './projects';
import { getSeed } from './seed';

export { domainBrandAlias, hasCanonicalWebsiteUrl, hasWebsiteHostCitation } from './answer-audit-guards';

const parameterSchema = z.object({
  inputLimitBytes: z.number().int().positive(),
  apiTimeoutMs: z.number().int().positive(),
  temperature: z.number().min(0).max(2),
  maxTokens: z.number().int().positive(),
}).strict();
const reason = z.string().trim().min(1).max(1200);
const verdict = z.enum(['yes', 'no', 'unknown']);
const auditedCompetitorSchema = z.object({
  name: z.string().trim().min(1).max(120),
  url: z.string().trim().max(2048).optional(),
}).strict();

// Every core field is required; recommendedCompetitors is optional for backward compatibility with older mocks.
// Keep identity and mentionQuote right after mention/citation so providers that emit JSON from a prompt-injected
// schema (such as DeepSeek compatibility mode) output them before long competitor/limitation arrays.
const resultSchema = z.object({
  mention: verdict,
  citation: verdict,
  identity: z.enum(['matched', 'personal_memory', 'unrecognized', 'excluded', 'ambiguous', 'absent']),
  mentionQuote: z.string().max(1600),
  mentionEvidence: reason,
  citationEvidence: reason,
  officialUrls: z.array(z.string().min(1).max(2048)).max(40),
  recommendedCompetitors: z.array(auditedCompetitorSchema).max(8).optional(),
  answerComplete: z.boolean(),
  limitations: z.array(reason).max(12),
}).strict();

type ModelResult = z.infer<typeof resultSchema>;

// Some providers send null, or leave the field out, when there is nothing to quote. That
// means "no quote"; a positive verdict without a verbatim quote is still rejected below.
// Long answers can name more competitors than the side list keeps; that list is extra
// information, not the verdict, so keep the first ones instead of failing the review.
const IDENTITY_SYNONYMS: Record<string, ModelResult['identity']> = {
  matched: 'matched',
  match: 'matched',
  exact: 'matched',
  exact_match: 'matched',
  confirmed: 'matched',
  identified: 'matched',
  official: 'matched',
  direct: 'matched',
  direct_match: 'matched',
  yes: 'matched',
  personal_memory: 'personal_memory',
  personal: 'personal_memory',
  memory: 'personal_memory',
  user_memory: 'personal_memory',
  chat_memory: 'personal_memory',
  private_memory: 'personal_memory',
  login_memory: 'personal_memory',
  session_memory: 'personal_memory',
  unrecognized: 'unrecognized',
  not_recognized: 'unrecognized',
  unknown_project: 'unrecognized',
  excluded: 'excluded',
  homonym: 'excluded',
  other_project: 'excluded',
  different_project: 'excluded',
  wrong_project: 'excluded',
  unrelated: 'excluded',
  ambiguous: 'ambiguous',
  unclear: 'ambiguous',
  uncertain: 'ambiguous',
  absent: 'absent',
  none: 'absent',
  missing: 'absent',
  not_mentioned: 'absent',
  not_found: 'absent',
  not_present: 'absent',
  unmentioned: 'absent',
  no: 'absent',
};

function normalizeReply(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const reply = { ...(raw as Record<string, unknown>) };
  if (reply.mentionQuote === null || reply.mentionQuote === undefined) reply.mentionQuote = '';
  if (typeof reply.identity === 'string') {
    const key = reply.identity
      .trim()
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    const normalized = IDENTITY_SYNONYMS[key];
    if (normalized) reply.identity = normalized;
  }
  // "Not mentioned" with no quote and no identity is the absent case; the checks below still
  // reject it when the answer does contain the project's name.
  if (
    (reply.identity === undefined || reply.identity === null || reply.identity === '') &&
    reply.mention === 'no' &&
    reply.mentionQuote === ''
  ) {
    reply.identity = 'absent';
  }
  if (Array.isArray(reply.recommendedCompetitors)) reply.recommendedCompetitors = reply.recommendedCompetitors.slice(0, 8);
  return reply;
}

/** Analyze once after collection. Only persistence errors escape to the caller. */
export async function analyzeResearchObservation(
  batch: ResearchBatch,
  questionId: string,
  observation: ResearchObservation,
  answer?: CollectedAnswer,
  options: { model?: GeoStructuredModel; persist?: (audit: AnswerAuditRecord) => void;
    onValidatedResult?: (result: ModelResult, issue?: string) => void } = {},
): Promise<AnswerAuditRecord> {
  const isEn = observation.language === 'en';
  const outputLanguage: 'en' | 'zh' = isEn ? 'en' : 'zh';
  const base = {
    projectId: batch.projectId,
    batchId: batch.id,
    questionId,
    engine: observation.engine,
    language: observation.language,
    recordedAt: observation.recordedAt,
    evidencePath: observation.answerPath ?? observation.evidencePath,
    schemaVersion: 1 as const,
  };
  const persist = (audit: AnswerAuditRecord) => {
    (options.persist ?? saveAnswerAudit)(audit);
    return audit;
  };
  const unresolved = (message: string, status: AnswerAuditRecord['analysisStatus'] = 'needs_review',
    method: AnswerAuditRecord['method'] = 'unavailable'): AnswerAuditRecord => ({
    ...base, reviewedAt: new Date().toISOString(), method, analysisStatus: status,
    mention: 'unknown', citation: 'unknown', mentionEvidence: message, citationEvidence: message,
    officialUrls: [], answerComplete: false, limitations: [message],
  });
  if (observation.entryType === 'web_search' || observation.entryType === 'api_search' ||
      (!observation.entryType && observation.engine === 'google')) {
    return persist(unresolved(
      isEn ? 'This record is a standard web search result with no AI answer to review.' : '此记录是网页搜索结果，没有可审核的 AI 回答。',
      'not_applicable',
    ));
  }
  if (!answer || typeof answer.text !== 'string' || !answer.text.trim() ||
      !Array.isArray(answer.citations) || answer.evidence?.answerComplete !== true ||
      !['native', 'unknown', 'none'].includes(answer.evidence.citationSource)) {
    return persist(unresolved(
      isEn
        ? 'Missing a complete answer body or citation record; mention and citation cannot be verified.'
        : '缺少完整回答正文或引用采集记录，不能确认提及或引用。',
    ));
  }
  if (answer.citations.some((citation) => !citation || !webUrl(citation.url) || typeof citation.title !== 'string')) {
    return persist(unresolved(
      isEn ? 'Platform citation records are malformed and need verification.' : '平台原生引用格式不完整，须重新核实。',
    ));
  }

  let audit: AnswerAuditRecord;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempted = false;
  let validated: { result: ModelResult; issue?: string } | undefined;
  const controller = new AbortController();
  try {
    const parameters = readAgentParameters('answer-evidence-review', parameterSchema);
    const seed = withGeoProject(batch.projectId, getSeed);
    if (seed.project.id !== batch.projectId || ![...batch.questions, ...batch.deferredQuestions].some((question) => question.id === questionId)) {
      audit = unresolved(
        isEn ? 'Project or question does not belong to the specified batch; review skipped.' : '项目或问题不属于指定批次，未进行审核。',
        'failed',
      );
    } else {
      const appliedUrls = loadAppliedDeliverableUrls(batch.projectId);
      const identity = projectIdentity(seed, appliedUrls);
      const candidateCitations = getCandidateCitations(answer).slice(0, 20);
      const observedSourceHints = (answer.sources ?? [])
        .slice(0, 20)
        .map((s) => ({ title: s.title, url: s.url }));
      const messages = [
        { role: 'system' as const, content: readAgentText('answer-evidence-review') },
        { role: 'user' as const, content: JSON.stringify({ outputLanguage, project: identity, query: observation.query,
          answer: { text: answer.text,
            nativeCitations: answer.evidence.citationSource === 'native' ? answer.citations : [],
            candidateCitations,
            ...(observedSourceHints.length ? { observedSourceHints } : {}),
            evidence: answer.evidence } }) },
      ];
      const bytes = Buffer.byteLength(JSON.stringify({ messages, schema: z.toJSONSchema(resultSchema) }), 'utf8');
      if (bytes > parameters.inputLimitBytes) {
        audit = unresolved(
          isEn
            ? `Review input exceeded ${parameters.inputLimitBytes} bytes; full original text preserved for manual verification.`
            : `审核输入超过 ${parameters.inputLimitBytes} 字节限制；保留完整原文待核实，未截断或调用模型。`,
        );
      } else {
        let model = options.model;
        if (!model) {
          model = singleRequestModel(requireGeoModelConnection(), fetch, controller.signal);
          timer = setTimeout(() => controller.abort(), parameters.apiTimeoutMs);
        }
        attempted = true;
        const ask = (requestMessages = messages) => model.generateObject({
          schema: resultSchema,
          messages: requestMessages,
          prepare: normalizeReply,
          options: { temperature: parameters.temperature, maxTokens: parameters.maxTokens },
        });
        let raw: unknown;
        try { raw = await ask(); }
        catch (error) {
          // A reply in the wrong shape is usually a one-off slip: ask the same model once more with the failing field paths, then stop.
          if (!(error instanceof z.ZodError) || controller.signal.aborted) throw error;
          const fields = [...new Set(error.issues.map((issue) => issue.path.join('.') || 'root'))].slice(0, 5).join(', ');
          raw = await ask([
            ...messages,
            {
              role: 'user',
              content: isEn
                ? `Your previous JSON response missed required fields or violated the schema (${fields}). Return the full JSON object including every required field: mention, citation, identity, mentionQuote, mentionEvidence, citationEvidence, officialUrls, answerComplete, limitations. identity must be one of matched, personal_memory, unrecognized, excluded, ambiguous, absent.`
                : `上一次返回的 JSON 缺少必填字段或字段格式不符合 Schema（${fields}）。请重新返回完整 JSON 对象，务必包含全部必填字段：mention、citation、identity、mentionQuote、mentionEvidence、citationEvidence、officialUrls、answerComplete、limitations。其中 identity 只能取 matched、personal_memory、unrecognized、excluded、ambiguous、absent 之一。`,
            },
          ]);
        }
        const parsed = resultSchema.safeParse(normalizeReply(raw));
        if (!parsed.success) {
          audit = unresolved(
            isEn
              ? 'Model response missed required fields or had invalid formatting; no verdict was recorded.'
              : '模型返回缺少必填字段或字段格式不正确，未采用任何结论。',
            'failed',
            'model',
          );
        } else {
          const result = parsed.data;
          const issue = semanticIssue(result, answer, seed, identity, isEn);
          validated = { result, issue };
          if (issue) audit = unresolved(issue, 'failed', 'model');
          else {
            const recommendedCompetitors = sanitizeRecommendedCompetitors(
              result.recommendedCompetitors,
              seed,
              identity,
              answer,
            );
            audit = {
              ...base, reviewedAt: new Date().toISOString(), method: 'model',
              analysisStatus: result.answerComplete && result.mention !== 'unknown' && result.citation !== 'unknown'
                ? 'complete' : 'needs_review',
              mention: result.mention, citation: result.citation,
              mentionEvidence: result.mentionQuote
                ? `${result.mentionEvidence}\n${isEn ? 'Quote: ' : '原文：'}${result.mentionQuote}` : result.mentionEvidence,
              citationEvidence: result.citationEvidence, officialUrls: [...new Set(result.officialUrls)],
              // An explicit (even empty) list means "reviewed"; omission keeps the legacy fallback.
              ...(result.recommendedCompetitors !== undefined ? { recommendedCompetitors } : {}),
              answerComplete: result.answerComplete, limitations: result.limitations,
            };
          }
        }
      }
    }
  } catch (error) {
    // Provider exceptions may contain credentials, request URLs, or response bodies: keep only a safe reason.
    audit = unresolved(
      controller.signal.aborted
        ? (isEn ? 'Answer review timed out without retrying; result left for verification.' : '回答审核超时，未自动重试；结果待核实。')
        : attempted
          ? withFailureReason(isEn ? 'Model review call failed; result left for verification.' : '模型审核调用失败；结果待核实。', error)
          : (isEn ? 'Review model is unavailable or not configured; result left for verification.' : '审核模型不可用或尚未配置，结果待核实。'),
      attempted ? 'failed' : 'needs_review',
      attempted ? 'model' : 'unavailable',
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
  // Evidence storage failures must surface as write failures, not model failures.
  if (validated) options.onValidatedResult?.(validated.result, validated.issue);
  // Do not turn a failed write into a successful audit response.
  return persist(audit);
}
