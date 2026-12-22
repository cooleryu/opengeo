'use client';

import { useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { resolveProjectTargetLanguage } from '@/lib/geo/i18n';
import type {
  ResearchBatch,
  ResearchEngine,
  ResearchQuestion,
  ResearchSource,
} from '@/lib/geo/research-types';
import { extractTopCompetitorLeaders } from '@/lib/geo/competitor-leaders';
import {
  extractOverviewGapSources,
  getResearchMetrics,
  getResearchRows,
  isBrandPrompt,
  type ResearchFilter,
  type ResearchRow,
} from '@/lib/geo/research-view';
import {
  auditRows,
  isAiAnswerRow,
  resolveAuditFirstPick,
  summarizeMetric,
} from '@/lib/geo/overview-metrics';
import {
  CONSUMER_RESEARCH_ENGINES,
  getBatchResearchEngines,
  RESEARCH_ENGINES,
} from '@/lib/geo/research-engines';
import type { GeoProject } from '@/lib/geo/types';
import { buildVisibilityComparison } from '@/lib/geo/visibility-comparison';
import CompetitorCandidates from './CompetitorCandidates';
import { useUiLanguage } from './UiLanguageContext';
import './project-overview.css';
import { useBrowserCollect, type StartCollectOptions } from './project-overview/useBrowserCollect';
import {
  DEFAULT_VISIBLE_QUESTIONS,
  type FocusFilter,
  formatDirectMetric,
  formatSourceOnlyMetric,
  overviewObservationDates,
  unavailableMetric,
} from './project-overview/overview-format';
import { buildSituationVerdict } from './project-overview/situation-verdict';
import { OverviewCollectStatus } from './project-overview/OverviewCollectStatus';
import { KeylessCollectPanel, OverviewEmptyState } from './project-overview/OverviewEmptyState';
import { OverviewTopbar } from './project-overview/OverviewTopbar';
import { OverviewInsightsHero } from './project-overview/OverviewInsightsHero';
import { OverviewMentionCard } from './project-overview/OverviewMentionCard';
import { OverviewCitationCard } from './project-overview/OverviewCitationCard';
import { OverviewPlatformCard } from './project-overview/OverviewPlatformCard';
import { OverviewQuestionFilters } from './project-overview/OverviewQuestionFilters';
import { OverviewQuestionMatrix } from './project-overview/OverviewQuestionMatrix';
import { OverviewGapSources } from './project-overview/OverviewGapSources';

// Kept so existing imports from './ProjectOverview' keep working.
export { OverviewAudit, OverviewMention } from './project-overview/OverviewAudit';
export { overviewObservationDates } from './project-overview/overview-format';

type Props = {
  project?: Pick<GeoProject, 'siteUrl' | 'repositoryUrl' | 'targetLanguage'> & {
    name?: string;
  };
  previewOnly?: boolean;
  previewComparison?: ReactNode;
  batch: ResearchBatch;
  filters: ResearchFilter;
  workflow?: ReactNode;
  onFilters: (patch: Partial<ResearchFilter>) => void;
  onQuestion: (
    question: ResearchQuestion,
    engine?: ResearchRow['engine'],
  ) => void;
  onSource: (source: ResearchSource, rows: ResearchRow[]) => void;
  onEvidence: (path: string) => void;
  onCompetitor: () => void;
  onQuestions: () => void;
  onRefresh?: () => void;
  modelConfigured?: boolean;
  onOpenSettings?: () => void;
};

export default function ProjectOverview({
  project,
  previewOnly = false,
  previewComparison,
  batch,
  filters,
  onFilters,
  onQuestion,
  onCompetitor,
  onQuestions,
  onRefresh,
  modelConfigured = true,
  onOpenSettings,
}: Props) {
  const { uiLanguage, t } = useUiLanguage();
  const isEn = uiLanguage === 'en';
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [showKeylessCollect, setShowKeylessCollect] = useState(false);
  const {
    collectJob,
    startingCollect,
    collectActionError,
    startCollect,
    stopCollect,
    resumeCollect,
  } = useBrowserCollect({
    projectId: batch.projectId,
    previewOnly,
    onRefresh,
  });
  const hasLangObs = (lang: 'zh' | 'en') =>
    batch.questions.some((q) =>
      q.observations.some((obs) => obs.language === lang),
    );
  const activeLanguage: 'zh' | 'en' = hasLangObs(filters.language)
    ? filters.language
    : resolveProjectTargetLanguage(project, batch);

  const scopeKey = `${batch.projectId}:${activeLanguage}:${filters.engine}`;
  const [uiState, setUiState] = useState<{
    scope: string;
    focus: FocusFilter;
    expandedQuestions: boolean;
  }>({
    scope: scopeKey,
    focus: 'all',
    expandedQuestions: false,
  });
  const questionSectionRef = useRef<HTMLElement>(null);

  const availableEngines = RESEARCH_ENGINES.filter((engine) =>
    batch.questions.some((q) =>
      q.observations.some((obs) => obs.engine === engine),
    ),
  );

  const selectedEngine: ResearchFilter['engine'] =
    filters.engine !== 'all' && availableEngines.includes(filters.engine)
      ? filters.engine
      : 'all';

  const visibilityComparison = useMemo(
    () =>
      buildVisibilityComparison(batch, {
        language: activeLanguage,
        engine: selectedEngine,
        project,
      }),
    [batch, activeLanguage, selectedEngine, project],
  );

  const inScope = uiState.scope === scopeKey;
  const focus: FocusFilter = inScope ? uiState.focus : 'all';
  const expandedQuestions = inScope ? uiState.expandedQuestions : false;

  const patchUiState = (
    updater: (curr: {
      focus: FocusFilter;
      expandedQuestions: boolean;
    }) => Partial<{
      focus: FocusFilter;
      expandedQuestions: boolean;
    }>,
  ) => {
    setUiState((prev) => {
      const curr =
        prev.scope === scopeKey
          ? prev
          : {
              focus: 'all' as FocusFilter,
              expandedQuestions: false,
            };
      return {
        scope: scopeKey,
        focus: curr.focus,
        expandedQuestions: curr.expandedQuestions,
        ...updater(curr),
      };
    });
  };

  const setFocus = (next: FocusFilter | ((curr: FocusFilter) => FocusFilter)) =>
    patchUiState((curr) => ({
      focus: typeof next === 'function' ? next(curr.focus) : next,
    }));

  const setExpandedQuestions = (
    next: boolean | ((curr: boolean) => boolean),
  ) =>
    patchUiState((curr) => ({
      expandedQuestions:
        typeof next === 'function' ? next(curr.expandedQuestions) : next,
    }));

  const allPlatforms = selectedEngine === 'all';
  const displayedEngines = allPlatforms
    ? availableEngines
    : [selectedEngine as ResearchEngine];

  const activeBatchEngines = getBatchResearchEngines(batch);
  const matrixEngines: ResearchEngine[] = allPlatforms
    ? activeBatchEngines
    : [selectedEngine as ResearchEngine];

  const allEngineRows = auditRows(
    batch,
    RESEARCH_ENGINES.flatMap((engine) =>
      getResearchRows(batch, {
        ...filters,
        language: activeLanguage,
        kind: 'all',
        engine,
        result: 'all',
      }),
    ),
    batch.answerAudits ?? [],
  );

  const rows = allEngineRows.filter((row) =>
    displayedEngines.includes(row.engine),
  );

  const platformStats = availableEngines.map((engine) => {
    const engineRows = allEngineRows.filter((r) => r.engine === engine);
    const mentionMetric =
      batch.overviewMetrics?.[`${activeLanguage}:${engine}`]?.mention ??
      summarizeMetric(engineRows, 'mention');
    const ai = mentionMetric.completed > 0;
    const yesCount = mentionMetric.yes;
    const totalCount = mentionMetric.completed;
    const directRate =
      totalCount > 0 && mentionMetric.unknown === 0
        ? Number(((yesCount / totalCount) * 100).toFixed(1))
        : null;

    return {
      engine,
      ai,
      yesCount,
      totalCount,
      rate: directRate,
      unknownCount: mentionMetric.unknown,
    };
  });

  const displayedAi = rows
    .filter((r) => r.observation)
    .some(isAiAnswerRow);
  const sourceOnly = !allPlatforms && !displayedAi;
  const officialMetrics = getResearchMetrics(rows);
  const scopedMetrics =
    batch.overviewMetrics?.[`${activeLanguage}:${selectedEngine}`];
  const mention = scopedMetrics?.mention ?? unavailableMetric;
  const citation = scopedMetrics?.citation ?? unavailableMetric;

  const allQuestions = batch.questions.filter((q) =>
    rows.some((r) => r.question.id === q.id),
  );

  const questionHasMiss = (q: ResearchQuestion) => {
    const aiMatching = rows.filter(
      (r) => r.question.id === q.id && Boolean(r.observation) && isAiAnswerRow(r),
    );
    return aiMatching.length > 0 && aiMatching.every((r) => r.audit?.mention === 'no');
  };

  const questionHasMention = (q: ResearchQuestion) =>
    rows.some(
      (r) =>
        r.question.id === q.id &&
        Boolean(r.observation) &&
        isAiAnswerRow(r) &&
        r.audit?.mention === 'yes',
    );

  const questionHasCitation = (q: ResearchQuestion) =>
    rows.some(
      (r) =>
        r.question.id === q.id &&
        isAiAnswerRow(r) &&
        r.audit?.citation === 'yes',
    );

  const questionHasUncertain = (q: ResearchQuestion) =>
    rows.some(
      (r) =>
        r.question.id === q.id &&
        r.observation &&
        isAiAnswerRow(r) &&
        (!r.audit ||
          !r.audit.answerComplete ||
          r.audit.mention === 'unknown' ||
          r.audit.citation === 'unknown'),
    );

  const splitCounts = (subset: ResearchRow[]) => {
    if (sourceOnly) {
      const m = getResearchMetrics(subset);
      return { yes: m.found, total: m.completed };
    }
    const m = summarizeMetric(subset, 'mention');
    return { yes: m.yes, total: m.yes + m.no };
  };
  const brandLabel = project?.name?.trim() || (isEn ? 'your brand' : '品牌名');
  const discoveryRows = rows.filter((r) => !isBrandPrompt(r.question, project?.name));
  const discoverySplit = splitCounts(discoveryRows);
  const discoveryVerifiedAiRows = discoveryRows.filter(
    (r) =>
      r.observation &&
      isAiAnswerRow(r) &&
      r.audit?.answerComplete &&
      r.audit.mention !== 'unknown',
  );
  const discoveryFirstPick = {
    first: discoveryVerifiedAiRows.filter(
      (r) =>
        resolveAuditFirstPick({
          audit: r.audit,
          answerText: r.observation?.answerText ?? r.observation?.summary,
          project,
        }).isOwnFirstPick,
    ).length,
    total: discoveryVerifiedAiRows.length,
  };
  const brandSplit = splitCounts(
    rows.filter((r) => isBrandPrompt(r.question, project?.name)),
  );
  const brandQuestionCount = allQuestions.filter((q) =>
    isBrandPrompt(q, project?.name),
  ).length;

  const missedCount = allQuestions.filter(questionHasMiss).length;
  const mentionedCount = allQuestions.filter(questionHasMention).length;
  const citedCount = allQuestions.filter(questionHasCitation).length;

  const filteredQuestions = allQuestions
    .filter((q) => {
      if (focus === 'missed') return questionHasMiss(q);
      if (focus === 'mentioned') return questionHasMention(q);
      if (focus === 'cited') return questionHasCitation(q);
      if (focus === 'uncertain') return questionHasUncertain(q);
      if (focus === 'brand') return isBrandPrompt(q, project?.name);
      return true;
    })
    .sort((a, b) => Number(questionHasMiss(b)) - Number(questionHasMiss(a)));

  const shouldCollapse =
    focus === 'all' &&
    !expandedQuestions &&
    filteredQuestions.length > DEFAULT_VISIBLE_QUESTIONS;
  const displayedQuestions = shouldCollapse
    ? filteredQuestions.slice(0, DEFAULT_VISIBLE_QUESTIONS)
    : filteredQuestions;
  const hiddenQuestionCount =
    filteredQuestions.length - DEFAULT_VISIBLE_QUESTIONS;

  const jumpFocus = (next: FocusFilter) => {
    setFocus((curr) => (curr === next ? 'all' : next));
    questionSectionRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
    });
  };

  const jumpSources = () => {
    jumpFocus(
      citation.yes > 0
        ? 'cited'
        : citation.unknown > 0
          ? 'uncertain'
          : 'missed',
    );
  };

  const agentCollectCommand = `node plugin/skills/ai-search-visibility-check/scripts/opengeo-audit.mjs collect start --project ${batch.projectId}`;
  const collectCommand = modelConfigured
    ? `npm run collect -- --project ${batch.projectId}`
    : agentCollectCommand;
  const copyCollectCommand = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(collectCommand).then(() => {
        setCopiedCmd(true);
        setTimeout(() => setCopiedCmd(false), 2400);
      });
    }
  };
  const handleStartCollect = async (opts?: StartCollectOptions) => {
    if (!modelConfigured && opts?.mode !== 'agent') {
      setShowKeylessCollect(true);
      return;
    }
    setShowKeylessCollect(false);
    await startCollect(opts);
  };
  if (!availableEngines.length) {
    const langLabel = t(
      activeLanguage === 'en'
        ? 'overview.targetLangEnLabel'
        : 'overview.targetLangZhLabel',
    );
    return (
      <OverviewEmptyState
        batch={batch}
        langLabel={langLabel}
        onQuestions={onQuestions}
        collectActionError={collectActionError}
        collectJob={collectJob}
        stopCollect={stopCollect}
        startingCollect={startingCollect}
        resumeCollect={resumeCollect}
        startCollect={handleStartCollect}
        collectCommand={collectCommand}
        copyCollectCommand={copyCollectCommand}
        copiedCmd={copiedCmd}
        project={project}
        activeLanguage={activeLanguage}
        modelConfigured={modelConfigured}
        onOpenSettings={onOpenSettings}
      />
    );
  }

  const dateRange = overviewObservationDates(rows, isEn);

  const isColdZeroStage =
    !sourceOnly &&
    mention.completed > 0 &&
    mention.yes === 0 &&
    citation.yes === 0 &&
    mention.unknown === 0 &&
    citation.unknown === 0;
  const topCompetitorLeaders = extractTopCompetitorLeaders(batch, project, {
    language: activeLanguage,
    engine: selectedEngine,
    limit: 2,
  });
  const overviewGapSources = extractOverviewGapSources(batch, project, {
    engine: selectedEngine,
    language: activeLanguage,
    limit: 5,
  });

  const topLeaderNames = topCompetitorLeaders.map((w) => w.label).join(' & ');
  const measuredPlatforms = platformStats.filter((p) => p.ai && p.rate !== null);
  const sortedByRate = [...measuredPlatforms].sort(
    (a, b) => (b.rate ?? 0) - (a.rate ?? 0),
  );
  const strongestPlatform =
    sortedByRate.length >= 2 &&
    (sortedByRate[0].rate ?? 0) > (sortedByRate[sortedByRate.length - 1].rate ?? 0)
      ? sortedByRate[0]
      : null;
  const weakestPlatform =
    strongestPlatform ? sortedByRate[sortedByRate.length - 1] : null;

  const situationVerdict = buildSituationVerdict({
    sourceOnly,
    isEn,
    officialMetrics,
    mention,
    topLeaderNames,
    brandSplit,
    discoverySplit,
    discoveryFirstPick,
    brandLabel,
    strongestPlatform,
    weakestPlatform,
    citation,
  });

  const unauditedAiCount = rows.filter(
    (r) => r.observation && isAiAnswerRow(r) && !r.audit,
  ).length;
  const couldNotVerifyLabel = t('term.couldNotVerify');

  const mentionDisplay = sourceOnly
    ? formatSourceOnlyMetric(officialMetrics, isEn)
    : formatDirectMetric(mention, 'mention', isEn, {
        unauditedCount: unauditedAiCount,
        couldNotVerifyLabel,
      });

  const citationDisplay = formatDirectMetric(citation, 'citation', isEn, {
    unauditedCount: unauditedAiCount,
    couldNotVerifyLabel,
  });

  const unmeasuredConsumerEngines = CONSUMER_RESEARCH_ENGINES.filter(
    (e) => !availableEngines.includes(e),
  );

  return (
    <div className="pov-shell">
      {collectActionError && (
        <div className="pov-collect-status is-error" role="alert">
          <div className="pov-collect-status-main">
            <AlertTriangle size={16} />
            <div>
              <strong>{collectActionError}</strong>
            </div>
          </div>
        </div>
      )}
      <OverviewCollectStatus
        collectJob={collectJob}
        stopCollect={stopCollect}
        startingCollect={startingCollect}
        resumeCollect={resumeCollect}
      />
      <OverviewTopbar
        allQuestions={allQuestions}
        activeLanguage={activeLanguage}
        availableEngines={availableEngines}
        dateRange={dateRange}
        previewOnly={previewOnly}
        startingCollect={startingCollect}
        collectJob={collectJob}
        selectedEngine={selectedEngine}
        startCollect={handleStartCollect}
        allPlatforms={allPlatforms}
        onFilters={onFilters}
      />

      {!previewOnly &&
        !modelConfigured &&
        showKeylessCollect &&
        collectJob?.status !== 'running' && (
          <KeylessCollectPanel
            collectCommand={agentCollectCommand}
            copyCollectCommand={copyCollectCommand}
            copiedCmd={copiedCmd}
            onOpenSettings={onOpenSettings}
            onDismiss={() => setShowKeylessCollect(false)}
          />
        )}

      <OverviewInsightsHero
        batch={batch}
        project={project}
        activeLanguage={activeLanguage}
        situationVerdict={situationVerdict}
        mention={mention}
        sourceOnly={sourceOnly}
        officialMetrics={officialMetrics}
        citation={citation}
        discoverySplit={discoverySplit}
        brandSplit={brandSplit}
        focus={focus}
        jumpFocus={jumpFocus}
        brandLabel={brandLabel}
        platformStats={platformStats}
        selectedEngine={selectedEngine}
        onFilters={onFilters}
        onCompetitor={onCompetitor}
      />

      {isColdZeroStage ? (
        <>
          {previewOnly && previewComparison && (
            <div className="pov-competitor-slot">{previewComparison}</div>
          )}
          {!previewOnly && (
            <div className="pov-competitor-slot">
              <CompetitorCandidates
                key={`${batch.projectId}:${batch.id}`}
                projectId={batch.projectId}
                batchId={batch.id}
                revision={batch.updatedAt || batch.date}
                language={activeLanguage}
                engine={selectedEngine}
                presentation="overview"
                onOpen={onCompetitor}
              />
            </div>
          )}
        </>
      ) : (
        <>
          <section className="pov-bento" aria-label={isEn ? 'Key performance' : '核心表现'}>
            <OverviewMentionCard
              focus={focus}
              jumpFocus={jumpFocus}
              sourceOnly={sourceOnly}
              officialMetrics={officialMetrics}
              mention={mention}
              mentionDisplay={mentionDisplay}
              brandSplit={brandSplit}
              discoverySplit={discoverySplit}
              discoveryFirstPick={discoveryFirstPick}
              brandLabel={brandLabel}
            />

            <OverviewCitationCard
              focus={focus}
              sourceOnly={sourceOnly}
              jumpSources={jumpSources}
              citation={citation}
              citationDisplay={citationDisplay}
            />

            <OverviewPlatformCard
              onCompetitor={onCompetitor}
              platformStats={platformStats}
              selectedEngine={selectedEngine}
              onFilters={onFilters}
              unmeasuredConsumerEngines={unmeasuredConsumerEngines}
              startingCollect={startingCollect}
              collectJob={collectJob}
              startCollect={handleStartCollect}
            />
          </section>

          {previewOnly && previewComparison && (
            <div className="pov-competitor-slot">{previewComparison}</div>
          )}
          {!previewOnly && (
            <div className="pov-competitor-slot">
              <CompetitorCandidates
                key={`${batch.projectId}:${batch.id}`}
                projectId={batch.projectId}
                batchId={batch.id}
                revision={batch.updatedAt || batch.date}
                language={activeLanguage}
                engine={selectedEngine}
                presentation="overview"
                onOpen={onCompetitor}
              />
            </div>
          )}
        </>
      )}

      <section
        className="pov-questions"
        ref={questionSectionRef}
        aria-label={t('overview.buyerQuestions')}
      >
        <OverviewQuestionFilters
          focus={focus}
          setFocus={setFocus}
          allQuestions={allQuestions}
          missedCount={missedCount}
          mentionedCount={mentionedCount}
          sourceOnly={sourceOnly}
          citedCount={citedCount}
          brandQuestionCount={brandQuestionCount}
          brandLabel={brandLabel}
          onQuestions={onQuestions}
        />

        {displayedQuestions.length === 0 ? (
          <div className="pov-filter-empty">
            <span>{t('overview.filterEmpty')}</span>
            <button type="button" onClick={() => setFocus('all')}>
              {t('overview.filterShowAll')}
            </button>
          </div>
        ) : (
          <>
            <OverviewQuestionMatrix
              displayedQuestions={displayedQuestions}
              project={project}
              matrixEngines={matrixEngines}
              allEngineRows={allEngineRows}
              couldNotVerifyLabel={couldNotVerifyLabel}
              activeLanguage={activeLanguage}
              onQuestion={onQuestion}
              allPlatforms={allPlatforms}
              selectedEngine={selectedEngine}
              comparison={visibilityComparison}
            />

            {focus === 'all' &&
              filteredQuestions.length > DEFAULT_VISIBLE_QUESTIONS && (
                <button
                  type="button"
                  className="pov-expand-bar"
                  onClick={() => setExpandedQuestions((v) => !v)}
                >
                  {expandedQuestions ? (
                    <>
                      {t('overview.collapseQuestions', {
                        count: DEFAULT_VISIBLE_QUESTIONS,
                      })}
                      <ChevronUp size={15} />
                    </>
                  ) : (
                    <>
                      {t('overview.expandRemaining', {
                        hidden: hiddenQuestionCount,
                        total: filteredQuestions.length,
                      })}
                      <ChevronDown size={15} />
                    </>
                  )}
                </button>
              )}
          </>
        )}
      </section>

      {overviewGapSources.length > 0 && (
        <OverviewGapSources overviewGapSources={overviewGapSources} />
      )}
    </div>
  );
}
