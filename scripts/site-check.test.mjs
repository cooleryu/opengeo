import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HttpStatusError, runAuditCli } from '../plugin/skills/ai-search-visibility-check/scripts/opengeo-audit.mjs';
import { analyzePage } from '../plugin/skills/ai-search-visibility-check/scripts/page-forensics.mjs';
import {
  collectVerifyUrls,
  diffCaptures,
  evaluateAuditAssertions,
  evaluateRobotsTxt,
  evaluateSiteReadiness,
  READINESS_CHECK_IDS,
  READINESS_GAP_PRIORITY,
  extractAuditRivalNames,
  isBenignRedirect,
  renderDiffMarkdown,
  renderReadinessMarkdown,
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
  assert.equal(root.answerBotsAllowed, 3);
  assert.equal(root.answerBotsTotal, 5);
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
  assert.equal(missing.answerBotsAllowed, 5);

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
  assert.equal(res.answerBotsAllowed, 5);
  assert.equal(res.answerBotsTotal, 5);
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

test('evaluateSiteReadiness runs all 14 checks on reachable HTML and short-circuits content checks on WAF blocks', () => {
  const cleanHtml = `<html lang="en-US"><head>
    <title>Acme Voice - Local Mac AI Dictation App</title>
    <meta name="description" content="Private offline voice dictation for macOS with mixed English and Chinese accuracy.">
    <link rel="canonical" href="https://acme.example/">
    <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"SoftwareApplication","name":"Acme Voice"},{"@type":"Organization","name":"Acme","sameAs":["https://github.com/acme"]}]}</script>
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
  assert.equal(clean.passed, 14);
  assert.equal(clean.total, 14);
  assert.equal(clean.failed, 0);
  assert.equal(clean.unknown, 0);
  assert.equal(clean.blockedByWaf, false);
  assert.equal(clean.heroSemanticCriteria.length, 5);
  assert.deepEqual(clean.topGaps, []);

  // A 403 Access Denied challenge must fail waf_reachable and mark every HTML check unknown (never pass on "Access Denied").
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
  assert.equal(walled.failed, 2);
  assert.equal(walled.unknown, 12);
  assert.equal(walled.engines.chatgpt.readiness, 'unknown');
  assert.deepEqual(walled.engines.google_ai.risks, ['waf_reachable']);
  assert.deepEqual(walled.topGaps, ['http_ok', 'waf_reachable']);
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
  assert.match(md, /AI answer crawlers: 5\/5/);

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

const OPEN_ROBOTS = evaluateRobotsTxt({ kind: 'status', status: 404 }, '/');

function acmeHtml({ head = '', body = '', h1 = '<h1>Private offline Mac dictation</h1>', lang = ' lang="en"' } = {}) {
  return `<html${lang}><head>
    <title>Acme Voice - Offline Mac Dictation App</title>
    <meta name="description" content="Private offline voice dictation for macOS writers and developers.">
    ${head}
  </head><body><main>${h1}<p>${WORDS}</p>${body}</main></body></html>`;
}

function readinessOf(staticHtml, { url = 'https://acme.example/pricing', renderedHtml = null, robots = OPEN_ROBOTS, ...rest } = {}) {
  const forensics = analyzePage({ url, staticHtml, renderedHtml });
  return evaluateSiteReadiness({ forensics, robots, finalUrl: url, staticHtml, ...rest });
}

const statusOf = (readiness, id) => readiness.checks.find((item) => item.id === id)?.status;
const robotsBlocking = (...tokens) =>
  evaluateRobotsTxt({ kind: 'ok', text: tokens.map((token) => `User-agent: ${token}\nDisallow: /\n`).join('\n') }, '/pricing');

test('readiness reports the 14 canonical checks in the same order as the hosted MCP server', () => {
  const readiness = readinessOf(acmeHtml());
  assert.deepEqual(readiness.checks.map((item) => item.id), [
    'robots_answer_bots', 'http_ok', 'waf_reachable', 'noindex', 'snippet_controls', 'server_rendered_hero', 'single_h1',
    'title_specific', 'meta_description', 'canonical_ok', 'html_lang', 'jsonld_valid', 'jsonld_entity', 'entity_sameas',
  ]);
  assert.deepEqual([...READINESS_GAP_PRIORITY].sort(), [...READINESS_CHECK_IDS].sort());
  assert.equal(readiness.passed + readiness.failed + readiness.unknown, readiness.total);
});

test('engine readiness follows each engine’s own crawler, and other answer bots only affect the combined check', () => {
  const chatgptBlocked = readinessOf(acmeHtml(), { robots: robotsBlocking('OAI-SearchBot') });
  assert.equal(chatgptBlocked.engines.chatgpt.readiness, 'blocked');
  assert.deepEqual(chatgptBlocked.engines.chatgpt.blockers, ['robots_answer_bots']);
  assert.equal(chatgptBlocked.engines.google_ai.readiness, 'ready');

  const googleBlocked = readinessOf(acmeHtml(), { robots: robotsBlocking('Googlebot') });
  assert.equal(googleBlocked.engines.chatgpt.readiness, 'ready');
  assert.equal(googleBlocked.engines.google_ai.readiness, 'blocked');

  const userBotBlocked = readinessOf(acmeHtml(), { robots: robotsBlocking('ChatGPT-User') });
  assert.equal(statusOf(userBotBlocked, 'robots_answer_bots'), 'pass');
  assert.equal(userBotBlocked.engines.chatgpt.readiness, 'ready');
  assert.deepEqual(userBotBlocked.engines.chatgpt.risks, []);
  assert.equal(userBotBlocked.engines.chatgpt.crawlers['ChatGPT-User'], 'blocked');

  const perplexityBlocked = readinessOf(acmeHtml(), { robots: robotsBlocking('PerplexityBot') });
  assert.equal(statusOf(perplexityBlocked, 'robots_answer_bots'), 'pass');
  assert.equal(perplexityBlocked.engines.chatgpt.readiness, 'ready');
  assert.equal(perplexityBlocked.engines.google_ai.readiness, 'ready');

  const skipped = readinessOf(acmeHtml(), { robots: null });
  assert.equal(skipped.engines.chatgpt.readiness, 'unknown');
  assert.equal(skipped.engines.google_ai.readiness, 'unknown');
});

test('a JavaScript-only page is a ChatGPT risk while Google AI is judged on the rendered copy when there is one', () => {
  const shell = '<html lang="en"><head><title>Acme Voice - Offline Mac Dictation App</title></head><body><div id="root"></div></body></html>';
  const rendered = readinessOf(shell, { renderedHtml: acmeHtml() });
  assert.equal(statusOf(rendered, 'server_rendered_hero'), 'fail');
  assert.equal(statusOf(rendered, 'single_h1'), 'unknown');
  assert.equal(rendered.engines.chatgpt.readiness, 'at_risk');
  assert.deepEqual(rendered.engines.chatgpt.risks, ['server_rendered_hero']);
  assert.equal(rendered.engines.chatgpt.htmlSource, 'static');
  assert.equal(rendered.engines.google_ai.readiness, 'ready');
  assert.equal(rendered.engines.google_ai.htmlSource, 'rendered');

  // Without a rendered copy Google executes JS, so static-only JS shell only risks ChatGPT (matching hosted MCP).
  const staticOnly = readinessOf(shell);
  assert.equal(staticOnly.engines.chatgpt.readiness, 'at_risk');
  assert.deepEqual(staticOnly.engines.chatgpt.risks, ['server_rendered_hero']);
  assert.equal(staticOnly.engines.google_ai.htmlSource, 'static');
  assert.equal(staticOnly.engines.google_ai.readiness, 'ready');
  assert.deepEqual(staticOnly.engines.google_ai.risks, []);
});

test('noindex and snippet limits apply only to the engine they name', () => {
  const googleNoindex = readinessOf(acmeHtml({ head: '<meta name="googlebot" content="noindex">' }));
  assert.equal(statusOf(googleNoindex, 'noindex'), 'fail');
  assert.equal(googleNoindex.engines.google_ai.readiness, 'blocked');
  assert.equal(googleNoindex.engines.chatgpt.readiness, 'ready');

  const chatgptNoindex = readinessOf(acmeHtml(), { xRobotsTag: 'oai-searchbot: noindex' });
  assert.equal(statusOf(chatgptNoindex, 'noindex'), 'fail');
  assert.deepEqual(chatgptNoindex.engines.chatgpt.blockers, ['noindex']);
  assert.equal(chatgptNoindex.engines.google_ai.readiness, 'ready');

  const everywhere = readinessOf(acmeHtml({ head: '<meta name="robots" content="index, max-snippet: 20">' }));
  assert.equal(statusOf(everywhere, 'snippet_controls'), 'fail');
  assert.deepEqual(everywhere.engines.chatgpt.risks, ['snippet_controls']);
  assert.deepEqual(everywhere.engines.google_ai.risks, ['snippet_controls']);

  const dataAttribute = readinessOf(acmeHtml({ body: '<section data-nosnippet>Hidden from snippets</section>' }));
  assert.deepEqual(dataAttribute.engines.chatgpt.risks, []);
  assert.deepEqual(dataAttribute.engines.google_ai.risks, ['snippet_controls']);

  for (const fine of ['max-snippet:-1, max-image-preview:large', 'max-snippet:160', 'index, max-image-preview:none']) {
    const readiness = readinessOf(acmeHtml({ head: `<meta name="robots" content="${fine}">` }));
    assert.equal(statusOf(readiness, 'snippet_controls'), 'pass', fine);
    assert.equal(statusOf(readiness, 'noindex'), 'pass', fine);
  }
  const footerOnly = readinessOf(acmeHtml({ body: '<footer><div data-nosnippet>Cookie notice</div></footer>' }));
  assert.equal(statusOf(footerOnly, 'snippet_controls'), 'pass');

  // A directive that JavaScript adds reaches Google, not a crawler that reads only the static HTML.
  const added = readinessOf(acmeHtml(), { renderedHtml: acmeHtml({ head: '<meta name="robots" content="noindex">' }) });
  assert.equal(added.engines.chatgpt.readiness, 'ready');
  assert.equal(added.engines.google_ai.readiness, 'blocked');
});

test('structured data checks separate broken JSON, missing entities and missing sameAs links', () => {
  const ld = (json) => `<script type="application/ld+json">${json}</script>`;
  const none = readinessOf(acmeHtml());
  assert.equal(statusOf(none, 'jsonld_valid'), 'pass');
  assert.equal(statusOf(none, 'jsonld_entity'), 'fail');
  assert.equal(statusOf(none, 'entity_sameas'), 'unknown');

  const broken = readinessOf(acmeHtml({ head: ld('{"@type":"Organization",}') }));
  assert.equal(statusOf(broken, 'jsonld_valid'), 'fail');
  assert.deepEqual(broken.engines.chatgpt.risks, ['jsonld_valid']);
  assert.deepEqual(broken.engines.google_ai.risks, ['jsonld_valid']);

  const service = readinessOf(acmeHtml({ head: ld('{"@type":"https://schema.org/Service","name":"Acme"}') }));
  assert.equal(statusOf(service, 'jsonld_entity'), 'pass');
  assert.equal(statusOf(service, 'entity_sameas'), 'unknown');

  const noLinks = readinessOf(acmeHtml({ head: ld('{"@type":"Organization","name":"Acme","sameAs":["not a url"]}') }));
  assert.equal(statusOf(noLinks, 'entity_sameas'), 'fail');
  const linked = readinessOf(acmeHtml({ head: ld('{"@type":"Product","brand":{"@type":"Organization","sameAs":"https://github.com/acme"}}') }));
  assert.equal(statusOf(linked, 'entity_sameas'), 'pass');
});

test('canonical_ok accepts a missing or same-site canonical and fails the harmful ones', () => {
  const withCanonical = (href, extra = {}) => readinessOf(acmeHtml({ head: href ? `<link rel="canonical" href="${href}">` : '' }), extra);
  for (const fine of ['', 'https://acme.example/pricing/', '/pricing', 'https://acme.example/plans']) {
    assert.equal(statusOf(withCanonical(fine), 'canonical_ok'), 'pass', fine || 'missing');
  }
  for (const bad of ['https://other.example/pricing', 'https://acme.example/', 'mailto:hi@acme.example']) {
    const readiness = withCanonical(bad);
    assert.equal(statusOf(readiness, 'canonical_ok'), 'fail', bad);
    assert.deepEqual(readiness.engines.chatgpt.risks, ['canonical_ok']);
  }
  const conflicting = withCanonical('https://acme.example/pricing', { linkHeader: '<https://acme.example/plans>; rel="canonical"' });
  assert.match(conflicting.checks.find((item) => item.id === 'canonical_ok').evidence, /^conflicting/);
});

test('an HTTP error blocks both engines and leaves content checks unknown', () => {
  const readiness = evaluateSiteReadiness({ robots: OPEN_ROBOTS, finalUrl: 'https://acme.example/gone', httpStatus: 404 });
  assert.equal(statusOf(readiness, 'http_ok'), 'fail');
  assert.equal(statusOf(readiness, 'waf_reachable'), 'pass');
  assert.equal(statusOf(readiness, 'title_specific'), 'unknown');
  assert.equal(readiness.unknown, 11);
  assert.deepEqual(readiness.topGaps, ['http_ok']);
  assert.deepEqual(readiness.engines.chatgpt.blockers, ['http_ok']);
  assert.equal(readiness.engines.google_ai.readiness, 'blocked');

  const rateLimited = evaluateSiteReadiness({ robots: OPEN_ROBOTS, finalUrl: 'https://acme.example/', httpStatus: 429 });
  assert.equal(statusOf(rateLimited, 'http_ok'), 'fail');
  assert.equal(statusOf(rateLimited, 'waf_reachable'), 'unknown');
  assert.equal(rateLimited.engines.chatgpt.readiness, 'unknown');
  assert.deepEqual(rateLimited.engines.chatgpt.risks, ['http_ok']);
});

async function captureCli(args, deps) {
  const original = process.stdout.write;
  let stdout = '';
  process.stdout.write = (chunk) => {
    stdout += chunk;
    return true;
  };
  try {
    return { code: await runAuditCli(args, deps), stdout };
  } finally {
    process.stdout.write = original;
  }
}

test('page --format md renders engine readiness and all 14 checks with page text escaped', async () => {
  const html = acmeHtml({ h1: '<h1>Dictate | [click](https://evil.example)</h1>' });
  const url = 'https://acme.example/pricing';
  const inspectPage = async () => ({
    page: analyzePage({ url, staticHtml: html }),
    robots: OPEN_ROBOTS,
    readiness: readinessOf(html),
    fetch: { requestedUrl: url, httpStatus: 200, fetchedAt: '2026-12-25T00:00:00.000Z', rendered: false },
  });
  const md = await captureCli(['page', '--url', url, '--format', 'md'], { inspectPage });
  assert.equal(md.code, 0);
  assert.match(md.stdout, /\| ChatGPT Search \| \*\*ready\*\* \| none \| none \| OAI-SearchBot allowed, ChatGPT-User allowed \| static \|/);
  assert.match(md.stdout, /\| Google AI \| \*\*ready\*\* \|/);
  assert.match(md.stdout, /## 14 Checks/);
  for (const id of READINESS_CHECK_IDS) assert.ok(md.stdout.includes(`(\`${id}\`)`), id);
  assert.ok(md.stdout.includes('Dictate \\| \\[click\\]'));

  const json = await captureCli(['page', '--url', url], { inspectPage });
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.readiness.engines.chatgpt.readiness, 'ready');
  assert.equal(parsed.h1.length, 1);
});

test('page reports an HTTP error as http_ok and still exits 1', async () => {
  const inspectPage = async () => {
    throw new HttpStatusError(404, 'https://acme.example/gone');
  };
  const args = ['page', '--url', 'https://acme.example/gone', '--no-robots'];
  const json = await captureCli(args, { inspectPage });
  assert.equal(json.code, 1);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /HTTP 404/);
  assert.deepEqual(parsed.readiness.topGaps, ['http_ok']);

  const md = await captureCli([...args, '--format', 'md'], { inspectPage });
  assert.equal(md.code, 1);
  assert.match(md.stdout, /\*\*Problem\*\*: HTTP 404/);
  assert.match(renderReadinessMarkdown({ url: parsed.url, readiness: parsed.readiness }), /\*\*blocked\*\* \| `http_ok`/);
});

test('opengeo-audit prints a clean version for --version and -v', async () => {
  const { version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const args of [['--version'], ['-v'], ['page', '--version']]) {
    const res = await runCli(args);
    assert.equal(res.code, 0);
    assert.equal(res.stdout, `${version}\n`);
  }
});

test('diffCaptures reports rate deltas for mentions, #1 Pick and citations, excluding unsettled #1 Pick runs', () => {
  const row = (firstPick, extra = {}) => ({
    engine: 'chatgpt',
    language: 'en',
    query: 'best mac dictation app',
    answerScope: 'assistant',
    answerComplete: true,
    brandChecked: 'Acme',
    brandHintInPageText: true,
    queryContainsBrand: false,
    citationsPresent: true,
    officialDomainChecked: 'acme.example',
    officialLinkMatches: [],
    externalDomains: [],
    ...(firstPick ? { firstPick: { status: firstPick, reason: 'test' } } : {}),
    ...extra,
  });
  const brandPrompt = { query: 'is acme good', queryContainsBrand: true };
  const before = { results: [row('no'), row('no'), row('unknown'), row('not_comparable', brandPrompt)] };
  const after = {
    schemaVersion: 1,
    results: [row('yes'), row('no'), row('yes'), row('unknown'), row('not_comparable', brandPrompt)],
  };
  const diff = diffCaptures(before, after);
  assert.equal(diff.overall.comparableFirstPicks, 1);
  assert.equal(diff.overall.firstPickRunsBefore, 2);
  assert.equal(diff.overall.firstPickRunsAfter, 3);
  assert.equal(diff.overall.firstPickRateBefore, 0);
  assert.equal(diff.overall.firstPickRateAfter, 0.667);
  assert.equal(diff.overall.firstPickRateDelta, 0.667);
  assert.equal(diff.overall.mentionRateDelta, 0);
  assert.equal(diff.overall.citationRateDelta, 0);
  assert.equal(diff.byEngine.chatgpt.firstPicksDelta, 1);
  assert.equal(diff.promptChanges[0].firstPick.change, 'gained');
  assert.equal(diff.brandPrompts[0].firstPick.comparable, false);

  const md = renderDiffMarkdown(diff);
  assert.match(md, /\*\*Brand mentions \(overall\)\*\*: 1\/1 -> 1\/1 \(0\)/);
  assert.match(md, /\*\*#1 Pick \(overall\)\*\*: 0\/1 -> 1\/1 \(\+1\) · runs: 0\/2 \(0%\) -> 2\/3 \(67%\), \+67 pp/);
  assert.match(md, /\*\*Official site citations \(overall\)\*\*: 0\/1 -> 0\/1 \(0\)/);
  assert.match(md, /#1 pick: 0\/2 \(0%\) -> 2\/3 \(67%\)/);

  // Captures saved before firstPick existed must read as unknown, never as "not the first pick".
  const legacy = diffCaptures({ results: [row(null)] }, after);
  assert.equal(legacy.overall.comparableFirstPicks, 0);
  assert.equal(legacy.overall.firstPickRateDelta, null);
  assert.equal(legacy.promptChanges[0].firstPick.change, 'not_comparable');
  assert.equal(legacy.promptChanges[0].mention.comparable, true);
  assert.match(renderDiffMarkdown(legacy), /\*\*#1 Pick \(overall\)\*\*: not comparable/);
});

test('Content-Signal separates wildcard and GPTBot groups, verify rejects invalid flags, and diff handles personalized chats & weight shifts', () => {
  const cfRobots = evaluateRobotsTxt(
    { kind: 'ok', text: 'User-agent: *\nContent-Signal: search=yes,ai-train=no\n\nUser-agent: GPTBot\nDisallow: /\n' },
    '/',
  );
  assert.deepEqual(cfRobots.blockedAnswerBots, []);
  assert.deepEqual(cfRobots.blockedTrainingBots, ['GPTBot']);

  const invalidVerify = evaluateAuditAssertions(
    {
      schemaVersion: 1,
      findings: [
        {
          id: 'f-bad-flag',
          title: 'Invalid flag name must fail',
          targetUrl: 'https://acme.example/',
          assert: [{ check: 'flag_absent', value: 'robots_answer_bots' }],
        },
      ],
    },
    [{ requestedUrl: 'https://acme.example/', finalUrl: 'https://acme.example/', forensics: analyzePage({ url: 'https://acme.example/', staticHtml: acmeHtml() }), readiness: readinessOf(acmeHtml()) }],
  );
  assert.equal(invalidVerify.ok, false);
  assert.equal(invalidVerify.results[0].status, 'fail');

  const baseRow = (query, mentioned, extra = {}) => ({
    engine: 'chatgpt',
    language: 'en',
    query,
    answerScope: 'assistant',
    answerComplete: true,
    brandChecked: 'Acme',
    brandHintInPageText: mentioned,
    queryContainsBrand: false,
    citationsPresent: true,
    citationSource: 'native',
    citationsComplete: true,
    officialDomainChecked: 'acme.example',
    officialLinkMatches: [],
    externalDomains: [],
    ...extra,
  });
  const personalized = diffCaptures(
    { results: [baseRow('q1', true, { conditions: { mode: 'temporary_chat_personalized' } })] },
    { results: [baseRow('q1', true)] },
  );
  assert.equal(personalized.overall.comparablePrompts, 0);
  assert.equal(personalized.excluded[0].reason, 'personalized_temporary_chat');

  // Weight-shift guard: Prompt A 1/1 -> 3/3 and Prompt B 0/3 -> 0/1 have 0 prompt-average change despite pooled swing.
  const shifted = diffCaptures(
    { results: [baseRow('qA', true), baseRow('qB', false), baseRow('qB', false), baseRow('qB', false)] },
    { results: [baseRow('qA', true), baseRow('qA', true), baseRow('qA', true), baseRow('qB', false)] },
  );
  assert.equal(shifted.overall.mentionPromptRateBefore, 0.5);
  assert.equal(shifted.overall.mentionPromptRateAfter, 0.5);
  assert.equal(shifted.overall.mentionPromptRateDelta, 0);
  assert.equal(shifted.warnings.length, 1);
  assert.match(renderDiffMarkdown(shifted), /## Warnings/);

  // Ambiguous namesake hits before fix count as 0 real mentions in diffCaptures.
  const namesakeDiff = diffCaptures(
    {
      results: [
        baseRow('q1', true, {
          namesakesChecked: 'Acme Robotics',
          ambiguousMention: true,
          firstPick: { status: 'unknown', reason: 'ambiguous_namesake' },
        }),
      ],
    },
    {
      results: [
        baseRow('q1', true, {
          namesakesChecked: 'Acme Robotics',
          ambiguousMention: false,
          firstPick: { status: 'yes', reason: 'ranked_first' },
        }),
      ],
    },
  );
  assert.equal(namesakeDiff.overall.mentionRateBefore, 0);
  assert.equal(namesakeDiff.overall.mentionRateAfter, 1);
  assert.equal(namesakeDiff.overall.mentionRateDelta, 1);
});
