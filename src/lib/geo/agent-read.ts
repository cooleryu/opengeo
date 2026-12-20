import { AgentApiError, agentOpenUrl, type AgentView } from './agent-api';
import { readObservationAnswerText } from './answer-audit-guards';
import { isAuditReviewSettled } from './agent-review';
import { readRelationalOverview } from './db';
import { buildObservedCompetitorSnapshot } from './observed-competitors';
import {
  auditRows,
  isAiAnswerRow,
  type AuditedResearchRow,
  type MetricSummary,
} from './overview-metrics';
import { loadProjectSeed } from './project-data';
import { resolveGeoProject, withGeoProject } from './projects';
import { RESEARCH_ENGINES } from './research-engines';
import { listResearchRuns } from './research-store';
import type { ResearchBatch } from './research-types';
import { getResearchRows } from './research-view';
import { buildVisibilityComparison } from './visibility-comparison';

const VIEWS: readonly AgentView[] = ['overview', 'missed', 'competitors'];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

export type AgentReadQuery = {
  project: string | null;
  view: string | null;
  language?: string | null;
  limit?: string | null;
};

function parseQuery(query: AgentReadQuery): { project: string; view: AgentView; language?: 'en' | 'zh'; limit: number } {
  if (!query.project) throw new AgentApiError('invalid_request', 400, 'The project query parameter is required.');
  const view = (query.view ?? 'overview') as AgentView;
  if (!VIEWS.includes(view)) throw new AgentApiError('invalid_request', 400, 'view must be overview, missed or competitors.');
  if (query.language && query.language !== 'en' && query.language !== 'zh') {
    throw new AgentApiError('invalid_request', 400, 'language must be en or zh.');
  }
  const requested = Number.parseInt(query.limit ?? '', 10);
  const limit = Number.isFinite(requested) ? Math.min(MAX_LIMIT, Math.max(1, requested)) : DEFAULT_LIMIT;
  return { project: query.project, view, ...(query.language ? { language: query.language as 'en' | 'zh' } : {}), limit };
}

const round = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);
function metric(summary: MetricSummary | undefined) {
  if (!summary) return null;
  return {
    rate: round(summary.rate),
    minimumRate: round(summary.minimumRate),
    yes: summary.yes,
    no: summary.no,
    unknown: summary.unknown,
    measured: summary.completed,
    unmeasured: summary.unmeasured,
  };
}

function captureId(row: AuditedResearchRow): string | null {
  const id = row.observation?.id;
  return id?.startsWith('browser:') ? id.slice('browser:'.length) : null;
}

function rowBase(row: AuditedResearchRow, language: 'en' | 'zh') {
  return {
    questionId: row.question.id,
    questionText: row.question[language] || row.question.en || row.question.zh,
    engine: row.engine,
    captureId: captureId(row),
    observationId: row.observation?.id ?? null,
    recordedAt: row.observation?.recordedAt ?? null,
  };
}

function citedSourcesSummary(row: AuditedResearchRow) {
  const sources = row.observation?.sources ?? [];
  const hosts = new Set<string>();
  for (const source of sources) {
    try { hosts.add(new URL(source.url).hostname.replace(/^www\./, '')); } catch { /* Skip malformed links. */ }
    if (hosts.size >= 5) break;
  }
  return { count: sources.length, hosts: [...hosts], ownedCitedUrls: row.audit?.officialUrls ?? [] };
}

function aiRows(batch: ResearchBatch, language: 'en' | 'zh', includeHistory = false): AuditedResearchRow[] {
  return auditRows(
    batch,
    getResearchRows(batch, { language, engine: 'all', kind: 'all', result: 'all' }, { includeHistory }),
    batch.answerAudits ?? [],
  ).filter((row) => Boolean(row.observation) && isAiAnswerRow(row));
}

function pendingReview(rows: AuditedResearchRow[], language: 'en' | 'zh', limit: number) {
  const seen = new Set<string>();
  const pending = rows.filter((row) => {
    if (isAuditReviewSettled(row.audit)) return false;
    const key = row.observation?.id ?? row.key;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    total: pending.length,
    items: pending.slice(0, limit).map((row) => ({
      ...rowBase(row, language),
      analysisStatus: row.audit?.analysisStatus ?? null,
    })),
  };
}

function overviewView(projectId: string, batch: ResearchBatch | null, language: 'en' | 'zh', limit: number) {
  const project = loadProjectSeed(projectId).project;
  const scopes = batch?.overviewMetrics ?? {};
  const latestRun = batch ? listResearchRuns(projectId).find((run) => run.batchId === batch.id) : undefined;
  const cmp = batch
    ? buildVisibilityComparison(batch, {
        language,
        engine: 'all',
        project,
        resolveAnswerText: readObservationAnswerText,
      })
    : null;
  return {
    language,
    project: {
      id: project.id,
      name: project.name,
      siteUrl: project.siteUrl,
      repositoryUrl: project.repositoryUrl,
      targetLanguage: project.targetLanguage ?? null,
    },
    activeBatch: batch ? {
      batchId: batch.id,
      questionCount: batch.questions.length,
      questions: batch.questions.map((question) => ({ id: question.id, en: question.en, zh: question.zh })),
    } : null,
    metrics: batch ? {
      mention: metric(scopes[`${language}:all`]?.mention),
      citation: metric(scopes[`${language}:all`]?.citation),
      perEngine: RESEARCH_ENGINES.map((engine) => ({
        engine,
        mention: metric(scopes[`${language}:${engine}`]?.mention),
        citation: metric(scopes[`${language}:${engine}`]?.citation),
      })),
      pendingReview: pendingReview(aiRows(batch, language, true), language, limit).total,
    } : null,
    comparison: cmp ? {
      hasHistory: cmp.hasHistory,
      comparablePairs: cmp.comparablePairs,
      headCounts: cmp.headCounts,
      totals: cmp.totals,
      addedOfficialUrls: cmp.addedOfficialUrls.slice(0, limit),
      removedOfficialUrls: cmp.removedOfficialUrls.slice(0, limit),
      items: cmp.slots
        .filter((slot) => slot.observationCount >= 2 || slot.headState === 'contaminated')
        .slice(0, limit)
        .map((slot) => ({
          questionId: slot.questionId,
          engine: slot.engine,
          headState: slot.headState,
          latestObservationId: slot.latestObservationId,
          previousObservationId: slot.previousObservationId,
          mention: slot.mention,
          websiteCitation: slot.websiteCitation,
          firstPick: slot.firstPick,
          addedOfficialUrls: slot.addedOfficialUrls,
          removedOfficialUrls: slot.removedOfficialUrls,
        })),
    } : null,
    latestRun: latestRun ? {
      id: latestRun.id,
      status: latestRun.status,
      startedAt: latestRun.startedAt,
      updatedAt: latestRun.updatedAt,
    } : null,
  };
}

/** Missed = an audited AI verdict of mention "no"; raw observation status is never used. */
function missedView(batch: ResearchBatch | null, language: 'en' | 'zh', limit: number) {
  const latestRows = batch ? aiRows(batch, language) : [];
  const allRows = batch ? aiRows(batch, language, true) : [];
  const missed = latestRows.filter((row) => row.audit?.mention === 'no');
  return {
    language,
    batchId: batch?.id ?? null,
    missed: {
      total: missed.length,
      items: missed.slice(0, limit).map((row) => ({
        ...rowBase(row, language),
        citationStatus: row.audit!.citation,
        citedSourcesSummary: citedSourcesSummary(row),
        recommendedCompetitors: row.audit!.recommendedCompetitors ?? null,
      })),
    },
    pendingReview: pendingReview(allRows, language, limit),
  };
}

function competitorsView(projectId: string, batch: ResearchBatch | null, language: 'en' | 'zh', limit: number) {
  const project = loadProjectSeed(projectId).project;
  const snapshot = buildObservedCompetitorSnapshot(batch, project, { language, maxCompetitors: limit });
  return {
    language: snapshot.language,
    batchId: batch?.id ?? null,
    totalQuestions: snapshot.totalQuestions,
    measuredAnswers: snapshot.measuredAnswers,
    ownMentionYes: snapshot.ownMentionYes,
    ownCitationYes: snapshot.ownCitationYes,
    ownCoveredQuestions: snapshot.ownCoveredQuestions,
    perEngine: snapshot.perEngine,
    competitors: snapshot.competitors.map((entry) => ({
      label: entry.label,
      url: entry.url,
      questionCount: entry.questionCount,
      mentions: entry.totalHits,
      missedByYouCount: entry.missedByYouCount,
      engines: entry.engines,
      citedUrls: entry.samplePages.map((page) => page.url).slice(0, 3),
    })),
    latestObservedDate: snapshot.latestObservedDate,
  };
}

/**
 * Compact, read-only projections of saved data for coding agents. Never runs a model or a search,
 * never falls back to the default project, and never returns full batch or run histories.
 */
export function readAgentView(query: AgentReadQuery) {
  const { project, view, language: requested, limit } = parseQuery(query);
  const projectId = resolveGeoProject(project);
  return withGeoProject(projectId, () => {
    const language = requested ?? loadProjectSeed(projectId).project.targetLanguage ?? 'en';
    const batch = readRelationalOverview(projectId);
    const body = view === 'overview' ? overviewView(projectId, batch, language, limit)
      : view === 'missed' ? missedView(batch, language, limit)
        : competitorsView(projectId, batch, language, limit);
    return { ok: true as const, projectId, view, openUrl: agentOpenUrl(projectId, view), ...body };
  });
}
