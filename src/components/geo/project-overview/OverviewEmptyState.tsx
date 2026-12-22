'use client';

import { AlertTriangle, ArrowRight, Check, Copy, Loader2, Play, RefreshCw, Settings, Terminal, X } from 'lucide-react';
import type { StartCollectOptions } from '@/components/geo/project-overview/useBrowserCollect';
import type { BrowserCollectJobSnapshot } from '@/lib/geo/browser-collect-types';
import { CONSUMER_RESEARCH_ENGINES } from '@/lib/geo/research-engines';
import type { ResearchBatch } from '@/lib/geo/research-types';
import { isBrandPrompt } from '@/lib/geo/research-view';
import type { GeoProject } from '@/lib/geo/types';
import { useUiLanguage } from '../UiLanguageContext';
import { categoryMessageKeys } from './overview-format';
import { OverviewCollectStatus } from './OverviewCollectStatus';

export function KeylessCollectPanel({
  collectCommand,
  copyCollectCommand,
  copiedCmd,
  onOpenSettings,
  onDismiss,
}: {
  collectCommand: string;
  copyCollectCommand: () => void;
  copiedCmd: boolean;
  onOpenSettings?: () => void;
  onDismiss?: () => void;
}) {
  const { t } = useUiLanguage();
  return (
    <div
      className="pov-keyless-panel"
      role={onDismiss ? 'region' : undefined}
      aria-label={onDismiss ? t('overview.keylessCollectTitle') : undefined}
    >
      <div className="pov-keyless-panel-head">
        <div>
          <strong>{t('overview.keylessCollectTitle')}</strong>
          <p>{t('overview.keylessCollectDesc')}</p>
        </div>
        {onDismiss && (
          <button
            type="button"
            className="pov-keyless-dismiss"
            aria-label={t('overview.dismissHint')}
            onClick={onDismiss}
          >
            <X size={15} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="pov-command-box">
        <div className="pov-command-code">
          <Terminal size={15} aria-hidden="true" />
          <code>{collectCommand}</code>
        </div>
        <button
          type="button"
          className="pov-secondary-btn"
          onClick={copyCollectCommand}
        >
          {copiedCmd ? <Check size={14} /> : <Copy size={14} />}
          {copiedCmd ? t('overview.copiedCommand') : t('overview.copyCommand')}
        </button>
      </div>
      {onOpenSettings && (
        <div className="pov-keyless-actions">
          <button
            type="button"
            className="pov-inline-link"
            onClick={onOpenSettings}
          >
            <Settings size={14} aria-hidden="true" />
            {t('overview.connectModelSettings')}
          </button>
        </div>
      )}
    </div>
  );
}

type OverviewEmptyStateProps = {
  batch: ResearchBatch;
  langLabel: string;
  onQuestions: () => void;
  collectActionError: string;
  collectJob: BrowserCollectJobSnapshot | null;
  stopCollect: () => Promise<void>;
  startingCollect: boolean;
  resumeCollect: (job: BrowserCollectJobSnapshot) => void;
  startCollect: (opts?: StartCollectOptions) => Promise<void>;
  collectCommand: string;
  copyCollectCommand: () => void;
  copiedCmd: boolean;
  project: (Pick<GeoProject, 'siteUrl' | 'repositoryUrl' | 'targetLanguage'> & { name?: string }) | undefined;
  activeLanguage: 'en' | 'zh';
  modelConfigured?: boolean;
  onOpenSettings?: () => void;
};

export function OverviewEmptyState({
  batch,
  langLabel,
  onQuestions,
  collectActionError,
  collectJob,
  stopCollect,
  startingCollect,
  resumeCollect,
  startCollect,
  collectCommand,
  copyCollectCommand,
  copiedCmd,
  project,
  activeLanguage,
  modelConfigured = true,
  onOpenSettings,
}: OverviewEmptyStateProps) {
  const { t } = useUiLanguage();
  const askable = batch.questions.filter((q) => q.decision === 'search_now' && q[activeLanguage]);
  // The quick check asks one question that does not name the brand, when there is one.
  const quickQuestion = askable.find((q) => !isBrandPrompt(q, project?.name)) ?? askable[0];
  const fullRoundAnswers = askable.length * CONSUMER_RESEARCH_ENGINES.length;
  // Pacing between questions keeps a round near a minute per answer: a floor, not a promise.
  const fullRoundMinutes = Math.max(10, fullRoundAnswers);
  return (
    <div className="pov-shell">
      <div className="pov-empty-card">
        <div className="pov-empty-head">
          <div>
            <h1>
              {t('overview.emptyReadyTitle', {
                count: batch.questions.length,
                langLabel,
              })}
            </h1>
            <p>{t('overview.emptyReadyDesc')}</p>
          </div>
          <button
            type="button"
            className="pov-inline-link"
            onClick={onQuestions}
          >
            {t('overview.reviewQuestionsBtn')} <ArrowRight size={14} />
          </button>
        </div>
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
        {collectJob?.status !== 'running' && (collectJob?.status === 'needs_handoff' || Boolean(quickQuestion)) && (
          <>
            {collectJob?.status === 'needs_handoff' ? (
              <div className="pov-empty-actions">
                <button
                  type="button"
                  className="pov-primary-btn"
                  disabled={startingCollect}
                  onClick={() => resumeCollect(collectJob)}
                >
                  <RefreshCw size={15} />
                  {t('overview.resumeCollectBtn')}
                </button>
              </div>
            ) : !modelConfigured ? (
              <KeylessCollectPanel
                collectCommand={collectCommand}
                copyCollectCommand={copyCollectCommand}
                copiedCmd={copiedCmd}
                onOpenSettings={onOpenSettings}
              />
            ) : (
              <>
                <div className="pov-empty-actions">
                  <div className="pov-empty-action">
                    <button
                      type="button"
                      className="pov-primary-btn"
                      disabled={startingCollect}
                      onClick={() =>
                        void startCollect({ engine: 'google', questionIds: [quickQuestion.id] })
                      }
                    >
                      {startingCollect ? (
                        <>
                          <Loader2 size={15} className="spin" />
                          {t('overview.startingBrowserCollectBtn')}
                        </>
                      ) : (
                        <>
                          <Play size={15} />
                          {t('overview.quickCheckBtn')}
                        </>
                      )}
                    </button>
                    <span className="pov-empty-action-hint">{t('overview.quickCheckHint')}</span>
                  </div>
                  <div className="pov-empty-action">
                    <button
                      type="button"
                      className="pov-secondary-btn"
                      disabled={startingCollect}
                      onClick={() => void startCollect({ engine: 'all' })}
                    >
                      {t('overview.fullRoundBtn', { count: fullRoundAnswers })}
                    </button>
                    <span className="pov-empty-action-hint">
                      {t('overview.fullRoundHint', { minutes: fullRoundMinutes })}
                    </span>
                  </div>
                </div>
                <p className="pov-empty-note">{t('overview.collectCallsNote')}</p>
              </>
            )}
          </>
        )}
        {modelConfigured && (
          <details className="pov-cli-fallback">
            <summary>{t('overview.cliFallbackSummary')}</summary>
            <div className="pov-command-box">
              <div className="pov-command-code">
                <Terminal size={15} aria-hidden="true" />
                <code>{collectCommand}</code>
              </div>
              <button
                type="button"
                className="pov-secondary-btn"
                onClick={copyCollectCommand}
              >
                {copiedCmd ? <Check size={14} /> : <Copy size={14} />}
                {copiedCmd
                  ? t('overview.copiedCommand')
                  : t('overview.copyCommand')}
              </button>
            </div>
          </details>
        )}
        {batch.questions.length > 0 && (
          <ol className="pov-empty-questions">
            {batch.questions.slice(0, 8).map((q) => (
              <li key={q.id}>
                <span className="pov-q-cat">
                  {isBrandPrompt(q, project?.name)
                    ? t('overview.catBrand')
                    : q.category
                      ? t(categoryMessageKeys[q.category])
                      : t('overview.catProblem')}
                </span>
                <span>
                  {q[activeLanguage] || q.en || q.zh}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
