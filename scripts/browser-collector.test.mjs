import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { bringPageToFront, capturePage, collectBrowserQuestion, markInputBox, matchesOpenGoogleQuery, matchPagesToEngines } from './browser-collector.mjs';

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const originalFetch = globalThis.fetch;
const temporaryRoots = [];
let dom;
// The collector narrates progress for the person watching; keep test output to test results.
console.log = () => {};

function mount(body, url = 'https://www.google.com/search?q=test') {
  dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, { url });
  // jsdom has no layout: innerText falls back to textContent and [hidden] stands in for invisibility.
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent; } });
  Object.defineProperty(dom.window.Element.prototype, 'checkVisibility', { configurable: true, value() { return !this.closest('[hidden]'); } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
}

afterEach(async () => {
  dom?.window.close();
  dom = undefined;
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else delete globalThis.document;
  globalThis.fetch = originalFetch;
  await Promise.all(temporaryRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

test('capturePage copies only the main content, marks links and leaves the page unchanged', () => {
  mount(`
    <nav>My private chat about finances</nav>
    <header>ChatGPT 5.5 <button>Sign in</button></header>
    <main>
      <p>Answer text <a href="https://docs.example.com/a">docs</a> continues.</p>
      <a href="https://example.com/?access_token=secret">leaky</a>
      <div hidden><a href="https://hidden.example.com/">hidden</a></div>
      <a href="javascript:void(0)">script</a>
    </main>`);
  const before = document.querySelector('main').innerHTML;
  const page = capturePage();
  assert.match(page.pageText, /Answer text docs \[L1\] continues\./);
  assert.doesNotMatch(page.pageText, /finances/);
  assert.deepEqual(page.links, [{ n: 1, text: 'docs', url: 'https://docs.example.com/a' }]);
  assert.equal(page.signInVisible, true);
  assert.match(page.headerText, /ChatGPT 5\.5/);
  assert.equal(document.querySelector('main').innerHTML, before);
});

test('markInputBox tags a visible text box and skips hidden ones', () => {
  mount('<main><textarea hidden></textarea><div contenteditable="true">ask</div></main>');
  assert.equal(markInputBox(), true);
  assert.equal(document.querySelectorAll('[data-opengeo-input="1"]').length, 1);
  assert.equal(document.querySelector('[data-opengeo-input="1"]').tagName, 'DIV');
  mount('<main><p>No box here</p></main>');
  assert.equal(markInputBox(), false);
});

function fakePage() {
  const calls = [];
  return {
    calls,
    goto: async (url) => { calls.push(['goto', url]); },
    click: async (selector) => { calls.push(['click', selector]); },
    evaluate: async (fn, arg) => fn(arg),
    keyboard: {
      insertText: async (text) => { calls.push(['type', text]); },
      press: async (key) => { calls.push(['press', key]); },
    },
  };
}

async function setup(readings) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-collector-'));
  temporaryRoots.push(root);
  const submitted = [];
  const pageReads = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith('/api/geo/browser-pages')) {
      pageReads.push(body);
      return new Response(JSON.stringify(readings.shift()), { status: 200 });
    }
    submitted.push(body);
    return new Response(JSON.stringify({ status: 'complete', audit: { analysisStatus: 'complete' } }), { status: 200 });
  };
  const input = { base: 'http://127.0.0.1:4327', root, projectId: 'p', batchId: 'b', questionId: 'q',
    query: 'What is SampleProject?', language: 'en', engine: 'google', captureId: 'browser-test', humanPause: false };
  return { root, input, submitted, pageReads };
}
const fast = { quiet: { settleMs: 0, minMs: 0, quietMs: 0, maxMs: 50, pollMs: 1, retryMs: 0 } };
const observation = { entryType: 'web_answer', answerText: 'SampleProject is a local tool.', sources: [], citations: [],
  citationSource: 'unknown', answerComplete: true, citationsComplete: false,
  conditions: { mode: 'ai_overview', region: 'unknown', loginState: 'signed_out', searchMode: 'Google default search page', resultLanguage: 'en', notes: 'n' } };

test('asks like a person, waits for the AI reader to see a finished answer, then submits it', async () => {
  mount('<main><textarea name="q"></textarea><p>SampleProject is a local tool.</p></main>');
  const { input, submitted, pageReads } = await setup([
    { state: 'not_finished', message: 'Still generating', reader: null },
    { state: 'answer', observation, reader: { pageState: 'answer' }, resolvedLinks: [] },
  ]);
  const page = fakePage();
  const stages = [];
  await collectBrowserQuestion(page, input, { ...fast, onStage: stage => stages.push(stage) });
  assert.deepEqual(stages, ['waiting', 'saving']);
  assert.deepEqual(page.calls.map(call => call[0]), ['goto', 'click', 'type', 'press']);
  assert.equal(page.calls[2][1], input.query);
  assert.deepEqual(pageReads.map(read => read.attempt), [1, 2]);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].answerText, observation.answerText);
  assert.equal(submitted[0].raw.collector, 'ai-page-reader');
  assert.equal(submitted[0].raw.attempt, 2);
});

test('a robot check hands the browser to the person and saves nothing', async () => {
  mount('<main><p>Our systems have detected unusual traffic</p></main>');
  const { input, submitted } = await setup([{ state: 'robot_check', message: 'unusual traffic', reader: null }]);
  await assert.rejects(collectBrowserQuestion(fakePage(), input, fast),
    error => error.code === 'NEEDS_HUMAN_HANDOFF' && error.handoffReason === 'robot_check');
  assert.equal(submitted.length, 0);
});

test('ChatGPT asks the person to sign in before typing anything', async () => {
  mount('<header><button>Log in</button></header><main><div contenteditable="true"></div></main>', 'https://chatgpt.com/');
  const { input, pageReads } = await setup([]);
  const page = fakePage();
  await assert.rejects(collectBrowserQuestion(page, { ...input, engine: 'chatgpt' }, fast),
    error => error.code === 'NEEDS_HUMAN_HANDOFF' && error.handoffReason === 'sign_in');
  assert.deepEqual(page.calls.map(call => call[0]), ['goto']);
  assert.equal(pageReads.length, 0);
});

test('a saved capture is resubmitted without searching again', async () => {
  const { root, input, submitted } = await setup([]);
  const directory = path.join(root, 'data', 'browser-captures');
  await fs.mkdir(directory, { recursive: true });
  const prior = { projectId: 'p', batchId: 'b', questionId: 'q', query: input.query, language: 'en', engine: 'google', captureId: 'browser-test', ...observation };
  await fs.writeFile(path.join(directory, 'browser-test.json'), JSON.stringify(prior));
  const page = fakePage();
  await collectBrowserQuestion(page, input, fast);
  assert.equal(page.calls.length, 0);
  assert.equal(submitted[0].answerText, observation.answerText);
});

test('retries input marking and click when SPA hydration drops the temporary attribute', async () => {
  mount('<main><div contenteditable="true"></div><p>SampleProject is a local tool.</p></main>');
  const { input, submitted } = await setup([
    { state: 'answer', observation, reader: { pageState: 'answer' }, resolvedLinks: [] },
  ]);
  const page = fakePage();
  let clickAttempts = 0;
  page.click = async (selector) => {
    clickAttempts += 1;
    page.calls.push(['click', selector]);
    if (clickAttempts === 1) throw new Error('Selector [data-opengeo-input="1"] matched 0 elements');
  };
  await collectBrowserQuestion(page, input, fast);
  assert.equal(clickAttempts, 2);
  assert.deepEqual(page.calls.map(call => call[0]), ['goto', 'click', 'click', 'type', 'press']);
  assert.equal(submitted.length, 1);
});

test('hands unclickable input pages to the AI page reader instead of failing with a raw click timeout', async () => {
  mount('<main><div contenteditable="true"></div><p>Please verify you are human</p></main>');
  const { input, submitted, pageReads } = await setup([
    { state: 'robot_check', message: 'human verification overlay', reader: null },
  ]);
  const page = fakePage();
  let clickAttempts = 0;
  page.click = async (selector) => {
    clickAttempts += 1;
    page.calls.push(['click', selector]);
    throw new Error('Selector [data-opengeo-input="1"] matched 0 elements');
  };
  await assert.rejects(
    collectBrowserQuestion(page, input, fast),
    error => error.code === 'NEEDS_HUMAN_HANDOFF',
  );
  assert.equal(clickAttempts, 3);
  assert.equal(pageReads.length, 1);
  assert.equal(submitted.length, 0);
});

test('an answer that never settles is reported as a timeout, not saved', async () => {
  mount('<main><textarea name="q"></textarea><p>Thinking…</p></main>');
  const { input, submitted } = await setup([
    { state: 'not_finished', message: 'Still generating', reader: null },
    { state: 'not_finished', message: 'Still generating', reader: null },
  ]);
  await assert.rejects(collectBrowserQuestion(fakePage(), input, { ...fast, maxReads: 2 }), error => error.code === 'ANSWER_TIMEOUT');
  assert.equal(submitted.length, 0);
});

test('a page reader without a model says so, so the round can stop instead of skipping every question', async () => {
  mount('<main><textarea name="q"></textarea><p>SampleProject is a local tool.</p></main>');
  const { input } = await setup([]);
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'No AI model is set up for reading pages.', code: 'model_not_configured' }), { status: 400 });
  await assert.rejects(collectBrowserQuestion(fakePage(), input, fast), error => error.code === 'MODEL_NOT_CONFIGURED');
});

test('deferSubmit writes the capture file and returns payload without blocking on submission, while withInputLock wraps only input', async () => {
  mount('<main><textarea name="q"></textarea><p>SampleProject is a local tool.</p></main>');
  const { input, submitted, pageReads } = await setup([
    { state: 'answer', observation, reader: { pageState: 'answer' }, resolvedLinks: [] },
  ]);
  const page = fakePage();
  let lockActive = false;
  let lockActiveDuringRead = false;
  let lockCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/api/geo/browser-pages')) lockActiveDuringRead = lockActive;
    return origFetch(url, init);
  };

  const res = await collectBrowserQuestion(page, input, {
    ...fast,
    deferSubmit: true,
    withInputLock: async (fn) => {
      lockCalls += 1;
      lockActive = true;
      try {
        return await fn();
      } finally {
        lockActive = false;
      }
    },
  });

  assert.equal(lockCalls, 1);
  assert.equal(lockActive, false);
  assert.equal(lockActiveDuringRead, false, 'readPage must run outside the input focus lock');
  assert.equal(pageReads.length, 1);
  assert.equal(submitted.length, 0, 'deferSubmit must not call submitBrowserCapture inline');
  assert.equal(res.deferred, true);
  assert.equal(res.payload.answerText, observation.answerText);
  const disk = JSON.parse(await fs.readFile(res.captureFile, 'utf8'));
  assert.equal(disk.captureId, input.captureId);
});

test('aborted signal exits collectBrowserQuestion cleanly with COLLECT_ABORTED', async () => {
  mount('<main><textarea name="q"></textarea><p>SampleProject is a local tool.</p></main>');
  const { input, submitted } = await setup([]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    collectBrowserQuestion(fakePage(), input, { ...fast, signal: controller.signal }),
    error => error.code === 'COLLECT_ABORTED',
  );
  assert.equal(submitted.length, 0);
});

test('bringPageToFront falls back to CDP Page.bringToFront on pages without bringToFront (Ego Lite)', async () => {
  const cdpCalls = [];
  await bringPageToFront({
    cdp: async (method) => { cdpCalls.push(method); },
  });
  assert.deepEqual(cdpCalls, ['Page.bringToFront']);

  const directCalls = [];
  await bringPageToFront({
    bringToFront: async () => { directCalls.push('direct'); },
    cdp: async (method) => { cdpCalls.push(method); },
  });
  assert.deepEqual(directCalls, ['direct']);
  assert.deepEqual(cdpCalls, ['Page.bringToFront']);
});

test('reuseMatchingPage reads an already-unlocked Google /search?q= tab without re-navigating or re-searching', async () => {
  assert.equal(
    matchesOpenGoogleQuery('https://www.google.com/search?q=What+is+SampleProject%3F&hl=en', 'What is SampleProject?'),
    true,
  );
  assert.equal(
    matchesOpenGoogleQuery('https://www.google.com/search?q=other+query', 'What is SampleProject?'),
    false,
  );
  assert.equal(
    matchesOpenGoogleQuery('https://evil.example.com/search?q=What+is+SampleProject%3F', 'What is SampleProject?'),
    false,
  );
  assert.equal(
    matchesOpenGoogleQuery('ftp://www.google.com/search?q=What+is+SampleProject%3F', 'What is SampleProject?'),
    false,
  );
  assert.equal(
    matchesOpenGoogleQuery('https://www.google.com/search', '   '),
    false,
  );

  mount('<main><p>SampleProject is a local tool.</p></main>', 'https://www.google.com/search?q=What+is+SampleProject%3F&hl=en');
  const { input, submitted, pageReads } = await setup([
    { state: 'answer', observation, reader: { pageState: 'answer' }, resolvedLinks: [] },
  ]);
  const page = {
    ...fakePage(),
    url: async () => 'https://www.google.com/search?q=What+is+SampleProject%3F&hl=en',
  };
  await collectBrowserQuestion(page, { ...input, reuseMatchingPage: true }, fast);
  assert.deepEqual(page.calls, [], 'must not call goto/click/type when the matching Google results page is already open');
  assert.equal(pageReads.length, 1);
  assert.equal(submitted.length, 1);
});

test('skipBringToFront avoids focusing the tab during routine capture on attached Chrome CDP windows', async () => {
  mount('<main><textarea name="q"></textarea><p>SampleProject is a local tool.</p></main>');
  const { input } = await setup([
    { state: 'answer', observation, reader: { pageState: 'answer' }, resolvedLinks: [] },
  ]);
  let focused = 0;
  const page = {
    ...fakePage(),
    bringToFront: async () => { focused += 1; },
    cdp: async (method) => { if (method === 'Page.bringToFront') focused += 1; },
  };
  await collectBrowserQuestion(page, input, { ...fast, skipBringToFront: true });
  assert.equal(focused, 0, 'skipBringToFront must never steal tab focus');
});

test('matchPagesToEngines matches existing Google/ChatGPT tabs by hostname across 1-engine, 2-engine, and single-mode resumes', async () => {
  const chatgptTab = { id: 'p1', url: async () => 'https://chatgpt.com/c/abc' };
  const googleTab = { id: 'p2', url: () => 'https://www.google.com/search?q=test' };
  const throwingTab = { id: 'p3', url: () => { throw new Error('detached'); } };

  // Only Google remains after ChatGPT finished
  const oneRemaining = await matchPagesToEngines([chatgptTab, googleTab], ['google']);
  assert.equal(oneRemaining.google, googleTab);

  // Sequential mode (--parallel false) with preferredEngine = google
  const sequentialMode = await matchPagesToEngines([throwingTab, chatgptTab, googleTab], ['single'], { preferredEngine: 'google' });
  assert.equal(sequentialMode.single, googleTab);

  // Two-engine parallel resume when tabs arrive in swapped order
  const swappedTwo = await matchPagesToEngines([googleTab, chatgptTab], ['chatgpt', 'google']);
  assert.equal(swappedTwo.chatgpt, chatgptTab);
  assert.equal(swappedTwo.google, googleTab);
});
