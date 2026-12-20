export type BrowserCollectJobStatus =
  | 'idle'
  | 'running'
  | 'needs_handoff'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface BrowserCollectJobSnapshot {
  jobId: string | null;
  roundId?: string | null;
  mode?: 'model' | 'agent';
  status: BrowserCollectJobStatus;
  projectId: string | null;
  engine: 'all' | 'chatgpt' | 'google';
  force?: boolean;
  batchStartedAt?: string | null;
  /** Optional deprecated field retained only for legacy fixture type compatibility. */
  optimizationRunId?: string | null;
  spaceId: number | null;
  /** Question ids this run was limited to (null: every confirmed question); resume reuses them. */
  questionIds?: string[] | null;
  /** Answers saved this run (including ones whose analysis still needs a check). */
  completedCount: number;
  /** Answers saved with a completed review in this run. */
  savedCount?: number;
  /** Answers saved and awaiting review (e.g. agent_deferred captures). */
  awaitingReviewCount?: number;
  /** Questions that failed and were passed over; running again retries them. */
  skippedCount: number;
  totalCount: number;
  currentIndex: number;
  currentQuestionId: string | null;
  currentEngine: 'chatgpt' | 'google' | null;
  currentQuery: string | null;
  waitSeconds: number | null;
  message: string;
  messageCode?: string;
  messageParams?: Record<string, string | number>;
  error: string | null;
  errorCode?: string | null;
  errorParams?: Record<string, string | number>;
  errorDetail?: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  busyOtherProjectId?: string | null;
  openUrl?: string | null;
}
