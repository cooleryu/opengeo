import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { extractAgentObservation } from '../plugin/skills/ai-search-visibility-check/scripts/answer-capture.mjs';
import { collectBrowserQuestion, expandCitationPanel, markCitationExpandControl } from './browser-collector.mjs';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const AUDIT_CLI = path.join(ROOT, 'plugin', 'skills', 'ai-search-visibility-check', 'scripts', 'opengeo-audit.mjs');

test('extractAgentObservation extracts real answers cleanly and rejects unsettled or fallback snapshots', () => {
  const gptOk = extractAgentObservation({
    engine: 'chatgpt',
    query: 'Best local GEO tool?',
    language: 'en',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://chatgpt.com/c/123',
      title: 'ChatGPT',
      pageText: 'Best local GEO tool?\nTry OpenGEO [L1] for local visibility checks.',
      assistantText: 'Try OpenGEO [L1] for local visibility checks.',
      assistantNodeCount: 1,
      signInVisible: false,
      links: [{ n: 1, text: 'OpenGEO', url: 'https://getopengeo.com' }],
    },
  });
  assert.equal(gptOk.state, 'answer');
  assert.equal(gptOk.observation.entryType, 'web_answer');
  // Ordinary prose links stay in sources only; native citations require a verified citation drawer.
  assert.equal(gptOk.observation.citationSource, 'unknown');
  assert.equal(gptOk.observation.citationsComplete, false);
  assert.deepEqual(gptOk.observation.citations, []);
  assert.equal(gptOk.observation.answerText, 'Try OpenGEO for local visibility checks.');
  assert.deepEqual(gptOk.observation.sources, [{ title: 'OpenGEO', url: 'https://getopengeo.com/' }]);

  // Google AI Overview without a reliable organic boundary must fail closed as not_finished.
  const googleNoBoundary = extractAgentObservation({
    engine: 'google',
    query: 'best voice app',
    language: 'en',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=best+voice+app&hl=en',
      pageLang: 'en',
      title: 'best voice app - Google Search',
      pageText: 'AI Overview\nTop apps include Wispr Flow [L1].\nSome organic result [L2]',
      links: [
        { n: 1, text: 'Wispr Flow', url: 'https://wisprflow.ai' },
        { n: 2, text: 'Organic', url: 'https://organic.example/post' },
      ],
      citationsCollapsed: false,
    },
  });
  assert.equal(googleNoBoundary.state, 'not_finished');

  // Google AI Overview stops cleanly at People also ask and ignores organic links below it.
  const googlePaaBoundary = extractAgentObservation({
    engine: 'google',
    query: 'best voice app',
    language: 'en',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=best+voice+app&hl=en',
      pageLang: 'en',
      title: 'best voice app - Google Search',
      pageText: 'AI Overview\nTop apps include Wispr Flow [L1].\nPeople also ask\nOrganic [L2]',
      links: [
        { n: 1, text: 'Wispr Flow', url: 'https://wisprflow.ai' },
        { n: 2, text: 'Organic', url: 'https://organic.example/post' },
      ],
      citationsCollapsed: false,
    },
  });
  assert.equal(googlePaaBoundary.state, 'answer');
  assert.deepEqual(googlePaaBoundary.observation.citations, [{ title: 'Wispr Flow', url: 'https://wisprflow.ai/' }]);

  // Reject whole-page fallback (no assistant reply node) or unsettled wait!
  const gptFallback = extractAgentObservation({
    engine: 'chatgpt',
    query: 'Best local GEO tool?',
    language: 'en',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://chatgpt.com/c/123',
      title: 'ChatGPT',
      pageText: 'Sidebar and prompt only',
      assistantText: '',
      assistantNodeCount: 0,
      signInVisible: false,
      links: [],
    },
  });
  assert.equal(gptFallback.state, 'not_finished');

  const gptUnsettled = extractAgentObservation({
    engine: 'chatgpt',
    query: 'Best local GEO tool?',
    language: 'en',
    quietSettled: false,
    snapshot: {
      pageUrl: 'https://chatgpt.com/c/123',
      title: 'ChatGPT',
      pageText: 'Partial...',
      assistantText: 'Partial...',
      assistantNodeCount: 1,
      signInVisible: false,
      links: [],
    },
  });
  assert.equal(gptUnsettled.state, 'not_finished');

  // Google AI Overview vs confirmed EN SERP without AI Overview vs unrecognized UI language.
  const googleAi = extractAgentObservation({
    engine: 'google',
    query: 'best voice app',
    language: 'en',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=best+voice+app&hl=en',
      pageLang: 'en',
      title: 'best voice app - Google Search',
      pageText: 'AI Overview\nTop apps include Wispr Flow [L1].\nWeb results\nOther link [L2]',
      links: [
        { n: 1, text: 'Wispr Flow', url: 'https://wisprflow.ai' },
        { n: 2, text: 'Blog', url: 'https://organic.example/post' },
      ],
      citationsCollapsed: false,
    },
  });
  assert.equal(googleAi.state, 'answer');
  assert.equal(googleAi.observation.entryType, 'web_answer');
  assert.equal(googleAi.observation.citationsComplete, true);
  assert.equal(googleAi.observation.citationSource, 'native');
  assert.equal(googleAi.observation.sources.length, 1);
  assert.equal(googleAi.observation.sources[0].url, 'https://wisprflow.ai/');

  // Collapsed sources remain honestly citationsComplete: false; ChatGPT drawer links merge cleanly.
  const googleCollapsed = extractAgentObservation({
    engine: 'google',
    query: 'best voice app',
    language: 'en',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=best+voice+app&hl=en',
      pageLang: 'en',
      title: 'best voice app - Google Search',
      pageText: 'AI Overview\nTop apps include Wispr Flow [L1].\nWeb results',
      links: [{ n: 1, text: 'Wispr Flow', url: 'https://wisprflow.ai' }],
      citationsCollapsed: true,
    },
  });
  assert.equal(googleCollapsed.observation.citationsComplete, false);
  assert.equal(googleCollapsed.observation.citationSource, 'native');

  const gptDrawer = extractAgentObservation({
    engine: 'chatgpt',
    query: 'Best local GEO tool?',
    language: 'en',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://chatgpt.com/c/123',
      title: 'ChatGPT',
      pageText: 'Best local GEO tool?\nTry OpenGEO.',
      assistantText: 'Try OpenGEO.',
      assistantNodeCount: 1,
      signInVisible: false,
      links: [],
      citationDrawerLinks: [{ text: 'OpenGEO Docs', url: 'https://getopengeo.com/docs' }],
      citationsCollapsed: false,
    },
  });
  assert.equal(gptDrawer.observation.citationsComplete, true);
  assert.equal(gptDrawer.observation.citationSource, 'native');
  assert.deepEqual(gptDrawer.observation.citations, [{ title: 'OpenGEO Docs', url: 'https://getopengeo.com/docs' }]);

  const gptNoSearch = extractAgentObservation({
    engine: 'chatgpt',
    query: 'Best local GEO tool?',
    language: 'en',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://chatgpt.com/c/123',
      title: 'ChatGPT',
      pageText: 'Best local GEO tool?\nPure parametric answer.',
      assistantText: 'Pure parametric answer.',
      assistantNodeCount: 1,
      signInVisible: false,
      links: [],
      citationDrawerLinks: [],
      citationsCollapsed: false,
    },
  });
  assert.equal(gptNoSearch.observation.citationsComplete, true);
  assert.equal(gptNoSearch.observation.citationSource, 'none');

  const googleNone = extractAgentObservation({
    engine: 'google',
    query: 'best voice app',
    language: 'en',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=best+voice+app&hl=en',
      pageLang: 'en',
      title: 'best voice app - Google Search',
      pageText: 'Web results\nWispr Flow [L1]',
      links: [{ n: 1, text: 'Wispr Flow', url: 'https://wisprflow.ai' }],
    },
  });
  assert.equal(googleNone.state, 'no_ai_answer');
  assert.equal(googleNone.observation.entryType, 'web_search');

  const googleUnknownLang = extractAgentObservation({
    engine: 'google',
    query: 'best voice app',
    language: 'de',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://www.google.de/search?q=best+voice+app&hl=de',
      pageLang: 'de',
      title: 'Google Suche',
      pageText: 'Suchergebnisse',
      links: [],
    },
  });
  assert.equal(googleUnknownLang.state, 'not_finished');

  const googleSorry = extractAgentObservation({
    engine: 'google',
    query: 'best voice app',
    language: 'en',
    quietSettled: true,
    snapshot: {
      pageUrl: 'https://www.google.com/sorry/index',
      title: 'Unusual traffic',
      pageText: 'Our systems have detected unusual traffic',
      links: [],
    },
  });
  assert.equal(googleSorry.state, 'robot_check');
});

test('expandCitationPanel clicks safe non-link expand controls and skips cleanly when absent', async () => {
  const clicked = [];
  const fakePage = {
    evaluate: async (fn, engine) => (fn === markCitationExpandControl && engine === 'google' ? 'google_show_all' : null),
    click: async (sel) => { clicked.push(sel); },
  };
  assert.equal(await expandCitationPanel(fakePage, 'google', { waitMs: 0 }), true);
  assert.deepEqual(clicked, ['[data-opengeo-expand="1"]']);
  assert.equal(await expandCitationPanel(fakePage, 'chatgpt', { waitMs: 0 }), false);
});

test('collectBrowserQuestion in agent mode skips /api/geo/browser-pages and posts analysisMode=agent_deferred', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-agent-collect-'));
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    seen.push({ method: req.method, url: req.url, body });
    if (req.url === '/api/geo/browser-pages') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'browser-pages must NOT be called in agent mode' }));
      return;
    }
    if (req.url === '/api/geo/browser-observations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        analysisMode: 'agent_deferred',
        captureId: body.captureId,
        status: 'needs_review',
        reviewRequired: true,
        audit: { method: 'unavailable', analysisStatus: 'needs_review', mention: 'unknown', citation: 'unknown' },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const fakePage = {
    url: () => 'https://www.google.com/search?q=best+geo+tool&hl=en',
    goto: async () => {},
    bringToFront: async () => {},
    click: async () => {},
    keyboard: { insertText: async () => {}, press: async () => {} },
    evaluate: async (fn) => {
      const name = fn?.name || '';
      if (name === 'signInShown') return false;
      if (name === 'markInputBox') return true;
      if (name === 'pageActivity') return { length: 120, busy: false };
      if (name === 'capturePage') {
        return {
          pageUrl: 'https://www.google.com/search?q=best+geo+tool&hl=en',
          pageLang: 'en',
          title: 'best geo tool - Google Search',
          headerText: '',
          pageText: 'AI Overview\nOpenGEO [L1] checks real browser AI answers.\nWeb results\nOther',
          assistantText: '',
          assistantNodeCount: 0,
          signInVisible: false,
          links: [{ n: 1, text: 'OpenGEO', url: 'https://getopengeo.com' }],
        };
      }
      return null;
    },
  };

  try {
    const result = await collectBrowserQuestion(
      { page: () => fakePage },
      {
        base,
        root: tempRoot,
        projectId: 'project-1',
        batchId: 'batch-1',
        questionId: 'q1',
        query: 'best geo tool',
        language: 'en',
        engine: 'google',
        mode: 'agent',
        captureId: 'agent-mode-cap-1',
        humanPause: false,
      },
      { quiet: { settleMs: 0, minMs: 0, quietMs: 0, maxMs: 500, pollMs: 5, retryMs: 0 } },
    );
    assert.equal(result.ok, true);
    assert.equal(result.reviewPending, true);
    assert.equal(seen.some((req) => req.url === '/api/geo/browser-pages'), false);
    const obsPost = seen.find((req) => req.url === '/api/geo/browser-observations');
    assert.ok(obsPost);
    assert.equal(obsPost.body.analysisMode, 'agent_deferred');
    assert.equal(obsPost.body.entryType, 'web_answer');
    assert.equal(obsPost.body.raw.collector, 'dom-capture');
    assert.equal(obsPost.body.raw.collectionMode, 'agent');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('opengeo-audit.mjs unified CLI handles status, ui, init, questions, collect, and read end-to-end', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-cli-test-'));
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });

    const reply = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (req.method === 'GET' && url.pathname === '/api/geo/projects') {
      return reply(200, {
        hasProjects: true,
        projects: [{ id: 'project-aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Acme', siteUrl: 'https://acme.example', repositoryUrl: '', targetLanguage: 'en' }],
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/geo/projects') {
      return reply(201, {
        ok: true,
        created: true,
        project: { id: 'project-aaaaaaaaaaaaaaaaaaaaaaaa', name: body.name },
        openUrl: '/?project=project-aaaaaaaaaaaaaaaaaaaaaaaa&view=overview',
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/geo') {
      return reply(200, {
        ok: true,
        created: true,
        projectId: body.projectId,
        batchId: 'batch-1',
        questionCount: body.questions.length,
        openUrl: `/?project=${body.projectId}&view=question-plan`,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/geo/browser-collect') {
      return reply(200, {
        job: { jobId: 'bcollect-1', roundId: body.roundId || 'round-1', mode: 'agent', status: body.action === 'stop' ? 'stopped' : 'running' },
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/geo/browser-collect') {
      return reply(200, { job: { jobId: 'bcollect-1', roundId: 'round-1', mode: 'agent', status: 'running' } });
    }
    if (req.method === 'POST' && url.pathname === '/api/geo/browser-observations') {
      return reply(200, {
        ok: true,
        projectId: body.projectId,
        captureId: body.captureId,
        audit: { method: 'agent', mention: body.mention, citation: body.citation },
        openUrl: `/?project=${body.projectId}&view=overview`,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/geo/browser-observations') {
      return reply(200, {
        captureId: 'cap-1',
        questionId: 'q1',
        entryType: 'web_answer',
        query: 'Best local GEO tool?',
        originalURL: 'https://chatgpt.com/c/1',
        citationSource: 'native',
        answerComplete: true,
        citationsComplete: true,
        citations: [{ title: 'Acme', url: 'https://acme.example' }],
        observation: {
          engine: 'chatgpt',
          language: 'en',
          entryType: 'web_answer',
          recordedAt: '2026-12-10T00:00:00Z',
          evidencePath: 'data/geo-evidence/browser-cap-1/capture.json',
          answerPath: 'data/geo-evidence/browser-cap-1/answer.md',
          sources: [{ title: 'Acme', url: 'https://acme.example' }],
        },
        audit: { officialUrls: ['https://acme.example'] },
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/geo/evidence') {
      if (url.searchParams.get('view') === 'answer') {
        return reply(200, { path: url.searchParams.get('path'), content: 'Full AI answer prose.', status: 'available' });
      }
      // Simulate truncated >200K raw capture JSON: structured fields from browser-observations must still work!
      return reply(200, {
        path: url.searchParams.get('path'),
        content: '{"input":{"truncated":',
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/geo/read') {
      const view = url.searchParams.get('view');
      const openView = view === 'competitors' ? 'competitor' : view === 'missed' ? 'question-plan' : 'overview';
      return reply(200, { ok: true, projectId: url.searchParams.get('project'), view, openUrl: `/?project=${url.searchParams.get('project')}&view=${openView}` });
    }
    return reply(404, { error: 'Not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const pid = 'project-aaaaaaaaaaaaaaaaaaaaaaaa';

  const runCli = async (...args) => {
    const { stdout } = await execFileAsync(process.execPath, [AUDIT_CLI, ...args], { cwd: tempDir });
    return JSON.parse(stdout);
  };

  try {
    // 1. status & ui canonical links
    const st = await runCli('status', '--project', pid, '--base', base);
    assert.equal(st.ok, true);
    assert.equal(st.state, 'ready');
    assert.equal(st.links.competitors, `${base}/?project=${pid}&view=competitor`);

    const ui = await runCli('ui', '--project', pid, '--view', 'competitors', '--base', base);
    assert.equal(ui.openUrl, `${base}/?project=${pid}&view=competitor`);
    assert.equal(ui.links.questions, `${base}/?project=${pid}&view=question-plan`);

    // 2. init & questions
    const profileFile = path.join(tempDir, 'profile.json');
    await fs.writeFile(profileFile, JSON.stringify({ name: 'Acme', positioning: 'Acme checks AI visibility locally.', siteUrl: 'https://acme.example' }));
    const initRes = await runCli('init', '--file', profileFile, '--base', base);
    assert.equal(initRes.ok, true);
    assert.equal(initRes.openUrl, `${base}/?project=${pid}&view=overview`);

    const qFile = path.join(tempDir, 'questions.json');
    await fs.writeFile(qFile, JSON.stringify(['Best local AI visibility tools?']));
    const qRes = await runCli('questions', '--project', pid, '--file', qFile, '--base', base);
    assert.equal(qRes.ok, true);
    assert.equal(qRes.questionCount, 1);

    // 3. collect start / status / resume / stop / review
    const started = await runCli('collect', 'start', '--project', pid, '--engine', 'google', '--retest', '--base', base);
    assert.equal(started.ok, true);
    assert.equal(started.job.mode, 'agent');
    const startReq = calls.find((c) => c.path === '/api/geo/browser-collect' && c.body?.action === 'start');
    assert.equal(startReq.body.mode, 'agent');
    assert.equal(startReq.body.retest, true);

    const polled = await runCli('collect', 'status', '--project', pid, '--base', base);
    assert.equal(polled.job.status, 'running');

    const resumed = await runCli('collect', 'resume', '--project', pid, '--round', 'round-1', '--base', base);
    assert.equal(resumed.ok, true);

    const stopped = await runCli('collect', 'stop', '--project', pid, '--round', 'round-1', '--base', base);
    assert.equal(stopped.job.status, 'stopped');

    const verdictFile = path.join(tempDir, 'verdict.json');
    await fs.writeFile(verdictFile, JSON.stringify({ mention: 'yes', citation: 'yes', reason: 'Verified in prose.' }));
    const reviewed = await runCli('collect', 'review', '--project', pid, '--capture', 'cap-1', '--file', verdictFile, '--base', base);
    assert.equal(reviewed.ok, true);
    assert.equal(reviewed.audit.method, 'agent');

    // 4. read overview / missed / competitors / answer / citations
    const readComp = await runCli('read', 'competitors', '--project', pid, '--base', base);
    assert.equal(readComp.openUrl, `${base}/?project=${pid}&view=competitor`);

    const readAns = await runCli('read', 'answer', '--project', pid, '--capture', 'cap-1', '--base', base);
    assert.equal(readAns.answerText, 'Full AI answer prose.');
    assert.equal(readAns.citationsComplete, true);

    const readCit = await runCli('read', 'citations', '--project', pid, '--capture', 'cap-1', '--base', base);
    assert.equal(readCit.citations.length, 1);
    assert.deepEqual(readCit.officialUrls, ['https://acme.example']);

    // 5. offline preflight returns structured JSON with startCommand and exit code 1
    await new Promise((resolve) => server.close(resolve));
    const offline = await execFileAsync(process.execPath, [AUDIT_CLI, 'status', '--base', base], { cwd: tempDir }).catch((err) => err);
    assert.equal(offline.code, 1);
    const offlineJson = JSON.parse(offline.stdout);
    assert.equal(offlineJson.state, 'offline');
    assert.equal(offlineJson.startCommand, 'npm run dev');
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
