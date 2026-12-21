import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CRITIC_REASONS,
  renderAuditBrief,
  validateAudit,
} from '../plugin/skills/ai-search-visibility-check/scripts/audit-report.mjs';
import {
  analyzePage,
  hasStaticPricePlaceholder,
  matchesBrandText,
} from '../plugin/skills/ai-search-visibility-check/scripts/page-forensics.mjs';
import {
  OPENGEO_REPO_URL,
  isSafeCdpRequestUrl,
  parseAuditArgs,
  renderBookmarkFooter,
} from '../plugin/skills/ai-search-visibility-check/scripts/opengeo-audit.mjs';

const CLI = fileURLToPath(new URL('../plugin/skills/ai-search-visibility-check/scripts/opengeo-audit.mjs', import.meta.url));

// Synthetic fixtures only: "ExampleDictate" is the audited product, "RivalVoice" and "QuietType" are rivals.
const PRICING_STATIC = `<!doctype html><html lang="en"><head>
<title>Pricing | ExampleDictate</title>
<meta name="description" content="Plans for ExampleDictate.">
<link rel="canonical" href="https://www.example.com/pricing/">
</head><body>
<nav><a href="/">Home</a><a href="/pricing">Pricing</a></nav>
<main>
<h1>Simple
  pricing</h1>
<p>Pick the plan that fits how much you dictate every week, and upgrade any time you need more.</p>
<div class="plan"><h2>Pro</h2><div class="price"><span class="amount">—</span><span> / month</span></div></div>
<div class="plan"><h2>Team</h2><div class="price"><span class="amount">—</span><span> / month</span></div></div>
<p>All plans include offline mode, custom vocabulary, and a seven day trial with no card required.</p>
</main>
<footer>Copyright Example Inc.</footer>
<script>window.__BILLING__ = { load: true };</script>
</body></html>`;

const PRICING_RENDERED = PRICING_STATIC.replace(
  '<span class="amount">—</span>',
  '<span class="amount">$19</span>',
).replace('<span class="amount">—</span>', '<span class="amount">$49</span>');

const COMPARE_HTML = `<html><head><title>ExampleDictate vs RivalVoice</title>
<meta name="robots" content="noindex, follow">
<link rel="canonical" href="https://example.com/other-page">
<link rel="alternate" hreflang="de" href="/de/compare">
</head><body><main>
<h1>ExampleDictate vs RivalVoice</h1>
<table><tr><th>Test</th><th>ExampleDictate</th><th>RivalVoice</th></tr>
<tr><td>Accuracy</td><td>91%</td><td>95%</td></tr></table>
<h2>How we compare to QuietType</h2><p>QuietType is cheaper but has no offline mode at all.</p>
<h2>Other notes</h2><p>Nothing else to compare here.</p>
</main></body></html>`;

const WORDS = Array.from({ length: 60 }, (_, i) => `Sentence ${i} explains how dictation works offline.`).join(' ');

test('price_blank_in_static is detected only when a rendered copy shows the real prices', () => {
  const result = analyzePage({
    url: 'https://example.com/pricing',
    staticHtml: PRICING_STATIC,
    renderedHtml: PRICING_RENDERED,
  });
  const priceFlag = result.flags.find((item) => item.code === 'price_blank_in_static');
  assert.equal(priceFlag?.status, 'detected');
  assert.match(priceFlag.evidence, /— \/ month/);
  assert.match(priceFlag.evidence, /\$19 \/ month/);
  assert.deepEqual(result.priceLines.static, ['— / month', '— / month']);
  assert.deepEqual(result.priceLines.rendered, ['$19 / month', '$49 / month']);
  assert.equal(result.coverage.renderedAvailable, true);
  // www and a trailing slash on the canonical are the same page.
  assert.ok(!result.flags.some((item) => item.code === 'canonical_elsewhere'));
});

test('a static placeholder without a rendered copy is unknown, never a false positive', () => {
  const result = analyzePage({ url: 'https://example.com/pricing', staticHtml: PRICING_STATIC });
  const priceFlag = result.flags.find((item) => item.code === 'price_blank_in_static');
  assert.equal(priceFlag?.status, 'unknown');
  assert.equal(result.coverage.renderedAvailable, false);
  assert.equal(result.wordCount.rendered, null);
  assert.equal(result.priceLines.rendered, null);

  const truncated = analyzePage({
    url: 'https://example.com/pricing',
    staticHtml: PRICING_STATIC,
    renderedHtml: PRICING_RENDERED,
    truncated: true,
  });
  assert.equal(truncated.flags.find((item) => item.code === 'price_blank_in_static')?.status, 'unknown');

  assert.equal(hasStaticPricePlaceholder(PRICING_STATIC), true);
  assert.equal(hasStaticPricePlaceholder(PRICING_RENDERED), false);
  assert.equal(hasStaticPricePlaceholder('<p>-- / mo</p>'), true);
  assert.equal(hasStaticPricePlaceholder('<p>Plan</p><p>$19</p><p>/ month</p>'), false);
});

test('prices split across inline tags are joined the way a browser shows them', () => {
  const html = `<html><body><main>
    <div class="price"><span>$19</span><span>/mo</span></div>
    <div class="price"><span>$</span><span>49</span><span> per month</span></div>
    <div><span>Pro</span><span>$99</span></div>
  </main></body></html>`;
  const result = analyzePage({ url: 'https://example.com/', staticHtml: html });
  assert.deepEqual(result.priceLines.static, ['$19/mo', '$49 per month', 'Pro $99']);
  assert.ok(!result.flags.some((item) => item.code === 'price_blank_in_static'));
});

test('JSON-LD types come from single objects, top-level arrays and @graph; malformed blocks are skipped', () => {
  const html = `<html><head>
    <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"Example"},{"@type":["SoftwareApplication","Product"]}]}</script>
    <script type="application/ld+json">[{"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Q"}]}]</script>
    <script type="application/ld+json">{ not json </script>
  </head><body><p>${WORDS}</p></body></html>`;
  const result = analyzePage({ url: 'https://example.com/', staticHtml: html });
  assert.deepEqual(result.jsonLdTypes, ['Organization', 'SoftwareApplication', 'Product', 'FAQPage']);
  assert.ok(!result.flags.some((item) => item.code === 'no_jsonld'));

  const onlyBroken = analyzePage({
    url: 'https://example.com/',
    staticHtml: `<html><head><script type="application/ld+json">{ broken</script></head><body><p>${WORDS}</p></body></html>`,
  });
  assert.equal(onlyBroken.flags.find((item) => item.code === 'no_jsonld')?.status, 'unknown');

  const none = analyzePage({ url: 'https://example.com/', staticHtml: `<html><body><p>${WORDS}</p></body></html>` });
  assert.equal(none.flags.find((item) => item.code === 'no_jsonld')?.status, 'detected');
});

test('head facts, noindex, canonical_elsewhere and rival mentions are reported as facts', () => {
  const result = analyzePage({
    url: 'https://example.com/compare',
    staticHtml: COMPARE_HTML,
    rivalNames: ['RivalVoice', 'QuietType', 'Absent Co'],
  });
  assert.equal(result.head.title, 'ExampleDictate vs RivalVoice');
  assert.equal(result.head.robots, 'noindex, follow');
  assert.equal(result.head.canonical, 'https://example.com/other-page');
  assert.deepEqual(result.head.hreflang, [{ lang: 'de', href: 'https://example.com/de/compare' }]);
  assert.deepEqual(result.h1, ['ExampleDictate vs RivalVoice']);
  assert.deepEqual(result.h2, ['How we compare to QuietType', 'Other notes']);

  const codes = result.flags.map((item) => item.code);
  assert.ok(codes.includes('noindex'));
  assert.ok(codes.includes('canonical_elsewhere'));
  const rivals = result.flags.filter((item) => item.code === 'table_names_rival');
  assert.equal(rivals.length, 2);
  assert.match(rivals[0].evidence, /^RivalVoice \(table: Test \| ExampleDictate \| RivalVoice\)/);
  assert.match(rivals[1].evidence, /^QuietType \(comparison section:/);
  assert.ok(rivals.every((item) => item.status === 'detected'));
});

test('rivals named in div-grid and side-by-side comparison sections are reported like table rows', () => {
  const html = `<html><head><title>ExampleDictate</title></head><body><main>
<h1>Dictation for busy teams</h1>
<section class="plans compare-grid" aria-label="How we stack up">
  <h2>How we stack up</h2>
  <div class="row"><div class="cell">Offline mode</div><div class="cell">ExampleDictate: yes</div><div class="cell">RivalVoice: no</div></div>
</section>
<h2>Side by side</h2>
<div class="grid"><div><h3>ExampleDictate</h3><p>Works offline.</p></div><div><h3>QuietType</h3><p>Cloud only.</p></div></div>
<h2>Customers</h2><p>Teams moving from SlowScribe say setup took one afternoon.</p>
</main></body></html>`;
  const result = analyzePage({
    url: 'https://example.com/',
    staticHtml: html,
    rivalNames: ['RivalVoice', 'QuietType', 'SlowScribe'],
  });
  const rivals = result.flags.filter((item) => item.code === 'table_names_rival');
  assert.deepEqual(
    rivals.map((item) => item.evidence),
    ['RivalVoice (comparison grid: RivalVoice: no)', 'QuietType (comparison section: QuietType)'],
  );
  // A rival named in ordinary copy is not a comparison.
  assert.ok(!rivals.some((item) => item.evidence.includes('SlowScribe')));
});

test('a blocked static copy never confirms content_only_after_js', () => {
  const wall = '<html><head><title>Just a moment...</title></head><body><p>Checking your browser.</p></body></html>';
  const rendered = `<html><head><title>App</title></head><body><main><h1>Dictate anywhere</h1><p>${WORDS}</p></main></body></html>`;
  const result = analyzePage({ url: 'https://example.com/', staticHtml: wall, renderedHtml: rendered });
  assert.equal(result.coverage.blocked, true);
  assert.equal(result.flags.find((item) => item.code === 'content_only_after_js')?.status, 'unknown');
});

test('navigation, footers and scripts never reach headings or first blocks', () => {
  const result = analyzePage({ url: 'https://example.com/pricing', staticHtml: PRICING_STATIC });
  assert.deepEqual(result.h1, ['Simple pricing']);
  assert.deepEqual(result.h2, ['Pro', 'Team']);
  assert.equal(result.firstBlocks[0], '# Simple pricing');
  const joined = result.firstBlocks.join('\n');
  assert.doesNotMatch(joined, /Home|Copyright|__BILLING__/);
  assert.ok(result.firstBlocks.length <= 8);
});

test('blocked pages report unknown instead of missing structured data', () => {
  const wall = analyzePage({
    url: 'https://example.com/',
    staticHtml: '<html><head><title>Just a moment...</title></head><body><p>Checking your browser before accessing example.com.</p></body></html>',
  });
  assert.equal(wall.coverage.blocked, true);
  assert.equal(wall.flags.find((item) => item.code === 'no_jsonld')?.status, 'unknown');
  assert.ok(!wall.flags.some((item) => item.status === 'detected'));

  const told = analyzePage({
    url: 'https://example.com/',
    staticHtml: COMPARE_HTML,
    blocked: true,
    rivalNames: ['RivalVoice', 'QuietType'],
  });
  assert.equal(told.coverage.blocked, true);
  assert.ok(!told.flags.some((item) => item.code === 'noindex' || item.code === 'canonical_elsewhere'));
  assert.ok(!told.flags.some((item) => item.code === 'table_names_rival'));
  assert.ok(!told.flags.some((item) => item.status === 'detected'));

  // Even a WAF/challenge page whose markup happens to mention a rival in a table must never emit table_names_rival.
  const wafWithTable = analyzePage({
    url: 'https://example.com/compare',
    staticHtml:
      '<html><head><title>Access Denied</title></head><body><table><tr><td>RivalVoice</td></tr></table><p>Please verify you are human.</p></body></html>',
    rivalNames: ['RivalVoice'],
  });
  assert.equal(wafWithTable.coverage.blocked, true);
  assert.ok(!wafWithTable.flags.some((item) => item.code === 'table_names_rival'));
  assert.equal(wafWithTable.flags.find((item) => item.code === 'content_only_after_js')?.status, 'unknown');
});

test('content_only_after_js compares a thin static shell with the rendered page', () => {
  const shell = '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
  const rendered = `<html><head><title>App</title></head><body><div id="root"><h1>Dictate anywhere on your Mac</h1><p>${WORDS}</p></div></body></html>`;
  const result = analyzePage({ url: 'https://example.com/', staticHtml: shell, renderedHtml: rendered });
  assert.equal(result.flags.find((item) => item.code === 'content_only_after_js')?.status, 'detected');
  assert.equal(result.coverage.structureSource, 'rendered');
  assert.deepEqual(result.h1, ['Dictate anywhere on your Mac']);
  assert.equal(result.wordCount.static, 0);
  assert.ok(result.wordCount.rendered > 300);

  // Static-only fetches without rendered HTML must report explicit unknown instead of silently omitting the flag.
  const staticOnly = analyzePage({ url: 'https://example.com/', staticHtml: shell });
  const staticOnlyFlag = staticOnly.flags.find((item) => item.code === 'content_only_after_js');
  assert.equal(staticOnlyFlag?.status, 'unknown');
  assert.match(staticOnlyFlag?.evidence ?? '', /no rendered copy was provided/i);
  assert.equal(staticOnly.coverage.renderedAvailable, false);

  // Even a word-rich static page without rendered HTML reports unknown rather than pretending JS gaps were checked.
  const richStaticOnly = analyzePage({ url: 'https://example.com/', staticHtml: rendered });
  assert.equal(richStaticOnly.flags.find((item) => item.code === 'content_only_after_js')?.status, 'unknown');

  // Once rendered HTML is provided and matches the static page, content_only_after_js is confirmed absent.
  const verifiedStaticAndRendered = analyzePage({
    url: 'https://example.com/',
    staticHtml: rendered,
    renderedHtml: rendered,
  });
  assert.equal(verifiedStaticAndRendered.coverage.renderedAvailable, true);
  assert.ok(!verifiedStaticAndRendered.flags.some((item) => item.code === 'content_only_after_js'));

  // When rendered HTML itself is a bot challenge, content_only_after_js stays unknown.
  const blockedRender = analyzePage({
    url: 'https://example.com/',
    staticHtml: rendered,
    renderedHtml: '<html><head><title>Just a moment...</title></head><body><p>Checking your browser.</p></body></html>',
  });
  assert.equal(blockedRender.coverage.renderedAvailable, false);
  const blockedRenderFlag = blockedRender.flags.find((item) => item.code === 'content_only_after_js');
  assert.equal(blockedRenderFlag?.status, 'unknown');
  assert.match(blockedRenderFlag?.evidence ?? '', /rendered copy looked blocked/i);

  // Truncated static-only fetch also reports explicit unknown explaining the static copy was cut off.
  const truncatedStaticOnly = analyzePage({
    url: 'https://example.com/',
    staticHtml: shell,
    truncated: true,
  });
  const truncatedFlag = truncatedStaticOnly.flags.find((item) => item.code === 'content_only_after_js');
  assert.equal(truncatedFlag?.status, 'unknown');
  assert.match(truncatedFlag?.evidence ?? '', /cut off and no rendered copy was provided/i);

  // Thin SPA shell + missing/blocked render with rivalNames emits explicit unknown for table_names_rival (P1-13).
  const thinShellWithRivals = analyzePage({
    url: 'https://example.com/compare',
    staticHtml: shell,
    renderedHtml: '<html><head><title>Just a moment...</title></head><body><p>Checking your browser.</p></body></html>',
    rivalNames: ['RivalVoice'],
  });
  assert.equal(thinShellWithRivals.coverage.blocked, false);
  assert.equal(thinShellWithRivals.coverage.renderedAvailable, false);
  const thinRivalFlag = thinShellWithRivals.flags.find((item) => item.code === 'table_names_rival');
  assert.equal(thinRivalFlag?.status, 'unknown');
  assert.match(thinRivalFlag?.evidence ?? '', /rendered copy looked blocked/i);

  // Once rendered HTML is available and clean, table_names_rival is confirmed absent.
  const renderedCleanCompare = analyzePage({
    url: 'https://example.com/compare',
    staticHtml: shell,
    renderedHtml: rendered,
    rivalNames: ['RivalVoice'],
  });
  assert.ok(!renderedCleanCompare.flags.some((item) => item.code === 'table_names_rival'));
});

function sampleAudit() {
  const target = analyzePage({
    url: 'https://example.com/pricing',
    staticHtml: PRICING_STATIC,
    renderedHtml: PRICING_RENDERED,
  });
  const winner = analyzePage({ url: 'https://rival.example/compare', staticHtml: COMPARE_HTML });
  return {
    schemaVersion: 1,
    targetForensics: target,
    winnerForensics: [winner],
    findings: [
      {
        id: 'f-1',
        title: 'Pricing shows blank amounts until JavaScript runs',
        targetUrl: 'https://example.com/pricing',
        anchorQuote: '— / month',
        lever: 'on-page',
        engines: ['google'],
        evidence: [
          { kind: 'forensics_flag', source: 'https://example.com/pricing', text: 'price_blank_in_static' },
          { kind: 'answer_quote', source: 'google: best dictation app for mac', text: 'RivalVoice costs $12 per month.' },
        ],
        fix: { before: '<span class="amount"></span> / month', after: '<span class="amount">$19</span> / month' },
        assert: [
          { check: 'flag_absent', value: 'price_blank_in_static' },
          { check: 'static_price_includes', value: '$19' },
        ],
      },
      {
        id: 'f-2',
        title: 'Rewrite the poetic headline',
        targetUrl: 'https://example.com/pricing',
        anchorQuote: 'Simple pricing',
        lever: 'placebo',
        engines: ['chatgpt'],
        evidence: [{ kind: 'page_quote', source: 'https://example.com/pricing', text: 'Simple pricing' }],
        fix: { before: 'Simple pricing', after: 'ExampleDictate pricing' },
        assert: [{ check: 'h1_includes', value: 'ExampleDictate' }],
      },
      {
        id: 'f-3',
        title: 'Get reviewed in independent comparison posts',
        targetUrl: 'https://rival.example/compare',
        anchorQuote: '',
        lever: 'off-site',
        engines: ['chatgpt'],
        evidence: [{ kind: 'answer_quote', source: 'chatgpt: best dictation app for mac', text: 'Reviewers often recommend RivalVoice.' }],
        fix: { before: '', after: 'Send an honest one-paragraph product summary to the author of the cited comparison post.' },
        assert: [],
      },
    ],
    criticReviews: [
      { findingId: 'f-1', verdict: 'keep', reason: null, note: '' },
      { findingId: 'f-2', verdict: 'drop', reason: 'double_standard', note: 'The cited winner uses the same kind of headline.' },
      { findingId: 'f-3', verdict: 'revise', reason: 'lever_overclaim', note: 'Say it may help ChatGPT over time; promise nothing.' },
    ],
    deliverables: {
      humanSummary: [
        'AI crawlers see blank prices on your pricing page until JavaScript runs.',
        'ChatGPT leans on independent comparison posts, and you are not in them yet.',
      ],
      retestAfterDays: 14,
    },
    provenance: { origin: 'coding_agent', skillVersion: '0.4.0', createdAt: '2026-12-10T12:00:00.000Z' },
  };
}

test('validateAudit accepts a complete audit and names every broken rule', () => {
  assert.deepEqual(validateAudit(sampleAudit()), { ok: true, errors: [] });
  const withSafety = sampleAudit();
  withSafety.criticReviews[2] = {
    findingId: 'f-3',
    verdict: 'revise',
    reason: 'change_safety',
    note: 'Do not run blanket find-and-replace over existing legal disclaimers.',
  };
  assert.deepEqual(validateAudit(withSafety), { ok: true, errors: [] });
  assert.equal(validateAudit(null).ok, false);

  const broken = sampleAudit();
  broken.findings[0].lever = 'magic';
  broken.findings[1].evidence = [{ kind: 'forensics_flag', source: 'https://example.com/pricing', text: 'noindex' }];
  broken.criticReviews = [
    broken.criticReviews[0],
    { findingId: 'f-1', verdict: 'keep', reason: 'unsupported', note: '' },
    { findingId: 'f-3', verdict: 'drop', reason: 'made_up', note: '' },
  ];
  broken.provenance.origin = 'somewhere';
  const { ok, errors } = validateAudit(broken);
  assert.equal(ok, false);
  const text = errors.join('\n');
  assert.match(text, /findings\[0\]\.lever must be one of placebo, on-page, off-site/);
  assert.match(text, /cites flag "noindex", which the page check for https:\/\/example\.com\/pricing did not report/);
  assert.match(text, /must be empty when the verdict is keep/);
  assert.match(text, /criticReviews\[2\]\.reason must be one of/);
  assert.match(text, /criticReviews\[2\]\.note must explain the verdict/);
  assert.match(text, /must review finding "f-1" exactly once \(found 2\)/);
  assert.match(text, /must review finding "f-2" exactly once \(found 0\)/);
  assert.match(text, /provenance\.origin must be one of app, coding_agent/);
});

test('renderAuditBrief writes the human track and the coding-agent fix brief, keeping drops out of the brief', () => {
  const markdown = renderAuditBrief(sampleAudit());
  const [human, rest] = markdown.split('## Fix brief for your coding agent');
  assert.match(human, /^# AI search audit\n\n## In plain words\n\n1\. AI crawlers see blank prices/);
  assert.match(human, /2\. ChatGPT leans on independent comparison posts/);
  assert.match(human, /around 2026-12-24 \(14 days after this audit\)/);

  const [brief, removed] = rest.split('## Removed by review');
  assert.match(brief, /verify every finding against your local repo/i);
  assert.match(brief, /### 1\. Pricing shows blank amounts until JavaScript runs/);
  assert.match(brief, /- Lever: On-page/);
  assert.match(brief, /- Page check \(https:\/\/example\.com\/pricing\): `price_blank_in_static`/);
  assert.match(brief, /Before:\n\n```text\n<span class="amount"><\/span> \/ month\n```/);
  assert.match(brief, /After:\n\n```text\n<span class="amount">\$19<\/span> \/ month\n```/);
  assert.match(brief, /- \[ \] Page check no longer reports `price_blank_in_static` \(https:\/\/example\.com\/pricing\)/);
  assert.match(brief, /### 2\. Get reviewed in independent comparison posts/);
  assert.match(brief, /- Review note: Say it may help ChatGPT over time; promise nothing\./);
  assert.doesNotMatch(brief, /poetic headline/);
  assert.match(removed, /- Rewrite the poetic headline: Cited winners do the same\. The cited winner uses the same kind of headline\./);

  const localized = renderAuditBrief(sampleAudit(), { title: 'Custom title', reasons: { double_standard: 'Winners do it too' } });
  assert.match(localized, /^# Custom title\n/);
  assert.match(localized, /Winners do it too/);
  assert.match(localized, /## In plain words/);
});

function runCli(args, { cwd = os.tmpdir() } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function writeTempAudit(audit) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-audit-test-'));
  const file = path.join(dir, 'audit.json');
  await fs.writeFile(file, JSON.stringify(audit), 'utf8');
  return { dir, file };
}

test('opengeo-audit.mjs report and critic work from a directory outside the repository', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  assert.notEqual(path.resolve(os.tmpdir()), path.resolve(repoRoot));
  const { dir, file } = await writeTempAudit(sampleAudit());
  try {
    const json = await runCli(['report', '--file', file]);
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.ok, true);
    assert.match(parsed.markdown, /## Fix brief for your coding agent/);

    const md = await runCli(['report', '--file', file, '--format', 'md']);
    assert.equal(md.code, 0, md.stderr);
    assert.match(md.stdout, /^# AI search audit\n/);

    await fs.writeFile(file, JSON.stringify({ ...sampleAudit(), schemaVersion: 2 }), 'utf8');
    const invalid = await runCli(['report', '--file', file]);
    assert.equal(invalid.code, 1);
    assert.deepEqual(JSON.parse(invalid.stdout).errors, ['schemaVersion must be 1']);

    const critic = await runCli(['critic']);
    assert.equal(critic.code, 0, critic.stderr);
    const checklist = JSON.parse(critic.stdout).checklist;
    for (const reason of CRITIC_REASONS) assert.ok(checklist.includes(reason), `critic.md names ${reason}`);

    const usage = await runCli(['report']);
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /--file is required/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('opengeo-audit.mjs context and submit only talk to 127.0.0.1 and send the local-request headers', async () => {
  const received = [];
  let nextStatus = 201;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: nextStatus < 300, auditId: 'audit-1', measuredAnswers: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { dir, file } = await writeTempAudit(sampleAudit());
  try {
    const submitted = await runCli(['submit', '--project', 'demo', '--file', file, '--base', base]);
    assert.equal(submitted.code, 0, submitted.stderr);
    assert.equal(JSON.parse(submitted.stdout).auditId, 'audit-1');
    const post = received.at(-1);
    assert.equal(post.method, 'POST');
    assert.equal(post.url, '/api/geo/optimization');
    assert.equal(post.headers.origin, base);
    assert.match(post.headers['content-type'], /^application\/json/);
    const payload = JSON.parse(post.body);
    assert.equal(payload.action, 'import_agent_audit');
    assert.equal(payload.projectId, 'demo');
    assert.equal(payload.audit.schemaVersion, 1);
    assert.equal('targetAssetId' in payload, false);

    const named = await runCli(['submit', '--project', 'demo', '--asset', 'home', '--file', file, '--base', base]);
    assert.equal(named.code, 0, named.stderr);
    assert.equal(JSON.parse(received.at(-1).body).targetAssetId, 'home');

    nextStatus = 409;
    const rejected = await runCli(['submit', '--project', 'demo', '--file', file, '--base', base]);
    assert.equal(rejected.code, 1);
    assert.equal(JSON.parse(rejected.stdout).ok, false);

    nextStatus = 200;
    const out = path.join(dir, 'context.json');
    const context = await runCli(['context', '--project', 'demo', '--asset', 'home', '--base', base, '--out', out]);
    assert.equal(context.code, 0, context.stderr);
    assert.equal(received.at(-1).method, 'GET');
    assert.equal(received.at(-1).url, '/api/geo/optimization?action=agent_audit_context&project=demo&asset=home');
    assert.equal(JSON.parse(await fs.readFile(out, 'utf8')).auditId, 'audit-1');

    const before = received.length;
    await fs.writeFile(file, JSON.stringify({ ...sampleAudit(), findings: 'none' }), 'utf8');
    const invalid = await runCli(['submit', '--project', 'demo', '--file', file, '--base', base]);
    assert.equal(invalid.code, 1);
    assert.equal(received.length, before, 'an invalid audit is never sent');

    for (const bad of ['http://localhost:4327', 'https://127.0.0.1:4327', 'http://127.0.0.1.example.com:4327', `${base}/api`]) {
      const refused = await runCli(['context', '--project', 'demo', '--base', bad]);
      assert.equal(refused.code, 2, `${bad} must be refused`);
    }
    assert.equal(received.length, before);

    const privatePage = await runCli(['page', '--url', 'http://192.168.1.1/']);
    assert.equal(privatePage.code, 1);
    assert.match(JSON.parse(privatePage.stdout).error, /private or local address/);

    // Incompatible HTTP 200 HTML/JSON must fail with exit 1 and never write --out.
    const badServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>not json</html>');
    });
    await new Promise((resolve) => badServer.listen(0, '127.0.0.1', resolve));
    const badBase = `http://127.0.0.1:${badServer.address().port}`;
    const badOut = path.join(dir, 'should-not-exist.json');
    try {
      const badCtx = await runCli(['context', '--project', 'demo', '--base', badBase, '--out', badOut]);
      assert.equal(badCtx.code, 1);
      await assert.rejects(fs.access(badOut));
      const badSub = await runCli(['submit', '--project', 'demo', '--file', file, '--base', badBase]);
      assert.equal(badSub.code, 1);
    } finally {
      badServer.close();
    }
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('security and edge-case regressions: CDP egress, forensics accuracy, strict audit validation and verbatim fences', async () => {
  // CDP egress filter blocks loopback, metadata, and local schemes while allowing safe non-network schemes.
  assert.equal(await isSafeCdpRequestUrl('about:blank'), true);
  assert.equal(await isSafeCdpRequestUrl('data:text/plain,hi'), true);
  assert.equal(await isSafeCdpRequestUrl('http://127.0.0.1:4327/api/geo'), false);
  assert.equal(await isSafeCdpRequestUrl('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(await isSafeCdpRequestUrl('file:///etc/passwd'), false);
  assert.equal(await isSafeCdpRequestUrl('chrome://settings'), false);

  // Blank static price slot is still detected when the same amount appears elsewhere in static HTML.
  const sameAmountStatic = PRICING_STATIC.replace('<p>All plans', '<p>One-time setup fee is $19.</p><p>All plans');
  const sameAmountRes = analyzePage({ url: 'https://example.com/pricing', staticHtml: sameAmountStatic, renderedHtml: PRICING_RENDERED });
  assert.equal(sameAmountRes.flags.find((f) => f.code === 'price_blank_in_static')?.status, 'detected');

  // Commented-out JSON-LD is ignored, duplicate robots meta tags are joined, and googlebot noindex quotes googlebot.
  const headEdge = analyzePage({
    url: 'https://example.com/',
    staticHtml: `<html><head>
      <meta name="robots" content="index, follow">
      <meta name="googlebot" content="noindex">
      <!-- <script type="application/ld+json">{"@type":"Organization"}</script> -->
    </head><body><main>
      <div role="grid"><p>RivalVoice costs more</p></div>
      <div class="compare-grid" hidden><p>QuietType hidden</p></div>
      <div class="compare-grid" aria-hidden="true"><p>SlowScribe hidden</p></div>
      <p>${WORDS}</p>
    </main></body></html>`,
    rivalNames: ['RivalVoice', 'QuietType', 'SlowScribe'],
  });
  assert.deepEqual(headEdge.jsonLdTypes, []);
  assert.equal(headEdge.flags.find((f) => f.code === 'no_jsonld')?.status, 'detected');
  assert.match(headEdge.flags.find((f) => f.code === 'noindex')?.evidence ?? '', /googlebot="noindex"/);
  assert.deepEqual(
    headEdge.flags.filter((f) => f.code === 'table_names_rival').map((f) => f.evidence),
    ['RivalVoice (comparison grid: RivalVoice costs more)'],
  );

  // Validator accepts baseAuditId: null, rejects partial forensics, rejects traversal finding ids, and rejects unknown-only kept findings.
  const firstRun = sampleAudit();
  firstRun.provenance.baseAuditId = null;
  assert.deepEqual(validateAudit(firstRun), { ok: true, errors: [] });

  const partialForensics = sampleAudit();
  delete partialForensics.targetForensics.head;
  assert.equal(validateAudit(partialForensics).ok, false);

  const badId = sampleAudit();
  badId.findings[0].id = '../escape';
  badId.criticReviews[0].findingId = '../escape';
  assert.equal(validateAudit(badId).ok, false);

  const unknownOnly = sampleAudit();
  unknownOnly.targetForensics = analyzePage({ url: 'https://example.com/pricing', staticHtml: PRICING_STATIC });
  unknownOnly.findings[0].evidence = [{ kind: 'forensics_flag', source: 'https://example.com/pricing', text: 'price_blank_in_static' }];
  const unknownCheck = validateAudit(unknownOnly);
  assert.equal(unknownCheck.ok, false);
  assert.match(unknownCheck.errors.join('\n'), /unknown forensics flag/);

  // renderAuditBrief preserves multi-blank-line runs verbatim inside fenced Before/After blocks.
  const multiBlank = sampleAudit();
  multiBlank.findings[0].fix.after = 'Line one\n\n\nLine two';
  const rendered = renderAuditBrief(multiBlank);
  assert.ok(rendered.includes('```text\nLine one\n\n\nLine two\n```'));
});

test('the app reads the same critic checklist and audit core as the skill', async () => {
  const { readSharedSkillReference } = await import('../src/lib/geo/agent-files.ts');
  const auditCore = await import('../plugin/skills/ai-search-visibility-check/scripts/audit-report.mjs');
  const checklist = readSharedSkillReference('critic.md');
  for (const reason of auditCore.CRITIC_REASONS) assert.ok(checklist.includes(`\`${reason}\``), `critic.md defines ${reason}`);
  for (const name of ['../SKILL.md', 'nested/critic.md', '.hidden', 'Critic.md', '..']) {
    assert.throws(() => readSharedSkillReference(name), /Invalid shared skill reference/, name);
  }
  assert.equal(auditCore.AUDIT_SCHEMA_VERSION, 1);
});

test('entityMentions detects brand and rival presence across list items, headings, and body without polluting table_names_rival', () => {
  const listicleHtml = `<html><head><title>Best Free AI Visibility Tools (2026)</title></head><body><main>
    <h1>Best Free AI Visibility Tools</h1>
    <p>Independent roundup of tools that track brand mentions in ChatGPT and Google AI.</p>
    <ol>
      <li><h2>1. RivalVoice</h2><p>RivalVoice offers a free checker and paid plans starting at $99 / month.</p></li>
      <li><strong>QuietType</strong> — browser extension for checking AI search citations.</li>
      <li><strong>ThirdTool</strong> — quick spot checks with email signup.</li>
    </ol>
    <p>Some teams also self-host ExampleDictate locally.</p>
    <div aria-hidden="true"><ul><li>HiddenTool should not count</li></ul></div>
    <p>${WORDS}</p>
  </main></body></html>`;

  const result = analyzePage({
    url: 'https://directory.example/free-ai-visibility-tools',
    staticHtml: listicleHtml,
    brandNames: ['ExampleDictate', 'MissingBrand'],
    rivalNames: ['RivalVoice', 'QuietType', 'HiddenTool'],
  });

  // Ordinary listicles and body mentions do not trigger table_names_rival.
  assert.equal(result.flags.filter((f) => f.code === 'table_names_rival').length, 0);

  const byName = new Map(result.entityMentions.map((item) => [item.name, item]));
  assert.deepEqual(byName.get('ExampleDictate'), {
    name: 'ExampleDictate',
    role: 'brand',
    mentioned: true,
    count: 1,
    contexts: ['body'],
    firstExcerpt: 'Some teams also self-host ExampleDictate locally.',
  });
  assert.deepEqual(byName.get('MissingBrand'), {
    name: 'MissingBrand',
    role: 'brand',
    mentioned: false,
    count: 0,
    contexts: [],
    firstExcerpt: '',
  });
  assert.equal(byName.get('RivalVoice')?.role, 'rival');
  assert.equal(byName.get('RivalVoice')?.mentioned, true);
  assert.equal(byName.get('RivalVoice')?.count, 2);
  assert.deepEqual(byName.get('RivalVoice')?.contexts, ['heading', 'list', 'body']);

  assert.equal(byName.get('QuietType')?.mentioned, true);
  assert.deepEqual(byName.get('QuietType')?.contexts, ['list', 'body']);

  assert.equal(byName.get('HiddenTool')?.mentioned, false);
  assert.equal(byName.get('HiddenTool')?.count, 0);

  // Blocked pages never claim entities are absent.
  const blocked = analyzePage({
    url: 'https://directory.example/walled',
    staticHtml: '<html><head><title>Just a moment...</title></head><body><p>Checking your browser.</p></body></html>',
    brandNames: ['ExampleDictate'],
    rivalNames: ['RivalVoice'],
  });
  assert.deepEqual(blocked.entityMentions, []);

  // CLI parses repeatable --brand and --rival options for page checks.
  const parsed = parseAuditArgs(['page', '--url', 'https://directory.example/', '--brand', 'ExampleDictate', '--rival', 'RivalVoice', '--rival', 'QuietType']);
  assert.equal(parsed.command, 'page');
  assert.deepEqual(parsed.options.brand, ['ExampleDictate']);
  assert.deepEqual(parsed.options.rival, ['RivalVoice', 'QuietType']);
});

test('CLI bookmark footer appears only on high-signal Markdown runs and never pollutes JSON or empty/failed runs', async () => {
  // Unit checks for verify and diff gates.
  assert.ok(renderBookmarkFooter('verify', { ok: true, summary: { passed: 2, failed: 0, unknown: 0 } }).includes(OPENGEO_REPO_URL));
  assert.equal(renderBookmarkFooter('verify', { ok: false, summary: { passed: 1, failed: 1, unknown: 0 } }), '');
  assert.equal(renderBookmarkFooter('verify', { ok: true, summary: { passed: 0, failed: 0, unknown: 0 } }), '');

  assert.ok(renderBookmarkFooter('diff', { overall: { comparablePrompts: 3, mentionsDelta: 1, citationsDelta: 0 } }).includes(OPENGEO_REPO_URL));
  assert.ok(renderBookmarkFooter('diff', { overall: { comparablePrompts: 3, mentionsDelta: 0, citationsDelta: 2 } }).includes(OPENGEO_REPO_URL));
  assert.equal(renderBookmarkFooter('diff', { overall: { comparablePrompts: 3, mentionsDelta: 0, citationsDelta: 0 } }), '');
  assert.equal(renderBookmarkFooter('diff', { overall: { comparablePrompts: 3, mentionsDelta: -1, citationsDelta: 0 } }), '');
  assert.equal(renderBookmarkFooter('diff', { overall: { comparablePrompts: 0, mentionsDelta: 1, citationsDelta: 1 } }), '');

  // End-to-end CLI report checks: active findings => MD footer present, JSON untouched; all dropped => no footer.
  const activeAudit = sampleAudit();
  const droppedAudit = {
    ...sampleAudit(),
    criticReviews: sampleAudit().findings.map((f) => ({
      findingId: f.id,
      verdict: 'drop',
      reason: 'unsupported',
      note: 'Not verified against live evidence.',
    })),
  };

  const activeTmp = await writeTempAudit(activeAudit);
  const droppedTmp = await writeTempAudit(droppedAudit);
  try {
    const mdActive = await runCli(['report', '--file', activeTmp.file, '--format', 'md']);
    assert.equal(mdActive.code, 0, mdActive.stderr);
    assert.ok(mdActive.stdout.includes(OPENGEO_REPO_URL));
    assert.match(mdActive.stdout, /star OpenGEO on GitHub/i);

    const jsonActive = await runCli(['report', '--file', activeTmp.file]);
    assert.equal(jsonActive.code, 0, jsonActive.stderr);
    const parsed = JSON.parse(jsonActive.stdout);
    assert.equal(parsed.ok, true);
    assert.ok(!parsed.markdown.includes(OPENGEO_REPO_URL));

    const mdDropped = await runCli(['report', '--file', droppedTmp.file, '--format', 'md']);
    assert.equal(mdDropped.code, 0, mdDropped.stderr);
    assert.ok(!mdDropped.stdout.includes(OPENGEO_REPO_URL));
  } finally {
    await fs.rm(activeTmp.dir, { recursive: true, force: true });
    await fs.rm(droppedTmp.dir, { recursive: true, force: true });
  }
});

test('brand-variant matching handles spacing, hyphen, dot, and domain-stem variants without short-word noise', () => {
  assert.equal(matchesBrandText('Top choices include OtterlyAI and Peec.ai.', 'Otterly.AI'), true);
  assert.equal(matchesBrandText('Top choices include Otterly.AI and Peec AI.', 'OtterlyAI'), true);
  assert.equal(matchesBrandText('We compared Peec.ai against Otterly-AI.', 'Peec AI'), true);
  assert.equal(matchesBrandText('PeecAI tracks prompt visibility.', 'Peec.ai'), true);
  assert.equal(matchesBrandText('Try Open-GEO or visit getopengeo.com.', 'OpenGEO', ['getopengeo.com']), true);
  assert.equal(matchesBrandText('OtterlyAI is popular.', 'Otterly', ['otterly.ai']), true);

  // Short words and camelCase English pairs must not trigger substring or broken-word false positives.
  assert.equal(matchesBrandText('Search architecture and research tools.', 'Arc'), false);
  assert.equal(matchesBrandText('1. Arc is a fast browser.', 'Arc'), true);
  assert.equal(matchesBrandText('Visit https://otterly.ai/go for details.', 'Go'), false);
  assert.equal(matchesBrandText('Visit https://otterly.ai/pricing for details.', 'AI'), false);
  assert.equal(matchesBrandText('Go is great for CLI tools.', 'Go'), true);
  assert.equal(matchesBrandText('The page linked in the answer explains how we work.', 'LinkedIn'), false);
  assert.equal(matchesBrandText('The page linked in the answer explains how we work.', 'WeWork'), false);
  assert.equal(matchesBrandText('Built on .NET 9 for servers.', '.NET'), true);
  assert.equal(matchesBrandText('Check your net revenue.', '.NET'), false);

  const html = `<html><body><main>
    <h1>Comparison</h1>
    <table><tr><th>Tool</th><th>Notes</th></tr><tr><td>OtterlyAI</td><td>Cloud SaaS</td></tr></table>
    <p>Peec.ai is also listed here, and teams search architecture daily.</p>
  </main></body></html>`;
  const page = analyzePage({
    url: 'https://example.com/compare',
    staticHtml: html,
    brandNames: ['Arc'],
    rivalNames: ['Otterly.AI', 'Peec AI'],
  });
  assert.equal(page.flags.some((f) => f.code === 'table_names_rival' && f.evidence.startsWith('Otterly.AI')), true);
  assert.equal(page.entityMentions.find((e) => e.name === 'Otterly.AI')?.mentioned, true);
  assert.equal(page.entityMentions.find((e) => e.name === 'Peec AI')?.mentioned, true);
  assert.equal(page.entityMentions.find((e) => e.name === 'Arc')?.mentioned, false);
});

test('validateAudit and report CLI forbid adding direct-rival outbound links in active on-page fixes', async () => {
  const htmlLinkAudit = sampleAudit();
  htmlLinkAudit.winnerForensics[0].url = 'https://docs.rival.example/compare';
  htmlLinkAudit.findings[0].fix.after =
    '<p>Starts at $19/mo. Compare with <a href="https://www.rival.example/pricing">RivalVoice</a>.</p>';
  const resHtml = validateAudit(htmlLinkAudit);
  assert.equal(resHtml.ok, false);
  assert.match(resHtml.errors.join('\n'), /findings\["f-1"\]\.fix\.after must not add an outbound link to direct rival domain "rival\.example"/);

  // Markdown links to --rival domains passed via options or CLI are also caught.
  const mdLinkAudit = sampleAudit();
  mdLinkAudit.winnerForensics = [];
  mdLinkAudit.findings[0].fix.after = 'Starts at $19/mo (cheaper than [Otterly](https://otterly.ai/pricing)).';
  const resMd = validateAudit(mdLinkAudit, { rivalDomains: ['otterly.ai'] });
  assert.equal(resMd.ok, false);
  assert.match(resMd.errors.join('\n'), /direct rival domain "otterly\.ai"/);

  const tmp = await writeTempAudit(mdLinkAudit);
  try {
    const cliFail = await runCli(['report', '--file', tmp.file, '--rival', 'otterly.ai']);
    assert.equal(cliFail.code, 1);
    assert.match(cliFail.stdout, /otterly\.ai/);
  } finally {
    await fs.rm(tmp.dir, { recursive: true, force: true });
  }

  // Dropped findings, pre-existing links in fix.before, shared platforms (github.com), and target's own domain remain valid.
  const droppedRivalLink = structuredClone(htmlLinkAudit);
  droppedRivalLink.criticReviews[0] = {
    findingId: 'f-1',
    verdict: 'drop',
    reason: 'self_defeating',
    note: 'Adds an outbound link to a direct rival.',
  };
  assert.deepEqual(validateAudit(droppedRivalLink), { ok: true, errors: [] });

  const preExisting = sampleAudit();
  preExisting.findings[0].fix.before = '<a href="https://rival.example/pricing">Old text</a>';
  preExisting.findings[0].fix.after = '<a href="https://rival.example/pricing">Updated text ($19)</a>';
  assert.deepEqual(validateAudit(preExisting), { ok: true, errors: [] });

  const sharedHostAudit = sampleAudit();
  sharedHostAudit.findings[0].fix.after =
    '<span class="amount">$19</span> / month · <a href="https://github.com/example/repo">GitHub</a> · <a href="https://example.com/docs">Docs</a>';
  assert.deepEqual(validateAudit(sharedHostAudit, { rivalDomains: ['github.com'] }), { ok: true, errors: [] });
});
