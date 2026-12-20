import './test-fixtures';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, beforeEach, test } from 'node:test';
import { formatCollectEvent } from '../../../scripts/collect-events.mjs';
import { COLLECT_EVENT_PREFIX, parseCollectEvent } from './browser-collect-events';
import {
  getBrowserCollectStatus,
  resumeBrowserCollectJob,
  startBrowserCollectJob,
  stopBrowserCollectJob,
} from './browser-collect-runner';
import { browserObservationSchema } from './browser-collection';
import { localizeBrowserCollectSnapshot } from './i18n-server';

// The runner spawns scripts/browser-collect.mjs; here a fake child stands in for it, so these
// tests drive the runner exactly through the lines a real collector prints.
class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  stdinText = '';
  signals: string[] = [];
  constructor() {
    super();
    this.stdin.on('data', (chunk) => {
      this.stdinText += String(chunk);
    });
  }
  kill(signal = 'SIGTERM') {
    this.signals.push(signal);
    return true;
  }
}

const realSpawn = childProcess.spawn;
const realSpawnSync = childProcess.spawnSync;
const spawned: { args: string[]; child: FakeChild }[] = [];
Object.assign(childProcess, {
  spawn: (_command: string, args: string[]) => {
    const child = new FakeChild();
    spawned.push({ args, child });
    return child;
  },
  spawnSync: () => ({ status: 1 }),
});
syncBuiltinESMExports();

const ENV_KEYS = [
  'OPENGEO_BROWSER_DRIVER',
  'OPENGEO_LLM_BASE_URL',
  'OPENGEO_LLM_MODEL',
  'OPENGEO_LLM_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DEEPSEEK_API_KEY',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.OPENGEO_BROWSER_DRIVER = 'chrome';

function configureSyntheticModel() {
  process.env.OPENGEO_LLM_BASE_URL = 'https://api.openai.com/v1';
  process.env.OPENGEO_LLM_MODEL = 'gpt-5.4-mini';
  process.env.OPENGEO_LLM_API_KEY = 'test-key';
}

function clearAllModelEnv() {
  for (const key of ENV_KEYS) {
    if (key === 'OPENGEO_BROWSER_DRIVER') continue;
    delete process.env[key];
  }
}

const roundsDir = path.resolve(process.cwd(), 'data', 'browser-captures', 'rounds');
const createdRoundFiles: string[] = [];

after(() => {
  Object.assign(childProcess, { spawn: realSpawn, spawnSync: realSpawnSync });
  syncBuiltinESMExports();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const f of createdRoundFiles) {
    fs.rmSync(f, { force: true });
  }
});

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__openGeoBrowserCollectRunnerState;
  spawned.length = 0;
  configureSyntheticModel();
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function say(stream: PassThrough, ...lines: (string | object)[]) {
  stream.write(lines.map((line) => `${typeof line === 'string' ? line : formatCollectEvent(line)}\n`).join(''));
  await tick();
}

function start(input: Partial<Parameters<typeof startBrowserCollectJob>[0]> = {}) {
  const snapshot = startBrowserCollectJob({
    projectId: 'sample-project',
    baseOrigin: 'http://127.0.0.1:4327',
    ...input,
  });
  const run = spawned.at(-1);
  assert.ok(run, 'the runner spawns the collector');
  return { snapshot, ...run };
}

const status = () => getBrowserCollectStatus();
const en = () => localizeBrowserCollectSnapshot(status(), 'en');
const zh = () => localizeBrowserCollectSnapshot(status(), 'zh');

const item = (index: number, total: number, engine: 'chatgpt' | 'google' = 'google') => ({
  type: 'item_start',
  index,
  total,
  questionId: `Q${index}`,
  engine,
  query: `Question ${index}`,
});

test('the collector is started with structured events and the quick check question filter', () => {
  const { args, snapshot } = start({ engine: 'google', questionIds: ['C03'] });
  assert.deepEqual(args.slice(args.indexOf('--events'), args.indexOf('--events') + 2), ['--events', 'true']);
  assert.deepEqual(args.slice(args.indexOf('--questions'), args.indexOf('--questions') + 2), ['--questions', 'C03']);
  assert.equal(args.includes('--optimization-run-id'), false);
  assert.deepEqual(snapshot.questionIds, ['C03']);
  assert.equal(snapshot.status, 'running');
  assert.equal(snapshot.skippedCount, 0);
});

test('startup model preflight fails fast before opening browser tabs in model mode, while agent mode runs with 0 model checks', () => {
  clearAllModelEnv();
  assert.throws(
    () =>
      startBrowserCollectJob({
        projectId: 'sample-project',
        baseOrigin: 'http://127.0.0.1:4327',
        mode: 'model',
      }),
    (err: { code?: string; status?: number }) => err.code === 'model_not_configured' && err.status === 400,
  );
  assert.equal(spawned.length, 0, 'must not spawn browser-collect.mjs when model is unconfigured in model mode');
  assert.equal(status().status, 'idle');

  // Agent mode runs with 0 model checks even when no model API key is configured.
  const agentRun = start({ mode: 'agent', roundId: 'round-zero-key-1', engine: 'chatgpt' });
  assert.equal(spawned.length, 1);
  assert.equal(agentRun.snapshot.mode, 'agent');
  assert.equal(agentRun.snapshot.status, 'running');
  agentRun.child.emit('exit', 0);
});

test('progress events move the snapshot step by step, in the reader language', async () => {
  const { child } = start();
  await say(child.stdout, { type: 'queue', total: 3 });
  assert.equal(en().message, 'Opening browser (3 items)…');
  await say(child.stdout, { type: 'browser_ready' }, item(1, 3));
  assert.equal(status().currentIndex, 1);
  assert.equal(status().currentEngine, 'google');
  assert.equal(status().currentQuery, 'Question 1');
  assert.equal(en().message, 'Asking Google (1/3)');
  assert.match(zh().message, /Google.*1\/3/);
  await say(child.stdout, { type: 'stage', stage: 'waiting' });
  assert.equal(en().message, 'Waiting for AI answer (1/3)');
  await say(child.stdout, { type: 'stage', stage: 'saving' }, { type: 'item_saved' });
  assert.equal(status().completedCount, 1);
  await say(child.stdout, { type: 'cooldown', seconds: 30 });
  assert.equal(status().waitSeconds, 30);
  assert.equal(en().message, 'Pacing cooldown 30s (1/3 done)…');
  // Starting the next question does not count the previous one as saved: only item_saved does.
  await say(child.stdout, item(2, 3, 'chatgpt'));
  assert.equal(status().completedCount, 1);
  assert.equal(en().message, 'Asking ChatGPT (2/3)');
});

test('plain log lines never move progress, in either language', async () => {
  const { child } = start();
  await say(
    child.stdout,
    '[QUEUE_READY] total: 9 language: en driver: chrome',
    '[1/9] Q1 (google, en): What is it?',
    '  "captureId": "browser-1",',
    '[已入库待核实] Q1 (google) — 继续下一题。',
    '回答已采集，正在自动分析并保存…',
  );
  assert.equal(status().totalCount, 0);
  assert.equal(status().currentIndex, 0);
  assert.equal(status().completedCount, 0);
  assert.equal(status().messageCode, 'collect.starting');
});

test('a round with skipped questions reports saved and skipped counts, not "all done"', async () => {
  const { child } = start();
  await say(
    child.stdout,
    { type: 'queue', total: 3 },
    item(1, 3),
    { type: 'item_saved' },
    item(2, 3),
    { type: 'item_skipped', reason: 'answer_timeout', detail: '回答一直没有生成完，已停止等待：页面没有稳定下来。' },
    item(3, 3),
    { type: 'item_saved', reviewPending: true },
    { type: 'done', saved: 2, skipped: 1 },
  );
  child.emit('exit', 0);
  const snap = status();
  assert.equal(snap.status, 'completed');
  assert.equal(snap.completedCount, 2);
  assert.equal(snap.skippedCount, 1);
  assert.equal(snap.totalCount, 3);
  assert.equal(en().message, 'Answers saved: 2 of 3. Skipped: 1. Run again to fill them in.');
  assert.equal(en().error, 'The AI answer took too long to finish loading.');
  assert.equal(en().errorDetail, null, 'Chinese collector detail is not shown to English readers');
  assert.match(zh().message, /2\/3.*1 条/);
  assert.match(zh().errorDetail ?? '', /回答一直没有生成完/);
});

test('a clean round says how many answers were saved, with no error', async () => {
  const { child } = start();
  await say(
    child.stdout,
    { type: 'queue', total: 2 },
    item(1, 2),
    { type: 'item_saved' },
    item(2, 2),
    { type: 'item_saved' },
    { type: 'done', saved: 2, skipped: 0 },
  );
  child.emit('exit', 0);
  assert.equal(status().status, 'completed');
  assert.equal(status().skippedCount, 0);
  assert.equal(en().message, 'Answers saved: 2 of 2.');
  assert.equal(en().error, null);
});

test('the collector’s final tally corrects a count the runner missed', async () => {
  const { child } = start();
  await say(
    child.stdout,
    { type: 'queue', total: 2 },
    item(1, 2),
    item(2, 2),
    { type: 'item_saved' },
    { type: 'done', saved: 2, skipped: 0 },
  );
  child.emit('exit', 0);
  assert.equal(status().completedCount, 2);
});

test('when every question fails the round is failed, with the reason in English', async () => {
  const { child } = start();
  await say(
    child.stdout,
    { type: 'queue', total: 2 },
    item(1, 2),
    { type: 'item_skipped', reason: 'no_answer', detail: '没有取得可用回答：页面状态未知' },
    item(2, 2),
    { type: 'failed', reason: 'no_answer', detail: '没有取得可用回答：页面状态未知' },
  );
  child.emit('exit', 1);
  assert.equal(status().status, 'failed');
  assert.equal(en().error, 'No usable AI answer was found on the page.');
  assert.equal(en().errorDetail, null);
  assert.equal(zh().error, '页面上没有找到可用的 AI 回答。');
});

test('a missing browser is named in English even though the collector logs in Chinese', async () => {
  const { child } = start();
  await say(
    child.stdout,
    { type: 'queue', total: 4 },
    {
      type: 'failed',
      reason: 'browser_not_found',
      detail:
        "未检测到可用的本机 Chrome / Edge / Chromium 浏览器，请先安装 Google Chrome。 (browserType.launchPersistentContext: Chromium distribution 'chrome' is not found)",
    },
  );
  await say(child.stderr, '未检测到可用的本机 Chrome / Edge / Chromium 浏览器，请先安装 Google Chrome。');
  child.emit('exit', 1);
  assert.equal(status().status, 'failed');
  assert.match(en().error ?? '', /Chrome, Edge or Chromium was not found/);
  assert.match(zh().error ?? '', /Chrome、Edge 或 Chromium/);
});

test('a model that is not set up stops the round with a Settings hint', async () => {
  const { child } = start();
  await say(
    child.stdout,
    { type: 'queue', total: 4 },
    item(1, 4),
    { type: 'failed', reason: 'model_not_configured', detail: '尚未配置 AI 分析模型' },
  );
  child.emit('exit', 1);
  assert.match(en().error ?? '', /Add your model API key in Settings/);
});

test('an unexpected crash falls back to the thrown message, not the last stderr line', async () => {
  const { child } = start();
  await say(
    child.stderr,
    'file:///repo/scripts/browser-collect.mjs:120',
    '  const tasks = queue.map((item) => item.nope.trim());',
    '                                         ^',
    '',
    "TypeError: Cannot read properties of undefined (reading 'trim')",
    '    at file:///repo/scripts/browser-collect.mjs:120:42',
    'Node.js v24.11.0',
  );
  child.emit('exit', 1);
  assert.equal(status().status, 'failed');
  assert.equal(en().error, 'Browser collection did not finish (exit code 1).');
  assert.equal(en().errorDetail, "Cannot read properties of undefined (reading 'trim')");
});

test('a sign-in handoff pauses with a specific message, and resume clears it', async () => {
  const { child } = start();
  await say(
    child.stdout,
    { type: 'queue', total: 2 },
    item(1, 2, 'chatgpt'),
    { type: 'handoff', reason: 'sign_in', detail: 'ChatGPT 需要先登录账号，请在打开的浏览器窗口登录后点击继续。' },
  );
  assert.equal(status().status, 'needs_handoff');
  assert.equal(en().error, 'ChatGPT needs you signed in. Sign in in the browser window that opened, then click Resume.');
  assert.equal(en().errorDetail, null);

  const resumed = startBrowserCollectJob({ projectId: 'sample-project', baseOrigin: 'http://127.0.0.1:4327' });
  assert.equal(spawned.length, 1, 'resume talks to the same collector instead of starting another');
  assert.equal(resumed.status, 'running');
  await tick();
  assert.equal(child.stdinText, 'RESUME\n');
  await say(
    child.stdout,
    { type: 'handoff_resumed' },
    { type: 'item_saved' },
    item(2, 2),
    { type: 'item_saved' },
    { type: 'done', saved: 2, skipped: 0 },
  );
  child.emit('exit', 0);
  assert.equal(status().status, 'completed');
  assert.equal(en().error, null);
});

test('a personalization handoff surfaces a dedicated EN/ZH message instead of generic sign-in copy', async () => {
  const { child } = start();
  await say(
    child.stdout,
    { type: 'queue', total: 2 },
    item(1, 2, 'chatgpt'),
    {
      type: 'handoff',
      reason: 'personalization',
      engine: 'chatgpt',
      detail: 'ChatGPT 临时聊天当前处于「个性化」模式。',
    },
  );
  assert.equal(status().status, 'needs_handoff');
  assert.equal(status().errorCode, 'collect.needsHandoff.personalization');
  assert.match(en().error ?? '', /Temporary Chat is still set to Personalized/i);
  assert.match(zh().error ?? '', /临时聊天仍处于「个性化」模式/);
});

test('a robot check that ends the collector leaves the job waiting for the person', async () => {
  const { child } = start();
  await say(
    child.stdout,
    { type: 'queue', total: 3 },
    item(1, 3),
    { type: 'handoff', reason: 'robot_check', spaceId: 7, detail: 'Google 需要人工验证' },
  );
  await say(child.stdout, { type: 'failed', reason: 'handoff', detail: 'Google 需要人工验证' });
  child.emit('exit', 1);
  assert.equal(status().status, 'needs_handoff');
  assert.equal(status().spaceId, 7);
  assert.match(en().error ?? '', /confirm you are not a robot/);
});

test('stopping wins over the exit code and later lines', async () => {
  const { child } = start();
  await say(child.stdout, { type: 'queue', total: 3 }, item(1, 3));
  stopBrowserCollectJob();
  await tick();
  assert.equal(child.stdinText, 'STOP\n');
  assert.deepEqual(child.signals, ['SIGTERM']);
  await say(child.stdout, item(2, 3), { type: 'handoff', reason: 'sign_in' });
  assert.equal(status().status, 'stopped');
  assert.equal(status().messageCode, 'collect.stopped');
  child.emit('exit', 130);
  assert.equal(status().status, 'stopped');
});

test('an old collector that outlives its job cannot overwrite the next job', async () => {
  const first = start();
  stopBrowserCollectJob();
  const second = start();
  await say(first.child.stdout, item(5, 9));
  first.child.emit('exit', 130);
  assert.equal(status().jobId, second.snapshot.jobId);
  assert.equal(status().status, 'running');
  assert.equal(status().currentIndex, 0);
});

test('nothing left to collect finishes cleanly', async () => {
  const { child } = start();
  await say(child.stdout, { type: 'nothing_to_do' });
  child.emit('exit', 0);
  assert.equal(status().status, 'completed');
  assert.equal(en().message, 'All questions in this batch are already collected.');
});

test('the script’s event lines and the runner’s parser agree', () => {
  const event = { type: 'item_skipped', reason: 'answer_timeout', detail: 'line one\nline two' };
  const line = formatCollectEvent(event);
  assert.ok(line.startsWith(COLLECT_EVENT_PREFIX));
  assert.deepEqual(parseCollectEvent(line), { type: 'item_skipped', reason: 'answer_timeout', detail: 'line one' });
  // Ego Lite may prefix forwarded lines; unknown reasons fall back instead of being dropped.
  assert.deepEqual(parseCollectEvent(`[log] ${formatCollectEvent({ type: 'failed', reason: 'new_reason' })}`), {
    type: 'failed',
    reason: 'unknown',
    detail: '',
  });
  assert.equal(parseCollectEvent(`${COLLECT_EVENT_PREFIX}{not json`), null);
  assert.equal(parseCollectEvent(formatCollectEvent({ type: 'item_start', index: 1 })), null);
  assert.equal(parseCollectEvent('[1/3] Q1 (google, en): question'), null);
});

test('parallel handoff event uses its explicit engine instead of the most recently started sibling', async () => {
  const { child } = start();
  await say(
    child.stdout,
    { type: 'queue', total: 4 },
    item(1, 4, 'chatgpt'),
    item(2, 4, 'google'),
    { type: 'handoff', reason: 'sign_in', engine: 'chatgpt', spaceId: 9, detail: 'ChatGPT 需要先登录账号' },
  );
  assert.equal(status().status, 'needs_handoff');
  assert.equal(status().currentEngine, 'chatgpt');
  assert.match(en().error ?? '', /^ChatGPT /);
  assert.match(zh().error ?? '', /^ChatGPT /);
});

test('agent mode passes --mode agent --round, separates savedCount vs awaitingReviewCount, and preserves mode=agent on both live and exited handoff resumes without model config', async () => {
  clearAllModelEnv();
  const { args, child, snapshot } = start({ mode: 'agent', roundId: 'round-agent-1', engine: 'google' });
  assert.deepEqual(args.slice(args.indexOf('--mode'), args.indexOf('--mode') + 2), ['--mode', 'agent']);
  assert.deepEqual(args.slice(args.indexOf('--round'), args.indexOf('--round') + 2), ['--round', 'round-agent-1']);
  assert.equal(snapshot.mode, 'agent');
  assert.equal(snapshot.roundId, 'round-agent-1');
  assert.equal(snapshot.openUrl, '/?project=sample-project&view=overview');

  await say(
    child.stdout,
    { type: 'queue', total: 2 },
    item(1, 2, 'google'),
    { type: 'item_saved', reviewPending: true },
    item(2, 2, 'google'),
    { type: 'handoff', reason: 'robot_check', engine: 'google', detail: 'CAPTCHA' },
  );
  assert.equal(status().awaitingReviewCount, 1);
  assert.equal(status().savedCount, 0);
  assert.equal(status().status, 'needs_handoff');

  // Mismatched scope on resume or stop is rejected with 409.
  assert.throws(
    () =>
      resumeBrowserCollectJob({
        projectId: 'sample-project',
        baseOrigin: 'http://127.0.0.1:4327',
        roundId: 'wrong-round',
      }),
    (err: { status?: number }) => err.status === 409,
  );
  assert.throws(
    () => stopBrowserCollectJob({ projectId: 'sample-project', jobId: 'wrong-job' }),
    (err: { status?: number }) => err.status === 409,
  );

  // Scoped dashboard resume ({ action: 'resume', projectId, roundId }) sends RESUME to live paused child and keeps mode === 'agent' with 0 model checks.
  const resumed = resumeBrowserCollectJob({
    projectId: 'sample-project',
    baseOrigin: 'http://127.0.0.1:4327',
    roundId: 'round-agent-1',
  });
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.mode, 'agent');
  assert.equal(child.stdinText, 'RESUME\n');

  // Stopping in agent mode prevents a second agent child from spawning until the first child actually exits.
  stopBrowserCollectJob({ projectId: 'sample-project', roundId: 'round-agent-1' });
  assert.throws(
    () => start({ mode: 'agent' }),
    (err: { status?: number }) => err.status === 409,
  );
  child.emit('exit', 130);

  // Exited Ego handoff resume (and cold restart from persisted round receipt) keeps mode === 'agent' with 0 model checks.
  const roundId = 'round-agent-ego-resume';
  const roundFile = path.join(roundsDir, `${roundId}.json`);
  fs.mkdirSync(roundsDir, { recursive: true });
  createdRoundFiles.push(roundFile);
  fs.writeFileSync(
    roundFile,
    JSON.stringify({
      roundId,
      projectId: 'sample-project',
      engine: 'chatgpt',
      mode: 'agent',
      spaceId: 17,
      startedAt: '2026-10-25T00:00:00.000Z',
      items: [{ questionId: 'C01', engine: 'chatgpt', language: 'en', captureId: 'browser-c01-agent' }],
    }),
    'utf8',
  );

  const egoRun = start({ mode: 'agent', roundId, engine: 'chatgpt' });
  await say(
    egoRun.child.stdout,
    { type: 'queue', total: 1 },
    item(1, 1, 'chatgpt'),
    { type: 'handoff', reason: 'sign_in', engine: 'chatgpt', spaceId: 17, detail: 'Sign in needed' },
  );
  egoRun.child.emit('exit', 1);
  assert.equal(status().status, 'needs_handoff');
  assert.equal(status().mode, 'agent');

  // Simulate cold server restart (runner state wiped) and dashboard Resume click passing only { projectId, roundId }.
  delete (globalThis as Record<string, unknown>).__openGeoBrowserCollectRunnerState;
  const reattached = resumeBrowserCollectJob({
    projectId: 'sample-project',
    baseOrigin: 'http://127.0.0.1:4327',
    roundId,
  });
  assert.equal(reattached.status, 'running');
  assert.equal(reattached.mode, 'agent');
  assert.equal(reattached.spaceId, 17);
  const respawned = spawned.at(-1)!;
  assert.deepEqual(
    respawned.args.slice(respawned.args.indexOf('--mode'), respawned.args.indexOf('--mode') + 2),
    ['--mode', 'agent'],
  );
  assert.deepEqual(
    respawned.args.slice(respawned.args.indexOf('--resume'), respawned.args.indexOf('--resume') + 2),
    ['--resume', 'true'],
  );
  respawned.child.emit('exit', 0);
});

test('browserObservationSchema keeps accepting historical saved captures containing optimizationRunId under strict validation', () => {
  const parsed = browserObservationSchema.safeParse({
    projectId: 'sample-project',
    batchId: 'sample-project-2026-10-24-live-search',
    questionId: 'C01',
    captureId: 'legacy-capture-1',
    optimizationRunId: 'legacy-opt-run-1',
    query: 'What is SampleProject?',
    language: 'en',
    engine: 'chatgpt',
    entryType: 'web_answer',
    recordedAt: '2026-12-01T00:00:00.000Z',
    pageUrl: 'https://chatgpt.com/c/abc',
    answerText: 'SampleProject is a tool.',
    sources: [],
    citations: [],
    citationSource: 'none',
    answerComplete: true,
    citationsComplete: true,
    conditions: {
      mode: 'temporary_chat_unpersonalized',
      region: 'unknown',
      loginState: 'signed_in',
    },
  });
  assert.equal(parsed.success, true);
});
