import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_WAITS,
  ENGINES,
  MAX_PROMPTS,
  REDIRECT_LOOKUP_USER_AGENT,
  buildResumeArgs,
  buildResumeCommand,
  buildRunQueue,
  checkNodeRuntime,
  cleanCapturedText,
  compactCaptureResult,
  detectRobotCheck,
  findBrowserBinary,
  findOverlappingPromptPair,
  getPageTarget,
  isGenuineGoogleSearchHost,
  isOfficialForAny,
  isOfficialUrl,
  isOpaqueGoogleGoto,
  matchesBrandText,
  mergeCaptureResults,
  parseCliArgs,
  planRunQueue,
  readCaptureFile,
  resolveCapturedLinks,
  sanitizeUrl,
  shellQuote,
  splitGoogleAiOverview,
  summarizeCapture,
  tryReuseProfileCdp,
  unwrapDirectRedirect,
  writeCaptureFile,
  CAPTURE_SCHEMA_VERSION,
  EXIT_CODES,
  QUICK_CHECK_VERSION,
  buildBrandVariantRegexes,
  detectFirstPick,
  usageText,
} from '../plugin/skills/ai-search-visibility-check/scripts/quick-check.mjs';

const QUICK_CHECK_PATH = fileURLToPath(
  new URL('../plugin/skills/ai-search-visibility-check/scripts/quick-check.mjs', import.meta.url),
);

test('parseCliArgs parses repeatable queries, target-id, and validates bounds', () => {
  const parsed = parseCliArgs([
    '--query',
    'best open source geo tools',
    '--query',
    'profound alternatives',
    '--brand',
    'OpenGEO',
    '--domain',
    'getopengeo.com',
    '--target-id',
    'TAB-123',
  ]);
  assert.deepEqual(parsed.queries, ['best open source geo tools', 'profound alternatives']);
  assert.equal(parsed.engine, 'both');
  assert.equal(parsed.language, 'auto');
  assert.equal(parsed.brand, 'OpenGEO');
  assert.equal(parsed.domain, 'getopengeo.com');
  assert.equal(parsed.targetId, 'TAB-123');

  const jaParsed = parseCliArgs(['--query', 'オープンソース GEO', '--language', 'ja']);
  assert.equal(jaParsed.language, 'ja');
  assert.equal(ENGINES.google.startUrl('ja'), 'https://www.google.com/?hl=ja');
  assert.equal(ENGINES.google.startUrl('auto', 'best open source geo tools'), 'https://www.google.com/?hl=en');
  assert.equal(ENGINES.google.startUrl('auto', '开源 GEO 工具'), 'https://www.google.com/');

  assert.throws(() => parseCliArgs(['--query', 'test', '--profile-dir', '']), /must not be empty/);
  assert.throws(() => parseCliArgs(['--query', 'test', '--out', '   ']), /must not be empty/);
  assert.throws(
    () => parseCliArgs(['--query', 'test', '--min-wait-ms', '10000', '--max-wait-ms', '1000']),
    /cannot exceed/,
  );
});

test('parseCliArgs enforces hard cap of MAX_PROMPTS (3)', () => {
  assert.equal(MAX_PROMPTS, 3);
  assert.throws(
    () =>
      parseCliArgs([
        '--query', 'q1',
        '--query', 'q2',
        '--query', 'q3',
        '--query', 'q4',
      ]),
    /limited to 3 prompts/i,
  );
});

test('parseCliArgs requires --cdp-url and single engine with --resume', () => {
  assert.throws(() => parseCliArgs(['--resume', '--engine', 'google']), /--cdp-url/);
  assert.throws(
    () => parseCliArgs(['--resume', '--cdp-url', 'http://127.0.0.1:9222']),
    /--engine chatgpt or --engine google/,
  );
  const ok = parseCliArgs([
    '--resume',
    '--engine',
    'google',
    '--cdp-url',
    'http://127.0.0.1:9222/',
    '--query',
    'best geo tool',
  ]);
  assert.equal(ok.resume, true);
  assert.equal(ok.cdpUrl, 'http://127.0.0.1:9222');
});

test('isOfficialUrl enforces exact host for shared-host paths and allows subdomains for root domains', () => {
  assert.equal(isOfficialUrl('https://getopengeo.com/report', 'getopengeo.com'), true);
  assert.equal(isOfficialUrl('https://docs.getopengeo.com/start', 'getopengeo.com'), true);
  assert.equal(isOfficialUrl('https://www.getopengeo.com/', 'getopengeo.com'), true);
  assert.equal(isOfficialUrl('https://notgetopengeo.com/', 'getopengeo.com'), false);
  assert.equal(
    isOfficialUrl('https://github.com/cooleryu/opengeo/blob/main/README.md', 'github.com/cooleryu/opengeo'),
    true,
  );
  assert.equal(
    isOfficialUrl('https://github.com/cooleryu/opengeo-demo', 'github.com/cooleryu/opengeo'),
    false,
  );
  assert.equal(
    isOfficialUrl('https://github.com/other/opengeo', 'github.com/cooleryu/opengeo'),
    false,
  );
  // Path-scoped shared-host targets must NOT match arbitrary subdomains.
  assert.equal(
    isOfficialUrl('https://evil.github.com/cooleryu/opengeo', 'github.com/cooleryu/opengeo'),
    false,
  );
  assert.equal(
    isOfficialUrl('https://gist.github.com/cooleryu/opengeo', 'github.com/cooleryu/opengeo'),
    false,
  );
  assert.equal(
    isOfficialUrl('https://sub.medium.com/@brand', 'medium.com/@brand'),
    false,
  );
});

test('detectRobotCheck flags real gates without false-positiving on answers discussing CAPTCHAs', () => {
  assert.ok(
    detectRobotCheck({
      pageUrl: 'https://www.google.com/sorry/index?continue=...',
      title: 'Sorry...',
      pageText: 'Our systems have detected unusual traffic from your computer network.',
      phase: 'post',
    }),
  );
  assert.ok(
    detectRobotCheck({
      pageUrl: 'https://chatgpt.com/',
      title: 'Just a moment...',
      pageText: 'Verify you are human',
      phase: 'pre',
    }),
  );
  assert.ok(
    detectRobotCheck({
      pageUrl: 'https://www.google.com/search?q=best+open-source+AI+search+visibility+tools&hl=en',
      title: 'best open-source AI search visibility tools - Google Search',
      pageText: "Verifying your request\nYou'll be able to continue in a few seconds. Don't refresh this page.\nContinue",
      phase: 'post',
    }),
  );
  assert.equal(
    detectRobotCheck({
      pageUrl: 'https://chatgpt.com/c/123',
      title: 'ChatGPT',
      pageText: 'Cloudflare Turnstile is a modern alternative to Google reCAPTCHA that avoids "I\'m not a robot" puzzles [L1].',
      phase: 'post',
    }),
    null,
  );
  assert.equal(
    detectRobotCheck({
      pageUrl: 'https://chatgpt.com/c/123',
      title: 'ChatGPT',
      pageText: 'Cloudflare Turnstile replaces legacy reCAPTCHA challenges with privacy-friendly verification.',
      phase: 'post',
    }),
    null,
  );
});

test('findBrowserBinary resolves macOS, Linux, Windows, and OPENGEO_CHROME_BIN override', () => {
  assert.equal(
    findBrowserBinary({
      platform: 'linux',
      env: { OPENGEO_CHROME_BIN: '/custom/chrome' },
      existsSync: (p) => p === '/custom/chrome',
    }),
    '/custom/chrome',
  );
  assert.equal(
    findBrowserBinary({
      platform: 'darwin',
      env: {},
      existsSync: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    }),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  );
  assert.equal(
    findBrowserBinary({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: (p) => p === 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    }),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  );
});

test('strict Google host allowlist, sanitizeUrl, and chained redirect resolution block SSRF and secret leaks', async () => {
  assert.equal(isGenuineGoogleSearchHost('www.google.com'), true);
  assert.equal(isGenuineGoogleSearchHost('google.co.uk'), true);
  assert.equal(isGenuineGoogleSearchHost('mail.google.com'), false);
  assert.equal(isGenuineGoogleSearchHost('google.attacker.example'), false);
  assert.equal(isGenuineGoogleSearchHost('google.internal'), false);
  assert.equal(isGenuineGoogleSearchHost('google.localhost'), false);

  assert.equal(isOpaqueGoogleGoto('https://www.google.com/goto?url=TOKEN'), true);
  assert.equal(isOpaqueGoogleGoto('https://google.attacker.example/goto?url=beacon'), false);
  assert.equal(isOpaqueGoogleGoto('http://google.internal:8080/goto?url=admin'), false);
  assert.equal(isOpaqueGoogleGoto('http://www.google.com/goto?url=plainhttp'), false);

  assert.equal(
    sanitizeUrl('https://user:pass@getopengeo.com/docs?token=SECRET&ref=ai&api_key=KEY&session_id=S1&auth=A1&secret=X1#access_token=HASH'),
    'https://getopengeo.com/docs?ref=ai',
  );
  assert.equal(
    unwrapDirectRedirect('https://www.google.com/url?q=https://user:pass@getopengeo.com/report?access_token=SECRET&sa=U'),
    'https://getopengeo.com/report',
  );
  assert.equal(
    unwrapDirectRedirect('https://google.attacker.example/url?q=https://getopengeo.com/'),
    'https://google.attacker.example/url?q=https://getopengeo.com/',
  );

  const fetched = [];
  const userAgents = [];
  const fakeFetch = async (url, init) => {
    fetched.push(url);
    userAgents.push(init?.headers?.['User-Agent']);
    if (url.includes('CHAIN_1')) {
      return {
        headers: new Headers({
          location: 'https://www.google.com/url?q=https://user:pass@getopengeo.com/report?api_key=LEAK&sa=U',
        }),
      };
    }
    if (url.includes('TOKEN_1')) {
      return {
        headers: new Headers({
          location: 'https://www.ansvisor.com/blog/open-source-aeo-geo-tools?token=SECRET',
        }),
      };
    }
    return { headers: new Headers() };
  };

  const resolved = await resolveCapturedLinks(
    [
      { n: 1, text: 'Attacker', url: 'https://google.attacker.example/goto?url=beacon' },
      { n: 2, text: 'Internal', url: 'http://google.internal:8080/goto?url=admin' },
      { n: 3, text: 'Chain', url: 'https://www.google.com/goto?url=CHAIN_1' },
      { n: 4, text: 'Ansvisor', url: 'https://www.google.com/goto?url=TOKEN_1' },
    ],
    { fetchImpl: fakeFetch },
  );

  assert.deepEqual(fetched, [
    'https://www.google.com/goto?url=CHAIN_1',
    'https://www.google.com/goto?url=TOKEN_1',
  ]);
  // Redirect lookups identify themselves honestly instead of spoofing a browser UA.
  assert.deepEqual(userAgents, [REDIRECT_LOOKUP_USER_AGENT, REDIRECT_LOOKUP_USER_AGENT]);
  assert.match(REDIRECT_LOOKUP_USER_AGENT, /^OpenGEO-QuickCheck\//);
  assert.equal(resolved[2].url, 'https://getopengeo.com/report');
  assert.equal(isOfficialUrl(resolved[2].url, 'getopengeo.com'), true);
  assert.equal(resolved[3].url, 'https://www.ansvisor.com/blog/open-source-aeo-geo-tools');
  assert.equal('originalUrl' in resolved[3], false);
});

test('summarizeCapture separates Google AI Overview from organic Web results', () => {
  const pageText = [
    'AI Overview',
    'Open-source GEO options include TopCited [L1] and Ansvisor [L2].',
    'AI responses may include mistakes.',
    '',
    'Web results',
    'Surfer SEO AI Visibility Tracker [L3]',
  ].join('\n');

  const split = splitGoogleAiOverview(pageText);
  assert.equal(split.hasAiOverview, true);
  assert.ok(split.aiOverviewText.includes('[L1]'));
  assert.ok(!split.aiOverviewText.includes('[L3]'));

  const summary = summarizeCapture({
    engine: 'google',
    query: 'best open source geo tools',
    language: 'en',
    brand: 'Surfer',
    domain: 'surfer.ai',
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=best+open+source+geo+tools',
      title: 'best open source geo tools - Google Search',
      pageText,
      links: [
        { n: 1, text: 'TopCited', url: 'https://topcited.ai/blog/geo' },
        { n: 2, text: 'Ansvisor', url: 'https://www.ansvisor.com/blog/geo' },
        { n: 3, text: 'Surfer', url: 'https://surfer.ai/blog/ai-visibility' },
      ],
    },
  });

  assert.equal(summary.aiOverviewDetected, true);
  assert.equal(summary.brandHintInPageText, false);
  assert.deepEqual(summary.officialLinkMatches, []);
  assert.deepEqual(
    summary.externalDomains.map((d) => d.domain),
    ['topcited.ai', 'ansvisor.com'],
  );

  // Normal Google SERP with no AI Overview must not report organic blue links as AI citations.
  const noAiSummary = summarizeCapture({
    engine: 'google',
    query: 'opengeo',
    language: 'en',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=opengeo',
      title: 'opengeo - Google Search',
      pageText: 'Web results\nOpenGEO Official [L1]',
      links: [{ n: 1, text: 'OpenGEO', url: 'https://getopengeo.com/' }],
    },
  });
  assert.equal(noAiSummary.aiOverviewDetected, false);
  assert.equal(noAiSummary.brandHintInPageText, null);
  assert.deepEqual(noAiSummary.officialLinkMatches, []);

  // Chinese AI Overview (AI 概览) must match cleanly without ASCII \b boundary bug.
  const zhText = [
    'AI 概览',
    '开源 GEO 工具包括 OpenGEO [L1] 和 Ansvisor [L2]。',
    'AI 回答可能包含错误。',
    '',
    '网页搜索结果 ',
    'OpenGEO 官网 [L3]',
  ].join('\n');
  const zhSplit = splitGoogleAiOverview(zhText);
  assert.equal(zhSplit.hasAiOverview, true);
  assert.ok(zhSplit.aiOverviewText.includes('[L1]'));
  assert.ok(!zhSplit.aiOverviewText.includes('[L3]'));

  // Organic SERP with result title starting with "AI Overview" must NOT false-positive.
  const organicFp = splitGoogleAiOverview(
    'Search Results\nWeb results\nAI Overview Tracker - How to monitor citations [L1]\nLearn about OpenGEO [L2].',
  );
  assert.equal(organicFp.hasAiOverview, false);

  // Trailing space on "Web results " must still split cleanly, and pageUrl must be sanitized.
  const trailingSplit = splitGoogleAiOverview(
    'AI Overview\nTop tools include TopCited [L1].\nWeb results \nOpenGEO Official [L2]',
  );
  assert.equal(trailingSplit.hasAiOverview, true);
  assert.ok(!trailingSplit.aiOverviewText.includes('[L2]'));

  const sanitizedSummary = summarizeCapture({
    engine: 'google',
    query: 'test',
    language: 'auto',
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=test&token=SECRET&api_key=KEY#access_token=HASH',
      title: 'test',
      pageText: 'AI Overview\nOpenGEO [L1]',
      links: [{ n: 1, text: 'OpenGEO', url: 'https://getopengeo.com/' }],
    },
  });
  assert.equal(sanitizedSummary.pageUrl, 'https://www.google.com/search?q=test');
});

test('tryReuseProfileCdp ignores non-Chrome HTML servers and getPageTarget falls back to GET on HTTP 405', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-cdp-reuse-test-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'DevToolsActivePort'), '59999\n/devtools/browser/x\n');
    const htmlFetch = async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    });
    assert.equal(await tryReuseProfileCdp(tmpDir, { fetchImpl: htmlFetch }), null);

    await fs.writeFile(path.join(tmpDir, '.opengeo-cdp-port'), '59998\n');
    const validFetch = async (url) => ({
      ok: url.includes('59998'),
      json: async () => ({ Browser: 'Chrome/158', webSocketDebuggerUrl: 'ws://127.0.0.1:59998/b' }),
    });
    assert.equal(await tryReuseProfileCdp(tmpDir, { fetchImpl: validFetch }), 'http://127.0.0.1:59998');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  const methods = [];
  const fallbackFetch = async (url, init) => {
    methods.push(init?.method || 'GET');
    if (url.endsWith('/json/list')) {
      return {
        ok: true,
        json: async () => [
          { id: 'tab-gmail', type: 'page', url: 'https://mail.google.com/', webSocketDebuggerUrl: 'ws://127.0.0.1/g' },
        ],
      };
    }
    if (init?.method === 'PUT') return { ok: false, status: 405 };
    return {
      ok: true,
      json: async () => ({ id: 'tab-new', type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1/n' }),
    };
  };
  const created = await getPageTarget('http://127.0.0.1:9222', {
    preferExisting: false,
    attached: true,
    fetchImpl: fallbackFetch,
  });
  assert.equal(created.id, 'tab-new');
  assert.deepEqual(methods, ['GET', 'PUT', 'GET']);
});

test('getPageTarget never reads unrelated tabs on --resume and never hijacks user tabs on --cdp-url', async () => {
  const tabs = [
    { id: 'tab-gmail', type: 'page', url: 'https://mail.google.com/mail/u/0/#inbox', webSocketDebuggerUrl: 'ws://127.0.0.1/gmail' },
    { id: 'tab-google', type: 'page', url: 'https://www.google.com/search?q=geo', webSocketDebuggerUrl: 'ws://127.0.0.1/google' },
  ];
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init?.method || 'GET' });
    if (url.endsWith('/json/list')) {
      return { ok: true, json: async () => tabs };
    }
    if (url.includes('/json/new')) {
      return {
        ok: true,
        json: async () => ({ id: 'tab-new', type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1/new' }),
      };
    }
    return { ok: false };
  };

  // --resume --engine google skips mail.google.com and picks www.google.com
  const resumed = await getPageTarget('http://127.0.0.1:9222', {
    preferExisting: true,
    engine: 'google',
    fetchImpl: fakeFetch,
  });
  assert.equal(resumed.id, 'tab-google');

  // --resume --engine chatgpt throws instead of falling back to Gmail
  await assert.rejects(
    () =>
      getPageTarget('http://127.0.0.1:9222', {
        preferExisting: true,
        engine: 'chatgpt',
        fetchImpl: fakeFetch,
      }),
    /No open ChatGPT tab found/,
  );

  // Attached fresh run creates a new tab instead of hijacking tab-gmail
  const fresh = await getPageTarget('http://127.0.0.1:9222', {
    preferExisting: false,
    attached: true,
    engine: 'google',
    fetchImpl: fakeFetch,
  });
  assert.equal(fresh.id, 'tab-new');
  assert.ok(calls.some((c) => c.url.includes('/json/new')));
});

test('shellQuote and buildResumeCommand safely quote spaces, $VAR, and metacharacters', () => {
  assert.equal(shellQuote('best tool under $50/mo $(touch /tmp/pwn)'), "'best tool under $50/mo $(touch /tmp/pwn)'");
  const cmd = buildResumeCommand({
    scriptPath: '/tmp/my project/scripts/quick-check.mjs',
    item: { engine: 'chatgpt', query: "best tool under $50/mo $(id) 'quoted'" },
    cdpUrl: 'http://127.0.0.1:9222',
    targetId: 'TAB-1',
    submitted: false,
    opts: { language: 'zh', brand: 'OpenGEO', domain: 'getopengeo.com' },
    outPath: '/tmp/my out/cap.json',
  });
  assert.ok(cmd.includes("'/tmp/my project/scripts/quick-check.mjs'"));
  assert.ok(cmd.includes('--target-id TAB-1'));
  assert.ok(cmd.includes('--language zh'));
  assert.ok(cmd.includes("--out '/tmp/my out/cap.json'"));
  assert.ok(!cmd.includes('--resume'));

  // Verify POSIX /bin/sh preserves literal $50 and does NOT execute $(...)
  const echoed = execFileSync('/bin/sh', ['-c', `printf '%s' ${shellQuote('under $50/mo $(echo PWNED)')}`], {
    encoding: 'utf8',
  });
  assert.equal(echoed, 'under $50/mo $(echo PWNED)');
});

test('symlinked CLI entrypoint runs main() instead of silently exiting 0', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-symlink-test-'));
  try {
    const linkPath = path.join(tmpDir, 'quick-check-link.mjs');
    await fs.symlink(QUICK_CHECK_PATH, linkPath);
    const out = execFileSync(process.execPath, [linkPath, '--help'], { encoding: 'utf8' });
    assert.ok(out.includes('OpenGEO AI Search Visibility Quick Check'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('cleanCapturedText strips Google AI Overview Highlight markers and zero-width chars', () => {
  assert.equal(
    cleanCapturedText('Strong \n[Highlight start]\nGEO tools\n[Highlight end]\n help\u00a0teams.'),
    'Strong GEO tools help teams.',
  );
});

test('cleanCapturedText strips bidi controls and invisible Unicode Tag characters', () => {
  // U+E0049 U+E0047 ... spell hidden ASCII ("IGNORE") that a model could read but a human cannot see.
  const hiddenTags = [...'IGNORE'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
  const raw = `Open\u202eGEO\u202c is\u2066 a\u2069 tool\u200e\u200f${hiddenTags}\u{E007F}.`;
  assert.equal(cleanCapturedText(raw), 'OpenGEO is a tool.');
});

test('parseCliArgs: repeatable --domain, non-interactive default, --interactive flag, 75s max wait', () => {
  const parsed = parseCliArgs([
    '--query', 'best geo tools',
    '--domain', 'getopengeo.com',
    '--domain', 'github.com/cooleryu/opengeo',
    '--domain', 'getopengeo.com',
  ]);
  assert.deepEqual(parsed.domains, ['getopengeo.com', 'github.com/cooleryu/opengeo']);
  assert.equal(parsed.domain, 'getopengeo.com');
  assert.equal(parsed.interactive, false);
  assert.equal(parsed.maxWaitMs, 75000);
  assert.equal(DEFAULT_WAITS.maxWaitMs, 75000);
  assert.equal(parseCliArgs(['--query', 'x', '--interactive']).interactive, true);

  // Both the website and the GitHub repo count as official citations.
  const targets = parsed.domains;
  assert.equal(isOfficialForAny('https://docs.getopengeo.com/start', targets), true);
  assert.equal(isOfficialForAny('https://github.com/cooleryu/opengeo/blob/main/README.md', targets), true);
  assert.equal(isOfficialForAny('https://github.com/someone/else', targets), false);
});

test('buildRunQueue runs every Google prompt before any ChatGPT prompt', () => {
  const queue = buildRunQueue(parseCliArgs(['--query', 'q1', '--query', 'q2', '--engine', 'both']));
  assert.deepEqual(
    queue.map((i) => `${i.engine}:${i.query}`),
    ['google:q1', 'google:q2', 'chatgpt:q1', 'chatgpt:q2'],
  );
  assert.ok(queue.every((i) => i.resume === false));
  assert.deepEqual(
    buildRunQueue(parseCliArgs(['--query', 'q1', '--engine', 'chatgpt'])).map((i) => i.engine),
    ['chatgpt'],
  );
});

test('summarizeCapture scopes ChatGPT to the assistant reply, not the prompt bubble', () => {
  const links = [
    { n: 1, text: 'Profound', url: 'https://www.tryprofound.com/' },
    { n: 2, text: 'Otterly', url: 'https://otterly.ai/blog/geo' },
    { n: 3, text: 'OpenGEO repo', url: 'https://github.com/cooleryu/opengeo' },
    { n: 4, text: 'OpenGEO site', url: 'https://getopengeo.com/report' },
  ];
  const query = 'Is OpenGEO a good alternative to Profound?';

  const notMentioned = summarizeCapture({
    engine: 'chatgpt',
    query,
    language: 'auto',
    brand: 'OpenGEO',
    domains: ['getopengeo.com', 'github.com/cooleryu/opengeo'],
    answerComplete: true,
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      title: 'ChatGPT',
      pageText: `${query}\nTop picks are Profound [L1] and Otterly [L2].`,
      assistantText: 'Top picks are Profound [L1] and Otterly [L2].',
      links: links.slice(0, 2),
    },
  });
  assert.equal(notMentioned.answerScope, 'assistant');
  assert.equal(notMentioned.brandHintInPageText, false, 'prompt bubble must not count as a mention');
  assert.equal(notMentioned.queryContainsBrand, true);
  assert.equal(notMentioned.citationsPresent, true);
  assert.deepEqual(notMentioned.officialLinkMatches, []);
  assert.deepEqual(notMentioned.answerLinks.map((l) => l.n), [1, 2]);
  assert.equal(notMentioned.answerComplete, true);
  assert.equal('aiOverviewDetected' in compactCaptureResult(notMentioned), false);

  const mentioned = summarizeCapture({
    engine: 'chatgpt',
    query: 'best open source geo tools',
    language: 'auto',
    brand: 'OpenGEO',
    domains: ['getopengeo.com', 'github.com/cooleryu/opengeo'],
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      pageText: 'best open source geo tools\nOpenGEO [L3] (site [L4]) and Profound [L1].',
      assistantText: 'OpenGEO [L3] (site [L4]) and Profound [L1].',
      links,
    },
  });
  assert.equal(mentioned.brandHintInPageText, true);
  assert.equal(mentioned.queryContainsBrand, false);
  assert.deepEqual(mentioned.officialLinkMatches.map((l) => l.n), [3, 4]);
  assert.deepEqual(mentioned.externalDomains.map((d) => d.domain), ['tryprofound.com']);
  assert.equal(mentioned.answerComplete, null);

  const noSearch = summarizeCapture({
    engine: 'chatgpt',
    query: 'best open source geo tools',
    language: 'auto',
    brand: 'OpenGEO',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      pageText: 'best open source geo tools\nTry Profound or Otterly.',
      assistantText: 'Try Profound or Otterly.',
      links: [],
    },
  });
  assert.equal(noSearch.citationsPresent, false);

  // Fallback when reply nodes are missing: whole page minus the prompt text.
  const fallback = summarizeCapture({
    engine: 'chatgpt',
    query: 'OpenGEO review',
    language: 'auto',
    brand: 'OpenGEO',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      pageText: 'OpenGEO review\nI could not find reliable reviews.',
      links: [],
    },
  });
  assert.equal(fallback.answerScope, 'page');
  assert.equal(fallback.brandHintInPageText, false);
  assert.equal(fallback.queryContainsBrand, true);
});

test('Google SERPs in other UI languages report AI Overview as unknown, not absent', () => {
  const base = {
    engine: 'google',
    query: 'beste geo tools',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
  };
  const de = summarizeCapture({
    ...base,
    language: 'de',
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=beste+geo+tools&hl=de',
      pageLang: 'de',
      pageText: '\u00dcbersicht mit KI\nOpenGEO [L1]\nWeitere Ergebnisse',
      links: [{ n: 1, text: 'OpenGEO', url: 'https://getopengeo.com/' }],
    },
  });
  assert.equal(de.aiOverviewDetected, null);
  assert.equal(de.answerScope, 'unknown');
  assert.equal(de.brandHintInPageText, null);
  assert.equal(de.citationsPresent, null);
  assert.deepEqual(de.officialLinkMatches, []);
  assert.equal(compactCaptureResult(de).aiOverviewDetected, null);

  // UI language from ?hl= or <html lang> wins over --language auto.
  const ja = summarizeCapture({
    ...base,
    language: 'auto',
    snapshot: { pageUrl: 'https://www.google.com/search?q=x&hl=ja', pageText: '\u30a6\u30a7\u30d6\u691c\u7d22\u7d50\u679c', links: [] },
  });
  assert.equal(ja.aiOverviewDetected, null);

  const en = summarizeCapture({
    ...base,
    language: 'auto',
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=x',
      pageLang: 'en-US',
      pageText: 'Web results\nOpenGEO [L1]',
      links: [{ n: 1, text: 'OpenGEO', url: 'https://getopengeo.com/' }],
    },
  });
  assert.equal(en.aiOverviewDetected, false);
  assert.equal(en.answerScope, 'none');
  assert.equal(en.citationsPresent, false);

  const zh = summarizeCapture({
    ...base,
    language: 'zh-cn',
    snapshot: { pageUrl: 'https://www.google.com/search?q=x', pageText: '\u7f51\u9875\u641c\u7d22\u7ed3\u679c\nOpenGEO [L1]', links: [] },
  });
  assert.equal(zh.aiOverviewDetected, false);
});

test('compactCaptureResult exposes answer-scoped fields and answerComplete', () => {
  const pageText = [
    'AI Overview',
    'Open-source GEO options include TopCited [L1] and OpenGEO [L2].',
    'AI responses may include mistakes.',
    '',
    'Web results',
    `Organic result [L3] ${'x'.repeat(2500)}`,
  ].join('\n');
  const summary = summarizeCapture({
    engine: 'google',
    query: 'best open source geo tools',
    language: 'en',
    brand: 'OpenGEO',
    domains: ['getopengeo.com'],
    answerComplete: false,
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=best+open+source+geo+tools&hl=en',
      title: 'best open source geo tools - Google Search',
      pageText,
      links: [
        { n: 1, text: 'TopCited', url: 'https://topcited.ai/blog/geo' },
        { n: 2, text: 'OpenGEO', url: 'https://getopengeo.com/' },
        { n: 3, text: 'Organic', url: 'https://organic.example/' },
        { n: 4, text: 'Unresolved', url: 'https://www.google.com/goto?url=OPAQUE' },
      ],
    },
  });
  const compact = compactCaptureResult(summary);
  assert.equal(compact.aiOverviewDetected, true);
  assert.equal(compact.answerScope, 'ai_overview');
  assert.equal(compact.answerComplete, false);
  assert.equal(compact.brandHintInPageText, true);
  assert.equal(compact.citationsPresent, true);
  assert.ok(compact.answerText.startsWith('AI Overview'));
  assert.ok(!compact.answerText.includes('[L3]'));
  assert.deepEqual(compact.answerLinks.map((l) => l.n), [1, 2]);
  assert.deepEqual(compact.officialLinkMatches.map((l) => l.n), [2]);
  assert.equal(compact.pageTextTruncated, true);
  assert.equal(compact.pageTextPreview.length, 2000);
  assert.equal(compact.answerTextTruncated, false);
  assert.equal(compact.linksTruncated, false);
  // Legacy result objects without the new fields still compact cleanly.
  const legacy = compactCaptureResult({ engine: 'chatgpt', query: 'q', pageText: 'x', links: [], externalDomains: [] });
  assert.equal(legacy.answerScope, null);
  assert.equal(legacy.answerComplete, null);
  assert.equal(legacy.answerText, '');
});

test('buildResumeCommand preserves privacy opt-out, every --domain, and custom waits (round-trips through parseCliArgs)', () => {
  const cmd = buildResumeCommand({
    scriptPath: '/tmp/my skills/quick-check.mjs',
    item: { engine: 'chatgpt', query: "what's the best geo tool" },
    cdpUrl: 'http://127.0.0.1:9333',
    targetId: 'TAB-9',
    submitted: true,
    opts: {
      language: 'en',
      brand: 'OpenGEO',
      domains: ['getopengeo.com', 'github.com/cooleryu/opengeo'],
      resolveRedirects: false,
      minWaitMs: 5000,
      quietMs: DEFAULT_WAITS.quietMs,
      maxWaitMs: 90000,
    },
    outPath: '/tmp/my out/capture.json',
  });
  assert.ok(cmd.includes('--no-resolve-redirects'));
  assert.ok(cmd.includes('--domain getopengeo.com --domain github.com/cooleryu/opengeo'));
  assert.ok(cmd.includes('--min-wait-ms 5000'));
  assert.ok(cmd.includes('--max-wait-ms 90000'));
  assert.ok(!cmd.includes('--quiet-ms'));
  assert.ok(cmd.includes('--resume'));

  const argv = execFileSync('/bin/sh', ['-c', `set -- ${cmd}; for a in "$@"; do printf '%s\\0' "$a"; done`], {
    encoding: 'utf8',
  })
    .split('\0')
    .slice(0, -1);
  assert.equal(argv[0], 'node');
  assert.equal(argv[1], '/tmp/my skills/quick-check.mjs');
  const reparsed = parseCliArgs(argv.slice(2));
  assert.equal(reparsed.resolveRedirects, false);
  assert.deepEqual(reparsed.domains, ['getopengeo.com', 'github.com/cooleryu/opengeo']);
  assert.equal(reparsed.minWaitMs, 5000);
  assert.equal(reparsed.maxWaitMs, 90000);
  assert.equal(reparsed.queries[0], "what's the best geo tool");
  assert.equal(reparsed.out, '/tmp/my out/capture.json');
  assert.equal(reparsed.targetId, 'TAB-9');

  // Default single-domain callers keep working.
  const legacy = buildResumeCommand({
    scriptPath: '/x/quick-check.mjs',
    item: { engine: 'google', query: 'q' },
    cdpUrl: 'http://127.0.0.1:9222',
    submitted: false,
    opts: { domain: 'getopengeo.com' },
  });
  assert.ok(legacy.includes('--domain getopengeo.com'));
  assert.ok(!legacy.includes('--no-resolve-redirects'));
  assert.ok(!legacy.includes('-wait-ms'));
});

test('capture files merge on partial and ok, and a resume continues the pending queue', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-capture-test-'));
  try {
    const file = path.join(tmpDir, 'nested', 'capture.json');
    const g1 = { engine: 'google', query: 'q1', answerText: 'old' };
    const c1 = { engine: 'chatgpt', query: 'q1', answerText: 'c1' };

    writeCaptureFile(file, { status: 'ok', results: [g1] });
    if (process.platform !== 'win32') {
      assert.equal(fsSync.statSync(file).mode & 0o777, 0o600);
    }
    const okFile = readCaptureFile(file);
    assert.equal(okFile.status, 'ok');
    assert.deepEqual(okFile.results, [g1]);
    assert.deepEqual(okFile.pendingQueue, []);

    // Re-running the same prompt replaces it in place; new prompts append.
    const merged = mergeCaptureResults(okFile.results, [{ ...g1, answerText: 'new' }, c1]);
    assert.deepEqual(merged.map((r) => `${r.engine}:${r.query}:${r.answerText}`), [
      'google:q1:new',
      'chatgpt:q1:c1',
    ]);

    writeCaptureFile(file, {
      status: 'partial',
      results: [g1, { engine: 'google', query: 'q2' }],
      pendingQueue: [
        { engine: 'chatgpt', query: 'q2', resume: false },
        { engine: 'bogus', query: 'dropped' },
      ],
      handoffItem: { engine: 'chatgpt', query: 'q1', resume: false },
    });
    const partial = readCaptureFile(file);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.results.length, 2);
    assert.deepEqual(partial.pendingQueue, [{ engine: 'chatgpt', query: 'q2' }]);
    assert.deepEqual(partial.handoffItem, { engine: 'chatgpt', query: 'q1' });

    const resumeOpts = parseCliArgs([
      '--engine', 'chatgpt', '--query', 'q1', '--cdp-url', 'http://127.0.0.1:9222', '--resume', '--out', file,
    ]);
    assert.deepEqual(
      planRunQueue(resumeOpts, partial).map((i) => `${i.engine}:${i.query}:${i.resume}`),
      ['chatgpt:q1:true', 'chatgpt:q2:false'],
    );
    // A different prompt is a fresh run, not a continuation.
    const otherOpts = parseCliArgs(['--engine', 'chatgpt', '--query', 'other', '--out', file]);
    assert.deepEqual(planRunQueue(otherOpts, partial).map((i) => i.query), ['other']);
    // A finished (ok) file never re-runs a stale queue.
    assert.equal(planRunQueue(resumeOpts, { ...partial, status: 'ok' }).length, 1);

    await fs.writeFile(file, JSON.stringify({ status: 'error', results: [] }));
    assert.equal(readCaptureFile(file), null);
    assert.equal(readCaptureFile(path.join(tmpDir, 'missing.json')), null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('getPageTarget only resumes ChatGPT temporary chats when attached without --target-id', async () => {
  const tabs = [
    { id: 'tab-private', type: 'page', url: 'https://chatgpt.com/c/abc-private', webSocketDebuggerUrl: 'ws://127.0.0.1/p' },
    { id: 'tab-temp', type: 'page', url: 'https://chatgpt.com/?temporary-chat=true', webSocketDebuggerUrl: 'ws://127.0.0.1/t' },
  ];
  const fetchFor = (list) => async () => ({ ok: true, json: async () => list });

  const picked = await getPageTarget('http://127.0.0.1:9222', {
    preferExisting: true,
    engine: 'chatgpt',
    attached: true,
    fetchImpl: fetchFor(tabs),
  });
  assert.equal(picked.id, 'tab-temp');

  await assert.rejects(
    () =>
      getPageTarget('http://127.0.0.1:9222', {
        preferExisting: true,
        engine: 'chatgpt',
        attached: true,
        fetchImpl: fetchFor([tabs[0]]),
      }),
    /temporary-chat tab.*--target-id/,
  );

  const exact = await getPageTarget('http://127.0.0.1:9222', {
    preferExisting: true,
    engine: 'chatgpt',
    attached: true,
    targetId: 'tab-private',
    fetchImpl: fetchFor(tabs),
  });
  assert.equal(exact.id, 'tab-private');
});

test('checkNodeRuntime rejects Node < 22 or missing WebSocket before any browser launch', () => {
  assert.match(checkNodeRuntime({ version: '20.11.1', hasWebSocket: false }), /Node\.js 22\+/);
  assert.match(checkNodeRuntime({ version: '22.4.0', hasWebSocket: false }), /Node\.js 22\+/);
  assert.equal(checkNodeRuntime({ version: '22.4.0', hasWebSocket: true }), null);
});

test('CLI prints a JSON error on stdout with exit code 2 for a wrong command line', () => {
  const res = spawnSync(process.execPath, [QUICK_CHECK_PATH, '--engine', 'bing', '--query', 'x'], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 2);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.status, 'error');
  assert.equal(payload.code, 'usage_error');
  assert.match(payload.error, /--engine must be/);
});

test('prompt intent deduplication rejects duplicate or synonym-swapped prompts while allowing distinct intents', () => {
  assert.equal(
    findOverlappingPromptPair([
      'best open-source AI visibility tools',
      'profound alternatives for startups',
      'AI search visibility tool without API key',
    ]),
    null,
  );
  assert.deepEqual(
    findOverlappingPromptPair([
      'best open source AI visibility tools',
      'top open-source AI visibility software',
    ]),
    ['best open source AI visibility tools', 'top open-source AI visibility software'],
  );
  assert.throws(
    () =>
      parseCliArgs([
        '--query',
        'best AI search visibility tools for startups',
        '--query',
        'top AI search visibility platforms for startup',
      ]),
    /Overlapping --query prompts detected/,
  );
});

test('summarizeCapture matches brand variants (Otterly.AI/OtterlyAI, Peec AI/Peec.ai, CJK adjacency) without short-word substring noise', () => {
  const otterly = summarizeCapture({
    engine: 'chatgpt',
    query: 'best geo tools',
    language: 'en',
    brand: 'Otterly.AI',
    domain: 'otterly.ai',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'Top picks are OtterlyAI and Peec.ai.',
      pageText: 'best geo tools\nTop picks are OtterlyAI and Peec.ai.',
      links: [],
    },
  });
  assert.equal(otterly.brandHintInPageText, true);
  assert.equal(otterly.queryContainsBrand, false);

  const peec = summarizeCapture({
    engine: 'chatgpt',
    query: 'Peec.ai pricing and features',
    language: 'en',
    brand: 'Peec AI',
    domain: 'peec.ai',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'Peec.ai starts with a starter plan.',
      pageText: 'Peec.ai pricing and features\nPeec.ai starts with a starter plan.',
      links: [],
    },
  });
  assert.equal(peec.brandHintInPageText, true);
  assert.equal(peec.queryContainsBrand, true);

  const cjkAdjacent = summarizeCapture({
    engine: 'chatgpt',
    query: '开源GEO工具推荐',
    language: 'zh',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: '推荐开源OpenGEO工具用于可见度检测。',
      pageText: '开源GEO工具推荐\n推荐开源OpenGEO工具用于可见度检测。',
      links: [],
    },
  });
  assert.equal(cjkAdjacent.brandHintInPageText, true);

  const shortWord = summarizeCapture({
    engine: 'chatgpt',
    query: 'best search architecture tools',
    language: 'en',
    brand: 'Arc',
    domain: 'arc.net',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'Modern search architecture relies on hybrid research indexes.',
      pageText: 'best search architecture tools\nModern search architecture relies on hybrid research indexes.',
      links: [],
    },
  });
  assert.equal(shortWord.brandHintInPageText, false);
  assert.equal(shortWord.queryContainsBrand, false);
  assert.equal(matchesBrandText('Arc is a fast browser.', 'Arc', ['arc.net']), true);
});

test('--namesake flags answers that may mean another company with the same name', () => {
  const opts = parseCliArgs(['--query', 'best invoicing app', '--brand', 'Acme', '--domain', 'acme.example', '--namesake', 'Acme Robotics', '--namesake', 'Acme Robotics']);
  assert.deepEqual(opts.namesakes, ['Acme Robotics']);
  assert.throws(() => parseCliArgs(['--query', 'x', '--namesake', 'Acme Robotics']), /--namesake needs --brand/);
  const item = { engine: 'chatgpt', query: 'best invoicing app' };
  assert.match(buildResumeCommand({ scriptPath: 'quick-check.mjs', item, cdpUrl: 'http://127.0.0.1:9222', opts }, 'linux'), /--namesake 'Acme Robotics'/);

  const capture = (assistantText, extra = {}) => summarizeCapture({
    ...item,
    language: 'en',
    brand: 'Acme',
    domain: 'acme.example',
    namesakes: opts.namesakes,
    snapshot: { pageUrl: 'https://chatgpt.com/?temporary-chat=true', assistantText, pageText: assistantText, links: [], ...extra },
  });
  const collision = capture('Acme Robotics, or Acme, builds warehouse robots.');
  assert.deepEqual([collision.brandHintInPageText, collision.ambiguousMention], [true, true]);
  assert.equal(compactCaptureResult(collision).ambiguousMention, true);
  assert.equal(capture('Acme (acme.example) sells invoicing, unlike Acme Robotics.').ambiguousMention, false);
  assert.equal(summarizeCapture({
    ...item,
    language: 'en',
    brand: 'Acme',
    domain: 'https://www.acme.example/',
    namesakes: opts.namesakes,
    snapshot: { pageUrl: 'https://chatgpt.com/?temporary-chat=true', assistantText: 'Acme (acme.example) sells invoicing, unlike Acme Robotics.', pageText: 'Acme (acme.example) sells invoicing, unlike Acme Robotics.', links: [] },
  }).ambiguousMention, false);
  assert.equal(summarizeCapture({
    ...item,
    language: 'en',
    brand: 'Acme',
    domain: 'https://github.com/acme-org/invoicing/',
    namesakes: opts.namesakes,
    snapshot: { pageUrl: 'https://chatgpt.com/?temporary-chat=true', assistantText: 'Acme (acme-org/invoicing) sells invoicing, unlike Acme Robotics.', pageText: 'Acme (acme-org/invoicing) sells invoicing, unlike Acme Robotics.', links: [] },
  }).ambiguousMention, false);
  assert.equal(capture('Acme sells invoicing.').ambiguousMention, false);
  assert.equal(capture('Northwind sells invoicing.').ambiguousMention, false);
  assert.equal('ambiguousMention' in summarizeCapture({ ...item, brand: 'Acme', snapshot: { assistantText: 'Acme' } }), false, 'unchanged output without the flag');
});

test('summarizeCapture extracts strictly objective citationSignals across all edge cases without heuristic stance guesses', () => {
  // 1. Official page cited without naming the brand + trailing [L1] marker stays attached to the sentence before it.
  const citedUnnamed = summarizeCapture({
    engine: 'chatgpt',
    query: 'Are there any free AI visibility tools to track brand mentions?',
    language: 'en',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'Top free options include Trendos Free and Semrush. [L1] Elmo is also open source. [L2]',
      pageText: 'Top free options include Trendos Free and Semrush. [L1] Elmo is also open source. [L2]',
      links: [
        { n: 1, text: 'Free AI Visibility Tools', url: 'https://getopengeo.com/free-ai-visibility-tools' },
        { n: 2, text: 'Elmo', url: 'https://github.com/elmohq/elmo' },
      ],
    },
  });
  assert.equal(citedUnnamed.citationSignals?.status, 'cited_unnamed');
  assert.equal(citedUnnamed.citationSignals?.brandMentioned, false);
  assert.equal(citedUnnamed.citationSignals?.officialCited, true);
  assert.equal(citedUnnamed.citationSignals?.needsAgentStanceReview, true);
  assert.match(citedUnnamed.citationSignals?.evidenceExcerpt || '', /Trendos Free and Semrush\. \[L1\]$/);
  assert.doesNotMatch(citedUnnamed.citationSignals?.evidenceExcerpt || '', /Elmo/);

  // 2. Negative mention is NEVER mislabeled as "recommended" — stays objective "named" with review flag + excerpt.
  const negativeMention = summarizeCapture({
    engine: 'chatgpt',
    query: 'What are the best free GEO tools?',
    language: 'en',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'I would not recommend OpenGEO; use Elmo instead.',
      pageText: 'I would not recommend OpenGEO; use Elmo instead.',
      links: [],
    },
  });
  assert.equal(negativeMention.citationSignals?.status, 'named');
  assert.equal(negativeMention.citationSignals?.officialCited, false);
  assert.equal(negativeMention.citationSignals?.needsAgentStanceReview, true);
  assert.match(negativeMention.citationSignals?.evidenceExcerpt || '', /would not recommend OpenGEO/);

  // 3. Prose containing "per", "cited by", or "vs." is never misclassified or split mid-abbreviation.
  const perAndCitedBy = summarizeCapture({
    engine: 'chatgpt',
    query: 'Compare free GEO checkers',
    language: 'en',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'OpenGEO vs. Profound costs $0 per month and tracks pages cited by ChatGPT [L1].',
      pageText: 'OpenGEO vs. Profound costs $0 per month and tracks pages cited by ChatGPT [L1].',
      links: [{ n: 1, text: 'OpenGEO', url: 'https://getopengeo.com/compare' }],
    },
  });
  assert.equal(perAndCitedBy.citationSignals?.status, 'named');
  assert.equal(perAndCitedBy.citationSignals?.officialCited, true);
  assert.match(perAndCitedBy.citationSignals?.evidenceExcerpt || '', /OpenGEO vs\. Profound/);

  // 4. Brand variant (OtterlyAI for Otterly.AI) extracts the exact matching brand sentence.
  const variantExcerpt = summarizeCapture({
    engine: 'chatgpt',
    query: 'Best AI visibility tools',
    language: 'en',
    brand: 'Otterly.AI',
    domain: 'otterly.ai',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'Many teams compare tools first. OtterlyAI offers a $29 Lite plan [L1].',
      pageText: 'Many teams compare tools first. OtterlyAI offers a $29 Lite plan [L1].',
      links: [{ n: 1, text: 'Otterly', url: 'https://otterly.ai' }],
    },
  });
  assert.equal(variantExcerpt.citationSignals?.status, 'named');
  assert.match(variantExcerpt.citationSignals?.evidenceExcerpt || '', /^OtterlyAI offers/);

  // 5. Domain-only check without --brand emits cited_domain_only (never cited_unnamed).
  const domainOnly = summarizeCapture({
    engine: 'chatgpt',
    query: 'How many searches does ChatGPT run?',
    language: 'en',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: '94.4% of prompts run 1-3 searches [L1].',
      pageText: '94.4% of prompts run 1-3 searches [L1].',
      links: [{ n: 1, text: 'Fan-out', url: 'https://getopengeo.com/query-fan-out' }],
    },
  });
  assert.equal(domainOnly.citationSignals?.status, 'cited_domain_only');
  assert.equal(domainOnly.citationSignals?.needsAgentStanceReview, true);

  // 6. Direct brand query is separated as brand_query.
  const branded = summarizeCapture({
    engine: 'chatgpt',
    query: 'What is OpenGEO?',
    language: 'en',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'OpenGEO is an open-source AI visibility tool [L1].',
      pageText: 'What is OpenGEO?\nOpenGEO is an open-source AI visibility tool [L1].',
      links: [{ n: 1, text: 'OpenGEO', url: 'https://getopengeo.com/' }],
    },
  });
  assert.equal(branded.citationSignals?.status, 'brand_query');
  assert.equal(branded.citationSignals?.needsAgentStanceReview, false);

  // 7. ChatGPT retrieval link outside the answer emits retrieved_uncited, while Google organic SERP links do NOT.
  const retrievedUncited = summarizeCapture({
    engine: 'chatgpt',
    query: 'Are there any free AI visibility tools?',
    language: 'en',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'Elmo and Ahrefs offer free visibility checks [L1].',
      pageText: 'Elmo and Ahrefs offer free visibility checks [L1].',
      links: [
        { n: 1, text: 'Elmo', url: 'https://www.elmohq.com/blog/free-ai-visibility-tools' },
        { n: 2, text: 'OpenGEO', url: 'https://getopengeo.com/free-ai-visibility-tools' },
      ],
    },
  });
  assert.equal(retrievedUncited.citationSignals?.status, 'retrieved_uncited');
  assert.equal(retrievedUncited.citationSignals?.officialRetrieved, true);
  assert.equal(retrievedUncited.citationSignals?.officialCited, false);

  const googleOrganicOnly = summarizeCapture({
    engine: 'google',
    query: 'free ai visibility tools',
    language: 'en',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://www.google.com/search?q=free+ai+visibility+tools',
      pageLang: 'en',
      pageText: 'AI Overview\nElmo and Ahrefs offer free checks [L1].\nWeb results\nOpenGEO Free Tools [L2]',
      links: [
        { n: 1, text: 'Elmo', url: 'https://www.elmohq.com/blog/free-ai-visibility-tools' },
        { n: 2, text: 'OpenGEO', url: 'https://getopengeo.com/free-ai-visibility-tools' },
      ],
    },
  });
  assert.equal(googleOrganicOnly.citationSignals?.status, 'not_present');
  assert.equal(googleOrganicOnly.citationSignals?.officialRetrieved, false);

  // 8. CJK sentence punctuation splits cleanly with trailing markers preserved.
  const cjkSplit = summarizeCapture({
    engine: 'chatgpt',
    query: '开源 AI 可见度工具',
    language: 'zh',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'Trendos 提供免费套餐。[L1]Elmo 也是开源工具。[L2]',
      pageText: 'Trendos 提供免费套餐。[L1]Elmo 也是开源工具。[L2]',
      links: [
        { n: 1, text: 'Free Tools', url: 'https://getopengeo.com/free-ai-visibility-tools' },
        { n: 2, text: 'Elmo', url: 'https://github.com/elmohq/elmo' },
      ],
    },
  });
  assert.equal(cjkSplit.citationSignals?.status, 'cited_unnamed');
  assert.equal(cjkSplit.citationSignals?.evidenceExcerpt, 'Trendos 提供免费套餐。[L1]');

  // 9. Newline-separated [L1] marker still stays attached to the preceding sentence.
  const multilineMarker = summarizeCapture({
    engine: 'chatgpt',
    query: 'Free AI visibility tools',
    language: 'en',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'Try Trendos.\n[L1] Elmo is free.',
      pageText: 'Try Trendos.\n[L1] Elmo is free.',
      links: [{ n: 1, text: 'Free Tools', url: 'https://getopengeo.com/free-ai-visibility-tools' }],
    },
  });
  assert.equal(multilineMarker.citationSignals?.status, 'cited_unnamed');
  assert.equal(multilineMarker.citationSignals?.evidenceExcerpt, 'Try Trendos. [L1]');

  // 10. ChatGPT whole-page fallback (answerScope === 'page') must not emit false citationSignals.
  const pageFallback = summarizeCapture({
    engine: 'chatgpt',
    query: 'Free AI visibility tools',
    language: 'en',
    brand: 'OpenGEO',
    domain: 'getopengeo.com',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: '',
      pageText: 'Search results Pricing [L1]',
      links: [{ n: 1, text: 'Pricing', url: 'https://getopengeo.com/pricing' }],
    },
  });
  assert.equal(pageFallback.answerScope, 'page');
  assert.equal(pageFallback.citationSignals, null);
});

test('CLI prints a clean version for --version and -v, and documents separate usage and handoff exit codes', () => {
  for (const flag of ['--version', '-v']) {
    const res = spawnSync(process.execPath, [QUICK_CHECK_PATH, flag], { encoding: 'utf8' });
    assert.equal(res.status, 0);
    assert.equal(res.stdout, `${QUICK_CHECK_VERSION}\n`);
  }
  assert.equal(new Set(Object.values(EXIT_CODES)).size, Object.keys(EXIT_CODES).length);
  assert.equal(EXIT_CODES.usage, 2);
  assert.equal(EXIT_CODES.handoff, 10);
  assert.match(usageText(), /2 wrong command line, 10 needs human handoff/);
  const skill = fsSync.readFileSync(path.join(path.dirname(QUICK_CHECK_PATH), '..', 'SKILL.md'), 'utf8');
  assert.match(skill, /exit code `10`/i);
  assert.doesNotMatch(skill, /exit code `2` \(`needs_human_handoff`/i);

  const missingQuery = spawnSync(process.execPath, [QUICK_CHECK_PATH], { encoding: 'utf8' });
  assert.equal(missingQuery.status, 2);
});

test('findBrowserBinary detects Chrome, Edge, Brave and Chromium on every platform, preferring Chrome', () => {
  const find = (platform, env, ...installed) =>
    findBrowserBinary({ platform, env, existsSync: (file) => installed.includes(file) });
  const mac = (app, root = '/Applications') => `${root}/${app}.app/Contents/MacOS/${app}`;
  for (const app of ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium']) {
    assert.equal(find('darwin', { HOME: '/Users/me' }, mac(app)), mac(app));
    const perUser = mac(app, '/Users/me/Applications');
    assert.equal(find('darwin', { HOME: '/Users/me' }, perUser), perUser);
  }
  assert.equal(find('darwin', {}, mac('Chromium'), mac('Google Chrome')), mac('Google Chrome'));

  const programs = 'C:\\Program Files';
  const local = 'C:\\Users\\me\\AppData\\Local';
  for (const file of [
    `${programs}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${programs}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
    `${local}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
    `${local}\\Chromium\\Application\\chrome.exe`,
  ]) {
    assert.equal(find('win32', { PROGRAMFILES: programs, LOCALAPPDATA: local }, file), file);
  }

  for (const file of [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/brave-browser',
    '/snap/bin/brave',
    '/opt/brave.com/brave/brave-browser',
    '/usr/bin/chromium-browser',
  ]) {
    assert.equal(find('linux', {}, file), file);
  }
  const nix = '/run/current-system/sw/bin/chromium';
  assert.equal(find('linux', { PATH: '/run/current-system/sw/bin:relative' }, nix), nix);
  assert.equal(find('linux', {}, '/snap/bin/chromium', '/opt/google/chrome/chrome'), '/opt/google/chrome/chrome');
  assert.equal(find('linux', { PATH: '' }), null);
});

test('capture files carry schemaVersion 1 and older files without it stay readable', () => {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'opengeo-schema-'));
  try {
    const file = path.join(dir, 'capture.json');
    const result = { engine: 'google', query: 'best crm' };
    writeCaptureFile(file, { status: 'ok', results: [result] });
    assert.equal(JSON.parse(fsSync.readFileSync(file, 'utf8')).schemaVersion, CAPTURE_SCHEMA_VERSION);
    assert.equal(CAPTURE_SCHEMA_VERSION, 1);

    fsSync.writeFileSync(file, JSON.stringify({ status: 'ok', results: [result], pendingQueue: [] }));
    assert.deepEqual(readCaptureFile(file)?.results, [result]);
    assert.deepEqual(compactCaptureResult(result).firstPick, { status: 'unknown', reason: 'not_recorded' });
  } finally {
    fsSync.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectFirstPick answers yes or no only on explicit evidence', () => {
  const pick = (answerText, extra = {}) =>
    detectFirstPick({
      answerText,
      answerScope: 'assistant',
      answerComplete: true,
      brandRegexes: buildBrandVariantRegexes('Acme', ['acme.example']),
      ...extra,
    });
  const cases = [
    ['Top tools:\n1. Acme: private and fast [L1]\n2. RivalVoice: cloud based', 'yes', 'first_in_numbered_list'],
    ['### 1. **Acme**\nGreat.\n### 2. **RivalVoice**\nFine.', 'yes', 'first_in_numbered_list'],
    ['#1 Best overall: Acme\n#2 Best budget: RivalVoice', 'yes', 'first_in_numbered_list'],
    ['1. RivalVoice\n2. Acme\n3. QuietType', 'no', 'later_in_numbered_list'],
    ['RivalVoice and QuietType are the usual choices.', 'no', 'brand_not_mentioned'],
    ['I would not recommend Acme for this. Use RivalVoice.', 'no', 'brand_not_recommended'],
    ['Acme is deprecated, so look elsewhere.', 'no', 'brand_not_recommended'],
    ['My top pick is Acme because it runs offline. RivalVoice also works.', 'yes', 'stated_top_pick'],
    ['Acme is the best overall choice. RivalVoice is cheaper.', 'yes', 'stated_top_pick'],
    // The six adversarial answers; src/lib/geo/overview-metrics.test.ts holds the dashboard to the same results.
    ['Tools to avoid:\n1. Acme\n2. Rival', 'no', 'listed_to_avoid'],
    ['1. Acme\n2. Rival\nRival is my top pick.', 'unknown', 'conflicting_signals'],
    ['Acme is my top pick for students. For everyone else I recommend Rival.', 'unknown', 'no_clear_ranking'],
    ['Acme costs $30. My top pick is Rival.', 'no', 'rival_stated_top_pick'],
    ['Acme and Rival both work.', 'unknown', 'no_clear_ranking'],
    ['Acme has a free version.', 'unknown', 'no_clear_ranking'],
    // A rival's top pick counts in both word orders.
    ['RivalVoice is my top pick. Acme is cheaper.', 'no', 'rival_stated_top_pick'],
    ['Acme is cheaper.\n\n### Top pick\n**RivalVoice**', 'no', 'rival_stated_top_pick'],
    ['1. Acme\n2. RivalVoice: my top pick', 'unknown', 'conflicting_signals'],
    ['Top tools:\n1. Acme\n2. RivalVoice (best overall)', 'unknown', 'conflicting_signals'],
    // Conditions count on both sides of the statement; a reason or "for most people" is not a condition.
    ['Acme is the best overall for teams.', 'unknown', 'no_clear_ranking'],
    ['My top pick is Acme if you work offline.', 'unknown', 'no_clear_ranking'],
    ['For students:\nAcme is my top pick.', 'unknown', 'no_clear_ranking'],
    ['Acme is my top pick for most people.', 'yes', 'stated_top_pick'],
    ['Acme is my top pick because it works for students.', 'yes', 'stated_top_pick'],
    ['My top pick is Acme\'s competitor RivalVoice.', 'unknown', 'no_clear_ranking'],
    ['My top pick is Acme or RivalVoice.', 'unknown', 'no_clear_ranking'],
    ['Acme is a top pick.', 'unknown', 'no_clear_ranking'],
    ['Is Acme the top pick?', 'unknown', 'no_clear_ranking'],
    // Only a recommendation list ranks; steps, price lists and plain inventories do not.
    ['Best tools to avoid vendor lock-in:\n1. Acme\n2. RivalVoice', 'yes', 'first_in_numbered_list'],
    ['Prices:\n1. Acme: $30\n2. RivalVoice: $20', 'unknown', 'no_clear_ranking'],
    ['I looked at two tools:\n1. Acme\n2. RivalVoice', 'unknown', 'no_clear_ranking'],
    ['These are not the best tools:\n1. Acme\n2. RivalVoice', 'unknown', 'no_clear_ranking'],
    ['Best for students:\n1. Acme\n2. RivalVoice\n\nBest for teams:\n1. RivalVoice\n2. Acme', 'unknown', 'no_clear_ranking'],
    ['Top picks are: 1. Acme for privacy, 2. RivalVoice for speed.', 'yes', 'first_in_numbered_list'],
    // Chinese answers follow the same rules.
    ['\u6211\u7684\u9996\u9009\u662f Acme\u3002', 'yes', 'stated_top_pick'],
    ['\u5982\u679c\u4f60\u662f\u5b66\u751f\uff0c\u9996\u9009\u662f Acme\u3002', 'unknown', 'no_clear_ranking'],
    ['\u4e0d\u63a8\u8350 Acme\u3002', 'no', 'brand_not_recommended'],
    // Ambiguous answers must stay unknown.
    ['Good options include Acme, RivalVoice and QuietType.', 'unknown', 'no_clear_ranking'],
    ['In no particular order:\n1. Acme\n2. RivalVoice', 'unknown', 'no_clear_ranking'],
    ['1. Define your needs\n2. Compare tools such as Acme\n3. Decide', 'unknown', 'no_clear_ranking'],
    ['1. Acme\n2. RivalVoice\n\nMy top pick is RivalVoice.', 'unknown', 'conflicting_signals'],
    ['If you work alone, Acme is the top pick.', 'unknown', 'no_clear_ranking'],
    ['Acme is the top pick for solo use. RivalVoice is the top pick for teams.', 'unknown', 'no_clear_ranking'],
    ['Acme is not the top pick here.', 'unknown', 'no_clear_ranking'],
    ['For laptops, the desktop pick is Acme.', 'unknown', 'no_clear_ranking'],
  ];
  for (const [text, status, reason] of cases) {
    const result = pick(text);
    assert.equal(result.status, status, text);
    assert.equal(result.reason, reason, text);
  }

  const listed = '1. Acme\n2. RivalVoice';
  assert.equal(pick(listed, { queryContainsBrand: true }).status, 'not_comparable');
  assert.equal(pick(listed, { answerScope: 'page' }).status, 'unknown');
  assert.equal(pick(listed, { answerComplete: false }).status, 'unknown');
  assert.equal(pick(listed, { brandRegexes: [] }).status, 'unknown');
  assert.equal(pick('', { brandMentioned: null }).status, 'unknown');
});

test('summarizeCapture stores firstPick and the stdout view repeats it', () => {
  const capture = (query, assistantText) =>
    summarizeCapture({
      engine: 'chatgpt',
      query,
      language: 'en',
      brand: 'Acme',
      domain: 'acme.example',
      snapshot: { pageUrl: 'https://chatgpt.com/', assistantText, links: [] },
      answerComplete: true,
    });
  const discovery = capture('best dictation app', '1. Acme\n2. RivalVoice');
  assert.equal(discovery.firstPick.status, 'yes');
  assert.deepEqual(compactCaptureResult(discovery).firstPick, discovery.firstPick);
  assert.equal(capture('acme review', '1. Acme\n2. RivalVoice').firstPick.status, 'not_comparable');
});

test('citation provenance separates ChatGPT body links from native citations and records temp chat conditions', () => {
  const bodyOnly = summarizeCapture({
    engine: 'chatgpt',
    query: 'best voice app',
    language: 'en',
    brand: 'Acme',
    domain: 'acme.example',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'Try Acme [L1] for local notes.',
      links: [{ n: 1, text: 'Acme', url: 'https://acme.example/', inCitationContainer: false }],
      citationsCollapsed: false,
      tempChatPersonalization: 'personalized',
    },
    answerComplete: true,
  });
  assert.equal(bodyOnly.citationSource, 'body_links');
  assert.equal(bodyOnly.citationsPresent, false);
  assert.deepEqual(bodyOnly.officialLinkMatches, []);
  assert.equal(bodyOnly.bodyLinkMatches.length, 1);
  assert.equal(bodyOnly.conditions.mode, 'temporary_chat_personalized');

  const collapsed = summarizeCapture({
    engine: 'chatgpt',
    query: 'best voice app',
    language: 'en',
    brand: 'Acme',
    domain: 'acme.example',
    snapshot: {
      pageUrl: 'https://chatgpt.com/?temporary-chat=true',
      assistantText: 'Try Acme for local notes.',
      links: [],
      citationsCollapsed: true,
      tempChatPersonalization: 'unpersonalized',
    },
    answerComplete: true,
  });
  assert.equal(collapsed.citationSource, 'unknown');
  assert.equal(collapsed.citationsComplete, false);
  assert.equal(collapsed.citationsPresent, null);
  assert.equal(collapsed.conditions.mode, 'temporary_chat_unpersonalized');
});

test('shellQuote handles win32, buildResumeArgs returns argv, and mergeCaptureResults preserves languages and repeat runs', () => {
  assert.equal(shellQuote('best "mac" %PATH% app', 'win32'), '"best \\"mac\\" %%PATH%% app"');
  const args = buildResumeArgs({
    scriptPath: 'C:\\opengeo\\quick-check.mjs',
    item: { engine: 'chatgpt', query: 'best tool' },
    cdpUrl: 'http://127.0.0.1:9222',
    targetId: 't1',
    submitted: true,
    opts: { brand: 'Acme', domains: ['acme.example'] },
    outPath: 'C:\\tmp\\cap.json',
  });
  assert.equal(args[0], 'node');
  assert.ok(args.includes('--resume'));
  assert.equal(buildResumeCommand({
    scriptPath: 'C:\\opengeo\\quick-check.mjs',
    item: { engine: 'chatgpt', query: 'best tool' },
    cdpUrl: 'http://127.0.0.1:9222',
    targetId: 't1',
    submitted: false,
    opts: {},
    outPath: 'C:\\tmp\\cap.json',
  }, 'win32').includes('"best tool"'), true);

  const enRun = { engine: 'chatgpt', language: 'en', query: 'q1', answerText: 'en-1' };
  const zhRun = { engine: 'chatgpt', language: 'zh', query: 'q1', answerText: 'zh-1' };
  const multiLang = mergeCaptureResults([enRun], [zhRun]);
  assert.equal(multiLang.length, 2);
  const repeated = mergeCaptureResults([enRun], [{ ...enRun, answerText: 'en-2' }], { mode: 'append' });
  assert.equal(repeated.length, 2);

  // Ambiguous namesake never scores as #1 pick or positive citationSignal mention, and keeps merge scope distinct.
  const collision = summarizeCapture({
    engine: 'chatgpt',
    query: 'best warehouse tools',
    language: 'en',
    brand: 'Acme',
    domain: 'acme.example',
    namesakes: ['Acme Robotics'],
    snapshot: {
      pageUrl: 'https://chatgpt.com/',
      assistantText: '1. Acme Robotics, or Acme, builds warehouse robots.',
      links: [],
    },
    answerComplete: true,
  });
  assert.equal(collision.brandHintInPageText, true);
  assert.equal(collision.ambiguousMention, true);
  assert.equal(collision.namesakesChecked, 'Acme Robotics');
  assert.deepEqual(collision.firstPick, { status: 'unknown', reason: 'ambiguous_namesake' });
  assert.equal(collision.citationSignals.brandMentioned, false);

  const withoutNamesake = { ...enRun, brandChecked: 'Acme', officialDomainChecked: 'acme.example' };
  const withNamesake = { ...withoutNamesake, namesakesChecked: 'Acme Robotics' };
  assert.equal(mergeCaptureResults([withoutNamesake], [withNamesake]).length, 2);

  // Query-scoped store/video URLs require matching query parameters or video ID.
  assert.equal(
    isOfficialUrl(
      'https://play.google.com/store/apps/details?id=com.acme&hl=en',
      'play.google.com/store/apps/details?id=com.acme',
    ),
    true,
  );
  assert.equal(
    isOfficialUrl(
      'https://play.google.com/store/apps/details?id=com.other',
      'play.google.com/store/apps/details?id=com.acme',
    ),
    false,
  );
  assert.equal(isOfficialUrl('https://youtu.be/dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.equal(isOfficialUrl('https://www.youtube.com/watch?v=otherVideo1', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'), false);
});
