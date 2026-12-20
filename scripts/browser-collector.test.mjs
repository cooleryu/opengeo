import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import {
  applyChatgptPersonalizationConditions,
  bringPageToFront,
  capturePage,
  collectBrowserQuestion,
  ensureUnpersonalizedTemporaryChat,
  hasChatgptConversationTurns,
  inspectTempChatPersonalization,
  markCitationExpandControl,
  markInputBox,
  markUnpersonalizedTempOption,
  matchesOpenChatgptTempChat,
  matchesOpenGoogleQuery,
  matchPagesToEngines,
} from './browser-collector.mjs';

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const originalFetch = globalThis.fetch;
const temporaryRoots = [];
let dom;
// The collector narrates progress for the person watching; keep test output to test results.
console.log = () => {};

function mount(body, url = 'https://www.google.com/search?q=test', lang = 'en') {
  dom = new JSDOM(`<!doctype html><html lang="${lang}"><body>${body}</body></html>`, { url });
  // jsdom has no layout: innerText falls back to textContent and [hidden] stands in for invisibility.
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() {
      return this.textContent;
    },
  });
  Object.defineProperty(dom.window.Element.prototype, 'checkVisibility', {
    configurable: true,
    value() {
      return !this.closest('[hidden]');
    },
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
}

afterEach(async () => {
  dom?.window.close();
  dom = undefined;
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else delete globalThis.document;
  globalThis.fetch = originalFetch;
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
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

test('findGoogleAiOverviewContainer stops climbing at #rso, #search, [data-rpos], and div.g and returns null when inseparable', () => {
  // Separable AI Overview sibling above #rso (even without a "Web results" heading): organic links excluded.
  mount(`
    <main>
      <div id="search">
        <section class="ai-overview-card">
          <div class="hdr"><h2>AI Overview</h2></div>
          <p>SampleProject audits AI visibility <a href="https://docs.example.com/guide">official guide</a>.</p>
        </section>
        <div id="rso">
          <div class="g"><a href="https://organic-one.example.com/">Organic 1</a></div>
          <div data-rpos="2"><a href="https://organic-two.example.com/">Organic 2</a></div>
        </div>
      </div>
    </main>`);
  const separated = capturePage();
  assert.match(separated.aiOverviewText, /SampleProject audits AI visibility/);
  assert.match(separated.aiOverviewText, /\[L1\]/);
  assert.doesNotMatch(separated.aiOverviewText, /Organic 1|Organic 2|\[L2\]|\[L3\]/);

  // Inseparable layout where heading and organic div.g share the same parent container: returns empty aiOverviewText.
  mount(`
    <main>
      <div id="search">
        <div class="hdr"><h2>AI Overview</h2></div>
        <p>SampleProject inline summary <a href="https://docs.example.com/guide">guide</a>.</p>
        <div class="g"><a href="https://organic-leak.example.com/">Organic Leak</a></div>
      </div>
    </main>`);
  const inseparable = capturePage();
  assert.equal(inseparable.aiOverviewText, '');
  assert.equal(markCitationExpandControl('google'), null);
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
    goto: async (url) => {
      calls.push(['goto', url]);
    },
    click: async (selector) => {
      calls.push(['click', selector]);
    },
    evaluate: async (fn, arg) => fn(arg),
    keyboard: {
      insertText: async (text) => {
        calls.push(['type', text]);
      },
      press: async (key) => {
        calls.push(['press', key]);
      },
    },
  };
}

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-collector-'));
  temporaryRoots.push(root);
  const submitted = [];
  const urlsCalled = [];
  globalThis.fetch = async (url, init) => {
    const urlStr = String(url);
    urlsCalled.push(urlStr);
    if (urlStr.endsWith('/api/geo/browser-pages')) {
      throw new Error('/api/geo/browser-pages is retired and must never be called');
    }
    const body = init?.body ? JSON.parse(init.body) : null;
    submitted.push(body);
    const isAgent = body?.analysisMode === 'agent_deferred';
    return new Response(
      JSON.stringify(
        isAgent
          ? {
              ok: true,
              analysisMode: 'agent_deferred',
              status: 'needs_review',
              reviewRequired: true,
              audit: { analysisStatus: 'needs_review', mention: 'unknown', citation: 'unknown' },
            }
          : { status: 'complete', audit: { analysisStatus: 'complete', mention: 'yes', citation: 'yes' } },
      ),
      { status: 200 },
    );
  };
  const input = {
    base: 'http://127.0.0.1:4327',
    root,
    projectId: 'p',
    batchId: 'b',
    questionId: 'q',
    query: 'What is SampleProject?',
    language: 'en',
    engine: 'google',
    captureId: 'browser-test',
    humanPause: false,
  };
  return { root, input, submitted, urlsCalled };
}

const fast = { quiet: { settleMs: 0, minMs: 0, quietMs: 0, maxMs: 50, pollMs: 1, retryMs: 0, expandWaitMs: 0 } };
const observation = {
  entryType: 'web_answer',
  answerText: 'SampleProject is a local tool.',
  sources: [],
  citations: [],
  citationSource: 'unknown',
  answerComplete: true,
  citationsComplete: false,
  conditions: {
    mode: 'ai_overview',
    region: 'unknown',
    loginState: 'signed_out',
    searchMode: 'Google default search page',
    resultLanguage: 'en',
    notes: 'n',
  },
};

const googleAiOverviewHtml = `
  <main>
    <textarea name="q"></textarea>
    <div id="search">
      <section class="ai-overview-card">
        <h2>AI Overview</h2>
        <p>SampleProject is a local tool <a href="https://docs.example.com/guide">Official Docs</a>.</p>
      </section>
      <div id="rso">
        <div class="g"><a href="https://organic.example.com/blog">Organic Post</a></div>
      </div>
    </div>
  </main>`;

test('unifies model and agent modes onto deterministic DOM extraction without calling /api/geo/browser-pages', async () => {
  // Model mode: waits when first read is not settled, then extracts DOM directly and submits with collectionMode=model.
  mount(`
    <main>
      <textarea name="q"></textarea>
      <div id="search">
        <section id="aio" hidden>
          <h2>AI Overview</h2>
          <p>SampleProject is a local tool <a href="https://docs.example.com/guide">Official Docs</a>.</p>
        </section>
      </div>
    </main>`, 'https://www.google.com/unrecognized-loading');
  const modelRun = await setup();
  const page = fakePage();
  let captures = 0;
  page.evaluate = async (fn, arg) => {
    const res = fn(arg);
    if (fn === capturePage) {
      captures += 1;
      if (captures === 1) {
        document.getElementById('aio')?.removeAttribute('hidden');
      }
    }
    return res;
  };
  const stages = [];
  await collectBrowserQuestion(page, modelRun.input, { ...fast, onStage: (stage) => stages.push(stage) });
  assert.deepEqual(stages, ['waiting', 'saving']);
  assert.deepEqual(page.calls.map((call) => call[0]), ['goto', 'click', 'type', 'press']);
  assert.equal(page.calls[2][1], modelRun.input.query);
  assert.equal(modelRun.urlsCalled.some((u) => u.endsWith('/api/geo/browser-pages')), false);
  assert.equal(modelRun.submitted.length, 1);
  assert.match(modelRun.submitted[0].answerText, /SampleProject is a local tool/);
  assert.deepEqual(modelRun.submitted[0].citations, [{ title: 'Official Docs', url: 'https://docs.example.com/guide' }]);
  assert.equal(modelRun.submitted[0].raw.collector, 'dom-capture');
  assert.equal(modelRun.submitted[0].raw.collectionMode, 'model');
  assert.equal(modelRun.submitted[0].raw.attempt, 2);
  assert.equal(modelRun.submitted[0].analysisMode, undefined);

  // Agent mode: runs the exact same DOM extractor and posts analysisMode=agent_deferred with collectionMode=agent.
  mount(googleAiOverviewHtml);
  const agentRun = await setup();
  const agentRes = await collectBrowserQuestion(
    fakePage(),
    { ...agentRun.input, mode: 'agent', captureId: 'browser-agent-test' },
    fast,
  );
  assert.equal(agentRes.reviewPending, true);
  assert.equal(agentRun.submitted.length, 1);
  assert.equal(agentRun.submitted[0].analysisMode, 'agent_deferred');
  assert.equal(agentRun.submitted[0].raw.collector, 'dom-capture');
  assert.equal(agentRun.submitted[0].raw.collectionMode, 'agent');
  assert.deepEqual(agentRun.submitted[0].citations, [{ title: 'Official Docs', url: 'https://docs.example.com/guide' }]);
});

test('!askQuestion fails closed immediately on robot check, sign-in wall, or missing input without calling onQuestionAsked or polling', async () => {
  // 1. Robot check page with no input box
  mount('<main><p>Our systems have detected unusual traffic</p></main>');
  const robotRun = await setup();
  let askedCount = 0;
  let activityPolls = 0;
  const robotPage = fakePage();
  robotPage.evaluate = async (fn, arg) => {
    if (fn?.name === 'pageActivity') activityPolls += 1;
    return fn(arg);
  };
  await assert.rejects(
    collectBrowserQuestion(robotPage, robotRun.input, {
      ...fast,
      onQuestionAsked: () => {
        askedCount += 1;
      },
    }),
    (error) => error.code === 'NEEDS_HUMAN_HANDOFF' && error.handoffReason === 'robot_check',
  );
  assert.equal(askedCount, 0);
  assert.equal(activityPolls, 0);
  assert.equal(robotRun.submitted.length, 0);

  // 2. Unclickable input overlaid by human verification interstitial
  mount('<main><div contenteditable="true"></div><p>Please verify you are human</p></main>');
  const overlayRun = await setup();
  const overlayPage = fakePage();
  let clickAttempts = 0;
  overlayPage.click = async (selector) => {
    clickAttempts += 1;
    overlayPage.calls.push(['click', selector]);
    throw new Error('Selector [data-opengeo-input="1"] matched 0 elements');
  };
  await assert.rejects(
    collectBrowserQuestion(overlayPage, overlayRun.input, { ...fast, quiet: { ...fast.quiet, inputRetryMs: 0 } }),
    (error) => error.code === 'NEEDS_HUMAN_HANDOFF' && error.handoffReason === 'robot_check',
  );
  assert.equal(clickAttempts, 3);
  assert.equal(overlayRun.submitted.length, 0);

  // 3. Missing input box with visible Sign in button
  mount('<header><button>Sign in</button></header><main><p>Sign in to continue</p></main>');
  const loginRun = await setup();
  await assert.rejects(
    collectBrowserQuestion(fakePage(), loginRun.input, {
      ...fast,
      onQuestionAsked: () => {
        askedCount += 1;
      },
    }),
    (error) => error.code === 'NEEDS_HUMAN_HANDOFF' && error.handoffReason === 'sign_in',
  );
  assert.equal(askedCount, 0);

  // 4. Missing input box with neither robot check nor sign-in button -> immediate NO_ANSWER
  mount('<main><p>Service temporarily unavailable</p></main>');
  const emptyRun = await setup();
  await assert.rejects(
    collectBrowserQuestion(fakePage(), emptyRun.input, {
      ...fast,
      onQuestionAsked: () => {
        askedCount += 1;
      },
    }),
    (error) => error.code === 'NO_ANSWER',
  );
  assert.equal(askedCount, 0);
  assert.equal(emptyRun.submitted.length, 0);
});

test('ChatGPT asks the person to sign in before typing anything', async () => {
  mount('<header><button>Log in</button></header><main><div contenteditable="true"></div></main>', 'https://chatgpt.com/');
  const { input, submitted } = await setup();
  const page = fakePage();
  await assert.rejects(
    collectBrowserQuestion(page, { ...input, engine: 'chatgpt' }, fast),
    (error) => error.code === 'NEEDS_HUMAN_HANDOFF' && error.handoffReason === 'sign_in',
  );
  assert.deepEqual(page.calls.map((call) => call[0]), ['goto']);
  assert.equal(submitted.length, 0);
});

test('a saved capture is resubmitted without searching again', async () => {
  const { root, input, submitted } = await setup();
  const directory = path.join(root, 'data', 'browser-captures');
  await fs.mkdir(directory, { recursive: true });
  const prior = {
    projectId: 'p',
    batchId: 'b',
    questionId: 'q',
    query: input.query,
    language: 'en',
    engine: 'google',
    captureId: 'browser-test',
    ...observation,
  };
  await fs.writeFile(path.join(directory, 'browser-test.json'), JSON.stringify(prior));
  const page = fakePage();
  await collectBrowserQuestion(page, input, fast);
  assert.equal(page.calls.length, 0);
  assert.equal(submitted[0].answerText, observation.answerText);
});

test('retries input marking and click when SPA hydration drops the temporary attribute', async () => {
  mount(googleAiOverviewHtml);
  const { input, submitted } = await setup();
  const page = fakePage();
  let clickAttempts = 0;
  page.click = async (selector) => {
    clickAttempts += 1;
    page.calls.push(['click', selector]);
    if (clickAttempts === 1) throw new Error('Selector [data-opengeo-input="1"] matched 0 elements');
  };
  await collectBrowserQuestion(page, input, { ...fast, quiet: { ...fast.quiet, inputRetryMs: 0 } });
  assert.equal(clickAttempts, 2);
  assert.deepEqual(page.calls.map((call) => call[0]), ['goto', 'click', 'click', 'type', 'press']);
  assert.equal(submitted.length, 1);
});

test('an answer that never settles or lacks inseparable AI Overview boundary is reported as ANSWER_TIMEOUT, not saved', async () => {
  mount('<main><textarea name="q"></textarea><p>Thinking…</p></main>', 'https://chatgpt.com/?temporary-chat=true');
  const { input, submitted } = await setup();
  await assert.rejects(
    collectBrowserQuestion(fakePage(), { ...input, engine: 'chatgpt' }, { ...fast, maxReads: 2 }),
    (error) => error.code === 'ANSWER_TIMEOUT',
  );
  assert.equal(submitted.length, 0);

  // Inseparable Google AI Overview + organic div.g without boundary heading fails closed instead of swallowing organic links
  mount(`
    <main>
      <textarea name="q"></textarea>
      <div id="search">
        <h2>AI Overview</h2>
        <p>SampleProject summary</p>
        <div class="g"><a href="https://organic.example.com/">Organic Result</a></div>
      </div>
    </main>`);
  const googleRun = await setup();
  await assert.rejects(
    collectBrowserQuestion(fakePage(), googleRun.input, { ...fast, maxReads: 2 }),
    (error) => error.code === 'ANSWER_TIMEOUT',
  );
  assert.equal(googleRun.submitted.length, 0);
});

test('deferSubmit writes the capture file and returns payload without blocking on submission, while withInputLock wraps only input', async () => {
  mount(googleAiOverviewHtml);
  const { input, submitted } = await setup();
  const page = fakePage();
  let lockActive = false;
  let lockActiveDuringCapture = false;
  let lockCalls = 0;
  page.evaluate = async (fn, arg) => {
    if (fn === capturePage) lockActiveDuringCapture = lockActive;
    return fn(arg);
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
  assert.equal(lockActiveDuringCapture, false, 'DOM capture must run outside the input focus lock');
  assert.equal(submitted.length, 0, 'deferSubmit must not call submitBrowserCapture inline');
  assert.equal(res.deferred, true);
  assert.match(res.payload.answerText, /SampleProject is a local tool/);
  assert.equal(res.payload.raw.collector, 'dom-capture');
  assert.equal(res.payload.raw.collectionMode, 'model');
  const disk = JSON.parse(await fs.readFile(res.captureFile, 'utf8'));
  assert.equal(disk.captureId, input.captureId);
});

test('aborted signal exits collectBrowserQuestion cleanly with COLLECT_ABORTED', async () => {
  mount(googleAiOverviewHtml);
  const { input, submitted } = await setup();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    collectBrowserQuestion(fakePage(), input, { ...fast, signal: controller.signal }),
    (error) => error.code === 'COLLECT_ABORTED',
  );
  assert.equal(submitted.length, 0);
});

test('bringPageToFront falls back to CDP Page.bringToFront on pages without bringToFront (Ego Lite)', async () => {
  const cdpCalls = [];
  await bringPageToFront({
    cdp: async (method) => {
      cdpCalls.push(method);
    },
  });
  assert.deepEqual(cdpCalls, ['Page.bringToFront']);

  const directCalls = [];
  await bringPageToFront({
    bringToFront: async () => {
      directCalls.push('direct');
    },
    cdp: async (method) => {
      cdpCalls.push(method);
    },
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
  assert.equal(matchesOpenGoogleQuery('https://www.google.com/search', '   '), false);

  mount(
    `<main><div id="search"><section class="aio"><h2>AI Overview</h2><p>SampleProject is a local tool.</p></section></div></main>`,
    'https://www.google.com/search?q=What+is+SampleProject%3F&hl=en',
  );
  const { input, submitted } = await setup();
  const page = {
    ...fakePage(),
    url: async () => 'https://www.google.com/search?q=What+is+SampleProject%3F&hl=en',
  };
  await collectBrowserQuestion(page, { ...input, reuseMatchingPage: true }, fast);
  assert.deepEqual(page.calls, [], 'must not call goto/click/type when the matching Google results page is already open');
  assert.equal(submitted.length, 1);
});

test('skipBringToFront avoids focusing the tab during routine capture on attached Chrome CDP windows', async () => {
  mount(googleAiOverviewHtml);
  const { input } = await setup();
  let focused = 0;
  const page = {
    ...fakePage(),
    bringToFront: async () => {
      focused += 1;
    },
    cdp: async (method) => {
      if (method === 'Page.bringToFront') focused += 1;
    },
  };
  await collectBrowserQuestion(page, input, { ...fast, skipBringToFront: true });
  assert.equal(focused, 0, 'skipBringToFront must never steal tab focus');
});

test('matchPagesToEngines matches existing Google/ChatGPT tabs by hostname across 1-engine, 2-engine, and single-mode resumes', async () => {
  const chatgptTab = { id: 'p1', url: async () => 'https://chatgpt.com/c/abc' };
  const googleTab = { id: 'p2', url: () => 'https://www.google.com/search?q=test' };
  const throwingTab = { id: 'p3', url: () => { throw new Error('detached'); } };

  const oneRemaining = await matchPagesToEngines([chatgptTab, googleTab], ['google']);
  assert.equal(oneRemaining.google, googleTab);

  const sequentialMode = await matchPagesToEngines([throwingTab, chatgptTab, googleTab], ['single'], {
    preferredEngine: 'google',
  });
  assert.equal(sequentialMode.single, googleTab);

  const swappedTwo = await matchPagesToEngines([googleTab, chatgptTab], ['chatgpt', 'google']);
  assert.equal(swappedTwo.chatgpt, chatgptTab);
  assert.equal(swappedTwo.google, googleTab);
});

test('inspectTempChatPersonalization and markUnpersonalizedTempOption handle ZH and EN ChatGPT toggles cleanly', () => {
  mount(
    `
    <nav><button>个性化</button></nav>
    <main>
      <header><button>不个性化</button><button aria-label="关闭临时聊天"></button></header>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  assert.equal(inspectTempChatPersonalization(), 'unpersonalized');
  assert.equal(document.querySelector('[data-opengeo-temp-toggle="1"]'), null);

  mount(
    `
    <main>
      <header><button>个性化</button></header>
      <div data-radix-popper-content-wrapper>
        <div role="menu">
          <div role="menuitemradio">个性化\n会参考记忆、插件和自定义指令</div>
          <div role="menuitemradio" id="target-opt">不个性化\n不会参考记忆、插件和自定义指令</div>
        </div>
      </div>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  assert.equal(inspectTempChatPersonalization(), 'personalized');
  assert.equal(document.querySelector('[data-opengeo-temp-toggle="1"]')?.textContent, '个性化');
  assert.equal(markUnpersonalizedTempOption(), true);
  assert.equal(document.querySelector('[data-opengeo-unpersonalized="1"]')?.id, 'target-opt');

  mount(
    `
    <main>
      <header><button>Personalized</button></header>
      <div data-radix-popper-content-wrapper>
        <div role="menu">
          <div role="menuitem">Personalized\nUses memory and custom instructions</div>
          <div role="menuitem" id="en-opt">Unpersonalized\nDoes not use memory or custom instructions</div>
        </div>
      </div>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  assert.equal(inspectTempChatPersonalization(), 'personalized');
  assert.equal(markUnpersonalizedTempOption(), true);
  assert.equal(document.querySelector('[data-opengeo-unpersonalized="1"]')?.id, 'en-opt');
});

test('ChatGPT switches Personalized temporary chat to Unpersonalized and upgrades web_agent_capture to temporary_chat_unpersonalized', async () => {
  assert.equal(
    applyChatgptPersonalizationConditions({ mode: 'web_agent_capture', notes: 'DOM capture.' }, 'unpersonalized').mode,
    'temporary_chat_unpersonalized',
  );
  assert.equal(
    applyChatgptPersonalizationConditions({ mode: 'temporary_chat', notes: 'Legacy.' }, 'switched').mode,
    'temporary_chat_unpersonalized',
  );

  mount(
    `
    <main>
      <header><button id="temp-toggle">个性化</button></header>
      <div id="temp-menu" data-radix-popper-content-wrapper hidden>
        <div role="menu">
          <div role="menuitemradio">个性化\n会参考记忆、插件和自定义指令</div>
          <div role="menuitemradio">不个性化\n不会参考记忆、插件和自定义指令</div>
        </div>
      </div>
      <div contenteditable="true"></div>
      <article data-message-author-role="user">What is SampleProject?</article>
      <article data-message-author-role="assistant"><p>SampleProject is a local tool.</p></article>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  const { input, submitted } = await setup();
  const page = fakePage();
  page.click = async (selector) => {
    page.calls.push(['click', selector]);
    if (selector === '[data-opengeo-temp-toggle="1"]') {
      document.getElementById('temp-menu').removeAttribute('hidden');
    } else if (selector === '[data-opengeo-unpersonalized="1"]') {
      document.getElementById('temp-toggle').textContent = '不个性化';
      document.getElementById('temp-menu').setAttribute('hidden', '');
    }
  };
  await collectBrowserQuestion(page, { ...input, engine: 'chatgpt' }, fast);
  assert.deepEqual(
    page.calls.map(([kind, arg]) => (kind === 'click' ? `${kind}:${arg}` : kind)),
    [
      'goto',
      'click:[data-opengeo-temp-toggle="1"]',
      'click:[data-opengeo-unpersonalized="1"]',
      'click:[data-opengeo-input="1"]',
      'type',
      'press',
    ],
  );
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].conditions.mode, 'temporary_chat_unpersonalized');
  assert.match(submitted[0].conditions.notes, /Personalization toggle: switched\./);
  assert.equal(submitted[0].raw.tempChatPersonalization, 'switched');
  assert.equal(submitted[0].raw.collector, 'dom-capture');
  assert.equal(submitted[0].raw.collectionMode, 'model');
});

test('ChatGPT records mode as unknown when the personalization toggle is absent instead of pretending it is verified', async () => {
  mount(
    `
    <main>
      <header><button>Share</button></header>
      <div contenteditable="true"></div>
      <article data-message-author-role="user">What is SampleProject?</article>
      <article data-message-author-role="assistant"><p>SampleProject is a local tool.</p></article>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  const { input, submitted } = await setup();
  await collectBrowserQuestion(fakePage(), { ...input, engine: 'chatgpt' }, fast);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].conditions.mode, 'unknown');
  assert.match(submitted[0].conditions.notes, /Personalization toggle: absent \(unverified\)\./);
  assert.equal(submitted[0].raw.tempChatPersonalization, 'absent');

  const contaminated = applyChatgptPersonalizationConditions(
    { mode: 'web_agent_capture', notes: 'DOM capture.' },
    'personalized',
  );
  assert.equal(contaminated.mode, 'temporary_chat_personalized');
  assert.match(contaminated.notes, /contaminated/);
});

test('ChatGPT hands off to human without typing if Personalized temporary chat cannot be switched off', async () => {
  mount(
    `
    <main>
      <header><button id="temp-toggle">Personalized</button></header>
      <div contenteditable="true"></div>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  const { input, submitted } = await setup();
  const page = fakePage();
  await assert.rejects(
    collectBrowserQuestion(page, { ...input, engine: 'chatgpt' }, fast),
    (error) => error.code === 'NEEDS_HUMAN_HANDOFF' && error.handoffReason === 'personalization',
  );
  assert.equal(page.calls.some(([kind]) => kind === 'type'), false);
  assert.equal(submitted.length, 0);
  await assert.rejects(
    ensureUnpersonalizedTemporaryChat(fakePage(), { maxAttempts: 0 }),
    (error) => error.code === 'NEEDS_HUMAN_HANDOFF' && error.handoffReason === 'personalization',
  );
});

test('inspectTempChatPersonalization ignores dropdown buttons and prefers header Personalized over open menu options', () => {
  mount(
    `
    <header><button id="hdr">个性化</button></header>
    <main>
      <div data-radix-popper-content-wrapper>
        <button>不个性化</button>
      </div>
      <div role="menu">
        <button>不个性化</button>
      </div>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  assert.equal(inspectTempChatPersonalization(), 'personalized');
  assert.equal(document.querySelector('[data-opengeo-temp-toggle="1"]')?.id, 'hdr');

  mount(
    `
    <header>
      <button>不个性化</button>
      <button id="still-on">个性化</button>
    </header>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  assert.equal(inspectTempChatPersonalization(), 'personalized');
  assert.equal(document.querySelector('[data-opengeo-temp-toggle="1"]')?.id, 'still-on');
});

test('ensureUnpersonalizedTemporaryChat never returns switched when toggle disappears on retry after Personalized', async () => {
  mount(
    `
    <main>
      <header><button id="temp-toggle">个性化</button></header>
      <div contenteditable="true"></div>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  const page = fakePage();
  page.click = async (selector) => {
    page.calls.push(['click', selector]);
    if (selector === '[data-opengeo-temp-toggle="1"]') {
      document.getElementById('temp-toggle')?.remove();
    }
  };
  await assert.rejects(
    ensureUnpersonalizedTemporaryChat(page, { maxAttempts: 2, waitMs: 0 }),
    (error) => error.code === 'NEEDS_HUMAN_HANDOFF' && error.handoffReason === 'personalization',
  );
});

test('ChatGPT resume never stamps temporary_chat_unpersonalized from post-answer toggle state', async () => {
  mount(
    `
    <main>
      <header><button>不个性化</button></header>
      <article data-message-author-role="user">What is SampleProject?</article>
      <article data-message-author-role="assistant"><p>SampleProject is a local tool.</p></article>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  const { input, submitted } = await setup();
  await collectBrowserQuestion(fakePage(), { ...input, engine: 'chatgpt', resume: true }, fast);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].conditions.mode, 'unknown');
  assert.match(submitted[0].conditions.notes, /resumed_unverified \(unverified\)/);
  assert.equal(submitted[0].raw.tempChatPersonalization, 'resumed_unverified');

  mount(
    `
    <main>
      <header><button>个性化</button></header>
      <article data-message-author-role="user">What is SampleProject?</article>
      <article data-message-author-role="assistant"><p>SampleProject is a local tool.</p></article>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  const contaminatedRun = await setup();
  await collectBrowserQuestion(fakePage(), { ...contaminatedRun.input, engine: 'chatgpt', resume: true }, fast);
  assert.equal(contaminatedRun.submitted[0].conditions.mode, 'temporary_chat_personalized');
  assert.equal(contaminatedRun.submitted[0].raw.tempChatPersonalization, 'personalized');
});

test('ChatGPT handoff retry preserves an unasked blank Temporary Chat tab instead of reloading away manual Unpersonalized switch', async () => {
  assert.equal(matchesOpenChatgptTempChat('https://chatgpt.com/?temporary-chat=true'), true);
  assert.equal(matchesOpenChatgptTempChat('https://chatgpt.com/'), false);
  assert.equal(matchesOpenChatgptTempChat('https://evil.example/?temporary-chat=true'), false);

  mount(
    `
    <main>
      <header><button>不个性化</button></header>
      <div contenteditable="true"></div>
      <div id="turn-reply" hidden>
        <article data-message-author-role="user">What is SampleProject?</article>
        <article data-message-author-role="assistant"><p>SampleProject is a local tool.</p></article>
      </div>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  assert.equal(hasChatgptConversationTurns(), false);
  const blankRun = await setup();
  const blankPage = {
    ...fakePage(),
    url: async () => 'https://chatgpt.com/?temporary-chat=true',
  };
  blankPage.keyboard.press = async (key) => {
    blankPage.calls.push(['press', key]);
    if (key === 'Enter') document.getElementById('turn-reply')?.removeAttribute('hidden');
  };
  await collectBrowserQuestion(blankPage, { ...blankRun.input, engine: 'chatgpt', reuseMatchingPage: true }, fast);
  assert.equal(blankPage.calls.some(([kind]) => kind === 'goto'), false, 'must keep the user-switched blank Temporary Chat tab');
  assert.equal(blankRun.submitted[0].conditions.mode, 'temporary_chat_unpersonalized');
  assert.equal(blankRun.submitted[0].raw.tempChatPersonalization, 'unpersonalized');

  mount(
    `
    <main>
      <header><button>不个性化</button></header>
      <article data-message-author-role="assistant"><p>Previous question answer</p></article>
      <div contenteditable="true"></div>
    </main>`,
    'https://chatgpt.com/?temporary-chat=true',
  );
  assert.equal(hasChatgptConversationTurns(), true);
  const dirtyRun = await setup();
  const dirtyPage = {
    ...fakePage(),
    url: async () => 'https://chatgpt.com/?temporary-chat=true',
  };
  await collectBrowserQuestion(dirtyPage, { ...dirtyRun.input, engine: 'chatgpt', reuseMatchingPage: true }, fast);
  assert.equal(dirtyPage.calls.some(([kind]) => kind === 'goto'), true, 'must navigate to a fresh Temporary Chat when prior turns exist');
});

test('browser-collect.mjs --saved prioritizes raw.collectionMode before legacy collector fallback and enforces model preflight only for model mode', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const cliScript = path.join(repoRoot, 'scripts', 'browser-collect.mjs');
  const capturesDir = path.join(repoRoot, 'data', 'browser-captures');
  await fs.mkdir(capturesDir, { recursive: true });

  const suffix = `${process.pid}-${Date.now()}`;
  const modelCapId = `test-replay-model-${suffix}`;
  const agentCapId = `test-replay-agent-${suffix}`;
  const legacyAgentCapId = `test-replay-legacy-agent-${suffix}`;
  const createdCaptureFiles = [
    path.join(capturesDir, `${modelCapId}.json`),
    path.join(capturesDir, `${modelCapId}.result.json`),
    path.join(capturesDir, `${agentCapId}.json`),
    path.join(capturesDir, `${agentCapId}.result.json`),
    path.join(capturesDir, `${legacyAgentCapId}.json`),
    path.join(capturesDir, `${legacyAgentCapId}.result.json`),
  ];

  const basePayload = {
    projectId: 'p1',
    batchId: 'b1',
    questionId: 'q1',
    query: 'What is SampleProject?',
    language: 'en',
    engine: 'google',
    recordedAt: '2026-12-20T00:00:00.000Z',
    pageUrl: 'https://www.google.com/search?q=SampleProject',
    ...observation,
  };

  // Even if collector were 'agent-dom-capture', explicit collectionMode: 'model' must win and stay 'model'.
  await fs.writeFile(
    path.join(capturesDir, `${modelCapId}.json`),
    JSON.stringify({
      ...basePayload,
      captureId: modelCapId,
      raw: { collector: 'agent-dom-capture', collectionMode: 'model' },
    }),
  );
  await fs.writeFile(
    path.join(capturesDir, `${agentCapId}.json`),
    JSON.stringify({
      ...basePayload,
      captureId: agentCapId,
      raw: { collector: 'dom-capture', collectionMode: 'agent' },
    }),
  );
  await fs.writeFile(
    path.join(capturesDir, `${legacyAgentCapId}.json`),
    JSON.stringify({
      ...basePayload,
      captureId: legacyAgentCapId,
      raw: { collector: 'agent-dom-capture' },
    }),
  );

  let modelConfigured = true;
  let settingsChecks = 0;
  const ingestedBodies = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const reqUrl = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && reqUrl.pathname === '/api/geo/settings') {
      settingsChecks += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ modelConfigured, model: { configured: modelConfigured } }));
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/api/geo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          project: { id: 'p1', name: 'Sample', targetLanguage: 'en' },
          settings: { modelConfigured },
          latestResearch: {
            id: 'b1',
            questions: [{ id: 'q1', decision: 'search_now', en: 'What is SampleProject?', observations: [] }],
          },
        }),
      );
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/api/geo/browser-observations') {
      ingestedBodies.push(body);
      const deferred = body?.analysisMode === 'agent_deferred';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: deferred ? 'needs_review' : 'complete',
          reviewRequired: deferred,
          audit: { analysisStatus: deferred ? 'needs_review' : 'complete', mention: 'yes', citation: 'no' },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const runCli = (cliArgs) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliScript, ...cliArgs], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ status: code, stdout, stderr }));
    });

  try {
    // 1. collectionMode='model' wins over collector='agent-dom-capture' (does NOT attach analysisMode='agent_deferred').
    const r1 = await runCli(['--base', base, '--saved', modelCapId]);
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(ingestedBodies.at(-1)?.analysisMode, undefined);

    // 2. collectionMode='agent' stays 'agent' even with collector='dom-capture' (0 settings checks).
    modelConfigured = false;
    settingsChecks = 0;
    const r2 = await runCli(['--base', base, '--saved', agentCapId]);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(ingestedBodies.at(-1)?.analysisMode, 'agent_deferred');
    assert.equal(settingsChecks, 0, 'agent replay must make 0 model settings checks');

    // 3. Legacy collector='agent-dom-capture' without collectionMode still falls back to 'agent'.
    const r3 = await runCli(['--base', base, '--saved', legacyAgentCapId]);
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(ingestedBodies.at(-1)?.analysisMode, 'agent_deferred');

    // 4. Batch CLI startup in default model mode fails fast with model_not_configured before launching any browser.
    const r4 = await runCli(['--base', base, '--project', 'p1', '--events', 'true', '--driver', 'chrome']);
    assert.equal(r4.status, 1);
    assert.match(r4.stdout, /"type":"failed","reason":"model_not_configured"/);
    assert.doesNotMatch(r4.stdout, /"type":"browser_ready"/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await Promise.all(createdCaptureFiles.map((f) => fs.rm(f, { force: true })));
    await fs.rmdir(capturesDir).catch(() => {});
  }
});
