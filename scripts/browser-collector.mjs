import fs from 'node:fs/promises';
import path from 'node:path';
import { extractAgentObservation } from '../plugin/skills/ai-search-visibility-check/scripts/answer-capture.mjs';
import { resolveCapturedLinks } from '../plugin/skills/ai-search-visibility-check/scripts/quick-check.mjs';

// The browser only does what a person would: open the site, type the question,
// wait for the page to settle and copy what is on screen. Deciding what the page
// shows, where the answer is and which links it cites is the AI page reader's job
// (src/lib/geo/page-reader.ts), so nothing here depends on one site's layout.

// Each failure carries a code so the app can say what went wrong in the reader's language
// (reasons are listed in collect-events.mjs); the message stays the detailed local log.
function taggedError(message, code, extra = {}) {
  const error = new Error(message);
  error.code = code;
  return Object.assign(error, extra);
}

const ENGINES = {
  chatgpt: { label: 'ChatGPT', start: () => 'https://chatgpt.com/?temporary-chat=true', requireSignIn: true },
  google: { label: 'Google', start: (language) => (language === 'en' ? 'https://www.google.com/?hl=en' : 'https://www.google.com/') },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sleepWithSignal = (ms, signal) => {
  if (!signal || ms <= 0) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
};
const jitter = (minMs, maxMs) => sleep(minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1)));

/** Bring a page/tab to the front across Playwright/Chrome and Ego Lite (CDP fallback). */
export async function bringPageToFront(page) {
  if (!page) return;
  if (typeof page.bringToFront === 'function') {
    await page.bringToFront().catch(() => {});
    return;
  }
  if (typeof page.cdp === 'function') {
    await page.cdp('Page.bringToFront').catch(() => {});
  }
}

/** True when a Google tab is already on the exact /search?q= page for this query (e.g. right after Continue). */
export function matchesOpenGoogleQuery(currentUrl, query) {
  if (!currentUrl || !query) return false;
  try {
    const parsed = new URL(String(currentUrl));
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (!/^(?:www\.)?google\.(?:com|[a-z]{2,3}|com?\.[a-z]{2})$/i.test(parsed.hostname)) return false;
    if (parsed.pathname !== '/search') return false;
    const norm = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const target = norm(query);
    if (!target) return false;
    return norm(parsed.searchParams.get('q')) === target;
  } catch {
    return false;
  }
}

export const ENGINE_HOST_PATTERNS = {
  chatgpt: /^https?:\/\/(?:www\.)?chatgpt\.com(?:\/|$)/i,
  google: /^https?:\/\/(?:www\.)?google\.(?:com|[a-z]{2,3}|com?\.[a-z]{2})(?:\/|$)/i,
};

/** Safe URL read that tolerates both sync/async page.url() implementations and sync throws. */
export async function safePageUrl(page) {
  if (!page || typeof page.url !== 'function') return '';
  return Promise.resolve().then(() => page.url()).then((u) => String(u || '')).catch(() => '');
}

/**
 * Bind existing browser pages to engine keys by hostname first (so resumed runs keep
 * the exact unlocked Google or ChatGPT tab even if only 1 engine remains in the queue).
 */
export async function matchPagesToEngines(pages, engineKeys, { preferredEngine = null } = {}) {
  const byEngine = {};
  const remaining = [...pages];
  for (const key of engineKeys) {
    const lookupEngine = key === 'single' ? preferredEngine : key;
    const pat = lookupEngine ? ENGINE_HOST_PATTERNS[lookupEngine] : null;
    if (!pat) continue;
    for (let i = 0; i < remaining.length; i += 1) {
      const u = await safePageUrl(remaining[i]);
      if (pat.test(u)) {
        byEngine[key] = remaining.splice(i, 1)[0];
        break;
      }
    }
  }
  for (const key of engineKeys) {
    if (!byEngine[key] && remaining.length) byEngine[key] = remaining.shift();
  }
  return byEngine;
}

/** Runs in the page. Copies the main content with a [Ln] mark after each link. */
export function capturePage() {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  const secretKey = /^(?:authorization|cookie|set-cookie|password|access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret)$/i;
  // Only the main content: a sidebar can hold the person's own chat titles.
  const root = document.querySelector('main') || document.querySelector('[role="main"]') || document.body;
  const links = [];
  const marks = [];
  for (const anchor of root.querySelectorAll('a[href]')) {
    if (links.length >= 400) break;
    if (!visible(anchor)) continue;
    let url;
    try { url = new URL(anchor.href); } catch { continue; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 16000 ||
      /\s/.test(url.href) || [...url.searchParams.keys()].some((key) => secretKey.test(key))) continue;
    const n = links.length + 1;
    const text = (anchor.getAttribute('aria-label') || anchor.innerText || anchor.textContent || '')
      .replace(/\s+/g, ' ').trim().slice(0, 300);
    links.push({ n, text, url: url.href });
    const mark = document.createElement('span');
    mark.textContent = ` [L${n}]`;
    anchor.after(mark);
    marks.push(mark);
  }
  const findGoogleAiOverviewContainer = () => {
    const boundaryHeadingRe = /^(?:web results|search results|people also ask|discussions and forums|related searches|sponsored|more results|网页搜索结果|搜索结果|大家还在问|相关搜索|赞助商广告)$/i;
    const overviewHeadingRe = /^(?:ai overview|ai 概览)$/i;
    let passedOrganicBoundary = false;
    let headingEl = null;
    for (const el of root.querySelectorAll('h1, h2, h3, [role="heading"], div, span')) {
      if (!visible(el) || el.children.length > 2) continue;
      const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 40) continue;
      if (boundaryHeadingRe.test(t)) {
        passedOrganicBoundary = true;
        continue;
      }
      if (!passedOrganicBoundary && overviewHeadingRe.test(t)) {
        headingEl = el;
        break;
      }
    }
    if (!headingEl) return null;
    const containsOrganicBoundary = (node) => [...node.querySelectorAll('h1, h2, h3, [role="heading"]')].some((h) =>
      visible(h) && boundaryHeadingRe.test((h.innerText || h.textContent || '').replace(/\s+/g, ' ').trim()),
    );
    let container = headingEl.parentElement;
    let best = container;
    while (container && container !== root && container !== document.body) {
      if (containsOrganicBoundary(container)) break;
      best = container;
      container = container.parentElement;
    }
    return best;
  };
  let pageText = '';
  let assistantText = '';
  let aiOverviewText = '';
  let assistantNodeCount = 0;
  let googleAiContainer = null;
  try {
    pageText = root.innerText || root.textContent || '';
    const legacyRoleNodes = [...document.querySelectorAll('[data-message-author-role]')]
      .filter((el) => !(el.parentElement && el.parentElement.closest('[data-message-author-role]')));
    let answerNodes = [];
    if (legacyRoleNodes.length > 0) {
      let lastUser = -1;
      legacyRoleNodes.forEach((el, i) => {
        if (el.getAttribute('data-message-author-role') === 'user') lastUser = i;
      });
      answerNodes = legacyRoleNodes
        .slice(lastUser + 1)
        .filter((el) => el.getAttribute('data-message-author-role') === 'assistant');
    } else {
      const modernNodes = [...document.querySelectorAll('[data-user-message-bubble], [data-chatgpt-assistant-response]')]
        .filter((el) => !(el.parentElement && el.parentElement.closest('[data-user-message-bubble], [data-chatgpt-assistant-response]')));
      let lastUser = -1;
      modernNodes.forEach((el, i) => {
        if (el.hasAttribute('data-user-message-bubble')) lastUser = i;
      });
      answerNodes = modernNodes
        .slice(lastUser + 1)
        .filter((el) => el.hasAttribute('data-chatgpt-assistant-response'));
    }
    assistantNodeCount = answerNodes.length;
    assistantText = answerNodes
      .map((el) => (el.innerText || el.textContent || '').replace(/^\s*ChatGPT\s*(?:said|说)\s*[:：]\s*\n+/i, ''))
      .join('\n\n');
    if (assistantNodeCount === 0) {
      googleAiContainer = findGoogleAiOverviewContainer();
      if (googleAiContainer) {
        aiOverviewText = (googleAiContainer.innerText || googleAiContainer.textContent || '').trim();
      }
    }
  } finally { for (const mark of marks) mark.remove(); }
  const headerText = [...document.querySelectorAll('header')].filter(visible)
    .map((header) => header.innerText || '').join('\n').replace(/[ \t]+/g, ' ').trim().slice(0, 600);
  const signInVisible = [...document.querySelectorAll('a, button, [role="button"]')].some((el) =>
    visible(el) && /^(log in|sign in|登录)$/i.test((el.innerText || el.textContent || '').trim()));
  const citationDrawerLinks = [];
  const drawerSeen = new Set();
  for (const panel of document.querySelectorAll('aside, [role="dialog"], [role="complementary"]')) {
    if (!visible(panel)) continue;
    const headingMatch = [...panel.querySelectorAll('h1, h2, h3, h4, header, [role="heading"]')].some((h) =>
      visible(h) && /^(?:sources|citations|来源|参考资料|引文)(?:\s*\(\d+\)|\s*\d+)?$/i.test((h.innerText || h.textContent || '').replace(/\s+/g, ' ').trim()),
    );
    if (!headingMatch) continue;
    for (const anchor of panel.querySelectorAll('a[href]')) {
      if (citationDrawerLinks.length >= 120) break;
      if (!visible(anchor)) continue;
      let url;
      try { url = new URL(anchor.href); } catch { continue; }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 16000 ||
        /\s/.test(url.href) || [...url.searchParams.keys()].some((key) => secretKey.test(key)) || drawerSeen.has(url.href)) continue;
      drawerSeen.add(url.href);
      const text = (anchor.getAttribute('aria-label') || anchor.innerText || anchor.textContent || '')
        .replace(/\s+/g, ' ').trim().slice(0, 300);
      citationDrawerLinks.push({ text, url: url.href });
    }
  }
  const googleCollapsedSources = Boolean(googleAiContainer) && [...googleAiContainer.querySelectorAll('button, [role="button"]')].some((el) => {
    if (!visible(el) || el.tagName === 'A' || el.closest('a[href]')) return false;
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    return /^(?:show all|全部显示|显示全部)$/i.test(text) ||
      /^(?:show all|显示所有相关结果|显示全部相关结果)/i.test(aria);
  });
  const chatgptCollapsedPills = assistantNodeCount > 0 && [...root.querySelectorAll('[data-chatgpt-assistant-response], [data-message-author-role="assistant"]')]
    .some((node) => [...node.querySelectorAll('button, [role="button"]')].some((el) =>
      visible(el) && /\+\s*\d+$/.test((el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()),
    ));
  const turns = [...root.querySelectorAll('[data-turn-key]')];
  const turnScope = turns.length ? turns[turns.length - 1] : root;
  const chatgptSourcesButtonVisible = assistantNodeCount > 0 && [...turnScope.querySelectorAll('button, [role="button"]')].some((el) => {
    if (!visible(el) || el.disabled || el.tagName === 'A' || el.closest('a[href]') ||
      el.closest('[data-chatgpt-assistant-response], [data-message-author-role="assistant"]')) return false;
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    return /^(?:sources|citations|来源|引用来源)(?:\s*\d+)?$/i.test(text) ||
      /^(?:sources|view sources|citations|来源|查看来源)$/i.test(aria);
  });
  const citationsCollapsed = assistantNodeCount > 0
    ? ((chatgptCollapsedPills || chatgptSourcesButtonVisible) && citationDrawerLinks.length === 0)
    : googleCollapsedSources;
  return {
    pageUrl: document.location.href,
    pageLang: (document.documentElement?.getAttribute('lang') || '').slice(0, 20),
    title: (document.title || '').slice(0, 300),
    headerText,
    pageText: pageText.slice(0, 300000),
    assistantText: assistantText.slice(0, 200000),
    aiOverviewText: aiOverviewText.slice(0, 200000),
    assistantNodeCount,
    links,
    citationDrawerLinks,
    citationsCollapsed,
    signInVisible,
  };
}

/** Runs in the page. Tags the largest visible text box so the driver can click it. */
export function markInputBox() {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  for (const el of document.querySelectorAll('[data-opengeo-input]')) el.removeAttribute('data-opengeo-input');
  const boxes = [...document.querySelectorAll('textarea, [contenteditable="true"], input[type="search"], input[type="text"], input:not([type])')]
    .filter((el) => visible(el) && !el.disabled && !el.readOnly && el.getAttribute('aria-hidden') !== 'true');
  const area = (el) => { const rect = el.getBoundingClientRect(); return rect.width * rect.height; };
  const box = boxes.sort((a, b) => area(b) - area(a))[0];
  if (!box) return false;
  box.setAttribute('data-opengeo-input', '1');
  return true;
}

/** Runs in the page. Whether a visible "Log in" / "Sign in" button is showing. */
export function signInShown() {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  return [...document.querySelectorAll('a, button, [role="button"]')].some((el) =>
    visible(el) && /^(log in|sign in|登录)$/i.test((el.innerText || el.textContent || '').trim()));
}

/**
 * Runs in the page. Inspects ChatGPT's Temporary Chat header switch ("Personalized" / "Unpersonalized",
 * or "个性化" / "不个性化"). Marks the button with data-opengeo-temp-toggle="1" when it is currently
 * personalized so the collector can switch it to unpersonalized without touching account settings.
 */
export function inspectTempChatPersonalization() {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  for (const el of document.querySelectorAll('[data-opengeo-temp-toggle]')) {
    el.removeAttribute('data-opengeo-temp-toggle');
  }
  const menuContainerSelector = '[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]';
  const menuItemRoleRe = /^(?:menuitem|menuitemradio|menuitemcheckbox|option)$/i;
  const headerScopes = [...document.querySelectorAll('header')].filter((el) => !el.closest('nav, aside'));
  const mainScope = document.querySelector('main');
  const scopeGroups = [
    headerScopes,
    mainScope ? [mainScope] : [],
  ];
  const seen = new Set();

  for (const scopes of scopeGroups) {
    const buttons = [];
    for (const scope of scopes) {
      for (const el of scope.querySelectorAll('button, [role="button"]')) {
        if (seen.has(el) || !visible(el) || el.disabled) continue;
        if (el.closest('nav, aside') || el.closest(menuContainerSelector)) continue;
        if (menuItemRoleRe.test(el.getAttribute('role') || '')) continue;
        seen.add(el);
        buttons.push(el);
      }
    }
    // Fail-safe: within a scope, check Personalized before Unpersonalized so an open menu or
    // ambiguous toggle never masks an active Personalized state.
    for (const el of buttons) {
      const label = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (/^(?:personalized|个性化)$/i.test(label)) {
        el.setAttribute('data-opengeo-temp-toggle', '1');
        return 'personalized';
      }
    }
    for (const el of buttons) {
      const label = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (/^(?:unpersonalized|不个性化|非个性化)$/i.test(label)) return 'unpersonalized';
    }
  }
  return 'absent';
}

/** True when a ChatGPT tab is already open on a Temporary Chat URL. */
export function matchesOpenChatgptTempChat(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ''));
    if (url.protocol !== 'https:') return false;
    if (!/^(?:www\.)?(?:chatgpt\.com|chat\.openai\.com)$/i.test(url.hostname)) return false;
    return url.searchParams.get('temporary-chat') === 'true';
  } catch {
    return false;
  }
}

/** Runs in the page. Detects whether a ChatGPT Temporary Chat already contains prior message turns. */
export function hasChatgptConversationTurns() {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  const root = document.querySelector('main') || document.body;
  return [...root.querySelectorAll('[data-message-author-role], [data-chatgpt-assistant-response], [data-user-message-bubble], [data-turn-key], article')].some((el) => visible(el));
}

/**
 * Runs in the page. Tags the visible "Unpersonalized" / "不个性化" menu option inside ChatGPT's
 * Temporary Chat personalization dropdown.
 */
export function markUnpersonalizedTempOption() {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  for (const el of document.querySelectorAll('[data-opengeo-unpersonalized]')) {
    el.removeAttribute('data-opengeo-unpersonalized');
  }
  const matchesOption = (el) => {
    const raw = el.innerText || el.textContent || '';
    const compact = raw.replace(/\s+/g, ' ').trim();
    if (!compact || compact.length > 200) return false;
    const firstLine = raw.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
    if (!/^(?:unpersonalized|不个性化|非个性化)$/i.test(firstLine)) return false;
    // Reject outer menu wrappers that contain both Personalized and Unpersonalized items.
    if (/(?:^|[\s\n])(?:personalized|个性化)(?:$|[\s\n])/i.test(raw)) return false;
    return true;
  };
  const prioritizedSelectors = [
    '[role="menuitem"]',
    '[role="menuitemradio"]',
    '[role="option"]',
    '[data-radix-popper-content-wrapper] button',
    '[data-radix-popper-content-wrapper] div',
  ];
  for (const selector of prioritizedSelectors) {
    const hits = [...document.querySelectorAll(selector)].filter((el) => visible(el) && !el.disabled && matchesOption(el));
    if (!hits.length) continue;
    // Prefer the most specific (smallest text length) element so we click the actual item, not a wrapper.
    hits.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length);
    hits[0].setAttribute('data-opengeo-unpersonalized', '1');
    return true;
  }
  return false;
}

/**
 * Ensures ChatGPT's Temporary Chat header mode is "Unpersonalized" ("不个性化") so the answer does
 * not read account memory or Custom Instructions. Leaves global account settings untouched.
 */
export async function ensureUnpersonalizedTemporaryChat(
  page,
  { maxAttempts = 2, waitMs = 450, signal } = {},
) {
  const initial = await page.evaluate(inspectTempChatPersonalization);
  if (initial === 'unpersonalized' || initial === 'absent') return initial;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) throw taggedError('本轮采集已中止。', 'COLLECT_ABORTED');
    const state = attempt === 1 ? initial : await page.evaluate(inspectTempChatPersonalization);
    if (state === 'unpersonalized') {
      console.log('已自动将 ChatGPT 临时聊天切为「不个性化」（零记忆/零自定义指令）…');
      return 'switched';
    }
    if (state === 'personalized') {
      try {
        await page.click('[data-opengeo-temp-toggle="1"]', { timeout: 5000 });
        if (waitMs > 0) await sleepWithSignal(waitMs, signal);
        if (signal?.aborted) throw taggedError('本轮采集已中止。', 'COLLECT_ABORTED');
        if (await page.evaluate(markUnpersonalizedTempOption)) {
          await page.click('[data-opengeo-unpersonalized="1"]', { timeout: 5000 });
          if (waitMs > 0) await sleepWithSignal(waitMs, signal);
        }
      } catch (error) {
        if (error?.code === 'COLLECT_ABORTED') throw error;
      }
      const after = await page.evaluate(inspectTempChatPersonalization);
      if (after === 'unpersonalized') {
        console.log('已自动将 ChatGPT 临时聊天切为「不个性化」（零记忆/零自定义指令）…');
        return 'switched';
      }
    }
    await page.keyboard?.press?.('Escape').catch(() => {});
    if (waitMs > 0 && attempt < maxAttempts) await sleepWithSignal(waitMs, signal);
  }

  throw taggedError(
    'ChatGPT 临时聊天当前处于「个性化」模式，未能自动切为「不个性化」。请在打开的浏览器窗口把临时聊天右上角切换为「不个性化」后点击继续（不会影响你正常聊天的账号设置）。',
    'NEEDS_HUMAN_HANDOFF',
    { handoffReason: 'personalization' },
  );
}

/**
 * Records the observed ChatGPT Temporary Chat personalization state into structured capture
 * conditions without altering DB schema. If the toggle is absent or unknown, degrades mode
 * to 'unknown' so unverified captures are never mistaken for clean zero-context runs.
 */
export function applyChatgptPersonalizationConditions(conditions, personalizationState) {
  if (!conditions || typeof conditions !== 'object') return conditions;
  const state = personalizationState ?? 'unknown';
  const existingNotes = typeof conditions.notes === 'string' ? conditions.notes.trim() : '';
  let mode = conditions.mode;
  let noteSuffix;
  if (state === 'unpersonalized' || state === 'switched') {
    mode = conditions.mode === 'temporary_chat' ? 'temporary_chat_unpersonalized' : conditions.mode;
    noteSuffix = `Personalization toggle: ${state}.`;
  } else if (state === 'personalized') {
    mode = 'temporary_chat_personalized';
    noteSuffix = 'Personalization toggle: personalized (contaminated).';
  } else {
    mode = 'unknown';
    noteSuffix = `Personalization toggle: ${state} (unverified).`;
  }
  return {
    ...conditions,
    mode,
    notes: existingNotes ? `${existingNotes} ${noteSuffix}` : noteSuffix,
  };
}

/** Runs in the page. How much main text there is, and whether a Stop/Generating control is showing. */
export function pageActivity() {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  const root = document.querySelector('main') || document.querySelector('[role="main"]') || document.body;
  const busy = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label], [role="progressbar"][aria-label]')]
    .some((el) => visible(el) && /\bstop\b|停止|generating|生成中/i.test(el.getAttribute('aria-label') || ''));
  return { length: (root.innerText || root.textContent || '').length, busy };
}

/** Wait until the page has stopped changing for a while. The AI reader still has the final say. */
export async function waitForQuietPage(page, { minMs = 8000, quietMs = 6000, maxMs = 180000, pollMs = 2000, signal } = {}) {
  const started = Date.now();
  let last = -1;
  let quietSince = Date.now();
  while (Date.now() - started < maxMs) {
    if (signal?.aborted) return false;
    await sleepWithSignal(pollMs, signal);
    if (signal?.aborted) return false;
    const { length, busy } = await page.evaluate(pageActivity);
    if (busy || length !== last) {
      last = length;
      quietSince = Date.now();
      continue;
    }
    if (Date.now() - started >= minMs && Date.now() - quietSince >= quietMs) return true;
  }
  return false;
}

async function askQuestion(page, query, humanPause, { maxAttempts = 3, retryMs = 1200 } = {}) {
  let clicked = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (await page.evaluate(markInputBox)) {
      try {
        await page.click('[data-opengeo-input="1"]', { timeout: 5000 });
        clicked = true;
        break;
      } catch {
        // SPA hydration (e.g. React/ProseMirror) can replace the node or drop the temporary attribute; re-mark and retry.
      }
    }
    if (attempt < maxAttempts && retryMs > 0) await sleep(retryMs);
  }
  if (!clicked) return false;
  if (humanPause) await jitter(500, 1100);
  await page.keyboard.insertText(query);
  if (humanPause) await jitter(600, 1300);
  await page.keyboard.press('Enter');
  return true;
}

async function fetchLocal(url, init, retries = 1, externalSignal) {
  let lastError;
  for (let i = 0; i <= retries; i += 1) {
    if (externalSignal?.aborted) throw taggedError('本轮采集已中止。', 'COLLECT_ABORTED');
    try {
      return await fetch(url, init);
    } catch (error) {
      if (externalSignal?.aborted) throw taggedError('本轮采集已中止。', 'COLLECT_ABORTED');
      lastError = error;
      if (i < retries) await sleep(1500);
    }
  }
  const cause = lastError?.cause?.code || lastError?.cause?.message || '';
  const detail = cause ? ` (${cause})` : '';
  throw taggedError(`${lastError?.message ?? 'fetch failed'}${detail}`, 'APP_UNREACHABLE');
}

async function readPage(input, snapshot, attempt, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(240000);
  const signal = externalSignal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([timeoutSignal, externalSignal])
    : timeoutSignal;
  const pageCapture = {
    pageUrl: snapshot.pageUrl,
    title: snapshot.title,
    headerText: snapshot.headerText,
    pageText: snapshot.pageText,
    links: snapshot.links,
    signInVisible: snapshot.signInVisible,
  };
  const response = await fetchLocal(`${input.base}/api/geo/browser-pages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: input.base },
    body: JSON.stringify({ projectId: input.projectId, batchId: input.batchId, questionId: input.questionId,
      captureId: input.captureId, attempt, query: input.query, language: input.language, engine: input.engine, ...pageCapture }),
    signal,
  }, 1, externalSignal);
  const reading = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw taggedError(`AI 读取页面未完成：${reading.error ?? response.status}`,
      reading.code === 'model_not_configured' ? 'MODEL_NOT_CONFIGURED' : 'PAGE_READ_FAILED');
  }
  return reading;
}

/** Runs in the page. Marks a safe, non-link citation expansion control inside Google AI Overview or ChatGPT's turn toolbar. */
export function markCitationExpandControl(engine) {
  const visible = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true);
  for (const el of document.querySelectorAll('[data-opengeo-expand]')) el.removeAttribute('data-opengeo-expand');
  const root = document.querySelector('main') || document.querySelector('[role="main"]') || document.body;
  if (engine === 'google') {
    const boundaryHeadingRe = /^(?:web results|search results|people also ask|discussions and forums|related searches|sponsored|more results|网页搜索结果|搜索结果|大家还在问|相关搜索|赞助商广告)$/i;
    const overviewHeadingRe = /^(?:ai overview|ai 概览)$/i;
    let passedOrganicBoundary = false;
    let headingEl = null;
    for (const el of root.querySelectorAll('h1, h2, h3, [role="heading"], div, span')) {
      if (!visible(el) || el.children.length > 2) continue;
      const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 40) continue;
      if (boundaryHeadingRe.test(t)) {
        passedOrganicBoundary = true;
        continue;
      }
      if (!passedOrganicBoundary && overviewHeadingRe.test(t)) {
        headingEl = el;
        break;
      }
    }
    if (!headingEl) return null;
    const containsOrganicBoundary = (node) => [...node.querySelectorAll('h1, h2, h3, [role="heading"]')].some((h) =>
      visible(h) && boundaryHeadingRe.test((h.innerText || h.textContent || '').replace(/\s+/g, ' ').trim()),
    );
    let container = headingEl.parentElement;
    let aiScope = container;
    while (container && container !== root && container !== document.body) {
      if (containsOrganicBoundary(container)) break;
      aiScope = container;
      container = container.parentElement;
    }
    if (!aiScope) return null;
    const controls = [...aiScope.querySelectorAll('button, [role="button"]')]
      .filter((el) => visible(el) && !el.disabled && el.tagName !== 'A' && !el.closest('a[href]'));
    const showAll = controls.find((el) => {
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      return /^(?:show all|全部显示|显示全部)$/i.test(text) ||
        /^(?:show all|显示所有相关结果|显示全部相关结果)/i.test(aria);
    });
    if (!showAll) return null;
    showAll.setAttribute('data-opengeo-expand', '1');
    return 'google_show_all';
  }
  if (engine === 'chatgpt') {
    const turns = [...root.querySelectorAll('[data-turn-key]')];
    const scope = turns.length ? turns[turns.length - 1] : root;
    const controls = [...scope.querySelectorAll('button, [role="button"]')]
      .filter((el) => visible(el) && !el.disabled && el.tagName !== 'A' && !el.closest('a[href]') &&
        !el.closest('[data-chatgpt-assistant-response], [data-message-author-role="assistant"]'));
    const sourcesBtn = controls.find((el) => {
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      return /^(?:sources|citations|来源|引用来源)(?:\s*\d+)?$/i.test(text) ||
        /^(?:sources|view sources|citations|来源|查看来源)$/i.test(aria);
    });
    if (!sourcesBtn) return null;
    sourcesBtn.setAttribute('data-opengeo-expand', '1');
    return 'chatgpt_sources';
  }
  return null;
}

/** Gently expands a collapsed citation list (Google "Show all" / ChatGPT bottom "Sources") without clicking external links. */
export async function expandCitationPanel(page, engine, { waitMs = 1200, signal } = {}) {
  try {
    if (signal?.aborted) return false;
    const kind = await page.evaluate(markCitationExpandControl, engine);
    if (typeof kind !== 'string' || !kind) return false;
    if (signal?.aborted) return false;
    await page.click('[data-opengeo-expand="1"]', { timeout: 4000 });
    if (waitMs > 0) await sleepWithSignal(waitMs, signal);
    return true;
  } catch {
    return false;
  }
}

/** `onStage` hears 'waiting' once the question is asked and 'saving' once an answer is in hand. */
export async function collectBrowserQuestion(
  task,
  input,
  { maxReads = 5, quiet = {}, onStage, deferSubmit = false, withInputLock, onQuestionAsked, signal, skipBringToFront = false } = {},
) {
  const checkAborted = () => {
    if (signal?.aborted) throw taggedError('本轮采集已中止。', 'COLLECT_ABORTED');
  };
  const directory = path.join(input.root, 'data', 'browser-captures');
  const captureFile = path.join(directory, `${input.captureId}.json`);
  try {
    const prior = JSON.parse(await fs.readFile(captureFile, 'utf8'));
    if (prior.projectId !== input.projectId || prior.batchId !== input.batchId || prior.questionId !== input.questionId ||
      prior.query !== input.query || prior.engine !== input.engine || prior.language !== input.language) throw new Error('采集编号已对应其他问题。');
    const replayPayload = input.optimizationRunId ? { ...prior, optimizationRunId: input.optimizationRunId } : prior;
    if (deferSubmit) return { deferred: true, captureFile, payload: replayPayload };
    onStage?.('saving');
    return submitBrowserCapture(input, replayPayload);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }

  const engine = ENGINES[input.engine];
  if (!engine) throw new Error(`不支持的平台：${input.engine}`);
  const page = typeof task.page === 'function' ? task.page('p1') : task;
  const runInput = typeof withInputLock === 'function' ? withInputLock : (fn) => fn();
  console.log('正在浏览器采集这一题…');
  checkAborted();
  let reusedOpenPage = false;
  let tempChatPersonalization = null;
  if (!input.resume && input.reuseMatchingPage && input.engine === 'google') {
    const currentUrl = await safePageUrl(page);
    if (matchesOpenGoogleQuery(currentUrl, input.query)) {
      reusedOpenPage = true;
      console.log('检测到 Google 标签页已在当前问题结果页，直接读取回答（不重复搜索）…');
      onQuestionAsked?.();
    }
  }
  if (!input.resume && !reusedOpenPage) {
    await runInput(async () => {
      checkAborted();
      if (!skipBringToFront) await bringPageToFront(page);
      let reusedChatgptTempPage = false;
      if (input.reuseMatchingPage && input.engine === 'chatgpt') {
        const currentUrl = await safePageUrl(page);
        if (matchesOpenChatgptTempChat(currentUrl) && !(await page.evaluate(hasChatgptConversationTurns))) {
          reusedChatgptTempPage = true;
          console.log('检测到 ChatGPT 临时聊天空标签页已就绪，保留当前页面状态继续提问…');
        }
      }
      if (!reusedChatgptTempPage) {
        await page.goto(engine.start(input.language));
        await sleep(quiet.settleMs ?? (input.humanPause ? 2500 : 1500));
        checkAborted();
      }
      if (engine.requireSignIn && (await page.evaluate(signInShown))) {
        throw taggedError(`${engine.label} 需要先登录账号，请在打开的浏览器窗口登录后点击继续。`, 'NEEDS_HUMAN_HANDOFF', { handoffReason: 'sign_in' });
      }
      if (input.engine === 'chatgpt') {
        const toggleWaitMs = quiet.toggleWaitMs ?? (quiet.settleMs === 0 ? 0 : (input.humanPause ? 500 : 350));
        tempChatPersonalization = await ensureUnpersonalizedTemporaryChat(page, { waitMs: toggleWaitMs, signal });
      }
      if (!(await askQuestion(page, input.query, input.humanPause, { retryMs: quiet.inputRetryMs ?? quiet.retryMs ?? 1200 }))) {
        console.log('页面上没有可点击的输入框，交给 AI 判断页面状态…');
      }
      onQuestionAsked?.();
    });
  } else if (input.engine === 'chatgpt') {
    // Resuming an already-generated ChatGPT answer cannot prove the prompt was sent unpersonalized;
    // preserve confirmed contamination if still visible, otherwise mark unverified.
    const postAnswerState = await page.evaluate(inspectTempChatPersonalization);
    tempChatPersonalization = postAnswerState === 'personalized' ? 'personalized' : 'resumed_unverified';
  }
  checkAborted();

  onStage?.('waiting');
  const agentMode = input.mode === 'agent';
  let lastNote = '';
  for (let attempt = 1; attempt <= maxReads; attempt += 1) {
    checkAborted();
    const firstMinMs = input.resume || reusedOpenPage ? 2000 : 8000;
    const quietSettled = await waitForQuietPage(page, { ...(attempt === 1 ? { minMs: firstMinMs, maxMs: 180000 } : { minMs: 2000, maxMs: 45000 }), ...quiet, signal });
    checkAborted();
    if (quietSettled) {
      const expandWaitMs = quiet.expandWaitMs ?? (quiet.settleMs === 0 ? 0 : 1200);
      await expandCitationPanel(page, input.engine, { waitMs: expandWaitMs, signal });
      checkAborted();
    }
    const snapshot = await page.evaluate(capturePage);
    checkAborted();
    let reading;
    if (agentMode) {
      let resolvedLinks = snapshot.links ?? [];
      let resolvedDrawerLinks = Array.isArray(snapshot.citationDrawerLinks) ? snapshot.citationDrawerLinks : [];
      try {
        resolvedLinks = await resolveCapturedLinks(resolvedLinks, { maxResolve: 40 });
        if (resolvedDrawerLinks.length) {
          resolvedDrawerLinks = await resolveCapturedLinks(resolvedDrawerLinks, { maxResolve: 40 });
        }
      } catch {
        // Keep raw captured links if optional redirect resolution fails.
      }
      reading = extractAgentObservation({
        engine: input.engine,
        query: input.query,
        language: input.language,
        snapshot: resolvedDrawerLinks.length ? { ...snapshot, citationDrawerLinks: resolvedDrawerLinks } : snapshot,
        quietSettled: Boolean(quietSettled),
        resolvedLinks,
      });
      reading.resolvedLinks = resolvedLinks;
    } else {
      reading = await readPage(input, snapshot, attempt, signal);
    }
    checkAborted();
    if (reading.state === 'not_finished') {
      lastNote = reading.message ?? '';
      console.log(agentMode ? '页面尚未稳定或未检测到完整回答节点，稍等后再读…' : 'AI 判断回答还没生成完，稍等后再读…');
      await sleepWithSignal(quiet.retryMs ?? 8000, signal);
      checkAborted();
      continue;
    }
    if (reading.state === 'robot_check') {
      throw taggedError(`${engine.label} 需要人工验证：请在浏览器窗口里完成“我不是机器人”检查后点击继续。未把这次搜索记为零。`, 'NEEDS_HUMAN_HANDOFF', { handoffReason: 'robot_check' });
    }
    if (reading.state === 'login_required') {
      throw taggedError(`${engine.label} 需要先登录，请在打开的浏览器窗口登录后点击继续。`, 'NEEDS_HUMAN_HANDOFF', { handoffReason: 'sign_in' });
    }
    if (reading.state !== 'answer' && reading.state !== 'no_ai_answer') {
      throw taggedError(`没有取得可用回答：${reading.message ?? reading.error ?? '页面状态未知'}`, 'NO_ANSWER');
    }
    const observationConditions =
      input.engine === 'chatgpt'
        ? applyChatgptPersonalizationConditions(reading.observation?.conditions, tempChatPersonalization)
        : reading.observation?.conditions;
    const payload = {
      projectId: input.projectId, batchId: input.batchId, questionId: input.questionId,
      ...(input.optimizationRunId ? { optimizationRunId: input.optimizationRunId } : {}),
      query: input.query, language: input.language, engine: input.engine, captureId: input.captureId,
      recordedAt: new Date().toISOString(), pageUrl: snapshot.pageUrl,
      ...reading.observation,
      ...(observationConditions ? { conditions: observationConditions } : {}),
      raw: {
        collector: agentMode ? 'agent-dom-capture' : 'ai-page-reader',
        collectionMode: agentMode ? 'agent' : 'model',
        attempt,
        reader: reading.reader,
        resolvedLinks: reading.resolvedLinks ?? [],
        ...(input.engine === 'chatgpt' ? { tempChatPersonalization: tempChatPersonalization ?? 'unknown' } : {}),
      },
    };
    if (payload.entryType === 'web_answer' && !payload.answerText?.trim()) throw taggedError('没有取得完整的可读回答，未提交空结果。', 'NO_ANSWER');
    // Recoverable local copy first; the app then stores it as immutable evidence.
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(captureFile, JSON.stringify(payload, null, 2), { mode: 0o600, flag: 'wx' });
    if (deferSubmit) return { deferred: true, captureFile, payload };
    onStage?.('saving');
    return submitBrowserCapture(input, payload);
  }
  throw taggedError(`回答一直没有生成完，已停止等待：${lastNote || '页面没有稳定下来。'}`, 'ANSWER_TIMEOUT');
}

export async function submitBrowserCapture(input, payload) {
  const directory=path.join(input.root,'data','browser-captures');
  const captureFile=path.join(directory,`${payload.captureId}.json`);
  const agentMode = input.mode === 'agent';
  console.log(agentMode ? '回答已采集，正在免模型入库（待订阅 Agent 审核）…' : '回答已采集，正在自动分析并保存…');
  const wireBody = agentMode ? { ...payload, analysisMode: 'agent_deferred' } : payload;
  const response=await fetchLocal(`${input.base}/api/geo/browser-observations`,{
    method:'POST',headers:{'Content-Type':'application/json',Origin:input.base},body:JSON.stringify(wireBody),
    signal:AbortSignal.timeout(300000),
  });
  const saved=await response.json();
  if (!response.ok) throw taggedError(`入库未完成：${saved.error ?? response.status}。原文已保存在 ${captureFile}，可直接重试入库，无需重搜。`, 'SAVE_FAILED');
  await fs.writeFile(path.join(directory,`${payload.captureId}.result.json`),JSON.stringify(saved,null,2),{mode:0o600});
  console.log(JSON.stringify({captureId:payload.captureId,status:saved.status,analysis:saved.audit?.analysisStatus,
    model:saved.audit?.analysisModel,reasoning:saved.audit?.reasoningEffort,
    mention:saved.audit?.mention,citation:saved.audit?.citation,
    ...(agentMode ? { analysisMode: saved.analysisMode ?? 'agent_deferred', reviewRequired: Boolean(saved.reviewRequired) } : {}),
    overview:saved.batch?.overviewMetrics?.[`${payload.language}:${payload.engine}`]},null,2));
  if (agentMode) {
    return { ...saved, reviewPending: Boolean(saved.reviewRequired) };
  }
  if (saved.audit?.analysisStatus === 'failed') throw taggedError('回答已入库，但模型分析失败；判断保留待核实，可重试分析。', 'REVIEW_PENDING');
  if (saved.status === 'needs_review' || saved.audit?.analysisStatus === 'needs_review') throw taggedError('回答已入库，但审核仍待核实；请核对证据后再结束采集。', 'REVIEW_PENDING');
  return saved;
}
