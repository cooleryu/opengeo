import { z } from 'zod';
import { AgentApiError, agentOpenUrl, zodIssueDetail } from './agent-api';
import { resolveGeoProject, withGeoProject } from './projects';
import { reviewManualQuestion, saveManualQuestion } from './question-management';
import type { GeoQuestionPlan, QuestionCategory } from './question-types';
import { getLatestResearch } from './research';
import { saveResearchBatchFromPlan } from './research-batch-plan';
import type { ResearchBatch } from './research-types';
import { getSeed } from './seed';
import { database, getQuestionGeneration, getQuestionPlan, saveQuestionPlan } from './store';

const HAN = /\p{Script=Han}/u;
const CATEGORIES = ['brand', 'positioning', 'problem', 'content', 'comparison', 'boundary'] as const;
const questionSchema = z.union([
  z.string(),
  z.object({
    text: z.string(),
    language: z.enum(['en', 'zh']).optional(),
    category: z.enum(CATEGORIES).optional(),
    intent: z.string().trim().min(5).max(600).optional(),
    rationale: z.string().trim().min(5).max(800).optional(),
    expectedResult: z.string().trim().min(5).max(600).optional(),
  }).strict(),
]);
const applySchema = z.object({
  action: z.literal('apply_agent_questions'),
  projectId: z.string().min(1).max(200),
  questions: z.array(questionSchema).min(1).max(8),
  expectedRevision: z.number().int().positive().optional(),
  reason: z.string().trim().min(5).max(900).optional(),
  uiLanguage: z.enum(['en', 'zh']).optional(),
}).strict();

type AgentQuestion = {
  text: string;
  key: string;
  language: 'en' | 'zh';
  category: QuestionCategory;
  intent: string;
  rationale: string;
  expectedResult: string;
};

// Same comparison key as the question planner's duplicate check.
const questionKey = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function normalizeQuestions(input: z.infer<typeof applySchema>, projectName: string): AgentQuestion[] {
  const seen = new Set<string>();
  return input.questions.map((raw, index) => {
    const item = typeof raw === 'string' ? { text: raw } : raw;
    const text = item.text.replace(/\s+/g, ' ').trim();
    const where = `questions.${index}`;
    if (text.length < 3 || text.length > 300) throw new AgentApiError('invalid_request', 400, `${where}: text must be 3-300 characters.`);
    const language = item.language ?? (HAN.test(text) ? 'zh' : 'en');
    if (language === 'en' && (HAN.test(text) || !/[A-Za-z]{3,}/.test(text))) {
      throw new AgentApiError('invalid_request', 400, `${where}: an English question must be written in English without Chinese characters.`);
    }
    if (language === 'zh' && !HAN.test(text)) {
      throw new AgentApiError('invalid_request', 400, `${where}: a Chinese question must contain Chinese text.`);
    }
    const key = questionKey(text);
    if (seen.has(key)) throw new AgentApiError('invalid_request', 400, `${where}: duplicate question.`);
    seen.add(key);
    const brand = Boolean(questionKey(projectName)) && key.includes(questionKey(projectName));
    return {
      text,
      key,
      language,
      category: 'category' in item && item.category ? item.category : brand ? 'brand' : 'problem',
      intent: ('intent' in item && item.intent) || 'A buyer asks an AI assistant this question while choosing a solution.',
      rationale: ('rationale' in item && item.rationale) || 'Chosen with the coding agent to track how AI answers this buyer question.',
      expectedResult: ('expectedResult' in item && item.expectedResult) || 'The answer mentions or cites this project where it is relevant.',
    };
  });
}

/** True when the active frozen batch already holds exactly these questions in these languages. */
function matchesActiveBatch(batch: ResearchBatch | null, questions: AgentQuestion[]): boolean {
  if (!batch || batch.questions.length !== questions.length) return false;
  const remaining = [...batch.questions];
  return questions.every((question) => {
    const index = remaining.findIndex((item) => questionKey(item[question.language] ?? '') === question.key);
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
}

function summary(projectId: string, batch: ResearchBatch, plan: GeoQuestionPlan, created: boolean) {
  return {
    ok: true as const,
    projectId,
    created,
    batchId: batch.id,
    planRevision: plan.revision,
    questionCount: batch.questions.length,
    questions: batch.questions.map((question) => ({
      id: question.id,
      text: question.en || question.zh,
      language: question.en ? 'en' as const : 'zh' as const,
      ...(question.category ? { category: question.category } : {}),
    })),
    openUrl: agentOpenUrl(projectId, 'missed'),
  };
}

/**
 * Save, review, select and confirm 1-8 agent-written questions in one write transaction.
 * The plan revision moves once, so an open Overview tab never sees (or auto-confirms) a
 * half-applied set. Replaying the same set returns the active batch unchanged.
 */
export function applyAgentQuestions(body: unknown) {
  const parsed = applySchema.safeParse(body);
  if (!parsed.success) throw new AgentApiError('invalid_request', 400, zodIssueDetail(parsed.error));
  const input = parsed.data;
  const projectId = resolveGeoProject(input.projectId);
  return withGeoProject(projectId, () => {
    const seed = getSeed();
    const questions = normalizeQuestions(input, seed.project.name);
    const generation = getQuestionGeneration()?.status;
    if (generation === 'queued' || generation === 'running') {
      throw new AgentApiError('invalid_request', 409, 'In-app question preparation is running; retry when it finishes.', { reason: 'question_busy' });
    }
    const db = database();
    return db.transaction(() => {
      let plan: GeoQuestionPlan;
      try {
        plan = getQuestionPlan();
      } catch {
        throw new AgentApiError('stale_request', 409, 'The project has no usable positioning yet; call upsert_agent_project first.',
          { reason: 'understanding_incomplete' });
      }
      const active = getLatestResearch(projectId, db);
      if (active && matchesActiveBatch(active, questions)) return summary(projectId, active, plan, false);
      if (input.expectedRevision !== undefined && input.expectedRevision !== plan.revision) {
        throw new AgentApiError('stale_request', 409, `The question plan is at revision ${plan.revision}, not ${input.expectedRevision}.`,
          { reason: 'revision_changed' });
      }
      const reason = input.reason ?? 'Confirmed through the coding agent on the user\'s behalf.';
      let next: GeoQuestionPlan = { ...plan, candidates: plan.candidates.map((item) => ({ ...item, selected: false })) };
      for (const [index, question] of questions.entries()) {
        try {
          let candidate = next.candidates.find((item) => !item.supersededByCandidateId && questionKey(item.query) === question.key);
          if (!candidate) {
            next = saveManualQuestion(next, seed, { query: question.text, category: question.category, intent: question.intent,
              rationale: question.rationale, expectedResult: question.expectedResult, assetIds: [] });
            candidate = next.candidates.at(-1)!;
          }
          const id = candidate.id;
          next = reviewManualQuestion(next, seed, { candidateId: id, decision: 'include', reason });
          next = { ...next, candidates: next.candidates.map((item) => (item.id === id ? { ...item, selected: true } : item)) };
        } catch {
          throw new AgentApiError('invalid_request', 400, `questions.${index} was rejected by question-plan checks: a "brand" question must name the project, other categories must not contain the project name, owner or official URL, and no question may copy the positioning text.`);
        }
      }
      saveQuestionPlan({ ...next, status: 'ready' }, plan);
      const saved = getQuestionPlan();
      return summary(projectId, saveResearchBatchFromPlan(saved, seed, db), saved, true);
    }).immediate();
  });
}
