import { hydrateBatchAnswerText } from './answer-audit-guards';
import { readAnswerAuditData } from './answer-audit-store';
import { readCompetitorCitationAuditData } from './competitor-citation-store';
import { auditRows, summarizeMetric, type OverviewMetricScopes } from './overview-metrics';
import { RESEARCH_ENGINES } from './research-engines';
import type { ResearchBatch } from './research-types';
import { getResearchRows } from './research-view';

/** Attach persisted answer reviews and current summaries without triggering analysis. */
export function attachOverviewData(batch: ResearchBatch | null): ResearchBatch | null {
  if (!batch) return null;
  const hydrated = hydrateBatchAnswerText(batch.projectId, batch);
  const { records: answerAudits, updatedAt: auditUpdatedAt } = readAnswerAuditData(hydrated.projectId, hydrated.id);
  const overviewMetrics: OverviewMetricScopes = {};
  for (const language of ['zh', 'en'] as const) {
    for (const engine of ['all', ...RESEARCH_ENGINES] as const) {
      const rows = auditRows(hydrated, getResearchRows(hydrated, { language, engine, kind: 'all', result: 'all' }), answerAudits);
      overviewMetrics[`${language}:${engine}`] = {
        mention: summarizeMetric(rows, 'mention'),
        citation: summarizeMetric(rows, 'citation'),
      };
    }
  }
  const citationUpdatedAt = readCompetitorCitationAuditData(hydrated.projectId, hydrated.id).updatedAt;
  const updatedAt = [hydrated.updatedAt ?? hydrated.date, auditUpdatedAt, citationUpdatedAt]
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
  return { ...hydrated, ...(updatedAt ? { updatedAt } : {}), answerAudits, overviewMetrics };
}
