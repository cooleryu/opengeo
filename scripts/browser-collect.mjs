#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { bringPageToFront, collectBrowserQuestion, submitBrowserCapture } from './browser-collector.mjs';
import { browserLaunchFailureCode, collectFailureReason, formatCollectEvent } from './collect-events.mjs';
import { createMutex, DEFAULT_ENGINE_COOLDOWNS, runCollectionBatch } from './collect-scheduler.mjs';
import { findBrowserBinary } from '../plugin/skills/ai-search-visibility-check/scripts/quick-check.mjs';

// The browser remains the collection surface. This command never reads cookies
// or subscription credentials and never substitutes an API answer for a web answer.
function resolveEgoBrowserBin() {
  const candidates = [
    process.env.EGO_BROWSER_BIN?.trim(),
    path.join(os.homedir(), '.local', 'bin', 'ego-browser'),
    '/opt/homebrew/bin/ego-browser',
    '/usr/local/bin/ego-browser',
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fsSync.existsSync(candidate)) {
        fsSync.accessSync(candidate, fsSync.constants.X_OK);
        return candidate;
      }
    } catch {
      // Try remaining candidate paths
    }
  }

  try {
    const probe = spawnSync('ego-browser', ['--version'], {
      timeout: 3000,
      stdio: 'ignore',
    });
    if (probe.status === 0) return 'ego-browser';
  } catch {
    // Fall through to chrome driver
  }
  return null;
}

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, i, all) => {
  if (value.startsWith('--')) pairs.push([value.slice(2), all[i + 1]]);
  return pairs;
}, []));
const base = args.base || process.env.OPENGEO_BASE_URL || 'http://127.0.0.1:4327';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const collectMode = (args.mode || 'model').trim().toLowerCase();
if (!['model', 'agent'].includes(collectMode)) {
  throw new Error('--mode 只支持 model 或 agent。');
}
const roundId = (args.round || '').trim();
if (roundId && !/^[A-Za-z0-9_-]{1,120}$/.test(roundId)) {
  throw new Error('--round 轮次编号无效。');
}
const egoBin = resolveEgoBrowserBin();
const driver = (args.driver || process.env.OPENGEO_BROWSER_DRIVER || (args.space || egoBin ? 'ego' : 'chrome')).toLowerCase();
if (!['chrome', 'ego'].includes(driver)) {
  throw new Error('--driver 只支持 chrome 或 ego。');
}
const cdpUrl = (args['cdp-url'] || process.env.OPENGEO_CDP_URL || '').trim();
const interactiveHandoff = args['interactive-handoff'] === 'true';
const questionFilter = args.questions
  ? new Set(String(args.questions).split(',').map((item) => item.trim()).filter(Boolean))
  : null;

// The in-app runner passes --events true and reads progress only from these lines (collect-events.mjs).
const emitEvents = args.events === 'true';
function emit(event) {
  if (emitEvents) console.log(formatCollectEvent(event));
}
// Writes to a pipe are asynchronous on macOS: let queued lines reach the runner before exiting.
async function exitAfterFlush(code) {
  await new Promise((resolve) => process.stdout.write('', resolve));
  process.exit(code);
}
async function failRound(reason, message) {
  emit({ type: 'failed', reason, detail: message });
  console.error(message);
  await exitAfterFlush(1);
}

async function isRemoteModelConfigured() {
  const settingsRes = await fetch(`${base}/api/geo/settings`).catch(() => null);
  if (!settingsRes?.ok) return null;
  const payload = await settingsRes.json().catch(() => null);
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.modelConfigured === 'boolean') return payload.modelConfigured;
  if (typeof payload.model?.configured === 'boolean') return payload.model.configured;
  return null;
}

if (args.saved) {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(args.saved)) throw new Error('采集编号无效。');
  const payload = JSON.parse(await fs.readFile(path.join(root, 'data', 'browser-captures', `${args.saved}.json`), 'utf8'));
  if (payload.captureId !== args.saved) throw new Error('采集编号与保存文件不一致。');
  const savedMode =
    payload.raw?.collectionMode === 'model' || payload.raw?.collectionMode === 'agent'
      ? payload.raw.collectionMode
      : payload.raw?.collector === 'agent-dom-capture'
        ? 'agent'
        : payload.raw?.collector === 'ai-page-reader'
          ? 'model'
          : null;
  if (args.mode && savedMode && args.mode !== savedMode) {
    throw new Error(`保存的采集模式为 ${savedMode}，与传入的 --mode ${args.mode} 不一致。`);
  }
  const replayMode = args.mode ?? savedMode ?? 'model';
  if (replayMode !== 'agent' && (await isRemoteModelConfigured()) === false) {
    const err = new Error('尚未配置 AI 分析模型：请先在 OpenGEO 设置中配置模型 API Key，或使用 --mode agent 回放。');
    err.code = 'MODEL_NOT_CONFIGURED';
    throw err;
  }
  if (args['retry-analysis'] === 'true') payload.retryAnalysis = true;
  await submitBrowserCapture({ base, root, mode: replayMode }, payload);
  process.exit(0);
}

if (!args.project) {
  console.error('用法:');
  console.error('  整批连采（推荐）: npm run collect -- --project PROJECT [--engine chatgpt|google|all] [--language en|zh] [--force true] [--driver chrome|ego] [--cdp-url URL]');
  console.error('  单题采集:         node scripts/browser-collect.mjs --project PROJECT --question QUESTION --engine chatgpt|google [--language en|zh] [--driver chrome|ego]');
  process.exit(1);
}

if (args.space && !/^\d+$/.test(args.space)) throw new Error('浏览器工作区编号无效。');

const response = await fetch(`${base}/api/geo?project=${encodeURIComponent(args.project)}`).catch(() => null);
if (!response?.ok) await failRound('app_unreachable', '无法读取本地项目，请先启动 OpenGEO（npm run dev）。');
const state = await response.json();
if (collectMode !== 'agent') {
  const configured =
    typeof state?.settings?.modelConfigured === 'boolean'
      ? state.settings.modelConfigured
      : await isRemoteModelConfigured();
  if (configured === false) {
    await failRound(
      'model_not_configured',
      '尚未配置 AI 分析模型：请先在 OpenGEO 设置中配置模型 API Key，或改用 --mode agent 免模型采集。',
    );
  }
}
const batch = state.latestResearch;
if (!batch?.questions?.length) {
  await failRound('no_questions', '当前项目还没有已确认的研究问题批次，请先在概览页面确认问题。');
}

function resolveBatchLanguage() {
  if (args.language) return args.language;
  const projectLang = state.project?.targetLanguage;
  const confirmed = batch.questions.filter((q) => q.decision === 'search_now' && (!questionFilter || questionFilter.has(q.id)));
  const pool = confirmed.length ? confirmed : batch.questions;
  const hasEnWording = pool.some((q) => Boolean(q.en?.trim()));
  const hasZhWording = pool.some((q) => Boolean(q.zh?.trim()));
  const hasEnObs = pool.some((q) => q.observations?.some((o) => o.language === 'en'));
  const hasZhObs = pool.some((q) => q.observations?.some((o) => o.language === 'zh'));
  if (hasZhWording && !hasEnWording) return 'zh';
  if (hasEnWording && !hasZhWording) return 'en';
  if (projectLang === 'en') return hasEnWording || hasEnObs || !hasZhWording ? 'en' : 'zh';
  if (projectLang === 'zh') return hasZhWording || hasZhObs || !hasEnWording ? 'zh' : 'en';
  if (hasEnObs && !hasZhObs) return 'en';
  if (hasZhObs && !hasEnObs) return 'zh';
  if (hasEnWording) return 'en';
  if (hasZhWording) return 'zh';
  return 'en';
}

const defaultLanguage = resolveBatchLanguage();
if (!['zh', 'en'].includes(defaultLanguage)) {
  throw new Error('语言参数只支持 en 或 zh。');
}
let language = defaultLanguage;

const force = args.force === 'true';
const sinceMs = args.since ? Date.parse(args.since) : NaN;
if (args.since && !Number.isFinite(sinceMs)) {
  throw new Error('--since 时间格式无效。');
}
const humanPace = args.pace !== 'false';
const parallelEngines = args.parallel !== 'false';
const submitConcurrency = Number(args['submit-concurrency'] ?? 3);
if (!Number.isSafeInteger(submitConcurrency) || submitConcurrency < 1 || submitConcurrency > 6) {
  throw new Error('--submit-concurrency 必须是 1 到 6 之间的整数。');
}
const minDelayMs = Number(args['min-delay-ms'] ?? 5000);
const maxDelayMs = Number(args['max-delay-ms'] ?? 9000);
if (!Number.isFinite(minDelayMs) || !Number.isFinite(maxDelayMs) || minDelayMs < 0 || maxDelayMs < minDelayMs) {
  throw new Error('--min-delay-ms / --max-delay-ms 参数无效。');
}
const roundsDir = path.join(root, 'data', 'browser-captures', 'rounds');
const roundFile = roundId ? path.join(roundsDir, `${roundId}.json`) : null;
let priorReceipt = null;
if (roundFile) {
  try {
    const parsed = JSON.parse(await fs.readFile(roundFile, 'utf8'));
    if (parsed && parsed.projectId === args.project) {
      if (parsed.batchId && parsed.batchId !== batch.id) {
        await failRound('stale_request', '研究问题批次已变更，原采集轮次无法继续，请重新发起采集。');
      }
      priorReceipt = parsed;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      // Ignore unreadable/missing receipt on fresh rounds.
    }
  }
}
const priorCaptureByKey = new Map(
  Array.isArray(priorReceipt?.items)
    ? priorReceipt.items.map((entry) => [`${entry.questionId}:${entry.engine}:${entry.language ?? defaultLanguage}`, entry.captureId])
    : [],
);
const priorCaptureFallbackByKey = new Map(
  Array.isArray(priorReceipt?.items)
    ? priorReceipt.items.map((entry) => [`${entry.questionId}:${entry.engine}`, entry.captureId])
    : [],
);
async function saveRoundReceipt(extra = {}) {
  if (!roundFile) return;
  const savedItems = priorReceipt?.items?.length && queue.length === 0
    ? priorReceipt.items
    : queue.map((item) => ({ questionId: item.questionId, engine: item.engine, language: item.language, captureId: item.captureId }));
  const payload = {
    roundId,
    projectId: args.project,
    batchId: batch.id,
    engine: priorReceipt?.engine ?? args.engine ?? 'all',
    questionIds: priorReceipt?.questionIds ?? (questionFilter ? [...questionFilter] : null),
    language,
    mode: collectMode,
    startedAt: priorReceipt?.startedAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    spaceId: extra.spaceId ?? priorReceipt?.spaceId ?? null,
    items: savedItems,
    ...extra,
  };
  await fs.mkdir(roundsDir, { recursive: true, mode: 0o700 });
  const tmp = `${roundFile}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
  await fs.rename(tmp, roundFile);
  priorReceipt = payload;
}

const queue = [];

if (args.question) {
  if (!['chatgpt', 'google'].includes(args.engine)) {
    console.error('单题采集必须指定 --engine chatgpt|google');
    process.exit(1);
  }
  const question = batch.questions.find(q => q.id === args.question && q.decision === 'search_now');
  const itemLang = args.language ?? (question?.[defaultLanguage]?.trim() ? defaultLanguage : question?.zh?.trim() ? 'zh' : question?.en?.trim() ? 'en' : defaultLanguage);
  if (!question || !question[itemLang]?.trim()) throw new Error('未找到当前已确认的对应语言问题。');
  language = itemLang;
  const captureId = args.capture ?? priorCaptureByKey.get(`${question.id}:${args.engine}:${itemLang}`) ?? priorCaptureFallbackByKey.get(`${question.id}:${args.engine}`) ?? `browser-${randomUUID()}`;
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(captureId)) throw new Error('采集编号无效。');
  if (args.resume === 'true' && args.space && !args.capture) {
    throw new Error('继续采集需要原 --space 和 --capture 编号。');
  }
  queue.push({
    base,
    root,
    projectId: args.project,
    batchId: batch.id,
    questionId: question.id,
    query: question[itemLang],
    language: itemLang,
    engine: args.engine,
    mode: collectMode,
    resume: args.resume === 'true',
    humanPause: humanPace,
    captureId,
  });
} else {
  const engineArg = args.engine ?? priorReceipt?.engine ?? 'all';
  if (!['chatgpt', 'google', 'all'].includes(engineArg)) {
    throw new Error('--engine 只支持 chatgpt、google 或 all。');
  }
  const engines = engineArg === 'all' ? ['chatgpt', 'google'] : [engineArg];
  const effectiveSinceMs = Number.isFinite(sinceMs)
    ? sinceMs
    : priorReceipt?.startedAt
      ? Date.parse(priorReceipt.startedAt)
      : NaN;

  if (Array.isArray(priorReceipt?.items) && priorReceipt.items.length > 0 && args.resume === 'true') {
    const questionById = new Map(batch.questions.filter((q) => q.decision === 'search_now').map((q) => [q.id, q]));
    for (const savedItem of priorReceipt.items) {
      const q = questionById.get(savedItem.questionId);
      const itemLang = savedItem.language ?? priorReceipt.language ?? defaultLanguage;
      if (!q || !q[itemLang]?.trim()) continue;
      if (!['chatgpt', 'google'].includes(savedItem.engine)) continue;
      const alreadyDone = Number.isFinite(effectiveSinceMs)
        ? q.observations?.some(
            (o) =>
              o.engine === savedItem.engine &&
              o.language === itemLang &&
              Date.parse(o.collectedAt || o.recordedAt || '') >= effectiveSinceMs,
          )
        : false;
      if (alreadyDone) continue;
      queue.push({
        base,
        root,
        projectId: args.project,
        batchId: batch.id,
        questionId: q.id,
        query: q[itemLang],
        language: itemLang,
        engine: savedItem.engine,
        mode: collectMode,
        resume: false,
        humanPause: humanPace,
        captureId: savedItem.captureId || `browser-${randomUUID()}`,
      });
    }
    const langs = new Set(queue.map((item) => item.language));
    if (langs.size === 1) language = [...langs][0];
    if (!queue.length) {
      emit({ type: 'nothing_to_do' });
      console.log(`原轮次 ${roundId} 的全部问题均已完成采集，无需重复运行。`);
      await exitAfterFlush(0);
    }
    await saveRoundReceipt();
    console.log(`继续连采项目 ${state.project?.name || args.project}（轮次: ${roundId}，语言: ${language}，模式: ${collectMode}，剩余 ${queue.length} 项）…`);
  } else {
    const activeQuestionPlans = [];
    for (const q of batch.questions) {
      if (q.decision !== 'search_now') continue;
      if (questionFilter && !questionFilter.has(q.id)) continue;
      if (args.language) {
        if (q[args.language]?.trim()) activeQuestionPlans.push({ q, itemLang: args.language });
      } else {
        const hasEn = Boolean(q.en?.trim());
        const hasZh = Boolean(q.zh?.trim());
        if (hasEn && hasZh) activeQuestionPlans.push({ q, itemLang: defaultLanguage });
        else if (hasZh) activeQuestionPlans.push({ q, itemLang: 'zh' });
        else if (hasEn) activeQuestionPlans.push({ q, itemLang: 'en' });
      }
    }
    if (!activeQuestionPlans.length) {
      await failRound('no_questions', '所选问题不在当前已确认的问题里，或没有对应语言的问法。');
    }
    const langs = new Set(activeQuestionPlans.map((entry) => entry.itemLang));
    if (langs.size === 1) language = [...langs][0];
    // Alternate platforms question by question: each platform's own cooldown then runs
    // while the other platform is being searched, so a round takes about half as long
    // without either site seeing faster traffic.
    for (const { q, itemLang } of activeQuestionPlans) {
      for (const engine of engines) {
        const alreadyDone = Number.isFinite(effectiveSinceMs)
          ? q.observations?.some(
              (o) =>
                o.engine === engine &&
                o.language === itemLang &&
                Date.parse(o.collectedAt || o.recordedAt || '') >= effectiveSinceMs,
            )
          : !force &&
            q.observations?.some((o) => o.engine === engine && o.language === itemLang);
        if (alreadyDone) continue;
        queue.push({
          base,
          root,
          projectId: args.project,
          batchId: batch.id,
          questionId: q.id,
          query: q[itemLang],
          language: itemLang,
          engine,
          mode: collectMode,
          resume: false,
          humanPause: humanPace,
          captureId: priorCaptureByKey.get(`${q.id}:${engine}:${itemLang}`) ?? priorCaptureFallbackByKey.get(`${q.id}:${engine}`) ?? `browser-${randomUUID()}`,
        });
      }
    }
    if (!queue.length) {
      emit({ type: 'nothing_to_do' });
      console.log(`当前批次全部问题已完成 ${engines.join(' / ')} (${language}) 采集，无需重复运行（如需重采请加 --force true）。`);
      await exitAfterFlush(0);
    }
    await saveRoundReceipt();
    console.log(`准备连采项目 ${state.project?.name || args.project}（语言: ${language}，模式: ${collectMode}，共 ${queue.length} 项，降频=${humanPace ? '开启' : '关闭'}）…`);
  }
}

console.log(`[QUEUE_READY] total: ${queue.length} language: ${language} driver: ${driver}`);
emit({ type: 'queue', total: queue.length });

function createLineReader(stream) {
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const buffered = [];
  const waiters = [];
  let closed = false;

  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else buffered.push(line);
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length) {
      const waiter = waiters.shift();
      waiter(null);
    }
  });

  return {
    nextLine() {
      if (buffered.length) return Promise.resolve(buffered.shift());
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close() {
      rl.close();
      stream.pause?.();
    },
  };
}

function attachCdp(context, page) {
  if (typeof page.cdp === 'function') return page;
  let sessionPromise = null;
  page.cdp = async (method, params) => {
    sessionPromise ??= context.newCDPSession(page);
    const session = await sessionPromise;
    return session.send(method, params);
  };
  return page;
}

async function openChromeWorkspace() {
  const { chromium } = await import('playwright');
  if (cdpUrl) {
    const browser = await chromium.connectOverCDP(cdpUrl);
    const context = browser.contexts()[0] ?? await browser.newContext({ viewport: null });
    const getPageTargetId = async (page) => {
      if (!page || page.isClosed()) return null;
      let session = null;
      try {
        session = await context.newCDPSession(page);
        const info = await session.send('Target.getTargetInfo');
        return info?.targetInfo?.targetId ?? null;
      } catch {
        return null;
      } finally {
        await session?.detach().catch(() => {});
      }
    };
    const createBackgroundWindowPage = async () => {
      let browserCdp = null;
      let createdTargetId = null;
      try {
        browserCdp = await browser.newBrowserCDPSession();
        const appeared = [];
        const onPage = (p) => { appeared.push(p); };
        context.on('page', onPage);
        try {
          const created = await browserCdp.send('Target.createTarget', {
            url: 'about:blank',
            newWindow: true,
            background: true,
            focus: false,
            width: 1180,
            height: 820,
          });
          createdTargetId = created?.targetId ?? null;
          if (createdTargetId) {
            const deadline = Date.now() + 8000;
            const checked = new Set();
            while (Date.now() < deadline) {
              const candidates = [...appeared, ...context.pages()].filter(
                (p) => !p.isClosed() && !checked.has(p),
              );
              for (const candidate of candidates) {
                checked.add(candidate);
                if ((await getPageTargetId(candidate)) === createdTargetId) {
                  createdTargetId = null; // ownership transferred to Playwright Page
                  return candidate;
                }
              }
              await new Promise((resolve) => setTimeout(resolve, 60));
            }
          }
        } finally {
          context.off('page', onPage);
        }
      } catch {
        // Fall back to a normal new tab if the connected browser rejects newWindow/background flags.
      } finally {
        if (createdTargetId && browserCdp) {
          await browserCdp.send('Target.closeTarget', { targetId: createdTargetId }).catch(() => {});
        }
        await browserCdp?.detach().catch(() => {});
      }
      return context.newPage();
    };
    return {
      context,
      externalCdp: true,
      createPage: createBackgroundWindowPage,
      browserLabel: 'Chrome (CDP)',
      close: async () => {
        await browser.close().catch(() => {});
      },
    };
  }
  const profileDir = path.join(root, 'data', 'browser-profile');
  await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
  const detectedBinary = findBrowserBinary();
  const candidates = [
    ...(process.env.OPENGEO_CHROME_BIN?.trim()
      ? [{ executablePath: process.env.OPENGEO_CHROME_BIN.trim(), label: 'Custom browser (OPENGEO_CHROME_BIN)' }]
      : []),
    { channel: 'chrome', label: 'Google Chrome' },
    { channel: 'msedge', label: 'Microsoft Edge' },
    ...(detectedBinary ? [{ executablePath: detectedBinary.path, label: detectedBinary.label }] : []),
    { channel: undefined, label: 'Chromium' },
  ];
  const launchErrors = [];
  for (const candidate of candidates) {
    try {
      const context = await chromium.launchPersistentContext(profileDir, {
        ...(candidate.channel ? { channel: candidate.channel } : {}),
        ...(candidate.executablePath ? { executablePath: candidate.executablePath } : {}),
        headless: false,
        viewport: null,
      });
      return {
        context,
        browserLabel: candidate.label,
        close: () => context.close().catch(() => {}),
      };
    } catch (err) {
      launchErrors.push(err);
    }
  }
  const lastErr = launchErrors.at(-1);
  const detail = lastErr instanceof Error ? ` (${lastErr.message.split('\n')[0]})` : '';
  const code = browserLaunchFailureCode(launchErrors);
  const error = new Error(code === 'BROWSER_NOT_FOUND'
    ? `未检测到可用的本机 Chrome / Edge / Chromium 浏览器，请先安装 Google Chrome。${detail}`
    : `本机浏览器没能启动；如果上一轮的 OpenGEO 浏览器窗口还开着，请先关掉。${detail}`);
  error.code = code;
  throw error;
}

async function runChromeDriver() {
  let workspace;
  try {
    workspace = await openChromeWorkspace();
  } catch (error) {
    await failRound(collectFailureReason(error), error instanceof Error ? error.message : String(error));
  }
  const lineReader = createLineReader(process.stdin);
  const isBatch = !args.question;
  const externalCdp = Boolean(workspace.externalCdp);
  const pagesByEngine = new Map();
  const ownedPages = new Set();
  const pageCreateMutex = createMutex();
  let keepOwnedPagesOpen = false;
  let stopping = false;

  const ensurePageForEngine = (engine) =>
    pageCreateMutex(async () => {
      if (stopping) {
        const aborted = new Error('Collection aborted');
        aborted.code = 'COLLECT_ABORTED';
        throw aborted;
      }
      const key = parallelEngines ? engine : 'single';
      const existing = pagesByEngine.get(key);
      if (existing && !existing.isClosed()) return existing;
      const inUse = new Set([...pagesByEngine.values()].filter((p) => !p.isClosed()));
      // When attached to a user's existing Chrome via --cdp-url, ALWAYS open a dedicated
      // background Chrome window so we never hijack or switch tabs in the user's active window.
      const openPage = externalCdp
        ? await workspace.createPage()
        : (workspace.context.pages().find((p) => !p.isClosed() && !inUse.has(p)) ??
            (await workspace.context.newPage()));
      if (stopping) {
        if (externalCdp && !openPage.isClosed()) await openPage.close().catch(() => {});
        const aborted = new Error('Collection aborted');
        aborted.code = 'COLLECT_ABORTED';
        throw aborted;
      }
      if (externalCdp) ownedPages.add(openPage);
      const attached = attachCdp(workspace.context, openPage);
      pagesByEngine.set(key, attached);
      return attached;
    });

  const closeOwnedTabs = async () => {
    for (const p of ownedPages) {
      if (!p.isClosed()) await p.close().catch(() => {});
    }
    ownedPages.clear();
  };

  const handleSignal = async () => {
    if (stopping) return;
    stopping = true;
    lineReader.close();
    if (externalCdp) await closeOwnedTabs();
    await workspace.close();
    process.exit(130);
  };
  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);

  try {
    await ensurePageForEngine(queue[0]?.engine ?? 'chatgpt');
    console.log(`[BROWSER_READY] browser: ${workspace.browserLabel} total: ${queue.length} language: ${language} humanPace: ${humanPace} parallel: ${parallelEngines}`);
    emit({ type: 'browser_ready' });
    const summary = await runCollectionBatch({
      queue,
      isBatch,
      parallel: parallelEngines,
      humanPace,
      minDelayMs,
      maxDelayMs,
      engineCooldowns: DEFAULT_ENGINE_COOLDOWNS,
      submitConcurrency,
      isStopped: () => stopping,
      emit,
      collectItem: async (item, { withInputLock, onQuestionAsked, onStage, signal }) => {
        const page = await ensurePageForEngine(item.engine);
        return collectBrowserQuestion({ page: () => page }, item, {
          deferSubmit: true,
          withInputLock,
          onQuestionAsked,
          onStage,
          signal,
          skipBringToFront: externalCdp,
        });
      },
      submitItem: (item, payload) => submitBrowserCapture(item, payload),
      onHandoff: async (item, stepError) => {
        const message = stepError?.message ?? String(stepError);
        const page = pagesByEngine.get(parallelEngines ? item.engine : 'single');
        await bringPageToFront(page);
        console.error(message);
        console.error('[NEEDS_BROWSER_HANDOFF]');
        emit({
          type: 'handoff',
          reason: stepError?.handoffReason ?? 'unknown',
          engine: item.engine,
          detail: message,
        });
        if (interactiveHandoff || process.stdin.isTTY) {
          if (process.stdin.isTTY && !interactiveHandoff) {
            console.error('请在打开的 Chrome 窗口完成验证或登录后，按回车继续（输入 stop 并回车可终止）…');
          }
          const line = await lineReader.nextLine();
          if (line !== null && /^stop$/i.test(line.trim())) {
            stopping = true;
            return 'stop';
          }
          if (line !== null) {
            item.captureId = `browser-${randomUUID()}`;
            item.resume = false;
            item.reuseMatchingPage = true;
            console.log(`[HANDOFF_RESUMED] 已恢复采集 ${item.questionId}`);
            return 'retry';
          }
        }
        return 'stop';
      },
    });

    if (summary.stopped) {
      process.exitCode = 130;
      return;
    }
    if (summary.handoffAborted) {
      keepOwnedPagesOpen = true;
      emit({ type: 'failed', reason: 'handoff', detail: summary.handoffAborted.detail });
      process.exitCode = 1;
      return;
    }
    if (summary.roundError) {
      const message =
        summary.roundError instanceof Error ? summary.roundError.message : String(summary.roundError);
      emit({ type: 'failed', reason: collectFailureReason(summary.roundError), detail: message });
      console.error(message);
      process.exitCode = 1;
      return;
    }
    if (isBatch && summary.failedCount >= queue.length) {
      const reason = summary.lastFailure?.reason ?? 'unknown';
      const detail = summary.lastFailure?.detail ?? '所有问题均未采集成功。';
      emit({ type: 'failed', reason, detail });
      console.error(detail);
      process.exitCode = 1;
      return;
    }

    console.log(
      `本轮批量采集完成（跳过失败: ${summary.failedCount}，待人工核实: ${summary.reviewPendingCount}）！请刷新 OpenGEO 概览查看最新表现。`,
    );
    emit({
      type: 'done',
      saved: summary.savedCount + summary.reviewPendingCount,
      savedReviewed: summary.savedCount,
      awaitingReview: summary.reviewPendingCount,
      skipped: summary.failedCount,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emit({ type: 'failed', reason: collectFailureReason(error), detail: message });
    console.error(message);
    process.exitCode = 1;
  } finally {
    process.off('SIGTERM', handleSignal);
    process.off('SIGINT', handleSignal);
    lineReader.close();
    if (externalCdp && !keepOwnedPagesOpen) await closeOwnedTabs();
    await workspace.close();
  }
}

const EGO_SUMMARY_MARKER = '__OPENGEO_EGO_SUMMARY__';

function readEgoSummary(text) {
  const at = text.lastIndexOf(EGO_SUMMARY_MARKER);
  if (at < 0) return null;
  try {
    return JSON.parse(text.slice(at + EGO_SUMMARY_MARKER.length).split(/\r?\n/)[0]);
  } catch {
    return null;
  }
}

async function runEgoDriver() {
  const defaultSpaceName = `OpenGEO 批量采集 ${args.project}`;
  const requestedSpaceId = args.space ? Number(args.space) : null;
  const collectorUrl = new URL('./browser-collector.mjs', import.meta.url).href;
  const eventsUrl = new URL('./collect-events.mjs', import.meta.url).href;
  const schedulerUrl = new URL('./collect-scheduler.mjs', import.meta.url).href;
  const isBatch = !args.question;
  const lineReader = createLineReader(process.stdin);
  let currentChild = null;
  let stopping = false;

  const stopEgoDriver = () => {
    if (stopping) return;
    stopping = true;
    try {
      currentChild?.kill('SIGTERM');
    } catch {
      // Child may have already exited
    }
  };

  process.on('SIGTERM', stopEgoDriver);
  process.on('SIGINT', stopEgoDriver);
  (async () => {
    while (!stopping) {
      const line = await lineReader.nextLine();
      if (line === null) break;
      if (/^stop$/i.test(line.trim())) {
        stopEgoDriver();
        break;
      }
    }
  })().catch(() => {});

  const runEgoScript = (scriptCode, { forwardOutput = true } = {}) =>
    new Promise((resolve) => {
      if (stopping) {
        resolve({ code: 130, outText: '', errText: '', combinedText: '', sawHandoff: false });
        return;
      }
      const child = spawn(egoBin || 'ego-browser', ['nodejs', '-e', scriptCode], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      currentChild = child;
      let outText = '';
      let errText = '';
      let errLineBuf = '';
      let sawHandoff = false;
      let settled = false;

      const routeStderrLine = (rawLine) => {
        const line = rawLine.replace(/\r$/, '');
        if (!line.trim()) return;
        if (line.includes('[NEEDS_BROWSER_HANDOFF]')) sawHandoff = true;
        if (!forwardOutput || line.includes(EGO_SUMMARY_MARKER)) return;
        const trimmed = line.trim();
        const isErrorLine =
          /^\[error\]/i.test(trimmed) ||
          trimmed.includes('[NEEDS_BROWSER_HANDOFF]') ||
          trimmed.startsWith("ego's nodejs process exited") ||
          trimmed.startsWith('Error:') ||
          trimmed.startsWith('TypeError:');
        if (isErrorLine) {
          process.stderr.write(`${trimmed.replace(/^\[error\]\s*/i, '')}\n`);
        } else {
          process.stdout.write(`${line}\n`);
        }
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (forwardOutput && outLineBuf) {
          if (!outLineBuf.includes(EGO_SUMMARY_MARKER)) process.stdout.write(`${outLineBuf}\n`);
          outLineBuf = '';
        }
        if (errLineBuf) {
          routeStderrLine(errLineBuf);
          errLineBuf = '';
        }
        if (currentChild === child) currentChild = null;
        resolve({
          ...result,
          combinedText: `${result.outText}\n${result.errText}`,
        });
      };

      let outLineBuf = '';
      child.stdout?.on('data', (chunk) => {
        const text = chunk.toString();
        outText += text;
        if (!forwardOutput) return;
        outLineBuf += text;
        const lines = outLineBuf.split('\n');
        outLineBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.includes(EGO_SUMMARY_MARKER)) process.stdout.write(`${line}\n`);
        }
      });
      child.stderr?.on('data', (chunk) => {
        const text = chunk.toString();
        errText += text;
        errLineBuf += text;
        const lines = errLineBuf.split('\n');
        errLineBuf = lines.pop() ?? '';
        for (const line of lines) routeStderrLine(line);
      });
      child.on('error', (err) => {
        finish({
          code: 1,
          outText,
          errText: errText || (err instanceof Error ? err.message : String(err)),
          sawHandoff,
          spawnError: err,
        });
      });
      child.on('exit', (code) => {
        finish({ code: code ?? 1, outText, errText, sawHandoff });
      });
    });

  const acquireSpaceFn = `
async function acquireCollectionSpace(targetId, fallbackName) {
  const spaces = await listTaskSpaces();
  const found = targetId
    ? spaces.find((s) => s.id === targetId)
    : (fallbackName ? spaces.find((s) => s.name === fallbackName) : null);
  if (!found) {
    if (!fallbackName) throw new Error('未找到指定的 Ego Lite 工作区。');
    const created = await taskSpace(fallbackName);
    return { task: created, ownedByCollector: true };
  }
  const resolvedId = found.id;
  const t = found.ownership === 'agentDelegatedToUser'
    ? await takeOverTaskSpace(resolvedId)
    : found.ownership === 'user'
      ? await claimTaskSpace(resolvedId)
      : await taskSpace(resolvedId);
  const ownedByCollector = Boolean(found.name?.startsWith('OpenGEO 批量采集 '));
  return { task: t, ownedByCollector };
}

async function ensurePagesForEngines(task, engineKeys, preferredEngine, matchPagesToEnginesFn, hostPatterns) {
  const needed = Math.max(1, engineKeys.length);
  let pages = [...(await task.pages())];
  if (!pages.length) {
    const up = typeof task.userPage === 'function' ? task.userPage() : null;
    if (up) {
      pages.push(await task.adopt(up));
    } else {
      const tabs = await task.tabs();
      const targetEngines = engineKeys.map((k) => (k === 'single' ? preferredEngine : k)).filter(Boolean);
      const matchesTargetHost = (tab) =>
        targetEngines.some((eng) => hostPatterns[eng]?.test(String(tab.url || '')));
      const ordered = [...tabs].sort(
        (a, b) =>
          Number(matchesTargetHost(b)) - Number(matchesTargetHost(a)) ||
          Number(Boolean(b.active)) - Number(Boolean(a.active)),
      );
      for (const tab of ordered) {
        if (pages.length >= needed) break;
        pages.push(tab.label ? task.page(tab.label) : await task.adopt(tab.page));
      }
    }
  }
  while (pages.length < needed) {
    pages.push(await task.newPage());
  }
  return matchPagesToEnginesFn(pages, engineKeys, { preferredEngine });
}
`;

  const distinctEngines = [...new Set(queue.map((item) => item.engine))];
  const preferredEngine = queue[0]?.engine ?? null;
  const engineKeys =
    distinctEngines.length === 1
      ? distinctEngines
      : parallelEngines && distinctEngines.length > 1
        ? distinctEngines
        : ['single'];
  const egoQueue = queue.map((item) => ({ ...item }));
  if (requestedSpaceId) {
    const seen = new Set();
    for (const item of egoQueue) {
      if (!seen.has(item.engine)) {
        seen.add(item.engine);
        item.reuseMatchingPage = true;
      }
    }
  }

  try {
    const batchScript = `
const { bringPageToFront, collectBrowserQuestion, ENGINE_HOST_PATTERNS, matchPagesToEngines, submitBrowserCapture } = await import(${JSON.stringify(collectorUrl)});
const { collectFailureReason, formatCollectEvent } = await import(${JSON.stringify(eventsUrl)});
const { DEFAULT_ENGINE_COOLDOWNS, runCollectionBatch } = await import(${JSON.stringify(schedulerUrl)});
const emitEvents = ${JSON.stringify(emitEvents)};
const emit = (event) => { if (emitEvents) console.log(formatCollectEvent(event)); };
const queue = ${JSON.stringify(egoQueue)};
const parallelEngines = ${JSON.stringify(parallelEngines)};
const engineKeys = ${JSON.stringify(engineKeys)};
const preferredEngine = ${JSON.stringify(preferredEngine)};
${acquireSpaceFn}

const { task, ownedByCollector } = await acquireCollectionSpace(${JSON.stringify(requestedSpaceId)}, ${JSON.stringify(defaultSpaceName)});
const spaceId = task.spaceId;
const pagesByEngine = await ensurePagesForEngines(task, engineKeys, preferredEngine, matchPagesToEngines, ENGINE_HOST_PATTERNS);
console.log('[BROWSER_READY] browser: Ego Lite spaceId: ' + spaceId + ' total: ' + queue.length + ' language: ' + ${JSON.stringify(language)} + ' humanPace: ' + ${JSON.stringify(humanPace)} + ' parallel: ' + parallelEngines);
emit({ type: 'browser_ready', spaceId });

const summary = await runCollectionBatch({
  queue,
  isBatch: ${JSON.stringify(isBatch)},
  parallel: parallelEngines,
  humanPace: ${JSON.stringify(humanPace)},
  minDelayMs: ${JSON.stringify(minDelayMs)},
  maxDelayMs: ${JSON.stringify(maxDelayMs)},
  engineCooldowns: DEFAULT_ENGINE_COOLDOWNS,
  submitConcurrency: ${JSON.stringify(submitConcurrency)},
  emit,
  collectItem: (item, { withInputLock, onQuestionAsked, onStage, signal }) => {
    const page = pagesByEngine[item.engine] ?? pagesByEngine.single;
    return collectBrowserQuestion({ page: () => page }, item, {
      deferSubmit: true,
      withInputLock,
      onQuestionAsked,
      onStage,
      signal,
    });
  },
  submitItem: (item, payload) => submitBrowserCapture(item, payload),
  onHandoff: async (item, stepError, { abortSiblings } = {}) => {
    abortSiblings?.();
    const page = pagesByEngine[item.engine] ?? pagesByEngine.single;
    await bringPageToFront(page);
    await task.handOff().catch(() => {});
    console.error('[NEEDS_BROWSER_HANDOFF]');
    console.error(stepError?.message ?? String(stepError));
    console.error('浏览器页面已保留；可加上 --space ' + spaceId + ' 继续余下未采问题（已保存的会自动跳过）。');
    return 'stop';
  },
});

const out = {
  spaceId,
  ownedByCollector,
  savedCount: summary.savedCount,
  reviewPendingCount: summary.reviewPendingCount,
  failedCount: summary.failedCount,
  lastFailure: summary.lastFailure,
  handoffAborted: summary.handoffAborted
    ? {
        reason: summary.handoffAborted.reason,
        engine: summary.handoffAborted.engine,
        detail: summary.handoffAborted.detail,
      }
    : null,
  roundError: summary.roundError
    ? {
        reason: collectFailureReason(summary.roundError),
        detail: summary.roundError?.message ?? String(summary.roundError),
      }
    : null,
};
console.log(${JSON.stringify(EGO_SUMMARY_MARKER)} + JSON.stringify(out));
if (out.handoffAborted || out.roundError) process.exitCode = 1;
`;

    const batchRes = await runEgoScript(batchScript, { forwardOutput: true });
    if (stopping) {
      process.exitCode = 130;
      return;
    }
    if (batchRes.spawnError) {
      const message = '未检测到 ego-browser（可使用 --driver chrome 切换本机 Chrome 驱动）。';
      emit({ type: 'failed', reason: 'browser_launch_failed', detail: message });
      console.error(message);
      process.exitCode = 1;
      return;
    }

    const summary = readEgoSummary(batchRes.combinedText);
    if (!summary) {
      const cleanedErr = batchRes.errText
        .split(/\r?\n/)
        .map((line) => line.replace(/^\[error\]\s*/i, '').trim())
        .filter((line) => line && !line.startsWith("ego's nodejs process exited"))
        .join('\n');
      const message = cleanedErr || `无法初始化或运行 Ego Lite 采集工作区（退出码 ${batchRes.code}）。`;
      const inferred = collectFailureReason(cleanedErr);
      const reason =
        inferred !== 'unknown'
          ? inferred
          : batchRes.combinedText.includes('[BROWSER_READY]')
            ? 'unknown'
            : 'browser_launch_failed';
      emit({ type: 'failed', reason, detail: message });
      console.error(message);
      process.exitCode = batchRes.code || 1;
      return;
    }

    if (summary.handoffAborted) {
      await saveRoundReceipt({ spaceId: summary.spaceId });
      emit({
        type: 'handoff',
        reason: summary.handoffAborted.reason ?? 'unknown',
        engine: summary.handoffAborted.engine,
        spaceId: summary.spaceId,
        detail: summary.handoffAborted.detail ?? '',
      });
      if (process.platform === 'darwin') {
        try {
          spawn('open', ['-a', 'ego lite'], { stdio: 'ignore', detached: true }).unref();
        } catch {}
      }
      process.exitCode = 1;
      return;
    }

    if (summary.roundError) {
      const detail = summary.roundError.detail ?? '';
      emit({
        type: 'failed',
        reason: summary.roundError.reason ?? 'unknown',
        detail,
      });
      if (detail) console.error(detail);
      process.exitCode = 1;
      return;
    }

    if (summary.ownedByCollector) {
      const finishScript = `
${acquireSpaceFn}
const { task } = await acquireCollectionSpace(${JSON.stringify(summary.spaceId)}, null);
await task.finish({ keep: [] });
`;
      await runEgoScript(finishScript, { forwardOutput: false });
    }

    if (isBatch && summary.failedCount >= queue.length) {
      const detail = summary.lastFailure?.detail ?? '所有问题均未采集成功。';
      emit({
        type: 'failed',
        reason: summary.lastFailure?.reason ?? 'unknown',
        detail,
      });
      console.error(detail);
      process.exitCode = 1;
      return;
    }

    console.log(
      `本轮批量采集完成（跳过失败: ${summary.failedCount}，待人工核实: ${summary.reviewPendingCount}）！请刷新 OpenGEO 概览查看最新表现。`,
    );
    emit({
      type: 'done',
      saved: summary.savedCount + summary.reviewPendingCount,
      savedReviewed: summary.savedCount,
      awaitingReview: summary.reviewPendingCount,
      skipped: summary.failedCount,
    });
  } finally {
    process.off('SIGTERM', stopEgoDriver);
    process.off('SIGINT', stopEgoDriver);
    lineReader.close();
  }
}

if (driver === 'chrome') {
  await runChromeDriver();
} else {
  await runEgoDriver();
}
