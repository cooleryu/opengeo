import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCollectionBatch, splitIntoEngineLanes } from './collect-scheduler.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeItem(id, engine) {
  return {
    questionId: id,
    engine,
    language: 'en',
    query: `Question ${id}`,
    captureId: `cap-${id}-${engine}`,
  };
}

test('splitIntoEngineLanes splits multi-engine queues by engine and preserves order', () => {
  const queue = [
    makeItem('Q1', 'chatgpt'),
    makeItem('Q1', 'google'),
    makeItem('Q2', 'chatgpt'),
    makeItem('Q2', 'google'),
  ];
  const lanes = splitIntoEngineLanes(queue, { parallel: true });
  assert.equal(lanes.length, 2);
  assert.equal(lanes[0].key, 'chatgpt');
  assert.deepEqual(lanes[0].items.map((x) => x.questionId), ['Q1', 'Q2']);
  assert.equal(lanes[1].key, 'google');
  assert.deepEqual(lanes[1].items.map((x) => x.questionId), ['Q1', 'Q2']);

  const seq = splitIntoEngineLanes(queue, { parallel: false });
  assert.equal(seq.length, 1);
  assert.equal(seq[0].items.length, 4);

  const singleEngine = splitIntoEngineLanes([makeItem('Q1', 'google'), makeItem('Q2', 'google')], { parallel: true });
  assert.equal(singleEngine.length, 1);
});

test('runs ChatGPT and Google lanes in parallel, serializes inputMutex, preserves per-engine cooldowns, and submits asynchronously', async () => {
  const queue = [
    makeItem('Q1', 'chatgpt'),
    makeItem('Q1', 'google'),
    makeItem('Q2', 'chatgpt'),
    makeItem('Q2', 'google'),
  ];

  let activeInputs = 0;
  let maxConcurrentInputs = 0;
  let activeCaptures = 0;
  let maxConcurrentCaptures = 0;
  let activeSubmits = 0;
  let maxConcurrentSubmits = 0;
  const askedAt = { chatgpt: [], google: [] };
  const events = [];

  const summary = await runCollectionBatch({
    queue,
    isBatch: true,
    parallel: true,
    humanPace: true,
    minDelayMs: 25,
    maxDelayMs: 25,
    engineCooldowns: { chatgpt: [70, 70], google: [50, 50] },
    submitConcurrency: 2,
    cooldownChunkMs: 10,
    cooldownLogIntervalMs: 1000,
    log: () => {},
    emit: (e) => events.push(e),
    collectItem: async (item, { withInputLock, onStage }) => {
      await withInputLock(async () => {
        activeInputs += 1;
        maxConcurrentInputs = Math.max(maxConcurrentInputs, activeInputs);
        askedAt[item.engine].push(Date.now());
        await sleep(15);
        activeInputs -= 1;
      });
      onStage('waiting');
      activeCaptures += 1;
      maxConcurrentCaptures = Math.max(maxConcurrentCaptures, activeCaptures);
      await sleep(30);
      activeCaptures -= 1;
      return { deferred: true, payload: { captureId: item.captureId, engine: item.engine } };
    },
    submitItem: async () => {
      activeSubmits += 1;
      maxConcurrentSubmits = Math.max(maxConcurrentSubmits, activeSubmits);
      await sleep(45);
      activeSubmits -= 1;
      return { ok: true };
    },
  });

  assert.equal(summary.savedCount, 4);
  assert.equal(summary.failedCount, 0);
  assert.equal(summary.roundError, null);
  assert.equal(maxConcurrentInputs, 1, 'inputMutex must prevent concurrent typing/focus collisions');
  assert.equal(maxConcurrentCaptures, 2, 'ChatGPT and Google must generate/wait concurrently');
  assert.ok(maxConcurrentSubmits >= 2, 'background submissions must run concurrently');
  assert.ok(
    askedAt.chatgpt[1] - askedAt.chatgpt[0] >= 65,
    `ChatGPT per-engine cooldown must hold (got ${askedAt.chatgpt[1] - askedAt.chatgpt[0]}ms)`,
  );
  assert.ok(
    askedAt.google[1] - askedAt.google[0] >= 45,
    `Google per-engine cooldown must hold (got ${askedAt.google[1] - askedAt.google[0]}ms)`,
  );
  const savedEvents = events.filter((e) => e.type === 'item_saved');
  assert.equal(savedEvents.length, 4);
});

test('background REVIEW_PENDING counts as saved reviewPending without aborting the round', async () => {
  const queue = [makeItem('Q1', 'chatgpt'), makeItem('Q1', 'google')];
  const events = [];
  const summary = await runCollectionBatch({
    queue,
    isBatch: true,
    parallel: true,
    humanPace: false,
    log: () => {},
    emit: (e) => events.push(e),
    collectItem: async (item) => ({ deferred: true, payload: { captureId: item.captureId } }),
    submitItem: async (item) => {
      if (item.engine === 'google') {
        const err = new Error('回答已入库，但模型分析失败；判断保留待核实，可重试分析。');
        err.code = 'REVIEW_PENDING';
        throw err;
      }
      return { ok: true };
    },
  });

  assert.equal(summary.savedCount, 1);
  assert.equal(summary.reviewPendingCount, 1);
  assert.equal(summary.failedCount, 0);
  assert.ok(events.some((e) => e.type === 'item_saved' && e.reviewPending === true));
});

test('round-ending error from background submission halts remaining captures and cancels queued submissions', async () => {
  const queue = [
    makeItem('Q1', 'chatgpt'),
    makeItem('Q2', 'chatgpt'),
    makeItem('Q3', 'chatgpt'),
  ];
  let submittedCount = 0;

  const summary = await runCollectionBatch({
    queue,
    isBatch: true,
    parallel: false,
    humanPace: false,
    submitConcurrency: 1,
    log: () => {},
    collectItem: async (item) => {
      await sleep(10);
      return { deferred: true, payload: { captureId: item.captureId } };
    },
    submitItem: async () => {
      submittedCount += 1;
      await sleep(5);
      const err = new Error('No AI model configured');
      err.code = 'MODEL_NOT_CONFIGURED';
      throw err;
    },
  });

  assert.ok(summary.roundError);
  assert.equal(summary.roundError.code, 'MODEL_NOT_CONFIGURED');
  assert.equal(submittedCount, 1, 'subsequent queued submissions must be cancelled after a fatal round error');
});

test('interactive handoff pauses the sibling engine lane, retries the item, and resumes both lanes', async () => {
  const queue = [
    makeItem('Q1', 'chatgpt'),
    makeItem('Q1', 'google'),
    makeItem('Q2', 'google'),
  ];
  let chatgptAttempts = 0;
  let handoffActive = false;
  let siblingStartedDuringHandoff = false;
  const events = [];

  const summary = await runCollectionBatch({
    queue,
    isBatch: true,
    parallel: true,
    humanPace: false,
    log: () => {},
    emit: (e) => events.push(e),
    collectItem: async (item, { withInputLock }) => {
      if (item.engine === 'google' && item.questionId === 'Q2' && handoffActive) {
        siblingStartedDuringHandoff = true;
      }
      if (item.engine === 'chatgpt') {
        chatgptAttempts += 1;
        if (chatgptAttempts === 1) {
          const err = new Error('ChatGPT 需要先登录账号');
          err.code = 'NEEDS_HUMAN_HANDOFF';
          err.handoffReason = 'sign_in';
          throw err;
        }
      }
      await withInputLock(async () => {
        await sleep(5);
      });
      await sleep(10);
      return { deferred: true, payload: { captureId: item.captureId } };
    },
    submitItem: async () => ({ ok: true }),
    onHandoff: async () => {
      handoffActive = true;
      await sleep(40);
      handoffActive = false;
      return 'retry';
    },
  });

  assert.equal(siblingStartedDuringHandoff, false, 'sibling lane must pause while handoff is active');
  assert.equal(chatgptAttempts, 2);
  assert.equal(summary.savedCount, 3);
  assert.equal(summary.handoffAborted, null);
  assert.ok(events.some((e) => e.type === 'handoff_resumed'));
});

test('non-interactive handoff aborts sibling mid-flight wait but drains already-captured background submissions', async () => {
  const queue = [
    makeItem('Q1', 'google'),
    makeItem('Q2', 'google'),
    makeItem('Q1', 'chatgpt'),
  ];
  let drainedSubmitCompleted = false;
  let chatgptSawAbort = false;

  const summary = await runCollectionBatch({
    queue,
    isBatch: true,
    parallel: true,
    humanPace: false,
    log: () => {},
    collectItem: async (item, { signal }) => {
      if (item.engine === 'google' && item.questionId === 'Q1') {
        return { deferred: true, payload: { captureId: item.captureId } };
      }
      if (item.engine === 'google' && item.questionId === 'Q2') {
        await sleep(10);
        const err = new Error('Google 需要人工验证');
        err.code = 'NEEDS_HUMAN_HANDOFF';
        err.handoffReason = 'robot_check';
        throw err;
      }
      // ChatGPT Q1 simulates a long wait interrupted by Google's handoff abort
      for (let i = 0; i < 30; i += 1) {
        if (signal.aborted) {
          chatgptSawAbort = true;
          const err = new Error('aborted');
          err.code = 'COLLECT_ABORTED';
          throw err;
        }
        await sleep(5);
      }
      return { deferred: true, payload: { captureId: item.captureId } };
    },
    submitItem: async () => {
      await sleep(35);
      drainedSubmitCompleted = true;
      return { ok: true };
    },
    onHandoff: async () => 'stop',
  });

  assert.ok(summary.handoffAborted);
  assert.equal(summary.handoffAborted.engine, 'google');
  assert.equal(summary.handoffAborted.reason, 'robot_check');
  assert.equal(chatgptSawAbort, true, 'sibling mid-flight wait must abort promptly on non-interactive handoff');
  assert.equal(drainedSubmitCompleted, true, 'already-captured background submissions must finish saving before exit');
  assert.equal(summary.savedCount, 1);
});

test('concurrent interactive handoffs serialize strictly and preserve handoff -> handoff_resumed ordering', async () => {
  const queue = [makeItem('Q1', 'chatgpt'), makeItem('Q1', 'google')];
  const attempts = { chatgpt: 0, google: 0 };
  let activeHandoffs = 0;
  let maxActiveHandoffs = 0;
  const timeline = [];

  const summary = await runCollectionBatch({
    queue,
    isBatch: true,
    parallel: true,
    humanPace: false,
    log: () => {},
    emit: (e) => {
      if (e.type === 'handoff_resumed' || (e.type === 'stage' && e.stage === 'saving')) {
        timeline.push(e.type === 'stage' ? 'stage:saving' : e.type);
      }
    },
    collectItem: async (item) => {
      attempts[item.engine] += 1;
      if (attempts[item.engine] === 1) {
        await sleep(5);
        const err = new Error(`${item.engine} 需要先登录`);
        err.code = 'NEEDS_HUMAN_HANDOFF';
        err.handoffReason = 'sign_in';
        throw err;
      }
      return { deferred: true, payload: { captureId: item.captureId } };
    },
    submitItem: async () => {
      await sleep(15);
      return { ok: true };
    },
    onHandoff: async (item) => {
      activeHandoffs += 1;
      maxActiveHandoffs = Math.max(maxActiveHandoffs, activeHandoffs);
      timeline.push(`handoff:${item.engine}`);
      await sleep(20);
      activeHandoffs -= 1;
      return 'retry';
    },
  });

  assert.equal(maxActiveHandoffs, 1, 'concurrent handoffs must never overlap');
  assert.equal(summary.savedCount, 2);
  assert.equal(summary.handoffAborted, null);
  assert.equal(timeline[0].startsWith('handoff:'), true);
  assert.equal(timeline[1], 'handoff_resumed');
  assert.equal(timeline[2].startsWith('handoff:'), true);
  assert.equal(timeline[3], 'handoff_resumed');
  assert.ok(timeline.includes('stage:saving'), 'draining trailing background submissions should emit saving stage');
});

test('concurrent non-interactive handoffs invoke onHandoff only once and wait for in-flight inputMutex holder', async () => {
  const queue = [makeItem('Q1', 'chatgpt'), makeItem('Q1', 'google')];
  let handoffCalls = 0;
  let inputFinishedBeforeHandoff = false;
  let handoffEnteredDuringInput = false;
  let inInput = false;

  const summary = await runCollectionBatch({
    queue,
    isBatch: true,
    parallel: true,
    humanPace: false,
    log: () => {},
    collectItem: async (item, { withInputLock }) => {
      if (item.engine === 'chatgpt') {
        await withInputLock(async () => {
          inInput = true;
          await sleep(30);
          inInput = false;
          inputFinishedBeforeHandoff = true;
        });
        const err = new Error('ChatGPT 需要先登录');
        err.code = 'NEEDS_HUMAN_HANDOFF';
        err.handoffReason = 'sign_in';
        throw err;
      }
      // Google throws handoff while ChatGPT is mid-withInputLock
      await sleep(5);
      const err = new Error('Google 需要人工验证');
      err.code = 'NEEDS_HUMAN_HANDOFF';
      err.handoffReason = 'robot_check';
      throw err;
    },
    submitItem: async () => ({ ok: true }),
    onHandoff: async (_item, _err, { abortSiblings }) => {
      if (inInput) handoffEnteredDuringInput = true;
      handoffCalls += 1;
      abortSiblings();
      await sleep(10);
      return 'stop';
    },
  });

  assert.equal(handoffEnteredDuringInput, false, 'onHandoff must drain in-flight inputMutex before focusing/handing off');
  assert.equal(inputFinishedBeforeHandoff, true);
  assert.equal(handoffCalls, 1, 'non-interactive handoff must not invoke onHandoff twice across parallel lanes');
  assert.ok(summary.handoffAborted);
});
