'use client';

import { Check, Minus, RefreshCw, X } from 'lucide-react';
import { plural } from '@/lib/geo/i18n';
import {
  isAiAnswerRow,
  resolveAuditFirstPick,
  resolveQuestionRetestAttribution,
  type AuditedResearchRow,
  type RetestStage,
  type ShippedQuestionTarget,
} from '@/lib/geo/overview-metrics';
import type { ResearchBatch, ResearchEngine, ResearchQuestion } from '@/lib/geo/research-types';
import { extractQuestionTopWinners, isBrandPrompt, type ResearchRow } from '@/lib/geo/research-view';
import type { GeoProject } from '@/lib/geo/types';
import ResearchEngineIcon from '../ResearchEngineIcon';
import { useUiLanguage } from '../UiLanguageContext';
import { categoryMessageKeys, describeTileStatus, getPlatformName } from './overview-format';

type OverviewQuestionMatrixProps = {
  batch?: ResearchBatch;
  displayedQuestions: ResearchQuestion[];
  project: (Pick<GeoProject, 'siteUrl' | 'repositoryUrl' | 'targetLanguage'> & { name?: string }) | undefined;
  matrixEngines: ResearchEngine[];
  allEngineRows: AuditedResearchRow[];
  couldNotVerifyLabel: string;
  activeLanguage: 'en' | 'zh';
  onQuestion: (question: ResearchQuestion, engine?: ResearchRow['engine']) => void;
  allPlatforms: boolean;
  selectedEngine: 'all' | ResearchEngine;
  shippedTargets?: readonly ShippedQuestionTarget[];
  affectedQuestionIds?: readonly string[];
  canRetest?: boolean;
  onRetestAffected?: () => void;
};

function formatRetestStage(stage: RetestStage, isEn: boolean): string {
  if (stage === 'first_pick') return isEn ? '#1 pick' : '首推 #1';
  if (stage === 'cited') return isEn ? 'Website cited' : '已附链接';
  if (stage === 'mentioned') return isEn ? 'Mentioned' : '已提及';
  return isEn ? 'Not mentioned' : '未提及';
}

export function OverviewQuestionMatrix({
  batch,
  displayedQuestions,
  project,
  matrixEngines,
  allEngineRows,
  couldNotVerifyLabel,
  activeLanguage,
  onQuestion,
  allPlatforms,
  selectedEngine,
  shippedTargets,
  affectedQuestionIds,
  canRetest = true,
  onRetestAffected,
}: OverviewQuestionMatrixProps) {
  const { t, uiLanguage } = useUiLanguage();
  const isEn = uiLanguage === 'en';
  return (
    <div className="pov-matrix">
      {affectedQuestionIds && affectedQuestionIds.length > 0 && onRetestAffected && (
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
              ? `Updates shipped for ${plural('en', affectedQuestionIds.length, {
                  one: '{n} tracked question',
                  other: '{n} tracked questions',
                })}`
              : `已有 ${affectedQuestionIds.length} 道监测问题的改进内容上线`}
          </span>
          <button
            type="button"
            className="pov-secondary-btn is-quiet"
            disabled={!canRetest}
            onClick={onRetestAffected}
          >
            <RefreshCw size={13} />
            <span>{isEn ? 'Re-test affected questions' : '重测关联问题'}</span>
          </button>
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
            (r) =>
              r.question.id === question.id && r.engine === engine,
          );
          return {
            engine,
            cellRow,
            ...describeTileStatus(cellRow, isEn, couldNotVerifyLabel),
          };
        });

        const searchedCount = tileItems.filter(
          (item) => item.state !== 'unmeasured',
        ).length;
        const pendingCount = tileItems.filter(
          (item) => item.state === 'pending',
        ).length;
        const verifiedCount = searchedCount - pendingCount;
        const hitCount = tileItems.filter(
          (item) => item.state === 'found',
        ).length;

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
            answerText: r.observation?.summary,
            project,
          }),
        );
        const hasOwnFirstPick = !isBrand && firstPicks.some((fp) => fp.isOwnFirstPick);
        const aheadRivals = [
          ...new Set(
            firstPicks
              .filter((fp) => !fp.isOwnFirstPick && fp.topRival)
              .map((fp) => fp.topRival!),
          ),
        ];

        const qWinners =
          searchedCount > 0 && hitCount === 0 && aheadRivals.length === 0
            ? extractQuestionTopWinners(
                question,
                matrixEngines,
                project,
                activeLanguage,
                3,
              )
            : [];

        const retestDelta =
          batch && shippedTargets && shippedTargets.length > 0
            ? resolveQuestionRetestAttribution({
                question,
                batchId: batch.id,
                projectId: batch.projectId,
                engines: matrixEngines,
                language: activeLanguage,
                audits: batch.answerAudits ?? [],
                shippedTargets,
                project,
                isBrand,
              })
            : null;

        return (
          <div key={question.id} className="pov-matrix-row">
            <button
              type="button"
              className="pov-q-main"
              onClick={() =>
                onQuestion(
                  question,
                  allPlatforms
                    ? undefined
                    : (selectedEngine as ResearchEngine),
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
              {retestDelta && (
                <div className="pov-q-winners">
                  <span>
                    {isEn ? 'Before -> After' : '重测变化'} (
                    <span data-i18n-skip="">{retestDelta.targetLabel}</span>):
                  </span>
                  <b style={retestDelta.improved ? { color: '#15803d' } : undefined}>
                    {formatRetestStage(retestDelta.beforeStage, isEn)} ({retestDelta.beforeHits}/{retestDelta.beforeTotal})
                    {' -> '}
                    {formatRetestStage(retestDelta.afterStage, isEn)} ({retestDelta.afterHits}/{retestDelta.afterTotal})
                  </b>
                </div>
              )}
            </button>

            {/* Proud Platform Icon-Badge Matrix + Hit Counter */}
            <div className="pov-tile-group">
              <div className="pov-tile-icons">
                {tileItems.map((item) => (
                  <button
                    key={item.engine}
                    type="button"
                    className={`pov-platform-tile is-${item.state}`}
                    aria-label={`${getPlatformName(item.engine, isEn)} · ${item.statusText}`}
                    onClick={() => onQuestion(question, item.engine)}
                  >
                    <ResearchEngineIcon engine={item.engine} />
                    <span
                      className="pov-tile-badge"
                      aria-hidden="true"
                    >
                      {item.state === 'found' ? (
                        <Check size={10} strokeWidth={2.8} />
                      ) : item.state === 'absent' ? (
                        <X size={10} strokeWidth={2.5} />
                      ) : item.state === 'pending' ? (
                        <b>?</b>
                      ) : (
                        <Minus size={10} strokeWidth={2.5} />
                      )}
                    </span>
                    <span
                      className="pov-tile-tooltip"
                      role="tooltip"
                    >
                      <strong>{getPlatformName(item.engine, isEn)}</strong>
                      <span>
                        {item.statusText}
                        {item.dateText ? ` · ${item.dateText}` : ''}
                      </span>
                    </span>
                  </button>
                ))}
              </div>

              <button
                type="button"
                className={`pov-tile-total ${hitCount > 0 ? 'has-found' : pendingCount > 0 && verifiedCount === 0 ? 'is-pending' : ''}`.trim()}
                title={
                  isEn
                    ? `${verifiedCount} verified, ${hitCount} mentioned you${pendingCount > 0 ? `, ${pendingCount} pending` : ''}`
                    : `已核对 ${verifiedCount} 个平台，${hitCount} 个提到你${pendingCount > 0 ? `，${pendingCount} 个待核` : ''}`
                }
                onClick={() =>
                  onQuestion(
                    question,
                    allPlatforms
                      ? undefined
                      : (selectedEngine as ResearchEngine),
                  )
                }
              >
                {searchedCount === 0 ? (
                  <span className="pov-tile-stage">{isEn ? 'Not tested' : '尚未搜索'}</span>
                ) : hitCount > 0 ? (
                  <>
                    <span className="pov-tile-stage">
                      {isBrand
                        ? isEn
                          ? 'Mentioned'
                          : '已提及'
                        : hasOwnFirstPick
                          ? isEn
                            ? '#1 pick'
                            : '首推 #1'
                          : verifiedAiRows.some((r) => r.audit?.mention === 'yes')
                            ? isEn
                              ? 'Named (not #1)'
                              : '已提及（非首推）'
                            : isEn
                              ? 'Mentioned'
                              : '已提及'}
                    </span>
                    <strong>
                      {hitCount}/{verifiedCount || searchedCount}
                    </strong>
                  </>
                ) : verifiedCount === 0 ? (
                  <span className="pov-tile-stage">{isEn ? 'Analyzing' : '待核对'}</span>
                ) : (
                  <>
                    <span className="pov-tile-stage">{isEn ? 'Not yet' : '暂未命中'}</span>
                    <strong>
                      0/{verifiedCount}
                    </strong>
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
