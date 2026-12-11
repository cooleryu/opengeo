import { collectFailureReason, endsRound } from './collect-events.mjs';

export const DEFAULT_ENGINE_COOLDOWNS = {
  chatgpt: [38000, 52000],
  google: [28000, 42000],
};

export function createMutex() {
  let tail = Promise.resolve();
  return async function runExclusive(fn) {
    const prev = tail;
    let release;
    tail = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

export function createPauseGate() {
  let paused = false;
  let release = null;
  let waitPromise = Promise.resolve();
  return {
    isPaused: () => paused,
    pause() {
      if (paused) return;
      paused = true;
      waitPromise = new Promise((resolve) => {
        release = resolve;
      });
    },
    resume() {
      if (!paused) return;
      paused = false;
      const fn = release;
      release = null;
      waitPromise = Promise.resolve();
      fn?.();
    },
    waitIfPaused() {
      return paused ? waitPromise : Promise.resolve();
    },
  };
}

export function isReviewPendingError(error) {
  const message = error?.message ?? String(error ?? '');
  return (
    error?.code === 'REVIEW_PENDING' ||
    /回答已入库.*(?:审核仍待核实|模型分析失败)/.test(message)
  );
}

export function isHumanHandoffError(error) {
  const message = error?.message ?? String(error ?? '');
  return (
    error?.code === 'NEEDS_HUMAN_HANDOFF' ||
    /人工验证|风控|限流|人工校验|需要先登录/.test(message)
  );
}

/**
 * Bounded async worker pool for local analysis & storage (submitBrowserCapture),
 * so the browser never sits idle waiting for LLM scoring before starting cooldown/next item.
 */
export function createSubmitPool({ concurrency = 3, submitFn, onSuccess, onError }) {
  const limit = Math.max(1, Number(concurrency) || 1);
  const queued = [];
  let active = 0;
  let drainWaiters = [];

  const notifyIfDrained = () => {
    if (active === 0 && queued.length === 0 && drainWaiters.length) {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  };

  const pump = () => {
    while (active < limit && queued.length > 0) {
      const task = queued.shift();
      active += 1;
      (async () => {
        try {
          const result = await submitFn(task);
          await onSuccess?.(task, result);
        } catch (error) {
          await onError?.(task, error);
        } finally {
          active -= 1;
          pump();
          notifyIfDrained();
        }
      })();
    }
  };

  return {
    enqueue(task) {
      queued.push(task);
      pump();
    },
    cancelQueued() {
      queued.length = 0;
      notifyIfDrained();
    },
    pendingCount() {
      return active + queued.length;
    },
    drain() {
      if (active === 0 && queued.length === 0) return Promise.resolve();
      return new Promise((resolve) => {
        drainWaiters.push(resolve);
      });
    },
  };
}

/**
 * Split a flat collection queue into per-engine lanes when parallel cross-platform
 * capture is enabled and multiple distinct engines are present.
 */
export function splitIntoEngineLanes(queue, { parallel = true } = {}) {
  if (!queue.length) return [];
  if (!parallel || queue.length <= 1) {
    return [{ key: 'sequential', items: [...queue] }];
  }
  const byEngine = new Map();
  for (const item of queue) {
    const key = item.engine || 'default';
    if (!byEngine.has(key)) byEngine.set(key, []);
    byEngine.get(key).push(item);
  }
  if (byEngine.size <= 1) {
    return [{ key: 'sequential', items: [...queue] }];
  }
  return [...byEngine.entries()].map(([key, items]) => ({ key, items }));
}

/**
 * Coordinates cross-platform parallel browser lanes (1 tab per platform) and
 * background async submission/analysis, while strictly preserving each platform's
 * own human-paced cooldown and serializing tab-focus input via inputMutex.
 */
export async function runCollectionBatch({
  queue,
  isBatch,
  parallel = true,
  humanPace = true,
  minDelayMs = 5000,
  maxDelayMs = 9000,
  engineCooldowns = DEFAULT_ENGINE_COOLDOWNS,
  submitConcurrency = 3,
  cooldownChunkMs = 1000,
  cooldownLogIntervalMs = 4800,
  isStopped = () => false,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  randomInt = (min, max) => min + Math.floor(Math.random() * Math.max(1, max - min + 1)),
  emit = () => {},
  log = console.log,
  collectItem,
  submitItem,
  onHandoff,
}) {
  const lanes = splitIntoEngineLanes(queue, { parallel });
  const multiLane = lanes.length > 1;
  const inputMutex = createMutex();
  const handoffMutex = createMutex();
  const pauseGate = createPauseGate();
  const abortController = new AbortController();

  const lastByEngine = {};
  let startedCount = 0;
  let activeCollectingCount = 0;
  let savedCount = 0;
  let reviewPendingCount = 0;
  let failedCount = 0;
  let lastFailure = null;
  let roundError = null;
  let handoffAborted = null;

  const isHalted = () => Boolean(isStopped() || roundError || handoffAborted);

  const handleFatalRoundError = (error) => {
    if (!roundError) roundError = error;
    submitPool.cancelQueued();
    abortController.abort();
    pauseGate.resume();
  };

  const submitPool = createSubmitPool({
    concurrency: submitConcurrency,
    submitFn: ({ item, payload }) => submitItem(item, payload),
    onSuccess: (_task, result) => {
      if (result?.reviewPending === true) {
        reviewPendingCount += 1;
        emit({ type: 'item_saved', reviewPending: true });
        return;
      }
      savedCount += 1;
      emit({ type: 'item_saved', reviewPending: false });
    },
    onError: ({ item }, error) => {
      const message = error?.message ?? String(error ?? '');
      if (isBatch && isReviewPendingError(error)) {
        reviewPendingCount += 1;
        log(`[已入库待核实] ${item.questionId} (${item.engine})：${message} — 继续下一题。`);
        emit({ type: 'item_saved', reviewPending: true });
        return;
      }
      const reason = collectFailureReason(error);
      if (endsRound(reason) || !isBatch) {
        handleFatalRoundError(error);
        return;
      }
      failedCount += 1;
      lastFailure = { reason, detail: message };
      log(`[单题跳过] ${item.questionId} (${item.engine}) 入库失败：${message}`);
      emit({ type: 'item_skipped', reason, detail: message });
    },
  });

  const runLane = async (lane) => {
    let skipNextCooldown = false;
    let laneAttempted = 0;

    for (let idx = 0; idx < lane.items.length; idx += 1) {
      if (isHalted()) break;
      await pauseGate.waitIfPaused();
      if (isHalted()) break;

      const item = lane.items[idx];
      const shouldCooldown =
        humanPace &&
        !skipNextCooldown &&
        (lastByEngine[item.engine] !== undefined || (!multiLane && laneAttempted > 0));

      if (shouldCooldown) {
        const cooldownStartedAt = now();
        const stepWait = randomInt(minDelayMs, maxDelayMs);
        const lastAt = lastByEngine[item.engine] ?? 0;
        const [coolMin, coolMax] = engineCooldowns[item.engine] ?? [28000, 40000];
        const targetCooldown = lastAt ? randomInt(coolMin, coolMax) : 0;
        const engineRemaining = lastAt ? Math.max(0, targetCooldown - (now() - lastAt)) : 0;
        let remainingMs = Math.max(stepWait, engineRemaining);
        let lastLogAt = -Infinity;

        while (remainingMs > 0 && !isHalted()) {
          if (pauseGate.isPaused()) {
            await pauseGate.waitIfPaused();
            if (isHalted()) break;
            // Recompute remaining cooldown and minimum step pause after a handoff pause.
            const stepRemaining = Math.max(0, stepWait - (now() - cooldownStartedAt));
            const engineRemainingAfterPause = lastAt ? Math.max(0, targetCooldown - (now() - lastAt)) : 0;
            remainingMs = Math.max(stepRemaining, engineRemainingAfterPause);
            if (remainingMs <= 0) break;
          }
          const current = now();
          if (current - lastLogAt >= cooldownLogIntervalMs) {
            const secs = Math.ceil(remainingMs / 1000);
            log(`[防封停等待] 间隔 ${secs}s 后采集 ${item.engine} (${item.questionId})…`);
            if (activeCollectingCount === 0 && !pauseGate.isPaused()) {
              emit({ type: 'cooldown', seconds: secs });
            }
            lastLogAt = current;
          }
          const chunk = Math.min(cooldownChunkMs, remainingMs);
          await sleep(chunk);
          remainingMs -= chunk;
        }
      }
      skipNextCooldown = false;

      if (isHalted()) break;
      await pauseGate.waitIfPaused();
      if (isHalted()) break;

      if (item.__itemIndex === undefined) {
        startedCount += 1;
        item.__itemIndex = startedCount;
      }
      const displayIndex = item.__itemIndex;
      laneAttempted += 1;

      log(`[${displayIndex}/${queue.length}] ${item.questionId} (${item.engine}, ${item.language}): ${item.query}`);
      emit({
        type: 'item_start',
        index: displayIndex,
        total: queue.length,
        questionId: item.questionId,
        engine: item.engine,
        query: item.query,
      });

      // Fallback timestamp if collectItem replays a saved file without acquiring input lock.
      let askedTimestampRecorded = false;
      const markAsked = () => {
        lastByEngine[item.engine] = now();
        askedTimestampRecorded = true;
      };

      activeCollectingCount += 1;
      try {
        const makeAbortError = () => {
          const aborted = new Error('Collection aborted');
          aborted.code = 'COLLECT_ABORTED';
          return aborted;
        };
        const collected = await collectItem(item, {
          signal: abortController.signal,
          withInputLock: async (fn) => {
            while (true) {
              if (isHalted()) throw makeAbortError();
              await pauseGate.waitIfPaused();
              if (isHalted()) throw makeAbortError();
              // Never await pauseGate while holding inputMutex (prevents lock-order inversion with handoffMutex).
              const outcome = await inputMutex(async () => {
                if (isHalted()) throw makeAbortError();
                if (pauseGate.isPaused()) return { retry: true, value: undefined };
                markAsked();
                return { retry: false, value: await fn() };
              });
              if (!outcome.retry) return outcome.value;
            }
          },
          onQuestionAsked: markAsked,
          onStage: (stage) => {
            if (!isHalted() && !pauseGate.isPaused()) {
              emit({ type: 'stage', stage });
            }
          },
        });
        if (!askedTimestampRecorded) markAsked();
        if (isStopped() || roundError) break;

        if (collected?.deferred && collected.payload) {
          submitPool.enqueue({ item, payload: collected.payload });
        } else {
          savedCount += 1;
          emit({ type: 'item_saved' });
        }
        if (handoffAborted) break;
      } catch (stepError) {
        if (!askedTimestampRecorded) markAsked();
        if (stepError?.code === 'COLLECT_ABORTED' || (abortController.signal.aborted && isHalted())) {
          break;
        }
        const message = stepError?.message ?? String(stepError ?? '');

        if (isBatch && isReviewPendingError(stepError)) {
          reviewPendingCount += 1;
          log(`[已入库待核实] ${item.questionId} (${item.engine})：${message} — 继续下一题。`);
          emit({ type: 'item_saved', reviewPending: true });
          continue;
        }

        if (isHumanHandoffError(stepError)) {
          // Perform ALL handoff state transitions inside handoffMutex before releasing
          // so a concurrent sibling handoff never sees stale/out-of-order state.
          const action = await handoffMutex(async () => {
            if (isHalted()) return 'stop';
            pauseGate.pause();
            // Drain any sibling currently inside inputMutex so tabs never fight over focus or space ownership.
            await inputMutex(() => {});
            let resolvedAction = 'stop';
            try {
              resolvedAction =
                (await onHandoff?.(item, stepError, {
                  abortSiblings: () => abortController.abort(),
                })) ?? 'stop';
            } catch (handoffErr) {
              handleFatalRoundError(handoffErr);
              return 'stop';
            }
            if (resolvedAction === 'retry' && !isHalted()) {
              emit({ type: 'handoff_resumed' });
              pauseGate.resume();
              return 'retry';
            }
            if (!handoffAborted && !roundError && !isStopped()) {
              handoffAborted = {
                item,
                error: stepError,
                reason: stepError?.handoffReason ?? 'unknown',
                engine: item.engine,
                detail: message,
              };
            }
            abortController.abort();
            pauseGate.resume();
            return 'stop';
          });
          if (action === 'retry' && !isHalted()) {
            skipNextCooldown = true;
            idx -= 1;
            continue;
          }
          break;
        }

        const reason = collectFailureReason(stepError);
        if (endsRound(reason) || !isBatch) {
          handleFatalRoundError(stepError);
          break;
        }

        failedCount += 1;
        lastFailure = { reason, detail: message };
        log(`[单题跳过] ${item.questionId} (${item.engine}) 采集失败：${message}`);
        emit({ type: 'item_skipped', reason, detail: message });
      } finally {
        activeCollectingCount -= 1;
      }
    }
  };

  await Promise.all(lanes.map((lane) => runLane(lane)));

  if (isStopped() || roundError) {
    submitPool.cancelQueued();
  } else if (submitPool.pendingCount() > 0 && !handoffAborted) {
    emit({ type: 'stage', stage: 'saving' });
  }
  await submitPool.drain();

  for (const item of queue) {
    delete item.__itemIndex;
  }

  return {
    savedCount,
    reviewPendingCount,
    failedCount,
    lastFailure,
    roundError,
    handoffAborted,
    stopped: Boolean(isStopped()),
  };
}
