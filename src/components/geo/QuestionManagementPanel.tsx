'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, Minus, Plus, Search, X } from 'lucide-react';
import ResearchEngineIcon from './ResearchEngineIcon';
import { useUiLanguage } from './UiLanguageContext';
import type { GeoState } from '@/lib/geo/types';
import type {
  QuestionCandidate, QuestionCategory, QuestionDecision,
} from '@/lib/geo/question-types';
import type {
  ResearchBatch, ResearchQuestion, ResearchEngine,
} from '@/lib/geo/research-types';
import {
  RESEARCH_ENGINE_NAMES, RESEARCH_ENGINES, getBatchResearchEngines, isResearchEngine,
} from '@/lib/geo/research-engines';
import { inferContentLang, resolveProjectTargetLanguage } from '@/lib/geo/i18n';
import {
  getLatestResearchObservation, getResearchRows, isBrandQuestion, type ResearchFilter,
} from '@/lib/geo/research-view';
import GeoSelect from './GeoSelect';
import QuestionAssessmentDetails, { hasQuestionAssessment } from './QuestionAssessmentDetails';
import './question-management.css';

type Props = {
  data: GeoState;
  busy: boolean;
  onAction: (action: string, fields: Record<string, unknown>) => Promise<boolean>;
  onResult: (
    question: ResearchQuestion,
    language: 'zh' | 'en',
    engine?: ResearchFilter['engine'],
    record?: { batch: ResearchBatch; recordKey: string },
  ) => void;
  onEvidence: (path: string) => void;
  onLegacy: () => void;
  onBackOverview?: () => void;
  onRefresh?: () => Promise<void> | void;
};
type Draft = {
  candidateId?: string;
  sourceQuestionId?: string;
  initialQuery?: string;
  queryEnTouched?: boolean;
  query: string;
  queryEn: string;
  category: QuestionCategory;
  intent: string;
  rationale: string;
  expectedResult: string;
  assetIds: string[];
};
type InlineWordingEdit = {
  rowKey: string;
  previousCandidateId?: string;
  sourceQuestionId?: string;
  editingField: 'query' | 'queryEn';
  baseQuery: string;
  initialValue: string;
  value: string;
  category: QuestionCategory;
  intent: string;
  rationale: string;
  expectedResult: string;
  assetIds: string[];
};
type QuestionRow = {
  key: string;
  research?: ResearchQuestion;
  candidate?: QuestionCandidate;
};
type PendingResearchAudit = {
  projectId: string;
  session: number;
  planId: string;
  revision: number;
  batchId: string;
  questionId: string;
  query: string;
  queryEn: string;
};

const normalizedQuestion = (value: string) => value.normalize('NFC').trim().replace(/\s+/g, ' ');

function matchesResearchWording(
  candidate: QuestionCandidate,
  research: Pick<ResearchQuestion, 'zh' | 'en'>,
) {
  if (
    !research.zh &&
    !candidate.queryEn &&
    normalizedQuestion(candidate.query) === normalizedQuestion(research.en)
  ) {
    return true;
  }
  return (
    normalizedQuestion(candidate.query) === normalizedQuestion(research.zh) &&
    normalizedQuestion(candidate.queryEn || '') === normalizedQuestion(research.en)
  );
}

function matchesResearch(candidate: QuestionCandidate, research: ResearchQuestion) {
  if (candidate.id === research.candidateId || candidate.id === research.id) return true;
  const query = normalizedQuestion(candidate.query);
  // Merge only the same wording; a shared source ID alone does not make a
  // rewritten question equivalent. Keep the research record available intact.
  return (
    [research.zh, research.en].some((value) => normalizedQuestion(value) === query) &&
    (!candidate.queryEn || normalizedQuestion(candidate.queryEn) === normalizedQuestion(research.en))
  );
}

const blank = (): Draft => ({
  query: '',
  queryEn: '',
  category: 'problem',
  intent: '',
  rationale: '',
  expectedResult: '',
  assetIds: [],
});

const decisions: Record<QuestionDecision, { en: string; zh: string }> = {
  include: { en: 'Track now', zh: '现在值得搜' },
  explore: { en: 'Keep & explore', zh: '值得保留，待补充' },
  exclude: { en: 'Skip for now', zh: '暂不考虑' },
};

const draftCategories: Array<{ value: QuestionCategory; en: string; zh: string }> = [
  { value: 'problem', en: 'Problem / Discovery (no brand name)', zh: '需求发现（不含品牌名）' },
  { value: 'comparison', en: 'Category / Alternative comparison', zh: '品类对比与选型' },
  { value: 'brand', en: 'Brand lookup (includes product name)', zh: '品牌直搜（包含产品名）' },
  { value: 'positioning', en: 'Positioning fit', zh: '定位匹配' },
  { value: 'content', en: 'Topic / Content question', zh: '具体内容与方案' },
  { value: 'boundary', en: 'Usage & limits', zh: '使用方式与边界' },
];

export default function QuestionManagementPanel({
  data,
  busy,
  onAction,
  onResult,
  onLegacy,
  onBackOverview,
}: Props) {
  const { uiLanguage, t } = useUiLanguage();
  const isEn = uiLanguage === 'en';
  const langKey = isEn ? 'en' : 'zh';
  const [scope, setScope] = useState<'observed' | 'backlog'>(() =>
    (data.latestResearch?.questions.length ?? 0) > 0 ? 'observed' : 'backlog',
  );
  const [search, setSearch] = useState('');
  const [language, setLanguage] = useState<'zh' | 'en'>(() =>
    resolveProjectTargetLanguage(data.project, data.latestResearch),
  );
  const [resultEngine, setResultEngine] = useState<ResearchFilter['engine']>('all');
  const [kind, setKind] = useState<ResearchFilter['kind']>('all');
  const [resultStatus, setResultStatus] = useState<ResearchFilter['result']>('all');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [inlineEdit, setInlineEdit] = useState<InlineWordingEdit | null>(null);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [auditingId, setAuditingId] = useState<string | null>(null);
  const [pendingAutoSelectId, setPendingAutoSelectId] = useState<string | null>(null);
  const [pendingResearchAudit, setPendingResearchAudit] = useState<PendingResearchAudit | null>(null);
  const pendingResearchAuditRef = useRef<PendingResearchAudit | null>(null);
  const [decision, setDecision] = useState<QuestionDecision>('explore');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [loadedResearchBatch, setResearchBatch] = useState<ResearchBatch | null>(
    data.latestResearch ?? null,
  );
  const projectRef = useRef(data.project.id);
  const projectSession = useRef(0);
  if (projectRef.current !== data.project.id) {
    projectRef.current = data.project.id;
    projectSession.current += 1;
  }
  const researchBatch =
    loadedResearchBatch?.projectId === data.project.id ? loadedResearchBatch : null;
  const modal = useRef<HTMLDialogElement>(null);
  const plan = data.questionPlan;
  const candidates = plan.candidates.filter((item) => !item.supersededByCandidateId);
  const review = candidates.find((item) => item.id === reviewId) ?? null;
  const savedReviewDecision = review?.review.decision;
  const savedReviewReason = review?.review.reason;
  const savedReviewStatus = review?.review.status;
  const selected = candidates.filter((item) => item.selected);
  const pending = candidates.filter((item) => item.review.status === 'pending');
  const observed = researchBatch?.questions ?? [];
  const deferred = researchBatch?.deferredQuestions ?? [];
  const linkedCandidates = new Set<string>();
  for (const research of observed) {
    const candidate = candidates.find((item) => matchesResearch(item, research));
    if (candidate) linkedCandidates.add(candidate.id);
  }
  const backlogRows: QuestionRow[] = deferred.map((research) => {
    const candidate = candidates.find(
      (item) => !linkedCandidates.has(item.id) && matchesResearch(item, research),
    );
    if (candidate) linkedCandidates.add(candidate.id);
    return { key: `research-${research.id}`, research, candidate };
  });
  backlogRows.push(
    ...candidates
      .filter((item) => !linkedCandidates.has(item.id))
      .map((candidate) => ({ key: `candidate-${candidate.id}`, candidate })),
  );
  const rows: QuestionRow[] =
    scope === 'observed'
      ? observed.map((research) => ({
          key: `research-${research.id}`,
          research,
          candidate: candidates.find((item) => matchesResearchWording(item, research)),
        }))
      : backlogRows;
  const recordedEngines = researchBatch ? getBatchResearchEngines(researchBatch) : [];
  const defaultTargetLang = resolveProjectTargetLanguage(data.project, researchBatch);
  const hasZhObservations = Boolean(
    researchBatch?.questions.some((q) => q.observations.some((obs) => obs.language === 'zh')),
  );
  const availableEngines: ResearchEngine[] =
    recordedEngines.length > 0
      ? RESEARCH_ENGINES.filter((engine) => recordedEngines.includes(engine))
      : [...RESEARCH_ENGINES];
  const displayedEngines: ResearchEngine[] =
    resultEngine === 'all' ? availableEngines : [resultEngine];
  const matchingResults = researchBatch
    ? getResearchRows(researchBatch, { language, engine: resultEngine, kind, result: resultStatus })
    : [];
  const matchingQuestionIds = new Set(matchingResults.map((row) => row.question.id));
  const visibleRows = rows.filter(({ research, candidate }) => {
    if (scope === 'observed' && !matchingQuestionIds.has(research!.id)) return false;
    const queries = [research?.zh, research?.en, candidate?.query, candidate?.queryEn];
    return queries.join(' ').toLowerCase().includes(search.toLowerCase());
  });

  useEffect(() => {
    setResearchBatch(data.latestResearch ?? null);
  }, [data.latestResearch]);

  useEffect(() => {
    const controller = new AbortController();
    setDraft(null);
    setInlineEdit(null);
    setPendingAutoSelectId(null);
    setReviewId(null);
    setAuditingId(null);
    setPendingResearchAudit(null);
    pendingResearchAuditRef.current = null;
    fetch(`/api/geo/research?project=${encodeURIComponent(data.project.id)}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) return null;
        return result as { batch: ResearchBatch | null };
      })
      .then((result) => {
        if (controller.signal.aborted || !result) return;
        setResearchBatch(result.batch);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [data.project.id]);

  useEffect(() => {
    if (draft || review) {
      if (!modal.current?.open) modal.current?.showModal();
    } else modal.current?.close();
  }, [draft, review]);

  useEffect(() => {
    if (!savedReviewDecision) return;
    setDecision(savedReviewDecision);
    setReason(savedReviewStatus === 'pending' ? '' : savedReviewReason || '');
  }, [reviewId, savedReviewDecision, savedReviewReason, savedReviewStatus]);

  const close = () => {
    if (!busy && !auditingId) {
      setDraft(null);
      setReviewId(null);
      setError('');
    }
  };

  useEffect(() => {
    const read = () => {
      const params = new URLSearchParams(window.location.search);
      const value = params.get('questionScope') || params.get('scope');
      const hasObserved = (data.latestResearch?.questions.length ?? 0) > 0;
      setScope(
        value === 'backlog' || value === 'draft' || value === 'deferred'
          ? 'backlog'
          : value === 'observed'
            ? 'observed'
            : hasObserved ? 'observed' : 'backlog',
      );
      setSearch(params.get('questionSearch') || params.get('search') || '');
      const paramLang = params.get('language');
      setLanguage(
        paramLang === 'zh' || paramLang === 'en'
          ? paramLang
          : resolveProjectTargetLanguage(data.project, data.latestResearch),
      );
      const engine = params.get('engine');
      setResultEngine(isResearchEngine(engine) ? engine : 'all');
      const nextKind = params.get('kind');
      setKind(nextKind === 'brand' || nextKind === 'discovery' ? nextKind : 'all');
      const result = params.get('result');
      setResultStatus(
        result === 'found' || result === 'not_observed' || result === 'unmeasured' ? result : 'all',
      );
    };
    read();
    window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, [data.project, data.latestResearch]);

  const controls = (
    patch: Partial<{
      scope: typeof scope;
      search: string;
      language: 'zh' | 'en';
      resultEngine: ResearchFilter['engine'];
      kind: ResearchFilter['kind'];
      resultStatus: ResearchFilter['result'];
    }>,
  ) => {
    const next = { scope, search, language, resultEngine, kind, resultStatus, ...patch };
    setScope(next.scope);
    setSearch(next.search);
    setLanguage(next.language);
    setResultEngine(next.resultEngine);
    setKind(next.kind);
    setResultStatus(next.resultStatus);
    const url = new URL(window.location.href);
    url.searchParams.set('questionScope', next.scope);
    url.searchParams.set('questionSearch', next.search);
    url.searchParams.set('search', next.search);
    url.searchParams.delete('questionCategory');
    url.searchParams.set('language', next.language);
    url.searchParams.set('engine', next.resultEngine);
    url.searchParams.set('kind', next.kind);
    url.searchParams.set('result', next.resultStatus);
    window.history.replaceState(null, '', url);
    setError('');
  };

  const action = useCallback(
    async (name: string, fields: Record<string, unknown>) => {
      setError('');
      try {
        const ok = await onAction(name, { ...fields, planId: plan.id, revision: plan.revision });
        if (!ok) {
          setError(isEn ? 'Change was not saved. Please try again.' : '操作未保存，请重试。');
        }
        return ok;
      } catch (failure) {
        setError(
          failure instanceof Error
            ? failure.message
            : isEn ? 'Change was not saved. Please try again.' : '操作未保存，请重试。',
        );
        return false;
      }
    },
    [isEn, onAction, plan.id, plan.revision],
  );

  const reviewCandidate = useCallback((item: QuestionCandidate) => {
    setReviewId(item.id);
    setDecision(item.review.decision);
    setReason(item.review.status === 'pending' ? '' : item.review.reason);
    setError('');
  }, []);

  const auditCandidate = async (item: QuestionCandidate) => {
    if (busy || auditingId || !data.settings.modelConfigured) return;
    const projectId = projectRef.current;
    const session = projectSession.current;
    reviewCandidate(item);
    setAuditingId(item.id);
    try {
      await action('audit_question', { candidateId: item.id });
    } finally {
      if (projectRef.current === projectId && projectSession.current === session) {
        setAuditingId(null);
      }
    }
  };

  const auditResearch = async (item: ResearchQuestion) => {
    if (busy || auditingId || !data.settings.modelConfigured || !researchBatch) return;
    const existing = candidates.find((candidate) => matchesResearchWording(candidate, item));
    if (existing) {
      await auditCandidate(existing);
      return;
    }
    const request: PendingResearchAudit = {
      projectId: data.project.id,
      session: projectSession.current,
      planId: plan.id,
      revision: plan.revision,
      batchId: researchBatch.id,
      questionId: item.id,
      query: item.zh || item.en,
      queryEn: item.zh ? item.en : '',
    };
    setAuditingId(`research:${item.id}`);
    const ok = await action('save_question', {
      sourceQuestionId: item.id,
      query: item.zh || item.en,
      queryEn: item.zh ? item.en : '',
      category: isBrandQuestion(item) ? 'brand' : 'problem',
      intent:
        item.valueReason.slice(0, 600).trim() ||
        (isEn ? 'Usage context for the original question is pending review.' : '原问题的使用情境待核查。'),
      rationale:
        item.evidenceBasis.slice(0, 800).trim() ||
        (isEn ? 'Business value of the original question is pending review.' : '原问题的争取价值待审阅。'),
      expectedResult:
        item.answerability.slice(0, 600).trim() ||
        (isEn ? 'Current content coverage is pending review.' : '当前承接情况待核查。'),
      assetIds: [],
    });
    if (projectRef.current !== request.projectId || projectSession.current !== request.session) {
      return;
    }
    if (!ok) {
      setAuditingId(null);
      return;
    }
    pendingResearchAuditRef.current = request;
    setPendingResearchAudit(request);
  };

  useEffect(() => {
    const request = pendingResearchAudit;
    if (!request || pendingResearchAuditRef.current !== request) return;
    if (
      projectRef.current !== request.projectId ||
      projectSession.current !== request.session ||
      plan.id !== request.planId
    ) {
      pendingResearchAuditRef.current = null;
      setPendingResearchAudit(null);
      setAuditingId(null);
      return;
    }
    if (plan.revision <= request.revision) return;
    const candidate = plan.candidates.find(
      (item) =>
        !item.supersededByCandidateId &&
        item.sourceQuestionId === request.questionId &&
        item.sourceResearchBatchId === request.batchId &&
        matchesResearchWording(item, { zh: request.query, en: request.queryEn }),
    );
    // Consume before dispatch so a rerender cannot audit the same saved draft twice.
    pendingResearchAuditRef.current = null;
    setPendingResearchAudit(null);
    if (!candidate) {
      setAuditingId(null);
      setError(
        isEn
          ? 'Could not locate the matching candidate after refresh. AI review did not start.'
          : '未能在刷新后的题单中找到同文候选，未启动 AI 复评。',
      );
      return;
    }
    reviewCandidate(candidate);
    setAuditingId(candidate.id);
    void action('audit_question', { candidateId: candidate.id }).finally(() => {
      if (projectRef.current === request.projectId && projectSession.current === request.session) {
        setAuditingId(null);
      }
    });
  }, [pendingResearchAudit, plan, action, reviewCandidate, isEn]);

  useEffect(() => {
    if (!pendingAutoSelectId || busy) return;
    const target = candidates.find((item) => item.id === pendingAutoSelectId);
    if (!target) {
      setPendingAutoSelectId(null);
      return;
    }
    if (target.review.status === 'pending') return;
    setPendingAutoSelectId(null);
    if (target.review.decision !== 'exclude' && !target.selected && selected.length < 8) {
      void action('select_question', { candidateId: target.id, selected: true });
    }
  }, [pendingAutoSelectId, busy, candidates, selected.length, action]);

  const quickIncludeCandidate = async (item: QuestionCandidate) => {
    if (busy || auditingId) return;
    setPendingAutoSelectId(item.id);
    const ok = await action('review_question', {
      candidateId: item.id,
      decision: 'include',
      reason: isEn ? 'Approved by user for active monitoring.' : '用户确认纳入本批监测。',
    });
    if (!ok) setPendingAutoSelectId(null);
  };

  const defaultIntentText = isEn
    ? 'User-submitted candidate question; usage context pending review.'
    : '用户提出的候选问题，具体使用情境待审阅。';
  const defaultRationaleText = isEn
    ? 'User-submitted topic; priority pending review.'
    : '用户提出的候选方向，争取价值待审阅。';
  const defaultExpectedText = isEn
    ? 'Looking for relevant help; current content coverage pending check.'
    : '寻找与原问题相关的帮助，当前承接情况待核查。';

  const startInlineEdit = (
    rowKey: string,
    candidate?: QuestionCandidate,
    research?: ResearchQuestion,
  ) => {
    setError('');
    if (candidate) {
      const editEnTranslation = Boolean(
        language === 'en' && candidate.queryEn && /[\p{Script=Han}]/u.test(candidate.query),
      );
      const currentVal = editEnTranslation ? candidate.queryEn || '' : candidate.query;
      setInlineEdit({
        rowKey,
        previousCandidateId: candidate.id,
        editingField: editEnTranslation ? 'queryEn' : 'query',
        baseQuery: candidate.query,
        initialValue: currentVal,
        value: currentVal,
        category: candidate.category,
        intent: candidate.intent,
        rationale: candidate.rationale,
        expectedResult: candidate.expectedResult,
        assetIds: candidate.assetIds,
      });
      return;
    }
    if (!research) return;
    const existing = candidates.find(
      (item) =>
        (item.sourceQuestionId === research.id &&
          item.sourceResearchBatchId === researchBatch?.id) ||
        matchesResearch(item, research),
    );
    if (existing) {
      startInlineEdit(rowKey, existing, research);
      return;
    }
    const baseQuery = research.zh || research.en;
    const editEnTranslation = Boolean(language === 'en' && research.zh && research.en);
    const currentVal = editEnTranslation ? research.en : baseQuery;
    setInlineEdit({
      rowKey,
      sourceQuestionId: research.id,
      editingField: editEnTranslation ? 'queryEn' : 'query',
      baseQuery,
      initialValue: currentVal,
      value: currentVal,
      category: isBrandQuestion(research) ? 'brand' : 'problem',
      intent: research.valueReason.slice(0, 600).trim() || defaultIntentText,
      rationale: research.evidenceBasis.slice(0, 800).trim() || defaultRationaleText,
      expectedResult: research.answerability.slice(0, 600).trim() || defaultExpectedText,
      assetIds: [],
    });
  };

  const saveInlineEdit = async () => {
    if (!inlineEdit || busy) return;
    const trimmed = inlineEdit.value.trim();
    if (trimmed.length < 3) {
      setError(isEn ? 'Question must be at least 3 characters.' : '问题至少需要 3 个字。');
      return;
    }
    if (normalizedQuestion(trimmed) === normalizedQuestion(inlineEdit.initialValue)) {
      setInlineEdit(null);
      return;
    }
    const ok = await action('save_question', {
      ...(inlineEdit.previousCandidateId
        ? {
            candidateId: inlineEdit.previousCandidateId,
            previousCandidateId: inlineEdit.previousCandidateId,
          }
        : {}),
      ...(inlineEdit.sourceQuestionId ? { sourceQuestionId: inlineEdit.sourceQuestionId } : {}),
      ...(inlineEdit.editingField === 'queryEn'
        ? { query: inlineEdit.baseQuery, queryEn: trimmed }
        : { query: trimmed }),
      category: inlineEdit.category,
      intent: inlineEdit.intent.trim() || defaultIntentText,
      rationale: inlineEdit.rationale.trim() || defaultRationaleText,
      expectedResult: inlineEdit.expectedResult.trim() || defaultExpectedText,
      assetIds: inlineEdit.assetIds,
    });
    if (ok) {
      setInlineEdit(null);
      controls({ scope: 'backlog', search: '' });
    }
  };

  const openFullDialogFromInline = () => {
    if (!inlineEdit) return;
    const current = inlineEdit;
    setInlineEdit(null);
    setDraft({
      ...(current.previousCandidateId ? { candidateId: current.previousCandidateId } : {}),
      ...(current.sourceQuestionId ? { sourceQuestionId: current.sourceQuestionId } : {}),
      initialQuery: current.baseQuery,
      queryEnTouched: current.editingField === 'queryEn',
      query: current.editingField === 'query' ? current.value : current.baseQuery,
      queryEn: current.editingField === 'queryEn' ? current.value : '',
      category: current.category,
      intent: current.intent,
      rationale: current.rationale,
      expectedResult: current.expectedResult,
      assetIds: current.assetIds,
    });
  };

  const saveDraft = async () => {
    if (!draft) return;
    const primaryChanged =
      draft.initialQuery !== undefined &&
      normalizedQuestion(draft.query) !== normalizedQuestion(draft.initialQuery);
    const omitStaleQueryEn = primaryChanged && !draft.queryEnTouched;
    const ok = await action('save_question', {
      ...(draft.candidateId
        ? { candidateId: draft.candidateId, previousCandidateId: draft.candidateId }
        : {}),
      ...(draft.sourceQuestionId ? { sourceQuestionId: draft.sourceQuestionId } : {}),
      query: draft.query,
      ...(omitStaleQueryEn ? {} : { queryEn: draft.queryEn }),
      category: draft.category,
      assetIds: draft.assetIds,
      intent: draft.intent.trim() || defaultIntentText,
      rationale: draft.rationale.trim() || defaultRationaleText,
      expectedResult: draft.expectedResult.trim() || defaultExpectedText,
    });
    if (ok) {
      setDraft(null);
      controls({ scope: 'backlog', search: '' });
    }
  };

  return (
    <section className="qm-page" aria-label={isEn ? 'Monitored questions' : '当前监测问题'}>
      <header className="qm-shell-header">
        <div className="qm-shell-title">
          {onBackOverview && (
            <button type="button" className="qm-back-btn" onClick={onBackOverview}>
              <ArrowLeft size={14} />
              <span>{isEn ? 'Overview' : '返回概览'}</span>
            </button>
          )}
          <h1>
            {scope === 'backlog'
              ? isEn ? 'Unconfirmed questions' : '待确认的新问题'
              : t('term.buyerQuestions')}
          </h1>
          <span className="qm-count-pill">
            {scope === 'backlog'
              ? isEn ? `${backlogRows.length} pending` : `${backlogRows.length} 题待确认`
              : isEn ? `${observed.length} active` : `共 ${observed.length} 题`}
          </span>
        </div>

        <div className="qm-shell-actions">
          {scope === 'backlog' && observed.length > 0 && (
            <button
              type="button"
              className="qm-scope-pill-btn is-active"
              onClick={() => controls({ scope: 'observed', search: '' })}
            >
              {isEn ? `Back to active (${observed.length})` : `回到当前监测 (${observed.length})`}
            </button>
          )}
          {scope === 'observed' && backlogRows.length > 0 && (
            <button
              type="button"
              className="qm-scope-pill-btn"
              onClick={() => controls({ scope: 'backlog', search: '' })}
            >
              {isEn ? `Unconfirmed (${backlogRows.length})` : `待确认 (${backlogRows.length})`}
            </button>
          )}
          <button type="button" className="qm-secondary" onClick={onLegacy}>
            {isEn ? 'AI suggest prompts' : 'AI 补充推荐'}
          </button>
          <button
            type="button"
            className="qm-primary"
            onClick={() => {
              setError('');
              setInlineEdit(null);
              setDraft(blank());
            }}
          >
            <Plus size={15} />
            {isEn ? 'Add prompt' : '添加问题'}
          </button>
        </div>
      </header>
      <div className="qm-content">
        <div className="qm-toolbar">
          <label className="qm-search">
            <Search size={16} />
            <input
              aria-label={isEn ? 'Search prompts' : '搜索问题'}
              placeholder={isEn ? 'Search prompts…' : '搜索问题…'}
              value={search}
              onChange={(event) => controls({ search: event.target.value })}
            />
          </label>
          {(defaultTargetLang === 'zh' || hasZhObservations || language === 'zh') && (
            <div className="qm-languages" role="group" aria-label={isEn ? 'Prompt language' : '问题语言'}>
              <button aria-pressed={language === 'zh'} onClick={() => controls({ language: 'zh' })}>
                中文
              </button>
              <button aria-pressed={language === 'en'} onClick={() => controls({ language: 'en' })}>
                English
              </button>
            </div>
          )}
        </div>
        {error && !draft && !review && <p className="qm-error" role="alert">{error}</p>}
        {scope === 'backlog' && candidates.length > 0 && (
          <div className="qm-batch-bar">
            <span>
              {isEn
                ? `${pending.length} pending review · ${selected.length} / 8 selected`
                : `${pending.length} 个待审阅 · 已选 ${selected.length} / 8`}
              {selected.length > 8 && (isEn ? ' · trim to at most 8' : ' · 请调整至最多 8 题')}
              {plan.status === 'ready' && (isEn ? ' · confirmed' : ' · 已确认本批')}
            </span>
            <button
              disabled={
                busy ||
                !selected.length ||
                selected.length > 8 ||
                plan.status === 'ready' ||
                selected.some(
                  (item) => item.review.status === 'pending' || item.review.decision === 'exclude',
                )
              }
              onClick={() => void action('confirm_questions', {})}
            >
              {plan.status === 'ready' ? <Check size={14} /> : null}
              {plan.status === 'ready'
                ? isEn ? 'Confirmed' : '已确认'
                : isEn ? 'Confirm batch' : '确认本批'}
            </button>
          </div>
        )}
        <div className="qm-table-wrap">
          <table className="qm-table">
            <thead>
              <tr>
                {scope === 'backlog' && candidates.length > 0 && (
                  <th aria-label={isEn ? 'Select question for batch' : '选择本批问题'} />
                )}
                <th>
                  <div className="qm-column-heading">
                    <span>{isEn ? 'Question' : '问题'}</span>
                    {scope === 'observed' && (
                      <GeoSelect<ResearchFilter['kind']>
                        label={isEn ? 'Question type' : '问题类型'}
                        value={kind}
                        onChange={(nextKind) => controls({ kind: nextKind })}
                        options={[
                          { value: 'all', label: isEn ? 'All questions' : '全部问题' },
                          { value: 'brand', label: isEn ? 'Brand' : '品牌基础' },
                          { value: 'discovery', label: isEn ? 'Discovery' : '需求发现' },
                        ]}
                      />
                    )}
                  </div>
                </th>
                {scope === 'observed' ? (
                  <th className="qm-platform-column">
                    <div className="qm-column-heading qm-platform-heading">
                      <GeoSelect<ResearchFilter['engine']>
                        label={isEn ? 'Platform' : '查看结果的平台'}
                        value={resultEngine}
                        onChange={(nextEngine) => controls({ resultEngine: nextEngine })}
                        options={[
                          { value: 'all', label: isEn ? 'All platforms' : '全部平台' },
                          ...availableEngines.map((engine) => ({
                            value: engine,
                            label: RESEARCH_ENGINE_NAMES[engine],
                          })),
                        ]}
                      />
                      <GeoSelect<ResearchFilter['result']>
                        label={isEn ? 'Result status' : '结果状态'}
                        value={resultStatus}
                        onChange={(nextStatus) => controls({ resultStatus: nextStatus })}
                        options={[
                          { value: 'all', label: isEn ? 'All results' : '全部状态' },
                          { value: 'found', label: isEn ? 'Found' : '已找到' },
                          { value: 'not_observed', label: isEn ? 'Not seen' : '本次未见' },
                          { value: 'unmeasured', label: isEn ? 'Not run' : '未搜索' },
                        ]}
                      />
                      <span className="qm-platform-count-heading">
                        {isEn ? 'Found / Run' : '找到 / 已搜'}
                      </span>
                    </div>
                  </th>
                ) : (
                  <th>{isEn ? 'Status' : '状态'}</th>
                )}
                <th>{isEn ? 'Actions' : '操作'}</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map(({ key, research, candidate }) => (
                <tr key={key}>
                  {scope === 'backlog' && candidates.length > 0 && (
                    <td className="qm-select-cell">
                      {candidate && (
                        <input
                          type="checkbox"
                          aria-label={
                            isEn
                              ? `Include in batch: ${candidate.query}`
                              : `纳入本批：${candidate.query}`
                          }
                          checked={candidate.selected}
                          disabled={
                            busy ||
                            candidate.review.status === 'pending' ||
                            candidate.review.decision === 'exclude' ||
                            (!candidate.selected && selected.length >= 8)
                          }
                          onChange={(event) =>
                            void action('select_question', {
                              candidateId: candidate.id,
                              selected: event.target.checked,
                            })
                          }
                        />
                      )}
                    </td>
                  )}
                  <td>
                    {inlineEdit?.rowKey === key ? (
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          void saveInlineEdit();
                        }}
                        style={{ display: 'flex', flexDirection: 'column', gap: '8px', minWidth: '240px' }}
                      >
                        <input
                          type="text"
                          autoFocus
                          required
                          minLength={3}
                          maxLength={300}
                          aria-label={isEn ? 'Edit question wording' : '编辑问题措辞'}
                          value={inlineEdit.value}
                          disabled={busy}
                          onChange={(event) => setInlineEdit({ ...inlineEdit, value: event.target.value })}
                          onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === 'Escape') {
                              event.preventDefault();
                              setInlineEdit(null);
                            }
                          }}
                          style={{
                            width: '100%', padding: '7px 10px', border: '1px solid #d4d4d8',
                            borderRadius: '6px', font: 'inherit', fontSize: '13px',
                            color: '#18181b', background: '#fff',
                          }}
                        />
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <button
                            type="submit"
                            className="qm-primary"
                            disabled={busy || inlineEdit.value.trim().length < 3}
                            style={{ padding: '5px 10px', fontSize: '12px' }}
                          >
                            {isEn ? 'Save' : '保存'}
                          </button>
                          <button type="button" className="qm-back-btn" disabled={busy} onClick={() => setInlineEdit(null)}>
                            {isEn ? 'Cancel' : '取消'}
                          </button>
                          <button type="button" className="qm-back-btn" disabled={busy} onClick={openFullDialogFromInline}>
                            {isEn ? 'More fields' : '更多字段'}
                          </button>
                        </div>
                      </form>
                    ) : (
                      (() => {
                        const questionText =
                          scope === 'observed' && research
                            ? research[language] || research[language === 'zh' ? 'en' : 'zh']
                            : candidate
                              ? language === 'en' ? candidate.queryEn || candidate.query : candidate.query
                              : research![language] || research![language === 'zh' ? 'en' : 'zh'];
                        return (
                          <button
                            type="button"
                            className="qm-question"
                            lang={inferContentLang(questionText)}
                            onClick={() =>
                              scope === 'observed' && research
                                ? onResult(research, language, resultEngine)
                                : candidate
                                  ? reviewCandidate(candidate)
                                  : onResult(research!, language, resultEngine)
                            }
                          >
                            {questionText}
                          </button>
                        );
                      })()
                    )}
                    {inlineEdit?.rowKey !== key && research && !research[language]?.trim() && (
                      <small className="qm-note">
                        {isEn
                          ? `Missing ${language === 'zh' ? 'Chinese' : 'English'} phrasing`
                          : `尚缺${language === 'zh' ? '中文' : '英文'}问法`}
                      </small>
                    )}
                    {inlineEdit?.rowKey !== key && scope === 'observed' && research?.valueReason && (
                      <p className="qm-question-value" lang={inferContentLang(research.valueReason)}>
                        {research.valueReason}
                      </p>
                    )}
                    {inlineEdit?.rowKey !== key && scope !== 'observed' && candidate && !hasQuestionAssessment(candidate) && (
                      <small className="qm-note">{isEn ? 'Pending review' : '待评估'}</small>
                    )}
                  </td>
                  {scope === 'observed' && research ? (
                    <td className="qm-platform-column">
                      {(() => {
                        const results = displayedEngines.map((engine) => ({
                          engine,
                          latest: getLatestResearchObservation(
                            research.observations.filter(
                              (item) => item.language === language && item.engine === engine,
                            ),
                          ),
                        }));
                        const searched = results.filter(({ latest }) => latest).length;
                        const found = results.filter(({ latest }) => latest?.status === 'found').length;
                        return (
                          <div className="qm-platform-results">
                            <div className="qm-platform-icons">
                              {results.map(({ engine, latest }) => {
                                const status = !latest
                                  ? 'unmeasured'
                                  : latest.status === 'found' ? 'found' : 'absent';
                                const statusText = !latest
                                  ? isEn ? 'Not run' : '未搜索'
                                  : latest.status === 'found'
                                    ? isEn ? 'Found' : '已找到'
                                    : isEn ? 'Not seen' : '本次未见';
                                return (
                                  <button
                                    key={engine}
                                    className={`qm-platform-result ${status}`}
                                    aria-label={`${RESEARCH_ENGINE_NAMES[engine]} · ${statusText}`}
                                    onClick={() => onResult(research, language, engine)}
                                  >
                                    <ResearchEngineIcon engine={engine} />
                                    <span className="qm-platform-status" aria-hidden="true">
                                      {status === 'found' ? (
                                        <Check size={10} strokeWidth={3} />
                                      ) : status === 'absent' ? (
                                        <X size={10} strokeWidth={2.5} />
                                      ) : (
                                        <Minus size={10} strokeWidth={2.5} />
                                      )}
                                    </span>
                                    <span className="qm-platform-tooltip" role="tooltip">
                                      <strong>{RESEARCH_ENGINE_NAMES[engine]}</strong>
                                      <span>
                                        {statusText}
                                        {latest ? ` · ${(latest.collectedAt || latest.recordedAt).slice(0, 10)}` : ''}
                                      </span>
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                            <button
                              className={`qm-platform-total ${found ? 'has-found' : ''}`}
                              aria-label={
                                isEn
                                  ? `Found on ${found}, run on ${searched}, not run on ${results.length - searched}; open results`
                                  : `${found} 个平台找到，${searched} 个平台已搜索，${results.length - searched} 个平台未搜索；查看结果`
                              }
                              title={
                                isEn
                                  ? `Found ${found} · Run ${searched} · Not run ${results.length - searched}`
                                  : `找到 ${found} · 已搜 ${searched} · 未搜 ${results.length - searched}`
                              }
                              onClick={() => onResult(research, language, resultEngine)}
                            >
                              <strong>{searched ? found : '—'}</strong>
                              <span>/ {searched}</span>
                            </button>
                          </div>
                        );
                      })()}
                    </td>
                  ) : (
                    <td>
                      <span className={candidate?.review.status === 'pending' ? 'qm-pending' : ''}>
                        {candidate
                          ? candidate.review.status === 'pending'
                            ? isEn ? 'Needs review' : '待人工审阅'
                            : decisions[candidate.review.decision][langKey]
                          : isEn ? 'Draft' : '待补充'}
                      </span>
                    </td>
                  )}
                  <td>
                    <div className="qm-actions">
                      {scope === 'observed' && research && (
                        <button onClick={() => onResult(research, language, resultEngine)}>
                          {isEn ? 'View results' : '查看结果'}
                        </button>
                      )}
                      {candidate ? (
                        <>
                          {scope !== 'observed' && candidate.review.status === 'pending' && (
                            <button
                              type="button"
                              disabled={busy || !!auditingId}
                              onClick={() => void quickIncludeCandidate(candidate)}
                            >
                              {isEn ? 'Include' : '纳入本批'}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busy || !!auditingId}
                            onClick={() => startInlineEdit(key, candidate, research)}
                          >
                            {isEn ? 'Edit' : '编辑'}
                          </button>
                          {scope !== 'observed' && (
                            <>
                              <button
                                disabled={busy || !!auditingId || !data.settings.modelConfigured}
                                title={
                                  data.settings.modelConfigured
                                    ? undefined
                                    : isEn ? 'Connect an AI model in Settings first' : '请先配置分析模型'
                                }
                                onClick={() =>
                                  void (research ? auditResearch(research) : auditCandidate(candidate))
                                }
                              >
                                {auditingId === candidate.id || auditingId === `research:${research?.id}`
                                  ? isEn ? 'AI reviewing…' : 'AI 复评中…'
                                  : isEn ? 'AI review' : 'AI 复评'}
                              </button>
                              <button
                                disabled={busy || !!auditingId}
                                onClick={() => reviewCandidate(candidate)}
                              >
                                {hasQuestionAssessment(candidate)
                                  ? isEn ? 'Review notes' : '审核结果'
                                  : isEn ? 'Review' : '审阅'}
                              </button>
                              {research && (
                                <button onClick={() => onResult(research, language)}>
                                  {isEn ? 'Evidence' : '原始依据'}
                                </button>
                              )}
                            </>
                          )}
                        </>
                      ) : (
                        <>
                          {research && scope !== 'observed' && (
                            <button
                              disabled={busy || !!auditingId || !data.settings.modelConfigured}
                              title={
                                data.settings.modelConfigured
                                  ? undefined
                                  : isEn ? 'Connect an AI model in Settings first' : '请先配置分析模型'
                              }
                              onClick={() => void auditResearch(research)}
                            >
                              {auditingId === `research:${research.id}`
                                ? isEn ? 'AI reviewing…' : 'AI 复评中…'
                                : isEn ? 'AI review' : 'AI 复评'}
                            </button>
                          )}
                          {scope !== 'observed' && (
                            <button onClick={() => onResult(research!, language, resultEngine)}>
                              {isEn ? 'Details' : '查看详情'}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busy || !!auditingId}
                            onClick={() => startInlineEdit(key, undefined, research!)}
                          >
                            {isEn ? 'Edit for next batch' : '调整下一批'}
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!visibleRows.length &&
            (observed.length === 0 && backlogRows.length === 0 && !search.trim() ? (
              <div className="qm-empty">
                <p style={{ margin: '0 0 12px' }}>
                  {isEn
                    ? 'Add 1 to 8 buyer questions to monitor across ChatGPT and Google.'
                    : '添加 1 到 8 道买家常问的问题，准备在 ChatGPT 与 Google 实测。'}
                </p>
                <button
                  type="button"
                  className="qm-primary"
                  onClick={() => {
                    setError('');
                    setInlineEdit(null);
                    setDraft(blank());
                  }}
                >
                  <Plus size={15} />
                  {isEn ? 'Add first prompt' : '添加第一道问题'}
                </button>
              </div>
            ) : (
              <p className="qm-empty">
                {isEn ? 'No questions match the current filters.' : '没有符合当前筛选的问题。'}
                <button
                  type="button"
                  onClick={() =>
                    controls({ search: '', resultEngine: 'all', kind: 'all', resultStatus: 'all' })
                  }
                >
                  {isEn ? 'Clear filters' : '清除筛选'}
                </button>
              </p>
            ))}
        </div>
      </div>
      <dialog
        ref={modal}
        className="qm-dialog"
        aria-label={
          draft
            ? isEn ? 'Edit question' : '编辑问题'
            : isEn ? 'Review question' : '问题审阅'
        }
        onCancel={(event) => {
          event.preventDefault();
          close();
        }}
      >
        <header>
          <h2>
            {draft
              ? draft.candidateId || draft.sourceQuestionId
                ? isEn ? 'Edit question for next batch' : '调整下一批问题'
                : isEn ? 'Add question' : '添加问题'
              : isEn ? 'Review question' : '问题审阅'}
          </h2>
          <button
            type="button"
            disabled={busy || !!auditingId}
            onClick={close}
            aria-label={isEn ? 'Close question dialog' : '关闭问题编辑'}
          >
            <X size={18} />
          </button>
        </header>
        {draft ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void saveDraft();
            }}
          >
            <label>
              {isEn ? 'Question' : '买家问题'}
              <textarea
                autoFocus
                required
                minLength={3}
                maxLength={300}
                rows={3}
                value={draft.query}
                onChange={(event) => setDraft({ ...draft, query: event.target.value })}
              />
            </label>
            <label>
              {isEn ? 'Question category' : '问题类型'}
              <GeoSelect<QuestionCategory>
                label={isEn ? 'Question category' : '问题类型'}
                value={draft.category}
                onChange={(category) => setDraft({ ...draft, category })}
                options={draftCategories.map((opt) => ({
                  value: opt.value,
                  label: isEn ? opt.en : opt.zh,
                }))}
                portalTarget={modal}
              />
            </label>
            <label>
              {isEn ? 'English phrasing' : '英文问法'}{' '}
              <span className="qm-note">{isEn ? 'Optional' : '选填'}</span>
              <textarea
                maxLength={300}
                rows={2}
                value={draft.queryEn}
                onChange={(event) =>
                  setDraft({ ...draft, queryEn: event.target.value, queryEnTouched: true })
                }
                placeholder={
                  isEn
                    ? 'Optional English phrasing when the primary question is in Chinese'
                    : '原题为中文时，可补充同一需求的自然英文问法'
                }
              />
            </label>
            <details>
              <summary>{isEn ? 'Context & supporting sources' : '使用情境与已有依据'}</summary>
              <label>
                {isEn ? 'Who asks this and when?' : '谁会在什么情况下问？'}
                <textarea
                  maxLength={600}
                  value={draft.intent}
                  onChange={(event) => setDraft({ ...draft, intent: event.target.value })}
                />
              </label>
              <label>
                {isEn ? 'Why is it worth winning?' : '为什么值得争取？'}
                <textarea
                  maxLength={800}
                  value={draft.rationale}
                  onChange={(event) => setDraft({ ...draft, rationale: event.target.value })}
                />
              </label>
              <label>
                {isEn ? 'What help is the buyer looking for?' : '希望找到什么帮助？'}
                <textarea
                  maxLength={600}
                  value={draft.expectedResult}
                  onChange={(event) => setDraft({ ...draft, expectedResult: event.target.value })}
                />
              </label>
              <fieldset>
                <legend>{isEn ? 'Linked project pages' : '关联已有内容'}</legend>
                {data.assets.map((asset) => (
                  <label className="qm-check" key={asset.id}>
                    <input
                      type="checkbox"
                      checked={draft.assetIds.includes(asset.id)}
                      disabled={
                        !draft.assetIds.includes(asset.id) && draft.assetIds.length >= 8
                      }
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          assetIds: event.target.checked
                            ? [...draft.assetIds, asset.id]
                            : draft.assetIds.filter((id) => id !== asset.id),
                        })
                      }
                    />
                    {asset.title}
                  </label>
                ))}
              </fieldset>
            </details>
            <p className="qm-note">
              {isEn
                ? 'Saved questions enter pending review; existing measured questions and answers remain unchanged.'
                : '保存后进入待审阅；已搜索的问题和结果保留原样。'}
            </p>
            {error && <p role="alert">{error}</p>}
            <footer>
              <button type="button" onClick={close} disabled={busy}>
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button className="qm-primary" disabled={busy}>
                {busy
                  ? isEn ? 'Saving…' : '正在保存…'
                  : isEn ? 'Save for review' : '保存为待审阅'}
              </button>
            </footer>
          </form>
        ) : (
          review && (
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                const ok = await action('review_question', {
                  candidateId: review.id,
                  decision,
                  reason,
                });
                if (ok) setReviewId(null);
              }}
            >
              <h3>{review.query}</h3>
              <p className="qm-note" lang={review.queryEn ? 'en' : isEn ? 'en' : 'zh'}>
                {review.queryEn || (isEn ? 'No bilingual pair set yet' : '尚未设置中英配对')}
              </p>
              <button
                type="button"
                className="qm-secondary"
                disabled={busy || !!auditingId || !data.settings.modelConfigured}
                title={
                  data.settings.modelConfigured
                    ? undefined
                    : isEn ? 'Connect an AI model in Settings first' : '请先配置分析模型'
                }
                onClick={() => void auditCandidate(review)}
              >
                {auditingId === review.id
                  ? isEn ? 'AI reviewing…' : 'AI 复评中…'
                  : isEn ? 'AI review' : 'AI 复评'}
              </button>
              <QuestionAssessmentDetails candidate={review} assets={data.assets} />
              <dl>
                <dt>{isEn ? 'Context' : '使用情境'}</dt>
                <dd>{review.intent}</dd>
                <dt>{isEn ? 'Why it matters' : '争取价值'}</dt>
                <dd>{review.rationale}</dd>
                <dt>{isEn ? 'Expected help' : '期待帮助'}</dt>
                <dd>{review.expectedResult}</dd>
              </dl>
              <details>
                <summary>{isEn ? 'Supporting sources & open checks' : '已有内容与待核查项'}</summary>
                {review.evidence.map((item) => (
                  <blockquote key={item.assetId}>
                    <strong>
                      {data.assets.find((asset) => asset.id === item.assetId)?.title ||
                        (isEn ? 'Related source' : '关联材料')}
                    </strong>
                    <p>{item.quote}</p>
                  </blockquote>
                ))}
                {!review.evidence.length && (
                  <p>
                    {isEn
                      ? 'No linked source excerpts yet; you can keep this as an exploratory question.'
                      : '尚未关联材料证据；可保留为探索问题。'}
                  </p>
                )}
                {review.review.concerns.map((item, index) => (
                  <p key={index}>{item}</p>
                ))}
              </details>
              <label>
                {isEn ? 'Decision' : '我的判断'}
                <GeoSelect<QuestionDecision>
                  label={isEn ? 'Decision' : '我的判断'}
                  value={decision}
                  onChange={setDecision}
                  options={Object.entries(decisions).map(([key, label]) => ({
                    value: key as QuestionDecision,
                    label: label[langKey],
                  }))}
                  portalTarget={modal}
                />
              </label>
              <label>
                {isEn ? 'Reason' : '判断依据'}
                <textarea
                  required
                  minLength={5}
                  maxLength={900}
                  rows={3}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  placeholder={
                    isEn
                      ? 'Explain why to track, explore, or skip this question.'
                      : '说明为什么值得搜，或为什么先保留、暂不考虑。'
                  }
                />
              </label>
              {error && <p role="alert">{error}</p>}
              <footer>
                <button type="button" onClick={close} disabled={busy}>
                  {isEn ? 'Cancel' : '取消'}
                </button>
                <button className="qm-primary" disabled={busy}>
                  {busy
                    ? isEn ? 'Saving…' : '正在保存…'
                    : isEn ? 'Save review' : '保存人工审阅'}
                </button>
              </footer>
            </form>
          )
        )}
      </dialog>
    </section>
  );
}
