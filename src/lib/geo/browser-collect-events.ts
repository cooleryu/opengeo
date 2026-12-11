import { z } from 'zod';
import type { BrowserCollectJobSnapshot } from './browser-collect-types';
import { translateServerCode, type ServerErrorParams } from './i18n-server';

/**
 * Status lines printed by scripts/browser-collect.mjs (formatted in scripts/collect-events.mjs).
 * Only lines carrying this prefix move the job's status; every other line is a human log.
 * Keep the prefix, reasons and event shapes in step with that file.
 */
export const COLLECT_EVENT_PREFIX = '@@opengeo-collect ';

export const COLLECT_FAILURE_REASONS = [
  'handoff',
  'answer_timeout',
  'no_answer',
  'model_not_configured',
  'page_read_failed',
  'save_failed',
  'app_unreachable',
  'no_questions',
  'browser_not_found',
  'browser_profile_in_use',
  'browser_launch_failed',
  'browser_closed',
  'unknown',
] as const;
export type CollectFailureReason = (typeof COLLECT_FAILURE_REASONS)[number];

const HANDOFF_REASONS = ['sign_in', 'robot_check', 'personalization', 'unknown'] as const;
type CollectHandoffReason = (typeof HANDOFF_REASONS)[number];

const ENGINE_LABELS = { chatgpt: 'ChatGPT', google: 'Google' } as const;

/** One readable line: collector messages can carry multi-line browser logs. */
function tidyDetail(value: string): string {
  return (value.split(/\r?\n/).find((line) => line.trim()) ?? '').trim().slice(0, 400);
}

const count = z.number().int().min(0).max(100_000);
const reason = z.enum(COLLECT_FAILURE_REASONS).catch('unknown');
const detail = z.unknown().transform((value) => (typeof value === 'string' ? tidyDetail(value) : ''));
const spaceId = z.number().int().positive().nullable().catch(null);

const collectEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('queue'), total: count }),
  z.object({ type: z.literal('nothing_to_do') }),
  z.object({ type: z.literal('browser_ready'), spaceId }),
  z.object({ type: z.literal('cooldown'), seconds: count }),
  z.object({
    type: z.literal('item_start'),
    index: count,
    total: count,
    questionId: z.string().min(1).max(200),
    engine: z.enum(['chatgpt', 'google']),
    query: z.string().max(4000).catch(''),
  }),
  z.object({ type: z.literal('stage'), stage: z.enum(['waiting', 'saving']) }),
  z.object({ type: z.literal('item_saved'), reviewPending: z.boolean().catch(false) }),
  z.object({ type: z.literal('item_skipped'), reason, detail }),
  z.object({
    type: z.literal('handoff'),
    reason: z.enum(HANDOFF_REASONS).catch('unknown'),
    engine: z.enum(['chatgpt', 'google']).optional(),
    spaceId,
    detail,
  }),
  z.object({ type: z.literal('handoff_resumed') }),
  z.object({ type: z.literal('failed'), reason, detail }),
  z.object({
    type: z.literal('done'),
    saved: count,
    savedReviewed: count.optional(),
    awaitingReview: count.optional(),
    skipped: count,
  }),
]);

export type CollectEvent = z.infer<typeof collectEventSchema>;

/** The event on this output line, or null for a plain log line (or a malformed event). */
export function parseCollectEvent(line: string): CollectEvent | null {
  const at = line.indexOf(COLLECT_EVENT_PREFIX);
  if (at < 0) return null;
  try {
    const parsed = collectEventSchema.safeParse(JSON.parse(line.slice(at + COLLECT_EVENT_PREFIX.length)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

type Cause = { reason: CollectFailureReason; detail: string };

/** What the run has reported beyond the snapshot itself; reset for every new job. */
export interface CollectRunTracking {
  handoff: { reason: CollectHandoffReason; engine?: 'chatgpt' | 'google'; detail: string } | null;
  failure: Cause | null;
  lastSkip: Cause | null;
  nothingToDo: boolean;
  /** Recent stderr lines, for failures the collector could not report itself. */
  stderrTail: string[];
}

export function newCollectTracking(): CollectRunTracking {
  return { handoff: null, failure: null, lastSkip: null, nothingToDo: false, stderrTail: [] };
}

// Snapshots carry a code plus a Chinese default; the API re-translates per request language.
export function applyStatusCode(
  snap: BrowserCollectJobSnapshot,
  code: string,
  params?: ServerErrorParams,
): void {
  snap.messageCode = code;
  snap.messageParams = params;
  snap.message = translateServerCode('zh', code, params);
}

export function applyErrorCode(
  snap: BrowserCollectJobSnapshot,
  code: string,
  params?: ServerErrorParams,
  errorDetail?: string,
): void {
  snap.errorCode = code;
  snap.errorParams = params;
  snap.errorDetail = errorDetail ?? null;
  snap.error = translateServerCode('zh', code, params);
}

function clearError(snap: BrowserCollectJobSnapshot): void {
  snap.error = null;
  snap.errorCode = null;
  snap.errorParams = undefined;
  snap.errorDetail = null;
}

function applyHandoff(
  snap: BrowserCollectJobSnapshot,
  handoff: NonNullable<CollectRunTracking['handoff']>,
): void {
  const code =
    handoff.reason === 'unknown' ? 'collect.needsHandoff' : `collect.needsHandoff.${handoff.reason}`;
  const engine = handoff.engine ?? snap.currentEngine ?? 'chatgpt';
  snap.currentEngine = engine;
  const params = { engine: ENGINE_LABELS[engine] };
  applyStatusCode(snap, code, params);
  applyErrorCode(snap, code, params, handoff.detail || undefined);
}

/** Moves the running job's snapshot along; once the person stopped it, only the counts still change. */
export function applyCollectEvent(
  snap: BrowserCollectJobSnapshot,
  tracking: CollectRunTracking,
  event: CollectEvent,
): void {
  const live = snap.status !== 'stopped';
  const processed = snap.completedCount + snap.skippedCount;
  switch (event.type) {
    case 'queue':
      snap.totalCount = event.total;
      if (live) applyStatusCode(snap, 'collect.opening', { total: event.total });
      return;
    case 'nothing_to_do':
      tracking.nothingToDo = true;
      if (live) applyStatusCode(snap, 'collect.alreadyCollected');
      return;
    case 'browser_ready':
      if (event.spaceId) snap.spaceId = event.spaceId;
      if (live) applyStatusCode(snap, 'collect.preparing', { total: snap.totalCount });
      return;
    case 'cooldown':
      snap.waitSeconds = event.seconds;
      if (live) {
        applyStatusCode(snap, 'collect.cooldown', {
          seconds: event.seconds,
          done: processed,
          total: snap.totalCount,
        });
      }
      return;
    case 'item_start':
      snap.currentIndex = event.index;
      snap.totalCount = event.total;
      snap.currentQuestionId = event.questionId;
      snap.currentEngine = event.engine;
      snap.currentQuery = event.query || null;
      snap.waitSeconds = null;
      if (live) {
        applyStatusCode(snap, 'collect.asking', {
          engine: ENGINE_LABELS[event.engine],
          index: event.index,
          total: event.total,
        });
      }
      return;
    case 'stage':
      if (live) {
        applyStatusCode(snap, event.stage === 'waiting' ? 'collect.waitingAnswer' : 'collect.saving', {
          index: snap.currentIndex,
          total: snap.totalCount,
        });
      }
      return;
    case 'item_saved':
      snap.completedCount += 1;
      if (event.reviewPending) snap.awaitingReviewCount = (snap.awaitingReviewCount ?? 0) + 1;
      else snap.savedCount = (snap.savedCount ?? 0) + 1;
      snap.waitSeconds = null;
      return;
    case 'item_skipped':
      snap.skippedCount += 1;
      snap.waitSeconds = null;
      tracking.lastSkip = { reason: event.reason, detail: event.detail };
      return;
    case 'handoff':
      tracking.handoff = { reason: event.reason, ...(event.engine ? { engine: event.engine } : {}), detail: event.detail };
      if (event.spaceId) snap.spaceId = event.spaceId;
      snap.waitSeconds = null;
      if (live) {
        snap.status = 'needs_handoff';
        applyHandoff(snap, tracking.handoff);
      }
      return;
    case 'handoff_resumed':
      tracking.handoff = null;
      if (live) {
        snap.status = 'running';
        clearError(snap);
        applyStatusCode(snap, 'collect.resumed');
      }
      return;
    case 'failed':
      tracking.failure = { reason: event.reason, detail: event.detail };
      return;
    case 'done':
      // The collector's own tally wins if a line was ever missed.
      snap.completedCount = event.saved;
      if (event.savedReviewed !== undefined) snap.savedCount = event.savedReviewed;
      if (event.awaitingReview !== undefined) snap.awaitingReviewCount = event.awaitingReview;
      snap.skippedCount = event.skipped;
      return;
  }
}

const STDERR_NOISE = [/^ego's nodejs process exited/, /^浏览器页面已保留/, /^\[[A-Z_]+\]$/];

export function noteCollectStderr(tracking: CollectRunTracking, line: string): void {
  const text = line.trim();
  if (!text || STDERR_NOISE.some((pattern) => pattern.test(text))) return;
  tracking.stderrTail.push(text);
  if (tracking.stderrTail.length > 20) tracking.stderrTail.shift();
}

/**
 * An uncaught error prints the source line, a caret, "Error: message", stack frames and
 * the Node version banner, in that order: keep the message, not whatever came last.
 */
function pickErrorDetail(tail: string[]): string | undefined {
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const match = tail[i].match(/^\w*Error(?: \[\w+\])?:\s*(.+)$/);
    if (match) return tidyDetail(match[1]);
  }
  const plain = tail.filter((line) => !/^at\s|^Node\.js v\d|^\^+$|^file:\/\//.test(line));
  return plain.length ? tidyDetail(plain[plain.length - 1]) : undefined;
}

/** The job's final snapshot once the collector process has exited. */
export function finishCollectSnapshot(
  snap: BrowserCollectJobSnapshot,
  tracking: CollectRunTracking,
  exit: { code: number | null; stoppedByUser: boolean; at: string },
): BrowserCollectJobSnapshot {
  const next: BrowserCollectJobSnapshot = { ...snap, waitSeconds: null, updatedAt: exit.at };
  if (exit.stoppedByUser || snap.status === 'stopped') {
    next.status = 'stopped';
    return next;
  }
  if (exit.code === 0) {
    next.status = 'completed';
    clearError(next);
    if (tracking.nothingToDo) {
      applyStatusCode(next, 'collect.alreadyCollected');
    } else if (next.skippedCount > 0) {
      applyStatusCode(next, 'collect.completedPartial', {
        saved: next.completedCount,
        skipped: next.skippedCount,
        total: next.totalCount,
      });
      if (tracking.lastSkip) {
        applyErrorCode(
          next,
          'collect_failed',
          { reason: tracking.lastSkip.reason },
          tracking.lastSkip.detail || undefined,
        );
      }
    } else {
      applyStatusCode(next, 'collect.completed', { saved: next.completedCount, total: next.totalCount });
    }
    return next;
  }
  if (tracking.handoff) {
    next.status = 'needs_handoff';
    applyHandoff(next, tracking.handoff);
    return next;
  }
  next.status = 'failed';
  const exitCode = exit.code ?? 1;
  const cause = tracking.failure ?? tracking.lastSkip;
  applyErrorCode(
    next,
    'collect_failed',
    cause ? { reason: cause.reason, exitCode } : { exitCode },
    cause?.detail || pickErrorDetail(tracking.stderrTail),
  );
  return next;
}

/** Finalize an optimization retest only when the run completed cleanly with zero skipped answers. */
export function shouldFinalizeRetest(snap: BrowserCollectJobSnapshot): boolean {
  return snap.status === 'completed' && snap.skippedCount === 0 && Boolean(snap.optimizationRunId);
}
