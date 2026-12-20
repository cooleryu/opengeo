import {
  auditRows,
  hasCanonicalWebsiteUrl,
  hasWebsiteHostCitation,
  isAiAnswerRow,
  resolveAuditFirstPick,
  type AnswerAuditRecord,
  type AuditedResearchRow,
  type FirstPickProjectIdentity,
} from './overview-metrics';
import type { ResearchBatch, ResearchEngine, ResearchObservation } from './research-types';
import { getResearchRows, isBrandPrompt, observationTime } from './research-view';

export type VisibilityDeltaState =
  | 'gained'
  | 'lost'
  | 'unchanged'
  | 'unverified'
  | 'not_comparable';

export type VisibilityHeadState =
  | 'comparable'
  | 'baseline_only'
  | 'pending_review'
  | 'contaminated'
  | 'no_ai_overview';

export type MetricTally = {
  gained: number;
  lost: number;
  unchanged: number;
  unverified: number;
  notComparable: number;
  net: number;
};

export type SlotVisibilityComparison = {
  questionId: string;
  query: string;
  engine: ResearchEngine;
  language: 'en' | 'zh';
  isBrand: boolean;
  observationCount: number;
  hadPriorSettledAi: boolean;
  headState: VisibilityHeadState;
  latestObservationId: string | null;
  latestRecordedAt: string;
  previousObservationId: string | null;
  previousRecordedAt: string | null;
  mention: VisibilityDeltaState;
  websiteCitation: VisibilityDeltaState;
  firstPick: VisibilityDeltaState;
  addedOfficialUrls: string[];
  removedOfficialUrls: string[];
};

export type QuestionVisibilityComparison = {
  questionId: string;
  isBrand: boolean;
  slots: SlotVisibilityComparison[];
  comparableCount: number;
  pendingCount: number;
  contaminatedCount: number;
  noAiOverviewCount: number;
  baselineOnlyCount: number;
  mention: MetricTally;
  websiteCitation: MetricTally;
  firstPick: MetricTally;
  addedOfficialUrls: string[];
  removedOfficialUrls: string[];
};

export type BatchVisibilityComparison = {
  batchId: string;
  language: 'en' | 'zh';
  engine: 'all' | ResearchEngine;
  hasHistory: boolean;
  totalSlots: number;
  comparablePairs: number;
  headCounts: {
    comparable: number;
    baselineOnly: number;
    pendingReview: number;
    contaminated: number;
    noAiOverview: number;
  };
  totals: {
    mention: MetricTally;
    websiteCitation: MetricTally;
    firstPick: MetricTally;
  };
  addedOfficialUrls: string[];
  removedOfficialUrls: string[];
  byQuestion: Record<string, QuestionVisibilityComparison>;
  slots: SlotVisibilityComparison[];
};

export type BuildVisibilityComparisonOptions = {
  language: 'en' | 'zh';
  engine?: 'all' | ResearchEngine;
  project?: FirstPickProjectIdentity | null;
  /** Optional server-side full-text resolver (e.g. reading `answerPath` on disk). */
  resolveAnswerText?: (observation: ResearchObservation) => string | null | undefined;
};

function emptyTally(): MetricTally {
  return { gained: 0, lost: 0, unchanged: 0, unverified: 0, notComparable: 0, net: 0 };
}

function addDeltaToTally(tally: MetricTally, delta: VisibilityDeltaState): void {
  if (delta === 'gained') tally.gained += 1;
  else if (delta === 'lost') tally.lost += 1;
  else if (delta === 'unchanged') tally.unchanged += 1;
  else if (delta === 'unverified') tally.unverified += 1;
  else tally.notComparable += 1;
  tally.net = tally.gained - tally.lost;
}

export function isContaminatedObservation(
  observation: Pick<ResearchObservation, 'conditions'>,
  audit?: Pick<AnswerAuditRecord, 'limitations'> | null,
): boolean {
  const raw = (observation.conditions ?? '').trim();
  if (raw) {
    if (/\btemporary_chat_personalized\b/i.test(raw)) return true;
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as { mode?: unknown };
        if (parsed?.mode === 'temporary_chat_personalized') return true;
      } catch {
        // Ignore non-JSON condition prose.
      }
    }
  }
  return Boolean(audit?.limitations?.some((item) => /\btemporary_chat_personalized\b/i.test(item)));
}

function isSettledAiAudit(audit: AnswerAuditRecord | undefined): audit is AnswerAuditRecord {
  if (!audit || !audit.answerComplete) return false;
  if (audit.analysisStatus === 'failed' || audit.analysisStatus === 'not_applicable') return false;
  return !(audit.mention === 'unknown' && audit.citation === 'unknown');
}

function isSettledUncontaminatedAiRow(row: AuditedResearchRow): boolean {
  if (!row.observation || !isAiAnswerRow(row)) return false;
  if (isContaminatedObservation(row.observation, row.audit)) return false;
  return isSettledAiAudit(row.audit);
}

function compareBinaryVerdict(
  prev: 'yes' | 'no' | 'unknown',
  curr: 'yes' | 'no' | 'unknown',
): VisibilityDeltaState {
  if (prev === 'unknown' || curr === 'unknown') return 'unverified';
  if (prev === 'no' && curr === 'yes') return 'gained';
  if (prev === 'yes' && curr === 'no') return 'lost';
  return 'unchanged';
}

function canonicalOfficialUrlKey(raw: string): string {
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = u.pathname.replace(/\/+$/, '');
    return `${u.protocol.toLowerCase()}//${host}${pathname}${u.search}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

function diffOfficialUrls(
  prevAudit: AnswerAuditRecord,
  currAudit: AnswerAuditRecord,
): { added: string[]; removed: string[] } {
  if (prevAudit.citation === 'unknown' || currAudit.citation === 'unknown') {
    return { added: [], removed: [] };
  }
  const prevUrls = prevAudit.citation === 'yes' ? prevAudit.officialUrls : [];
  const currUrls = currAudit.citation === 'yes' ? currAudit.officialUrls : [];
  const prevMap = new Map<string, string>();
  for (const url of prevUrls) {
    const key = canonicalOfficialUrlKey(url);
    if (!prevMap.has(key)) prevMap.set(key, url);
  }
  const currMap = new Map<string, string>();
  for (const url of currUrls) {
    const key = canonicalOfficialUrlKey(url);
    if (!currMap.has(key)) currMap.set(key, url);
  }
  const added: string[] = [];
  for (const [key, url] of currMap) {
    if (!prevMap.has(key)) added.push(url);
  }
  const removed: string[] = [];
  for (const [key, url] of prevMap) {
    if (!currMap.has(key)) removed.push(url);
  }
  return { added, removed };
}

function resolveWebsiteVerdict(
  audit: AnswerAuditRecord,
  siteUrl: string | null | undefined,
): 'yes' | 'no' | 'unknown' {
  if (audit.citation === 'unknown') return 'unknown';
  if (audit.citation === 'no') return 'no';
  return hasWebsiteHostCitation(audit.officialUrls, siteUrl) ? 'yes' : 'no';
}

type IndexedAuditedRow = { row: AuditedResearchRow; index: number };

function deduplicateAndOrderGroup(entries: IndexedAuditedRow[]): IndexedAuditedRow[] {
  const byId = new Map<string, IndexedAuditedRow>();
  const orderedKeys: string[] = [];
  for (const entry of entries) {
    const obs = entry.row.observation!;
    const dedupKey = obs.id
      ? `id:${obs.id}`
      : `legacy:${obs.recordedAt}:${obs.answerPath ?? obs.evidencePath}:${entry.index}`;
    if (!byId.has(dedupKey)) orderedKeys.push(dedupKey);
    byId.set(dedupKey, entry);
  }
  return orderedKeys
    .map((k) => byId.get(k)!)
    .sort((a, b) => {
      const ta = observationTime(a.row.observation!);
      const tb = observationTime(b.row.observation!);
      return ta !== tb ? ta - tb : a.index - b.index;
    });
}

/**
 * Pure, zero-bookkeeping round-over-round visibility comparison across historical captures
 * in `batch`. Checks the latest head observation first so pending, contaminated, or
 * non-AI `web_search` runs never display stale prior gains, and computes 3 independent
 * deltas (`mention`, canonical `siteUrl` `websiteCitation`, and `firstPick`).
 */
export function buildVisibilityComparison(
  batch: ResearchBatch,
  options: BuildVisibilityComparisonOptions,
): BatchVisibilityComparison {
  const { language, engine = 'all', project, resolveAnswerText } = options;
  const historicalRows = auditRows(
    batch,
    getResearchRows(batch, { language, engine, kind: 'all', result: 'all' }, { includeHistory: true }),
    batch.answerAudits ?? [],
  );

  const hasWebsite = hasCanonicalWebsiteUrl(project?.siteUrl);
  const groups = new Map<string, IndexedAuditedRow[]>();
  historicalRows.forEach((row, index) => {
    const obs = row.observation;
    if (!obs) return;
    const trimmedQuery = (obs.query ?? '').trim();
    if (!trimmedQuery) return;
    const activeQuestionText = (row.question[language] ?? '').trim();
    if (activeQuestionText && activeQuestionText !== row.question.id && trimmedQuery !== activeQuestionText) {
      return;
    }
    const groupKey = `${row.question.id}\0${trimmedQuery}\0${row.engine}\0${obs.language}`;
    const list = groups.get(groupKey) ?? [];
    list.push({ row, index });
    groups.set(groupKey, list);
  });

  // Ensure at most one active query group per (questionId, engine, language): pick the latest head if question[language] was empty/id.
  const activeGroups = new Map<string, IndexedAuditedRow[]>();
  for (const entries of groups.values()) {
    const ordered = deduplicateAndOrderGroup(entries);
    if (!ordered.length) continue;
    const head = ordered[ordered.length - 1];
    const slotKey = `${head.row.question.id}\0${head.row.engine}\0${head.row.observation!.language}`;
    const existing = activeGroups.get(slotKey);
    if (!existing) {
      activeGroups.set(slotKey, ordered);
    } else {
      const existingHead = existing[existing.length - 1];
      const tNew = observationTime(head.row.observation!);
      const tOld = observationTime(existingHead.row.observation!);
      if (tNew > tOld || (tNew === tOld && head.index > existingHead.index)) {
        activeGroups.set(slotKey, ordered);
      }
    }
  }

  const getAnswerText = (row: AuditedResearchRow): string => {
    const obs = row.observation!;
    if (resolveAnswerText) {
      const full = resolveAnswerText(obs);
      if (typeof full === 'string' && full.trim()) return full;
    }
    if (typeof obs.answerText === 'string' && obs.answerText.trim()) {
      return obs.answerText;
    }
    return obs.summary ?? '';
  };

  const slots: SlotVisibilityComparison[] = [];
  const totals = { mention: emptyTally(), websiteCitation: emptyTally(), firstPick: emptyTally() };
  const headCounts = { comparable: 0, baselineOnly: 0, pendingReview: 0, contaminated: 0, noAiOverview: 0 };
  const batchAddedMap = new Map<string, string>();
  const batchRemovedMap = new Map<string, string>();
  const byQuestion: Record<string, QuestionVisibilityComparison> = {};
  let anyMultiObservationSlot = false;

  for (const ordered of activeGroups.values()) {
    if (ordered.length >= 2) anyMultiObservationSlot = true;
    const latest = ordered[ordered.length - 1].row;
    const latestObs = latest.observation!;
    const isBrand = isBrandPrompt(latest.question, project?.name ?? undefined);
    const priorSettledEntries = ordered.slice(0, -1).filter((entry) => isSettledUncontaminatedAiRow(entry.row));
    const hadPriorSettledAi = priorSettledEntries.length > 0;

    let slot: SlotVisibilityComparison;
    if (isContaminatedObservation(latestObs, latest.audit)) {
      headCounts.contaminated += 1;
      slot = {
        questionId: latest.question.id,
        query: latestObs.query.trim(),
        engine: latest.engine,
        language: latestObs.language,
        isBrand,
        observationCount: ordered.length,
        hadPriorSettledAi,
        headState: 'contaminated',
        latestObservationId: latestObs.id ?? null,
        latestRecordedAt: latestObs.recordedAt,
        previousObservationId: null,
        previousRecordedAt: null,
        mention: 'not_comparable',
        websiteCitation: 'not_comparable',
        firstPick: 'not_comparable',
        addedOfficialUrls: [],
        removedOfficialUrls: [],
      };
    } else if (!isAiAnswerRow(latest)) {
      headCounts.noAiOverview += 1;
      slot = {
        questionId: latest.question.id,
        query: latestObs.query.trim(),
        engine: latest.engine,
        language: latestObs.language,
        isBrand,
        observationCount: ordered.length,
        hadPriorSettledAi,
        headState: 'no_ai_overview',
        latestObservationId: latestObs.id ?? null,
        latestRecordedAt: latestObs.recordedAt,
        previousObservationId: null,
        previousRecordedAt: null,
        mention: 'not_comparable',
        websiteCitation: 'not_comparable',
        firstPick: 'not_comparable',
        addedOfficialUrls: [],
        removedOfficialUrls: [],
      };
    } else if (!isSettledAiAudit(latest.audit)) {
      headCounts.pendingReview += 1;
      slot = {
        questionId: latest.question.id,
        query: latestObs.query.trim(),
        engine: latest.engine,
        language: latestObs.language,
        isBrand,
        observationCount: ordered.length,
        hadPriorSettledAi,
        headState: 'pending_review',
        latestObservationId: latestObs.id ?? null,
        latestRecordedAt: latestObs.recordedAt,
        previousObservationId: null,
        previousRecordedAt: null,
        mention: 'unverified',
        websiteCitation: hasWebsite ? 'unverified' : 'not_comparable',
        firstPick: isBrand ? 'not_comparable' : 'unverified',
        addedOfficialUrls: [],
        removedOfficialUrls: [],
      };
    } else if (!priorSettledEntries.length) {
      headCounts.baselineOnly += 1;
      slot = {
        questionId: latest.question.id,
        query: latestObs.query.trim(),
        engine: latest.engine,
        language: latestObs.language,
        isBrand,
        observationCount: ordered.length,
        hadPriorSettledAi: false,
        headState: 'baseline_only',
        latestObservationId: latestObs.id ?? null,
        latestRecordedAt: latestObs.recordedAt,
        previousObservationId: null,
        previousRecordedAt: null,
        mention: 'not_comparable',
        websiteCitation: 'not_comparable',
        firstPick: 'not_comparable',
        addedOfficialUrls: [],
        removedOfficialUrls: [],
      };
    } else {
      headCounts.comparable += 1;
      const previous = priorSettledEntries[priorSettledEntries.length - 1].row;
      const prevObs = previous.observation!;
      const prevAudit = previous.audit!;
      const currAudit = latest.audit;

      const mentionDelta = compareBinaryVerdict(prevAudit.mention, currAudit.mention);
      const websiteDelta: VisibilityDeltaState = !hasWebsite
        ? 'not_comparable'
        : compareBinaryVerdict(
            resolveWebsiteVerdict(prevAudit, project?.siteUrl),
            resolveWebsiteVerdict(currAudit, project?.siteUrl),
          );

      let firstPickDelta: VisibilityDeltaState;
      if (isBrand) {
        firstPickDelta = 'not_comparable';
      } else if (prevAudit.mention === 'unknown' || currAudit.mention === 'unknown') {
        firstPickDelta = 'unverified';
      } else {
        const prevFp = resolveAuditFirstPick({
          audit: prevAudit,
          answerText: getAnswerText(previous),
          project,
        }).isOwnFirstPick;
        const currFp = resolveAuditFirstPick({
          audit: currAudit,
          answerText: getAnswerText(latest),
          project,
        }).isOwnFirstPick;
        firstPickDelta = compareBinaryVerdict(prevFp ? 'yes' : 'no', currFp ? 'yes' : 'no');
      }

      const { added, removed } = diffOfficialUrls(prevAudit, currAudit);
      addDeltaToTally(totals.mention, mentionDelta);
      addDeltaToTally(totals.websiteCitation, websiteDelta);
      addDeltaToTally(totals.firstPick, firstPickDelta);
      for (const u of added) {
        const k = canonicalOfficialUrlKey(u);
        if (!batchAddedMap.has(k)) batchAddedMap.set(k, u);
      }
      for (const u of removed) {
        const k = canonicalOfficialUrlKey(u);
        if (!batchRemovedMap.has(k)) batchRemovedMap.set(k, u);
      }

      slot = {
        questionId: latest.question.id,
        query: latestObs.query.trim(),
        engine: latest.engine,
        language: latestObs.language,
        isBrand,
        observationCount: ordered.length,
        hadPriorSettledAi: true,
        headState: 'comparable',
        latestObservationId: latestObs.id ?? null,
        latestRecordedAt: latestObs.recordedAt,
        previousObservationId: prevObs.id ?? null,
        previousRecordedAt: prevObs.recordedAt,
        mention: mentionDelta,
        websiteCitation: websiteDelta,
        firstPick: firstPickDelta,
        addedOfficialUrls: added,
        removedOfficialUrls: removed,
      };
    }

    slots.push(slot);
    let qSummary = byQuestion[slot.questionId];
    if (!qSummary) {
      qSummary = {
        questionId: slot.questionId,
        isBrand,
        slots: [],
        comparableCount: 0,
        pendingCount: 0,
        contaminatedCount: 0,
        noAiOverviewCount: 0,
        baselineOnlyCount: 0,
        mention: emptyTally(),
        websiteCitation: emptyTally(),
        firstPick: emptyTally(),
        addedOfficialUrls: [],
        removedOfficialUrls: [],
      };
      byQuestion[slot.questionId] = qSummary;
    }
    qSummary.slots.push(slot);
    if (slot.headState === 'comparable') {
      qSummary.comparableCount += 1;
      addDeltaToTally(qSummary.mention, slot.mention);
      addDeltaToTally(qSummary.websiteCitation, slot.websiteCitation);
      addDeltaToTally(qSummary.firstPick, slot.firstPick);
      for (const u of slot.addedOfficialUrls) {
        if (!qSummary.addedOfficialUrls.includes(u)) qSummary.addedOfficialUrls.push(u);
      }
      for (const u of slot.removedOfficialUrls) {
        if (!qSummary.removedOfficialUrls.includes(u)) qSummary.removedOfficialUrls.push(u);
      }
    } else if (slot.headState === 'pending_review') {
      qSummary.pendingCount += 1;
    } else if (slot.headState === 'contaminated') {
      qSummary.contaminatedCount += 1;
    } else if (slot.headState === 'no_ai_overview') {
      qSummary.noAiOverviewCount += 1;
    } else {
      qSummary.baselineOnlyCount += 1;
    }
  }

  return {
    batchId: batch.id,
    language,
    engine,
    hasHistory: headCounts.comparable > 0 || anyMultiObservationSlot,
    totalSlots: slots.length,
    comparablePairs: headCounts.comparable,
    headCounts,
    totals,
    addedOfficialUrls: [...batchAddedMap.values()],
    removedOfficialUrls: [...batchRemovedMap.values()],
    byQuestion,
    slots,
  };
}
