import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ENGINES,
  MAX_PROMPTS,
  buildResumeCommand,
  cleanCapturedText,
  detectRobotCheck,
  findBrowserBinary,
  getPageTarget,
  isGenuineGoogleSearchHost,
  isOfficialUrl,
  isOpaqueGoogleGoto,
  parseCliArgs,
  resolveCapturedLinks,
  sanitizeUrl,
  shellQuote,
  splitGoogleAiOverview,
  summarizeCapture,
  tryReuseProfileCdp,
  unwrapDirectRedirect,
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
  const fakeFetch = async (url) => {
    fetched.push(url);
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
