'use client';

import { Fragment } from 'react';
import { Check, Link2, Minus, X } from 'lucide-react';
import { plural } from '@/lib/geo/i18n';
import {
  isAiAnswerRow,
  resolveAuditFirstPick,
  type AuditedResearchRow,
} from '@/lib/geo/overview-metrics';
import type { ResearchEngine, ResearchQuestion } from '@/lib/geo/research-types';
import { extractQuestionTopWinners, isBrandPrompt, type ResearchRow } from '@/lib/geo/research-view';
import type { GeoProject } from '@/lib/geo/types';
import type {
  BatchVisibilityComparison,
  MetricTally,
  QuestionVisibilityComparison,
} from '@/lib/geo/visibility-comparison';
import ResearchEngineIcon from '../ResearchEngineIcon';
import { useUiLanguage } from '../UiLanguageContext';
import { categoryMessageKeys, describeTileStatus, getPlatformName } from './overview-format';

type OverviewQuestionMatrixProps = {
  displayedQuestions: ResearchQuestion[];
  project: (Pick<GeoProject, 'siteUrl' | 'repositoryUrl' | 'targetLanguage'> & { name?: string }) | undefined;
  matrixEngines: ResearchEngine[];
  allEngineRows: AuditedResearchRow[];
  couldNotVerifyLabel: string;
  activeLanguage: 'en' | 'zh';
  onQuestion: (question: ResearchQuestion, engine?: ResearchRow['engine']) => void;
  allPlatforms: boolean;
  selectedEngine: 'all' | ResearchEngine;
  comparison?: BatchVisibilityComparison;
};

type DeltaChip = {
  key: string;
  text: string;
  tone: 'gain' | 'loss' | 'mixed' | 'warn' | 'neutral';
};

function chipColor(tone: DeltaChip['tone']): string | undefined {
  if (tone === 'gain') return '#15803d';
  if (tone === 'loss' || tone === 'warn') return '#b45309';
  return undefined;
}

function pushMetricChip(chips: DeltaChip[], key: string, label: string, tally: MetricTally): void {
  if (tally.gained > 0 && tally.lost === 0) {
    chips.push({
      key,
      text: `↑ ${label}${tally.gained > 1 ? ` +${tally.gained}` : ''}`,
      tone: 'gain',
    });
  } else if (tally.lost > 0 && tally.gained === 0) {
    chips.push({
      key,
      text: `↓ ${label}${tally.lost > 1 ? ` -${tally.lost}` : ''}`,
      tone: 'loss',
    });
  } else if (tally.gained > 0 && tally.lost > 0) {
    chips.push({
      key,
      text: `↑${tally.gained} ↓${tally.lost} ${label}`,
      tone: 'mixed',
    });
  }
}

function buildQuestionDeltaChips(
  qComp: QuestionVisibilityComparison | undefined,
  isBrand: boolean,
  isEn: boolean,
): DeltaChip[] {
  if (!qComp) return [];
  const chips: DeltaChip[] = [];

  if (qComp.comparableCount > 0) {
    pushMetricChip(chips, 'mention', isEn ? 'Mention' : '提及', qComp.mention);
    pushMetricChip(chips, 'site', isEn ? 'Site link' : '官网引用', qComp.websiteCitation);
    if (!isBrand) {
      pushMetricChip(chips, 'first', isEn ? '#1 pick' : '首推 #1', qComp.firstPick);
    }
  }

  if (qComp.contaminatedCount > 0) {
    chips.push({
      key: 'contaminated',
      text: isEn ? 'Personalized session excluded' : '会话带个人记忆已排除',
      tone: 'warn',
    });
  }
  if (qComp.slots.some((s) => s.headState === 'pending_review' && s.observationCount >= 2)) {
    chips.push({
      key: 'pending-head',
      text: isEn ? 'Latest round awaiting verification' : '最新一轮待核实',
      tone: 'warn',
    });
  }
  if (qComp.slots.some((s) => s.headState === 'no_ai_overview' && s.hadPriorSettledAi)) {
    chips.push({
      key: 'no-ai-head',
      text: isEn ? 'Latest: no AI answer' : '最新一轮无 AI 回答',
      tone: 'neutral',
    });
  }

  return chips;
}

function formatSummaryTally(label: string, tally: MetricTally): string | null {
  if (tally.gained === 0 && tally.lost === 0) return null;
  if (tally.gained > 0 && tally.lost === 0) return `↑ ${label} +${tally.gained}`;
  if (tally.lost > 0 && tally.gained === 0) return `↓ ${label} -${tally.lost}`;
  return `${label} +${tally.gained}/-${tally.lost}`;
}

export function OverviewQuestionMatrix({
  displayedQuestions,
  project,
  matrixEngines,
  allEngineRows,
  couldNotVerifyLabel,
  activeLanguage,
  onQuestion,
  allPlatforms,
  selectedEngine,
  comparison,
}: OverviewQuestionMatrixProps) {
  const { t, uiLanguage } = useUiLanguage();
  const isEn = uiLanguage === 'en';

  const summarySegments =
    comparison && comparison.comparablePairs > 0
      ? [
          formatSummaryTally(isEn ? 'Mention' : '提及', comparison.totals.mention),
          formatSummaryTally(isEn ? 'Site link' : '官网引用', comparison.totals.websiteCitation),
          formatSummaryTally(isEn ? '#1 pick' : '首推 #1', comparison.totals.firstPick),
        ].filter((item): item is string => Boolean(item))
      : [];

  return (
    <div className="pov-matrix">
      {comparison && comparison.comparablePairs > 0 && (
        <div
          className="pov-matrix-retest-bar"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            padding: '10px 20px',
            borderBottom: '1px solid #efeff1',
            background: '#fcfcfd',
            fontSize: '12.5px',
            color: '#52525b',
            flexWrap: 'wrap',
          }}
        >
          <span>
            {isEn
              ? `Compared with previous round (${plural('en', comparison.comparablePairs, {
                  one: '{n} paired AI answer',
                  other: '{n} paired AI answers',
                })})`
              : `较上一轮对比（${comparison.comparablePairs} 条同条件配对 AI 回答）`}
          </span>
          <strong style={{ fontWeight: 600, color: '#27272a' }}>
            {summarySegments.length > 0
              ? summarySegments.join(' · ')
              : (isEn ? 'No net change vs previous round' : '较上一轮暂无增减')}
          </strong>
        </div>
      )}
      {displayedQuestions.map((question) => {
        const isBrand = isBrandPrompt(question, project?.name);
        const categoryLabel = isBrand
          ? t('overview.catBrand')
          : question.category
            ? t(categoryMessageKeys[question.category])
            : null;

        const tileItems = matrixEngines.map((engine) => {
          const cellRow = allEngineRows.find(
            (r) => r.question.id === question.id && r.engine === engine,
          );
          return {
            engine,
            cellRow,
            ...describeTileStatus(cellRow, isEn, couldNotVerifyLabel),
          };
        });

        const anyMeasuredCount = tileItems.filter((item) => item.state !== 'unmeasured').length;
        const aiTileItems = tileItems.filter(
          (item) => item.state !== 'unmeasured' && item.state !== 'no_ai',
        );
        const aiPendingCount = aiTileItems.filter((item) => item.state === 'pending').length;
        const aiVerifiedCount = aiTileItems.length - aiPendingCount;
        const hitCount = aiTileItems.filter((item) => item.state === 'found').length;
        const citedOnlyCount = aiTileItems.filter((item) => item.state === 'cited').length;

        const verifiedAiRows = tileItems
          .map((item) => item.cellRow)
          .filter(
            (r): r is AuditedResearchRow =>
              Boolean(
                r?.observation &&
                  isAiAnswerRow(r) &&
                  r.audit?.answerComplete &&
                  r.audit.mention !== 'unknown',
              ),
          );
        const firstPicks = verifiedAiRows.map((r) =>
          resolveAuditFirstPick({
            audit: r.audit,
            answerText: r.observation?.answerText ?? r.observation?.summary,
            project,
          }),
        );
        const hasOwnFirstPick = !isBrand && firstPicks.some((fp) => fp.isOwnFirstPick);
        const isNotFirstPick = firstPicks.length > 0 && firstPicks.every((fp) => fp.status === 'no');
        const aheadRivals = [
          ...new Set(
            firstPicks
              .filter((fp) => !fp.isOwnFirstPick && fp.topRival)
              .map((fp) => fp.topRival!),
          ),
        ];

        const qWinners =
          aiTileItems.length > 0 && hitCount === 0 && citedOnlyCount === 0 && aheadRivals.length === 0
            ? extractQuestionTopWinners(
                question,
                matrixEngines,
                project,
                activeLanguage,
                3,
              )
            : [];

        const deltaChips = buildQuestionDeltaChips(
          comparison?.byQuestion[question.id],
          isBrand,
          isEn,
        );

        return (
          <div key={question.id} className="pov-matrix-row">
            <button
              type="button"
              className="pov-q-main"
              onClick={() =>
                onQuestion(
                  question,
                  allPlatforms ? undefined : (selectedEngine as ResearchEngine),
                )
              }
            >
              <div className="pov-q-heading">
                {categoryLabel && (
                  <span className="pov-q-cat">{categoryLabel}</span>
                )}
                <span
                  className="pov-q-text"
                  lang={
                    question[activeLanguage]
                      ? activeLanguage
                      : question.en
                        ? 'en'
                        : 'zh'
                  }
                >
                  {question[activeLanguage] || question.en || question.zh}
                </span>
              </div>
              {!isBrand && aheadRivals.length > 0 && (
                <div className="pov-q-winners">
                  <span>
                    {hasOwnFirstPick
                      ? isEn
                        ? 'Other #1 pick:'
                        : '另一平台首推：'
                      : isEn
                        ? '#1 pick:'
                        : '首推 #1：'}
                  </span>
                  <b data-i18n-skip="">{aheadRivals.slice(0, 2).join(' · ')}</b>
                </div>
              )}
              {qWinners.length > 0 && (
                <div className="pov-q-winners">
                  <span>{isEn ? 'AI cited:' : 'AI 引用了：'}</span>
                  <b data-i18n-skip="">
                    {qWinners.map((w) => w.label).join(' · ')}
                  </b>
                </div>
              )}
              {deltaChips.length > 0 && (
                <div className="pov-q-winners">
                  <span>{isEn ? 'Vs last round:' : '较上轮：'}</span>
                  {deltaChips.map((chip, idx) => (
                    <Fragment key={chip.key}>
                      {idx > 0 && <span aria-hidden="true">·</span>}
                      <b style={chipColor(chip.tone) ? { color: chipColor(chip.tone) } : undefined}>
                        {chip.text}
                      </b>
                    </Fragment>
                  ))}
                </div>
              )}
            </button>

            <div className="pov-tile-group">
              <div className="pov-tile-icons">
                {tileItems.map((item) => {
                  const tileCssState = item.state === 'cited' ? 'found' : item.state;
                  return (
                    <button
                      key={item.engine}
                      type="button"
                      className={`pov-platform-tile is-${tileCssState}`}
                      aria-label={`${getPlatformName(item.engine, isEn)} · ${item.statusText}`}
                      onClick={() => onQuestion(question, item.engine)}
                    >
                      <ResearchEngineIcon engine={item.engine} />
                      <span className="pov-tile-badge" aria-hidden="true">
                        {item.state === 'found' ? (
                          <Check size={10} strokeWidth={2.8} />
                        ) : item.state === 'cited' ? (
                          <Link2 size={9.5} strokeWidth={2.6} />
                        ) : item.state === 'absent' ? (
                          <X size={10} strokeWidth={2.5} />
                        ) : item.state === 'pending' ? (
                          <b>?</b>
                        ) : (
                          <Minus size={10} strokeWidth={2.5} />
                        )}
                      </span>
                      <span className="pov-tile-tooltip" role="tooltip">
                        <strong>{getPlatformName(item.engine, isEn)}</strong>
                        <span>
                          {item.statusText}
                          {item.dateText ? ` · ${item.dateText}` : ''}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                className={`pov-tile-total ${hitCount > 0 || citedOnlyCount > 0 ? 'has-found' : aiPendingCount > 0 && aiVerifiedCount === 0 ? 'is-pending' : ''}`.trim()}
                title={
                  aiTileItems.length === 0 && anyMeasuredCount > 0
                    ? isEn
                      ? 'No AI answer shown on tested platforms'
                      : '已测平台本次未展示 AI 回答'
                    : isEn
                      ? `${aiVerifiedCount} verified AI answers, ${hitCount} mentioned you${citedOnlyCount > 0 ? `, ${citedOnlyCount} cited your site` : ''}${aiPendingCount > 0 ? `, ${aiPendingCount} pending` : ''}`
                      : `已核对 ${aiVerifiedCount} 条 AI 回答，${hitCount} 条提到你${citedOnlyCount > 0 ? `，${citedOnlyCount} 条附链接` : ''}${aiPendingCount > 0 ? `，${aiPendingCount} 条待核` : ''}`
                }
                onClick={() =>
                  onQuestion(
                    question,
                    allPlatforms ? undefined : (selectedEngine as ResearchEngine),
                  )
                }
              >
                {anyMeasuredCount === 0 ? (
                  <span className="pov-tile-stage">{isEn ? 'Not tested' : '尚未搜索'}</span>
                ) : aiTileItems.length === 0 ? (
                  <span className="pov-tile-stage">{isEn ? 'No AI answer' : '无 AI 回答'}</span>
                ) : hitCount > 0 ? (
                  <>
                    <span className="pov-tile-stage">
                      {hasOwnFirstPick
                        ? isEn
                          ? '#1 pick'
                          : '首推 #1'
                        : !isBrand && isNotFirstPick
                          ? isEn
                            ? 'Named (not #1)'
                            : '已提及（非首推）'
                          : isEn
                            ? 'Mentioned'
                            : '已提及'}
                    </span>
                    <strong>
                      {hitCount}/{aiVerifiedCount || aiTileItems.length}
                    </strong>
                  </>
                ) : citedOnlyCount > 0 ? (
                  <>
                    <span className="pov-tile-stage">
                      {isEn ? 'Site cited' : '已附链接'}
                    </span>
                    <strong>
                      {citedOnlyCount}/{aiVerifiedCount || aiTileItems.length}
                    </strong>
                  </>
                ) : aiVerifiedCount === 0 ? (
                  <span className="pov-tile-stage">{isEn ? 'Analyzing' : '待核对'}</span>
                ) : (
                  <>
                    <span className="pov-tile-stage">{isEn ? 'Not yet' : '暂未命中'}</span>
                    <strong>0/{aiVerifiedCount}</strong>
                  </>
                )}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
