import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentOpenUrl } from './agent-api';
import {
  applyCollectEvent,
  applyErrorCode,
  finishCollectSnapshot,
  newCollectTracking,
  noteCollectStderr,
  parseCollectEvent,
  shouldFinalizeRetest,
  type CollectRunTracking,
} from './browser-collect-events';
import type { BrowserCollectJobSnapshot } from './browser-collect-types';
import { BrowserCollectionError } from './browser-collection';
import { translateServerCode } from './i18n-server';
import { finalizeOptimizationBrowserRetest } from './optimization';
import { resolveGeoProject, withGeoProject } from './projects';
import { getLatestResearch } from './research';

const VALID_ID = /^[A-Za-z0-9_-]{1,120}$/;

let cachedPathEgoBrowser: boolean | undefined;

function resolveEgoBrowserBin(): string | null {
  const candidates = [
    process.env.EGO_BROWSER_BIN?.trim(),
    path.join(os.homedir(), '.local', 'bin', 'ego-browser'),
    '/opt/homebrew/bin/ego-browser',
    '/usr/local/bin/ego-browser',
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Try next candidate path
    }
  }

  if (cachedPathEgoBrowser === undefined) {
    try {
      const probe = spawnSync('ego-browser', ['--version'], {
        timeout: 3000,
        stdio: 'ignore',
      });
      cachedPathEgoBrowser = probe.status === 0;
    } catch {
      cachedPathEgoBrowser = false;
    }
  }
  return cachedPathEgoBrowser ? 'ego-browser' : null;
}

function resolveDriver(spaceId: number | null, egoBin: string | null): 'ego' | 'chrome' {
  if (spaceId) return 'ego';
  const envDriver = process.env.OPENGEO_BROWSER_DRIVER?.trim().toLowerCase();
  if (envDriver === 'ego' || envDriver === 'chrome') return envDriver;
  return egoBin ? 'ego' : 'chrome';
}

interface InternalRunnerState {
  snapshot: BrowserCollectJobSnapshot;
  child: ChildProcess | null;
  driver: 'ego' | 'chrome';
  stoppedByUser: boolean;
  tracking: CollectRunTracking;
}

const globalKey = '__openGeoBrowserCollectRunnerState';

function idleSnapshot(projectId: string | null = null): BrowserCollectJobSnapshot {
  return {
    jobId: null,
    roundId: null,
    mode: 'model',
    status: 'idle',
    projectId,
    engine: 'all',
    force: false,
    batchStartedAt: null,
    optimizationRunId: null,
    spaceId: null,
    questionIds: null,
    completedCount: 0,
    savedCount: 0,
    awaitingReviewCount: 0,
    skippedCount: 0,
    totalCount: 0,
    currentIndex: 0,
    currentQuestionId: null,
    currentEngine: null,
    currentQuery: null,
    waitSeconds: null,
    message: '',
    error: null,
    errorCode: null,
    errorDetail: null,
    startedAt: null,
    updatedAt: null,
    openUrl: projectId ? agentOpenUrl(projectId, 'overview') : null,
  };
}

function getRunnerState(): InternalRunnerState {
  const g = globalThis as Record<string, unknown>;
  if (!g[globalKey]) {
    g[globalKey] = {
      snapshot: idleSnapshot(),
      child: null,
      driver: 'ego',
      stoppedByUser: false,
      tracking: newCollectTracking(),
    } satisfies InternalRunnerState;
  }
  const state = g[globalKey] as InternalRunnerState;
  // A dev-server reload keeps this object: fill in fields an older build did not have.
  state.tracking ??= newCollectTracking();
  state.snapshot.skippedCount ??= 0;
  return state;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

export function getBrowserCollectStatus(projectId?: string): BrowserCollectJobSnapshot {
  const state = getRunnerState();
  const resolved = projectId ? resolveGeoProject(projectId) : null;
  if (resolved && state.snapshot.projectId && state.snapshot.projectId !== resolved) {
    if (state.snapshot.status === 'running' || state.snapshot.status === 'needs_handoff') {
      return {
        ...idleSnapshot(resolved),
        busyOtherProjectId: state.snapshot.projectId,
      };
    }
    return idleSnapshot(resolved);
  }
  return { ...state.snapshot };
}

export interface StopBrowserCollectScope {
  projectId?: string;
  jobId?: string;
  roundId?: string;
}

function sameQuestionIds(left?: string[] | null, right?: string[] | null): boolean {
  const a = [...(left ?? [])].sort();
  const b = [...(right ?? [])].sort();
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function readPersistedRound(roundId: string): {
  roundId: string;
  projectId: string;
  batchId?: string;
  engine?: 'all' | 'chatgpt' | 'google';
  questionIds?: string[] | null;
  language?: 'en' | 'zh';
  mode?: 'model' | 'agent';
  startedAt?: string;
  spaceId?: number | null;
  items?: Array<{ questionId: string; engine: string; language?: 'en' | 'zh'; captureId?: string }>;
} | null {
  if (!VALID_ID.test(roundId)) return null;
  const file = path.resolve(process.cwd(), 'data', 'browser-captures', 'rounds', `${roundId}.json`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function inferPersistedEngine(
  persisted: ReturnType<typeof readPersistedRound>,
): 'all' | 'chatgpt' | 'google' {
  if (persisted?.engine === 'chatgpt' || persisted?.engine === 'google' || persisted?.engine === 'all') {
    return persisted.engine;
  }
  const engines = new Set((persisted?.items ?? []).map((item) => item.engine).filter((e) => e === 'chatgpt' || e === 'google'));
  if (engines.size === 1) return [...engines][0] as 'chatgpt' | 'google';
  return 'all';
}

function inferPersistedQuestionIds(
  persisted: ReturnType<typeof readPersistedRound>,
): string[] | undefined {
  if (Array.isArray(persisted?.questionIds) && persisted.questionIds.length > 0) {
    return persisted.questionIds;
  }
  const ids = [...new Set((persisted?.items ?? []).map((item) => item.questionId).filter(Boolean))];
  return ids.length > 0 ? ids : undefined;
}

export function stopBrowserCollectJob(scope?: StopBrowserCollectScope): BrowserCollectJobSnapshot {
  const state = getRunnerState();
  const scopedProject = scope?.projectId ? resolveGeoProject(scope.projectId) : null;
  const active = Boolean(
    state.child && (state.snapshot.status === 'running' || state.snapshot.status === 'needs_handoff'),
  );
  if (scope && (scopedProject || scope.jobId || scope.roundId) && active) {
    if (scopedProject && state.snapshot.projectId !== scopedProject) {
      throw BrowserCollectionError.coded('collect_already_running', 409);
    }
    if (scope.jobId && state.snapshot.jobId !== scope.jobId) {
      throw BrowserCollectionError.coded('stale_request', 409);
    }
    if (scope.roundId && state.snapshot.roundId !== scope.roundId) {
      throw BrowserCollectionError.coded('stale_request', 409);
    }
  }
  const now = new Date().toISOString();
  if (active && state.child) {
    state.stoppedByUser = true;
    state.snapshot = {
      ...state.snapshot,
      status: 'stopped',
      waitSeconds: null,
      messageCode: 'collect.stopped',
      messageParams: undefined,
      message: translateServerCode('zh', 'collect.stopped'),
      updatedAt: now,
    };
    try {
      if (state.child.stdin && !state.child.stdin.destroyed) {
        state.child.stdin.write('STOP\n');
      }
      state.child.kill('SIGTERM');
    } catch {
      // Child may have already exited
    }
  }
  return { ...state.snapshot };
}

export interface ResumeBrowserCollectInput {
  projectId: string;
  baseOrigin: string;
  jobId?: string;
  roundId?: string;
  spaceId?: number;
}

export function resumeBrowserCollectJob(input: ResumeBrowserCollectInput): BrowserCollectJobSnapshot {
  const state = getRunnerState();
  const projectId = resolveGeoProject(input.projectId);
  if (input.roundId && !VALID_ID.test(input.roundId)) {
    throw BrowserCollectionError.coded('invalid_request', 400);
  }
  if (input.jobId && !VALID_ID.test(input.jobId)) {
    throw BrowserCollectionError.coded('invalid_request', 400);
  }

  // Case 1: live paused child (Chrome driver) waiting on stdin RESUME.
  if (state.child && state.snapshot.status === 'needs_handoff') {
    if (state.snapshot.projectId !== projectId) {
      throw BrowserCollectionError.coded('collect_already_running', 409);
    }
    if (input.jobId && state.snapshot.jobId !== input.jobId) {
      throw BrowserCollectionError.coded('stale_request', 409);
    }
    if (input.roundId && state.snapshot.roundId !== input.roundId) {
      throw BrowserCollectionError.coded('stale_request', 409);
    }
    if (state.child.stdin && !state.child.stdin.destroyed) {
      state.tracking.handoff = null;
      state.snapshot = {
        ...state.snapshot,
        status: 'running',
        waitSeconds: null,
        error: null,
        errorCode: null,
        errorParams: undefined,
        errorDetail: null,
        messageCode: 'collect.resumed',
        messageParams: undefined,
        message: translateServerCode('zh', 'collect.resumed'),
        updatedAt: new Date().toISOString(),
      };
      state.child.stdin.write('RESUME\n');
      return { ...state.snapshot };
    }
  }

  if (state.child) {
    throw BrowserCollectionError.coded('collect_already_running', 409);
  }

  // Case 2: exited child after Ego handoff or server restart — reattach using snapshot or persisted round receipt.
  const persisted = input.roundId ? readPersistedRound(input.roundId) : null;
  if (persisted && persisted.projectId !== projectId) {
    throw BrowserCollectionError.coded('stale_request', 409);
  }
  if (persisted?.batchId) {
    const activeBatch = withGeoProject(projectId, () => getLatestResearch(projectId));
    if (!activeBatch || activeBatch.id !== persisted.batchId) {
      throw BrowserCollectionError.coded('stale_request', 409);
    }
  }
  const sameSnap = state.snapshot.projectId === projectId &&
    (!input.jobId || state.snapshot.jobId === input.jobId) &&
    (!input.roundId || state.snapshot.roundId === input.roundId);
  if (!sameSnap && !persisted) {
    throw BrowserCollectionError.coded('stale_request', 409);
  }
  const resolvedSpaceId = input.spaceId ?? (sameSnap ? state.snapshot.spaceId : null) ?? persisted?.spaceId ?? undefined;
  const resolvedRoundId = input.roundId ?? (sameSnap ? state.snapshot.roundId : null) ?? persisted?.roundId ?? undefined;
  const resolvedMode = (sameSnap ? state.snapshot.mode : undefined) ?? persisted?.mode ?? 'agent';
  const resolvedSince = (sameSnap ? state.snapshot.batchStartedAt : null) ?? persisted?.startedAt ?? undefined;
  const resolvedEngine = sameSnap ? state.snapshot.engine : inferPersistedEngine(persisted);
  const resolvedQuestionIds = sameSnap && state.snapshot.questionIds
    ? state.snapshot.questionIds
    : inferPersistedQuestionIds(persisted);
  return startBrowserCollectJob({
    projectId,
    baseOrigin: input.baseOrigin,
    engine: resolvedEngine,
    force: Boolean(sameSnap ? state.snapshot.force : false),
    since: resolvedSince,
    questionIds: resolvedQuestionIds,
    spaceId: resolvedSpaceId ?? undefined,
    mode: resolvedMode,
    roundId: resolvedRoundId,
    resume: Boolean(persisted?.items?.length),
  });
}

export interface StartBrowserCollectInput {
  projectId: string;
  baseOrigin: string;
  engine?: 'all' | 'chatgpt' | 'google';
  force?: boolean;
  since?: string;
  questionIds?: string[];
  optimizationRunId?: string;
  spaceId?: number;
  mode?: 'model' | 'agent';
  roundId?: string;
  resume?: boolean;
}

export function startBrowserCollectJob(
  input: StartBrowserCollectInput,
): BrowserCollectJobSnapshot {
  const state = getRunnerState();
  const projectId = resolveGeoProject(input.projectId);
  const mode: 'model' | 'agent' = input.mode === 'agent' ? 'agent' : 'model';
  const requestedEngine = input.engine === 'chatgpt' || input.engine === 'google' ? input.engine : 'all';

  if (
    state.child &&
    state.snapshot.status === 'needs_handoff' &&
    state.snapshot.projectId === projectId &&
    state.child.stdin &&
    !state.child.stdin.destroyed
  ) {
    // Only auto-resume via start when parameters match the paused job (otherwise fail with 409).
    const sameParams =
      (state.snapshot.mode ?? 'model') === mode &&
      state.snapshot.engine === requestedEngine &&
      Boolean(state.snapshot.force) === Boolean(input.force) &&
      sameQuestionIds(state.snapshot.questionIds, input.questionIds);
    if (!sameParams) {
      throw BrowserCollectionError.coded('collect_already_running', 409);
    }
    state.tracking.handoff = null;
    state.snapshot = {
      ...state.snapshot,
      status: 'running',
      waitSeconds: null,
      error: null,
      errorCode: null,
      errorParams: undefined,
      errorDetail: null,
      messageCode: 'collect.resumed',
      messageParams: undefined,
      message: translateServerCode('zh', 'collect.resumed'),
      updatedAt: new Date().toISOString(),
    };
    state.child.stdin.write('RESUME\n');
    return { ...state.snapshot };
  }

  if (
    state.child &&
    (mode === 'agent' || state.snapshot.status === 'running' || state.snapshot.status === 'needs_handoff')
  ) {
    throw BrowserCollectionError.coded('collect_already_running', 409);
  }

  const engine = requestedEngine;

  if (input.optimizationRunId && !VALID_ID.test(input.optimizationRunId)) {
    throw BrowserCollectionError.coded('invalid_request', 400);
  }
  if (input.roundId && !VALID_ID.test(input.roundId)) {
    throw BrowserCollectionError.coded('invalid_request', 400);
  }
  const cleanQuestionIds = (input.questionIds ?? []).filter((id) => VALID_ID.test(id));
  if (input.questionIds && cleanQuestionIds.length !== input.questionIds.length) {
    throw BrowserCollectionError.coded('invalid_request', 400);
  }
  const spaceId =
    typeof input.spaceId === 'number' && Number.isSafeInteger(input.spaceId) && input.spaceId > 0
      ? input.spaceId
      : null;

  const scriptPath = path.resolve(process.cwd(), 'scripts', 'browser-collect.mjs');
  if (!fs.existsSync(scriptPath)) {
    throw BrowserCollectionError.coded('collect_script_missing', 500);
  }

  const egoBin = resolveEgoBrowserBin();
  const driver = resolveDriver(spaceId, egoBin);
  const roundId = input.roundId || `round-${randomUUID().slice(0, 12)}`;

  const args: string[] = [
    scriptPath,
    '--project',
    projectId,
    '--base',
    input.baseOrigin,
    '--engine',
    engine,
    '--driver',
    driver,
    '--mode',
    mode,
    '--round',
    roundId,
    '--interactive-handoff',
    'true',
    '--events',
    'true',
  ];
  let validatedSince: string | undefined;
  if (input.since) {
    const trimmedSince = input.since.trim();
    if (
      !/^[0-9TZ:+.\-\s]{10,40}$/.test(trimmedSince) ||
      !Number.isFinite(Date.parse(trimmedSince))
    ) {
      throw BrowserCollectionError.coded('invalid_request', 400);
    }
    validatedSince = trimmedSince;
  } else if (
    input.force &&
    spaceId &&
    state.snapshot.projectId === projectId &&
    state.snapshot.spaceId === spaceId &&
    state.snapshot.batchStartedAt
  ) {
    validatedSince = state.snapshot.batchStartedAt;
  }

  if (input.force) args.push('--force', 'true');
  if (input.resume) args.push('--resume', 'true');
  if (validatedSince) args.push('--since', validatedSince);
  if (cleanQuestionIds.length) args.push('--questions', cleanQuestionIds.join(','));
  if (input.optimizationRunId) args.push('--optimization-run-id', input.optimizationRunId);
  if (spaceId) args.push('--space', String(spaceId));

  const now = new Date().toISOString();
  const jobId = `bcollect-${randomUUID().slice(0, 12)}`;
  state.driver = driver;
  state.stoppedByUser = false;
  state.tracking = newCollectTracking();
  state.snapshot = {
    jobId,
    roundId,
    mode,
    status: 'running',
    projectId,
    engine,
    force: Boolean(input.force),
    batchStartedAt: validatedSince || now,
    optimizationRunId: input.optimizationRunId ?? null,
    spaceId,
    questionIds: cleanQuestionIds.length ? cleanQuestionIds : null,
    completedCount: 0,
    savedCount: 0,
    awaitingReviewCount: 0,
    skippedCount: 0,
    totalCount: 0,
    currentIndex: 0,
    currentQuestionId: null,
    currentEngine: null,
    currentQuery: null,
    waitSeconds: null,
    messageCode: 'collect.starting',
    messageParams: undefined,
    message: translateServerCode('zh', 'collect.starting'),
    error: null,
    errorCode: null,
    errorParams: undefined,
    errorDetail: null,
    startedAt: now,
    updatedAt: now,
    openUrl: agentOpenUrl(projectId, 'overview'),
  };

  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...(egoBin ? { EGO_BROWSER_BIN: egoBin } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  state.child = child;

  // Lines from a child that outlived its job (stopped, then a new run started) must not touch the new job.
  const ownsSnapshot = () => state.snapshot.jobId === jobId;

  const handleLine = (rawLine: string, fromStderr: boolean) => {
    const line = stripAnsi(rawLine).trim();
    if (!line || !ownsSnapshot()) return;
    state.snapshot.updatedAt = new Date().toISOString();
    const event = parseCollectEvent(line);
    if (event) applyCollectEvent(state.snapshot, state.tracking, event);
    else if (fromStderr) noteCollectStderr(state.tracking, line);
  };

  let outBuf = '';
  child.stdout?.on('data', (chunk) => {
    outBuf += chunk.toString();
    const parts = outBuf.split(/\r?\n/);
    outBuf = parts.pop() ?? '';
    for (const line of parts) handleLine(line, false);
  });

  let errBuf = '';
  child.stderr?.on('data', (chunk) => {
    errBuf += chunk.toString();
    const parts = errBuf.split(/\r?\n/);
    errBuf = parts.pop() ?? '';
    for (const line of parts) handleLine(line, true);
  });

  child.on('error', (err) => {
    if (state.child === child) state.child = null;
    if (!ownsSnapshot()) return;
    const next: BrowserCollectJobSnapshot = {
      ...state.snapshot,
      status: 'failed',
      waitSeconds: null,
      updatedAt: new Date().toISOString(),
    };
    applyErrorCode(next, 'collect_spawn_failed', undefined, err.message || undefined);
    state.snapshot = next;
  });

  child.on('exit', (code) => {
    if (outBuf) handleLine(outBuf, false);
    if (errBuf) handleLine(errBuf, true);
    outBuf = '';
    errBuf = '';
    if (state.child === child) state.child = null;
    if (!ownsSnapshot()) return;
    const finished = finishCollectSnapshot(state.snapshot, state.tracking, {
      code,
      stoppedByUser: state.stoppedByUser,
      at: new Date().toISOString(),
    });
    if (shouldFinalizeRetest(finished) && finished.optimizationRunId) {
      try {
        finalizeOptimizationBrowserRetest(projectId, finished.optimizationRunId);
      } catch {
        // Nothing new to compare, or the collector already finalized it.
      }
    }
    state.snapshot = finished;
  });

  return { ...state.snapshot };
}
