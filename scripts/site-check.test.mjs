import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { analyzePage } from '../plugin/skills/ai-search-visibility-check/scripts/page-forensics.mjs';
import {
  collectVerifyUrls,
  diffCaptures,
  evaluateAuditAssertions,
  evaluateRobotsTxt,
  evaluateSiteReadiness,
  extractAuditRivalNames,
  isBenignRedirect,
  renderDiffMarkdown,
  renderVerifyMarkdown,
  verifyUrlKey,
} from '../plugin/skills/ai-search-visibility-check/scripts/site-check.mjs';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('../plugin/skills/ai-search-visibility-check/scripts/opengeo-audit.mjs', import.meta.url));
const WORDS = Array.from({ length: 65 }, (_, i) => `word${i}`).join(' ');

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { timeout: 15_000 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('evaluateRobotsTxt parses large robots.txt past 1,000 rules and marks WAF, truncated, and HTML responses unavailable', () => {
  const manyRules = [
    '\uFEFFUser-agent: *',
    ...Array.from({ length: 1_250 }, (_, i) => `Disallow: /private-${i}/`),
    '',
    'User-agent: OAI-SearchBot',
    'Disallow: /',
    '',
    'User-agent: GPTBot',
    'Disallow: /',
    '',
    'User-agent: Claude-SearchBot',
    'Disallow: /',
    'Allow: /pricing',
  ].join('\n');

  const root = evaluateRobotsTxt({ kind: 'ok', text: manyRules, truncated: false }, '/');
  assert.equal(root.source, 'parsed');
  assert.equal(root.answerBotsAllowed, 2);
  assert.equal(root.answerBotsTotal, 4);
  assert.deepEqual(root.blockedAnswerBots, ['OAI-SearchBot', 'Claude-SearchBot']);
  assert.deepEqual(root.blockedTrainingBots, ['GPTBot']);

  const pricing = evaluateRobotsTxt({ kind: 'ok', text: manyRules, truncated: false }, '/pricing');
  assert.deepEqual(pricing.blockedAnswerBots, ['OAI-SearchBot']);

  const truncated = evaluateRobotsTxt({ kind: 'ok', text: manyRules, truncated: true }, '/');
  assert.equal(truncated.source, 'unavailable');
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.crawlers.every((c) => c.access === 'unknown'), true);

  const html200 = evaluateRobotsTxt({ kind: 'unreadable', status: 200, contentType: 'text/html' }, '/');
  assert.equal(html200.source, 'unavailable');
  assert.equal(html200.unreadable, true);
  assert.equal(html200.answerBotsAllowed, 0);

  const missing = evaluateRobotsTxt({ kind: 'status', status: 404 }, '/');
  assert.equal(missing.source, 'missing');
  assert.equal(missing.answerBotsAllowed, 4);

  const waf = evaluateRobotsTxt({ kind: 'status', status: 403, blockedByWaf: true }, '/');
  assert.equal(waf.source, 'unavailable');
  assert.equal(waf.blockedByWaf, true);
  assert.equal(waf.crawlers.every((c) => c.access === 'unknown'), true);
});

test('evaluateRobotsTxt reports CCBot in training crawlers without failing answer-bot readiness', () => {
  const groupedCdnRobots = [
    'User-agent: *',
    'Allow: /',
    '',
    'User-agent: GPTBot',
    'User-agent: CCBot',
    'Disallow: /',
  ].join('\n');

  const res = evaluateRobotsTxt({ kind: 'ok', text: groupedCdnRobots, truncated: false }, '/');
  assert.equal(res.source, 'parsed');
  assert.equal(res.answerBotsAllowed, 4);
  assert.equal(res.answerBotsTotal, 4);
  assert.deepEqual(res.blockedAnswerBots, []);
  assert.deepEqual(res.blockedTrainingBots, ['GPTBot', 'CCBot']);
  const ccbot = res.crawlers.find((c) => c.id === 'ccbot');
  assert.equal(ccbot?.group, 'training');
  assert.equal(ccbot?.access, 'blocked');

  const readiness = evaluateSiteReadiness({
    url: 'https://acme.example/',
    html: '<html lang="en"><head><title>Acme Voice</title><meta name="description" content="Local voice dictation app for macOS developers and writers."><link rel="canonical" href="https://acme.example/"><script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication","name":"Acme Voice"}</script></head><body><h1>Acme Voice</h1><p>Local voice dictation app for macOS.</p></body></html>',
    status: 200,
    headers: {},
    robots: res,
  });
  assert.equal(readiness.checks.find((c) => c.id === 'robots_answer_bots')?.status, 'pass');

  const allowOverrideRobots = [
    'User-agent: *',
    'Disallow: /',
    '',
    'User-agent: CCBot',
    'Allow: /',
  ].join('\n');
  const overrideRes = evaluateRobotsTxt({ kind: 'ok', text: allowOverrideRobots, truncated: false }, '/');
  assert.equal(overrideRes.blockedTrainingBots.includes('CCBot'), false);
  assert.equal(overrideRes.crawlers.find((c) => c.id === 'ccbot')?.access, 'allowed');
});

test('evaluateSiteReadiness runs all 10 checks on reachable HTML and short-circuits content checks on WAF blocks', () => {
  const cleanHtml = `<html lang="en-US"><head>
    <title>Acme Voice - Local Mac AI Dictation App</title>
    <meta name="description" content="Private offline voice dictation for macOS with mixed English and Chinese accuracy.">
    <link rel="canonical" href="https://acme.example/">
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication","name":"Acme Voice"}</script>
  </head><body><main>
    <h1>Private offline Mac AI dictation</h1>
    <p>Starts at $12 / month with local transcription.</p><p>${WORDS}</p>
  </main></body></html>`;
  const cleanPage = analyzePage({ url: 'https://acme.example/', staticHtml: cleanHtml });
  const cleanRobots = evaluateRobotsTxt({ kind: 'ok', text: 'User-agent: GPTBot\nDisallow: /\n' }, '/');
  const clean = evaluateSiteReadiness({
    forensics: cleanPage,
    robots: cleanRobots,
    finalUrl: 'https://acme.example/',
    httpStatus: 200,
    xRobotsTag: null,
    staticHtml: cleanHtml,
  });
  assert.equal(clean.passed, 10);
  assert.equal(clean.failed, 0);
  assert.equal(clean.unknown, 0);
  assert.equal(clean.blockedByWaf, false);
  assert.equal(clean.heroSemanticCriteria.length, 5);
  assert.deepEqual(clean.topGaps, []);

  // A 403 Access Denied challenge must fail waf_reachable and mark all 8 HTML checks unknown (never pass on "Access Denied").
  const wafHtml = `<html><head><title>Access Denied - Security Firewall</title></head><body><h1>Access Denied</h1></body></html>`;
  const wafPage = analyzePage({ url: 'https://walled.example/', staticHtml: wafHtml, blocked: true });
  const wafRobots = evaluateRobotsTxt({ kind: 'unreadable', status: 200, contentType: 'text/html' }, '/');
  const walled = evaluateSiteReadiness({
    forensics: wafPage,
    robots: wafRobots,
    finalUrl: 'https://walled.example/',
    httpStatus: 403,
    staticHtml: wafHtml,
  });
  assert.equal(walled.blockedByWaf, true);
  assert.equal(walled.passed, 0);
  assert.equal(walled.failed, 1);
  assert.equal(walled.unknown, 9);
  assert.deepEqual(walled.topGaps, ['waf_reachable']);
  assert.deepEqual(walled.heroSemanticCriteria, []);
  assert.equal(walled.checks.find((c) => c.id === 'title_specific')?.status, 'unknown');
  assert.equal(walled.checks.find((c) => c.id === 'noindex')?.status, 'unknown');
});

test('evaluateAuditAssertions preserves query strings, guards redirects, enforces coverage for flag_absent, and checks X-Robots-Tag', () => {
  const audit = {
    schemaVersion: 1,
    targetForensics: {
      flags: [{ code: 'table_names_rival', status: 'detected', evidence: 'RivalVoice (comparison grid: RivalVoice costs less)' }],
    },
    findings: [
      {
        id: 'f-starter',
        title: 'Starter pricing fixed',
        targetUrl: 'https://acme.example/pricing?plan=starter',
        assert: [
          { check: 'flag_absent', value: 'price_blank_in_static' },
          { check: 'static_price_includes', value: '$19' },
          { check: 'jsonld_type_present', value: 'SoftwareApplication' },
          { check: 'h1_includes', value: 'starter' },
        ],
      },
      {
        id: 'f-enterprise',
        title: 'Enterprise pricing separate query URL',
        targetUrl: 'https://acme.example/pricing?plan=enterprise',
        assert: [{ check: 'h1_includes', value: 'enterprise' }],
      },
      {
        id: 'f-dropped',
        title: 'Dropped finding must be ignored',
        targetUrl: 'https://acme.example/ignored',
        assert: [{ check: 'h1_includes', value: 'never-checked' }],
      },
    ],
    criticReviews: [
      { findingId: 'f-starter', verdict: 'keep', reason: null, note: 'Verified.' },
      { findingId: 'f-enterprise', verdict: 'keep', reason: null, note: 'Verified.' },
      { findingId: 'f-dropped', verdict: 'drop', reason: 'false_negative', note: 'Already exists.' },
    ],
  };

  assert.deepEqual(extractAuditRivalNames(audit), ['RivalVoice']);
  assert.deepEqual(collectVerifyUrls(audit), [
    'https://acme.example/pricing?plan=starter',
    'https://acme.example/pricing?plan=enterprise',
  ]);
  assert.equal(isBenignRedirect('http://acme.example/pricing?plan=starter', 'https://www.acme.example/pricing/?plan=starter'), true);
  assert.equal(isBenignRedirect('https://acme.example/pricing?plan=starter', 'https://acme.example/'), false);

  const starterHtml = `<html lang="en"><head>
    <script type="application/ld+json">{"@type":"SoftwareApplication"}</script>
  </head><body><main><h1>Acme Starter Pricing</h1><p>Pro plan $19 / month</p><p>${WORDS}</p></main></body></html>`;
  const entHtml = `<html lang="en"><body><main><h1>Acme Enterprise</h1><p>${WORDS}</p></main></body></html>`;
  const starterPage = analyzePage({
    url: 'https://acme.example/pricing?plan=starter',
    staticHtml: starterHtml,
    renderedHtml: starterHtml,
  });
  const entPage = analyzePage({
    url: 'https://acme.example/pricing?plan=enterprise',
    staticHtml: entHtml,
    renderedHtml: entHtml,
  });
  const robots = evaluateRobotsTxt({ kind: 'status', status: 404 }, '/pricing');
  const readiness = evaluateSiteReadiness({
    forensics: starterPage,
    robots,
    finalUrl: starterPage.url,
    httpStatus: 200,
    staticHtml: starterHtml,
  });

  const passReport = evaluateAuditAssertions(
    audit,
    new Map([
      [
        verifyUrlKey('https://acme.example/pricing?plan=starter'),
        { requestedUrl: 'https://acme.example/pricing?plan=starter', url: starterPage.url, page: starterPage, robots, readiness },
      ],
      [
        verifyUrlKey('https://acme.example/pricing?plan=enterprise'),
        { requestedUrl: 'https://acme.example/pricing?plan=enterprise', url: entPage.url, page: entPage },
      ],
    ]),
  );
  assert.equal(passReport.ok, true);
  assert.deepEqual(passReport.summary, { passed: 5, failed: 0, unknown: 0, total: 5 });
  const md = renderVerifyMarkdown(passReport);
  assert.match(md, /5\/5 passed/);
  assert.match(md, /AI answer crawlers: 4\/4/);

  // Non-benign redirect to homepage fails assertion instead of passing with homepage HTML.
  const redirectedPage = analyzePage({
    url: 'https://acme.example/',
    staticHtml: starterHtml,
    renderedHtml: starterHtml,
  });
  const redirectReport = evaluateAuditAssertions(
    {
      schemaVersion: 1,
      findings: [{ id: 'f-redir', title: 'Retired URL', targetUrl: 'https://acme.example/old-pricing', assert: [{ check: 'h1_includes', value: 'starter' }] }],
      criticReviews: [],
    },
    new Map([[verifyUrlKey('https://acme.example/old-pricing'), { requestedUrl: 'https://acme.example/old-pricing', url: redirectedPage.url, page: redirectedPage }]]),
  );
  assert.equal(redirectReport.ok, false);
  assert.equal(redirectReport.results[0].status, 'fail');
  assert.match(redirectReport.results[0].detail, /redirected to a different page/i);

  // Guard false passes on flag_absent: missing render, missing rivalNames, blocked WAF, and X-Robots-Tag noindex.
  const staticShell = analyzePage({
    url: 'https://acme.example/app',
    staticHtml: `<html><body><div id="root"></div></body></html>`,
  });
  const blockedPage = analyzePage({
    url: 'https://acme.example/waf',
    staticHtml: `<html><body><h1>Access Denied</h1></body></html>`,
    blocked: true,
  });
  const guardAudit = {
    schemaVersion: 1,
    findings: [
      {
        id: 'f-guards',
        title: 'Guard checks',
        targetUrl: 'https://acme.example/app',
        assert: [
          { check: 'flag_absent', value: 'content_only_after_js' },
          { check: 'flag_absent', value: 'table_names_rival' },
          { check: 'flag_absent', value: 'noindex' },
        ],
      },
      {
        id: 'f-blocked',
        title: 'Blocked page cannot pass flag_absent',
        targetUrl: 'https://acme.example/waf',
        assert: [{ check: 'flag_absent', value: 'noindex' }],
      },
    ],
    criticReviews: [],
  };
  const guardReport = evaluateAuditAssertions(
    guardAudit,
    new Map([
      [
        verifyUrlKey('https://acme.example/app'),
        { requestedUrl: 'https://acme.example/app', url: staticShell.url, page: staticShell, xRobotsTag: 'OAI-SearchBot: noindex', rivalNames: [] },
      ],
      [
        verifyUrlKey('https://acme.example/waf'),
        { requestedUrl: 'https://acme.example/waf', url: blockedPage.url, page: blockedPage },
      ],
    ]),
  );
  assert.equal(guardReport.ok, false);
  assert.equal(guardReport.results.find((r) => r.value === 'content_only_after_js')?.status, 'unknown');
  assert.equal(guardReport.results.find((r) => r.value === 'table_names_rival')?.status, 'unknown');
  assert.equal(guardReport.results.find((r) => r.findingId === 'f-guards' && r.value === 'noindex')?.status, 'fail');
  assert.equal(guardReport.results.find((r) => r.findingId === 'f-blocked')?.status, 'unknown');

  // P1-13: extractAuditRivalNames ignores unknown table_names_rival flags, and thin SPA shell + blocked render
  // returns unknown (never false pass) for flag_absent(table_names_rival) even when rivalNames are supplied.
  const thinShellBlockedRender = analyzePage({
    url: 'https://acme.example/spa-compare',
    staticHtml: '<html><body><div id="root"></div></body></html>',
    renderedHtml: '<html><head><title>Just a moment...</title></head><body><p>Checking your browser.</p></body></html>',
    rivalNames: ['RivalVoice'],
  });
  assert.deepEqual(
    extractAuditRivalNames({
      targetForensics: {
        flags: [
          ...thinShellBlockedRender.flags,
          { code: 'table_names_rival', status: 'detected', evidence: 'QuietType (table: QuietType)' },
        ],
      },
    }),
    ['QuietType'],
  );
  const spaRivalReport = evaluateAuditAssertions(
    {
      schemaVersion: 1,
      findings: [
        {
          id: 'f-spa-rival',
          title: 'Rival comparison removed',
          targetUrl: 'https://acme.example/spa-compare',
          assert: [{ check: 'flag_absent', value: 'table_names_rival' }],
        },
      ],
      criticReviews: [],
    },
    new Map([
      [
        verifyUrlKey('https://acme.example/spa-compare'),
        {
          requestedUrl: 'https://acme.example/spa-compare',
          url: thinShellBlockedRender.url,
          page: thinShellBlockedRender,
          rivalNames: ['RivalVoice'],
        },
      ],
    ]),
  );
  assert.equal(spaRivalReport.ok, false);
  assert.equal(spaRivalReport.results[0].status, 'unknown');
});

test('diffCaptures excludes page-scope fallbacks, language mismatches, null brand hints, and changed domains', async () => {
  const before = {
    results: [
      {
        engine: 'chatgpt',
        language: 'en',
        query: 'best mac dictation app',
        capturedAt: '2026-12-01T00:00:00Z',
        answerScope: 'assistant',
        answerComplete: true,
        brandChecked: 'Acme',
        brandHintInPageText: false,
        queryContainsBrand: false,
        citationsPresent: true,
        officialDomainChecked: 'acme.example',
        officialLinkMatches: [],
        externalDomains: [{ domain: 'wisprflow.ai', count: 2 }, { domain: 'superwhisper.com', count: 1 }],
      },
      {
        engine: 'google',
        language: 'en',
        query: 'best mac dictation app',
        capturedAt: '2026-12-01T00:00:00Z',
        answerScope: 'ai_overview',
        answerComplete: true,
        brandChecked: 'Acme',
        brandHintInPageText: false,
        queryContainsBrand: false,
        citationsPresent: true,
        officialDomainChecked: 'acme.example',
        officialLinkMatches: [],
        externalDomains: [{ domain: 'wisprflow.ai', count: 1 }],
      },
      {
        engine: 'chatgpt',
        language: 'en',
        query: 'page scope fallback prompt',
        capturedAt: '2026-12-01T00:00:00Z',
        answerScope: 'page',
        answerComplete: true,
        brandChecked: 'Acme',
        brandHintInPageText: false,
        queryContainsBrand: false,
        citationsPresent: true,
        officialDomainChecked: 'acme.example',
        officialLinkMatches: [],
        externalDomains: [],
      },
      {
        engine: 'chatgpt',
        language: 'en',
        query: 'brand omitted in round 1',
        capturedAt: '2026-12-01T00:00:00Z',
        answerScope: 'assistant',
        answerComplete: true,
        brandChecked: null,
        brandHintInPageText: null,
        queryContainsBrand: false,
        citationsPresent: true,
        officialDomainChecked: 'acme.example',
        officialLinkMatches: [],
        externalDomains: [],
      },
      {
        engine: 'chatgpt',
        language: 'en',
        query: 'acme voice review',
        capturedAt: '2026-12-01T00:00:00Z',
        answerScope: 'assistant',
        answerComplete: true,
        brandChecked: 'Acme',
        brandHintInPageText: true,
        queryContainsBrand: true,
        citationsPresent: false,
        officialDomainChecked: 'acme.example',
        officialLinkMatches: [],
        externalDomains: [],
      },
    ],
  };

  const after = {
    results: [
      {
        engine: 'chatgpt',
        language: 'en',
        query: '  Best Mac Dictation App ',
        capturedAt: '2026-12-15T00:00:00Z',
        answerScope: 'assistant',
        answerComplete: true,
        brandChecked: 'Acme',
        brandHintInPageText: true,
        queryContainsBrand: false,
        citationsPresent: true,
        officialDomainChecked: 'acme.example',
        officialLinkMatches: [{ n: 1, text: 'Acme', url: 'https://acme.example/pricing' }],
        externalDomains: [{ domain: 'wisprflow.ai', count: 1 }],
      },
      {
        engine: 'google',
        language: 'en',
        query: 'best mac dictation app',
        capturedAt: '2026-12-15T00:00:00Z',
        answerScope: 'ai_overview',
        answerComplete: true,
        brandChecked: 'Acme',
        brandHintInPageText: true,
        queryContainsBrand: false,
        citationsPresent: true,
        officialDomainChecked: 'other.example', // changed --domain -> not citation-comparable
        officialLinkMatches: [{ n: 1, text: 'Other', url: 'https://other.example/' }],
        externalDomains: [{ domain: 'wisprflow.ai', count: 1 }],
      },
      {
        engine: 'chatgpt',
        language: 'en',
        query: 'page scope fallback prompt',
        capturedAt: '2026-12-15T00:00:00Z',
        answerScope: 'assistant',
        answerComplete: true,
        brandChecked: 'Acme',
        brandHintInPageText: true,
        queryContainsBrand: false,
        citationsPresent: true,
        officialDomainChecked: 'acme.example',
        officialLinkMatches: [],
        externalDomains: [],
      },
      {
        engine: 'chatgpt',
        language: 'en',
        query: 'brand omitted in round 1',
        capturedAt: '2026-12-15T00:00:00Z',
        answerScope: 'assistant',
        answerComplete: true,
        brandChecked: 'Acme',
        brandHintInPageText: true,
        queryContainsBrand: false,
        citationsPresent: true,
        officialDomainChecked: 'acme.example',
        officialLinkMatches: [],
        externalDomains: [],
      },
      {
        engine: 'chatgpt',
        language: 'zh', // different language -> not merged with EN
        query: 'best mac dictation app',
        capturedAt: '2026-12-15T00:00:00Z',
        answerScope: 'assistant',
        answerComplete: true,
        brandChecked: 'Acme',
        brandHintInPageText: true,
        queryContainsBrand: false,
        citationsPresent: true,
        officialDomainChecked: 'acme.example',
        officialLinkMatches: [],
        externalDomains: [],
      },
      {
        engine: 'chatgpt',
        language: 'en',
        query: 'acme voice review',
        capturedAt: '2026-12-15T00:00:00Z',
        answerScope: 'assistant',
        answerComplete: true,
        brandChecked: 'Acme',
        brandHintInPageText: true,
        queryContainsBrand: true,
        citationsPresent: false,
        officialDomainChecked: 'acme.example',
        officialLinkMatches: [],
        externalDomains: [],
      },
    ],
  };

  const diff = diffCaptures(before, after);
  assert.equal(diff.overall.comparablePrompts, 3);
  assert.equal(diff.overall.comparableMentions, 2); // 'brand omitted in round 1' excluded from mention delta
  assert.equal(diff.overall.mentionsBefore, 0);
  assert.equal(diff.overall.mentionsAfter, 2);
  assert.equal(diff.overall.mentionsDelta, 2);
  assert.equal(diff.overall.comparableCitations, 2); // chatgpt main + brand-omitted (both acme.example), google excluded due to domain change
  assert.equal(diff.overall.citationsBefore, 0);
  assert.equal(diff.overall.citationsAfter, 1);
  assert.equal(diff.brandPrompts.length, 1);
  assert.equal(diff.excluded.some((e) => e.query === 'page scope fallback prompt' && e.reason === 'not_comparable_answer'), true);
  assert.equal(diff.excluded.some((e) => e.language === 'zh' && e.reason === 'only_in_after'), true);

  const chatgptRow = diff.promptChanges.find((row) => row.engine === 'chatgpt' && row.query.toLowerCase().includes('best mac'));
  assert.deepEqual(chatgptRow?.addedOfficialUrls, ['https://acme.example/pricing']);
  assert.deepEqual(chatgptRow?.removedCompetitorDomains, ['superwhisper.com']);

  const omittedBrandRow = diff.promptChanges.find((row) => row.query === 'brand omitted in round 1');
  assert.equal(omittedBrandRow?.mention.comparable, false);
  assert.equal(omittedBrandRow?.mention.change, 'not_comparable');

  const md = renderDiffMarkdown(diff);
  assert.match(md, /0\/2 -> 2\/2 \(\+2\)/);
  assert.match(md, /0\/2 -> 1\/2 \(\+1\)/);
  assert.match(md, /rivals dropped: superwhisper\.com/);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-site-check-'));
  try {
    const beforePath = path.join(dir, 'before.json');
    const afterPath = path.join(dir, 'after.json');
    const auditPath = path.join(dir, 'audit.json');
    await fs.writeFile(beforePath, JSON.stringify(before));
    await fs.writeFile(afterPath, JSON.stringify(after));
    await fs.writeFile(
      auditPath,
      JSON.stringify({
        schemaVersion: 1,
        findings: [
          {
            id: 'f-private',
            title: 'Private URL rejected by SSRF guard',
            targetUrl: 'http://127.0.0.1:4327/secret',
            assert: [{ check: 'h1_includes', value: 'secret' }],
          },
        ],
        criticReviews: [],
      }),
    );

    const diffCli = await runCli(['diff', '--before', beforePath, '--after', afterPath, '--format', 'md']);
    assert.equal(diffCli.code, 0, diffCli.stderr);
    assert.match(diffCli.stdout, /0\/2 -> 2\/2 \(\+2\)/);

    const verifyCli = await runCli(['verify', '--file', auditPath]);
    assert.equal(verifyCli.code, 1);
    const parsedVerify = JSON.parse(verifyCli.stdout);
    assert.equal(parsedVerify.ok, false);
    assert.match(parsedVerify.results[0].detail, /private or local address/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('diffCaptures aggregates repeat runs per prompt into X/N rates instead of overwriting prior runs', () => {
  const mkRow = (overrides) => ({
    engine: 'chatgpt',
    language: 'en',
    query: 'free ai visibility tools',
    capturedAt: '2026-12-01T00:00:00Z',
    answerScope: 'assistant',
    answerComplete: true,
    brandChecked: 'Acme',
    brandHintInPageText: false,
    queryContainsBrand: false,
    citationsPresent: true,
    officialDomainChecked: 'acme.example',
    officialLinkMatches: [],
    externalDomains: [{ domain: 'rival.example', count: 1 }],
    ...overrides,
  });

  const before = {
    results: [
      // Prompt 1: 0/3 mentions, 0/3 citations
      mkRow({ brandHintInPageText: false }),
      mkRow({ brandHintInPageText: false }),
      mkRow({ brandHintInPageText: false }),
      // Prompt 2: 1/2 mentions
      mkRow({ query: 'acme alternatives', brandHintInPageText: true }),
      mkRow({ query: 'acme alternatives', brandHintInPageText: false }),
    ],
  };

  const after = {
    results: [
      // Prompt 1: 2/3 mentions, 1/3 citations, plus 1 unusable page-scope fallback that should be ignored
      mkRow({ capturedAt: '2026-12-15T00:00:00Z', brandHintInPageText: true, officialLinkMatches: [{ n: 1, text: 'Acme', url: 'https://acme.example/free' }] }),
      mkRow({ capturedAt: '2026-12-15T00:00:00Z', brandHintInPageText: false }),
      mkRow({ capturedAt: '2026-12-15T00:00:00Z', brandHintInPageText: true }),
      mkRow({ capturedAt: '2026-12-15T00:00:00Z', answerScope: 'page', brandHintInPageText: false }),
      // Prompt 2: 2/2 mentions (rate improved 50% -> 100%)
      mkRow({ query: 'acme alternatives', capturedAt: '2026-12-15T00:00:00Z', brandHintInPageText: true }),
      mkRow({ query: 'acme alternatives', capturedAt: '2026-12-15T00:00:00Z', brandHintInPageText: true }),
    ],
  };

  const diff = diffCaptures(before, after);
  assert.equal(diff.overall.comparablePrompts, 2);
  assert.equal(diff.overall.hasRepeatRuns, true);
  assert.equal(diff.overall.mentionHitsBefore, 1);
  assert.equal(diff.overall.mentionRunsBefore, 5);
  assert.equal(diff.overall.mentionHitsAfter, 4);
  assert.equal(diff.overall.mentionRunsAfter, 5);
  assert.equal(diff.overall.citationHitsBefore, 0);
  assert.equal(diff.overall.citationHitsAfter, 1);

  const p1 = diff.promptChanges.find((row) => row.query === 'free ai visibility tools');
  assert.equal(p1?.beforeRuns, 3);
  assert.equal(p1?.afterRuns, 3);
  assert.equal(p1?.mention.beforeHits, 0);
  assert.equal(p1?.mention.afterHits, 2);
  assert.equal(p1?.mention.beforeRate, 0);
  assert.equal(p1?.mention.afterRate, 0.667);
  assert.equal(p1?.mention.change, 'gained');
  assert.equal(p1?.citation.beforeHits, 0);
  assert.equal(p1?.citation.afterHits, 1);
  assert.equal(p1?.citation.change, 'gained');

  const p2 = diff.promptChanges.find((row) => row.query === 'acme alternatives');
  assert.equal(p2?.mention.beforeHits, 1);
  assert.equal(p2?.mention.beforeRuns, 2);
  assert.equal(p2?.mention.afterHits, 2);
  assert.equal(p2?.mention.afterRuns, 2);
  assert.equal(p2?.mention.change, 'gained');

  const md = renderDiffMarkdown(diff);
  assert.match(md, /runs: 1\/5 \(20%\) -> 4\/5 \(80%\)/);
  assert.match(md, /0\/3 \(0%\) -> 2\/3 \(67%\)/);
  assert.match(md, /1\/2 \(50%\) -> 2\/2 \(100%\)/);
});

test('diffCaptures compares cited_unnamed with rates/denominators and marks legacy baselines non-comparable', () => {
  const base = {
    engine: 'chatgpt',
    language: 'en',
    query: 'free ai visibility tools',
    answerScope: 'assistant',
    answerComplete: true,
    brandChecked: 'OpenGEO',
    queryContainsBrand: false,
    citationsPresent: true,
    officialDomainChecked: 'getopengeo.com',
    externalDomains: [],
  };
  // Unequal sample sizes: 1/1 (100%) before -> 2/10 (20%) after must show denominators and rate reduction.
  const before = {
    results: [
      {
        ...base,
        capturedAt: '2026-12-21T00:00:00Z',
        brandHintInPageText: false,
        officialLinkMatches: [{ n: 1, text: 'Free Tools', url: 'https://getopengeo.com/free-ai-visibility-tools' }],
        citationSignals: { status: 'cited_unnamed', brandMentioned: false, officialCited: true },
      },
    ],
  };
  const after = {
    results: [
      ...Array.from({ length: 2 }, () => ({
        ...base,
        capturedAt: '2026-12-26T00:00:00Z',
        brandHintInPageText: false,
        officialLinkMatches: [{ n: 1, text: 'Free Tools', url: 'https://getopengeo.com/free-ai-visibility-tools' }],
        citationSignals: { status: 'cited_unnamed', brandMentioned: false, officialCited: true },
      })),
      ...Array.from({ length: 8 }, () => ({
        ...base,
        capturedAt: '2026-12-26T00:00:00Z',
        brandHintInPageText: true,
        officialLinkMatches: [{ n: 1, text: 'OpenGEO', url: 'https://getopengeo.com/free-ai-visibility-tools' }],
        citationSignals: { status: 'named', brandMentioned: true, officialCited: true },
      })),
    ],
  };

  const diff = diffCaptures(before, after);
  assert.equal(diff.overall.comparableSignals, 1);
  assert.equal(diff.overall.citedUnnamedHitsBefore, 1);
  assert.equal(diff.overall.citedUnnamedHitsAfter, 2);
  assert.equal(diff.overall.signalRunsBefore, 1);
  assert.equal(diff.overall.signalRunsAfter, 10);
  assert.equal(diff.promptChanges[0]?.signals?.comparable, true);
  assert.equal(diff.promptChanges[0]?.signals?.citedUnnamedBeforeRate, 1);
  assert.equal(diff.promptChanges[0]?.signals?.citedUnnamedAfterRate, 0.2);
  assert.deepEqual(diff.promptChanges[0]?.signals?.statusCountsAfter, { cited_unnamed: 2, named: 8 });
  const md = renderDiffMarkdown(diff);
  assert.match(md, /Cited without brand mention \(overall\).*1\/1 \(100%\) -> 2\/10 \(20%\)/);
  assert.match(md, /cited-unnamed: 1\/1 \(100%\) -> 2\/10 \(20%\)/);

  // Legacy baseline without citationSignals must never be treated as 0 hits.
  const legacyBefore = {
    results: [
      {
        ...base,
        capturedAt: '2026-12-10T00:00:00Z',
        brandHintInPageText: false,
        officialLinkMatches: [{ n: 1, text: 'Free Tools', url: 'https://getopengeo.com/free-ai-visibility-tools' }],
      },
    ],
  };
  const legacyDiff = diffCaptures(legacyBefore, after);
  assert.equal(legacyDiff.overall.comparableSignals, 0);
  assert.equal(legacyDiff.promptChanges[0]?.signals?.comparable, false);
  assert.equal(legacyDiff.promptChanges[0]?.signals?.citedUnnamedBeforeHits, null);
  assert.doesNotMatch(renderDiffMarkdown(legacyDiff), /cited-unnamed:/);
});
