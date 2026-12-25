import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  analyzeHomepageField,
  analyzeReadme,
  classifyGitHubUrl,
  evaluateGitHubRepo,
  parseGitHubHtmlFallback,
  renderRepoAuditMarkdown,
} from '../plugin/skills/ai-search-visibility-check/scripts/github-repo.mjs';
import {
  UsageError,
  buildGitHubRequestHeaders,
  inspectGitHubRepo,
  parseAuditArgs,
  runAuditCli,
} from '../plugin/skills/ai-search-visibility-check/scripts/opengeo-audit.mjs';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('../plugin/skills/ai-search-visibility-check/scripts/opengeo-audit.mjs', import.meta.url));

async function runCliSubprocess(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { timeout: 15_000 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

async function captureStdout(fn) {
  let out = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    if (typeof rest.at(-1) === 'function') rest.at(-1)();
    return true;
  };
  try {
    const code = await fn();
    return { code, stdout: out };
  } finally {
    process.stdout.write = origWrite;
  }
}

test('classifyGitHubUrl handles valid repos, monorepo subpaths, static github.io, and invalid non-repo GitHub paths', () => {
  const root = classifyGitHubUrl('https://github.com/cooleryu/opengeo');
  assert.equal(root.kind, 'repo');
  assert.deepEqual(root.parsed, {
    owner: 'cooleryu',
    repo: 'opengeo',
    slug: 'cooleryu/opengeo',
    canonicalUrl: 'https://github.com/cooleryu/opengeo',
    ref: null,
    monorepoSubpath: null,
  });

  const withGit = classifyGitHubUrl('https://www.github.com/HelloLiang-hub/OpenTrip.git');
  assert.equal(withGit.kind, 'repo');
  assert.equal(withGit.parsed.owner, 'HelloLiang-hub');
  assert.equal(withGit.parsed.repo, 'OpenTrip');
  assert.equal(withGit.parsed.slug, 'helloliang-hub/opentrip');

  const monorepo = classifyGitHubUrl('https://github.com/acme/workspace/tree/main/packages/cli');
  assert.equal(monorepo.kind, 'repo');
  assert.equal(monorepo.parsed.ref, 'main');
  assert.equal(monorepo.parsed.monorepoSubpath, 'packages/cli');
  assert.equal(monorepo.parsed.canonicalUrl, 'https://github.com/acme/workspace');

  // GitHub Pages static sites are NOT GitHub repo URLs.
  assert.equal(classifyGitHubUrl('https://cooleryu.github.io/').kind, 'not_github');
  assert.equal(classifyGitHubUrl('https://getopengeo.com/').kind, 'not_github');

  // Invalid non-repo GitHub paths: top-level reserved routes, profiles, and repo sub-pages (/issues, /pull).
  const invalidPaths = [
    ['https://github.com/', 'non_repo_route'],
    ['https://github.com/issues', 'non_repo_route'],
    ['https://github.com/pull', 'non_repo_route'],
    ['https://github.com/pulls', 'non_repo_route'],
    ['https://github.com/topics/ai', 'non_repo_route'],
    ['https://github.com/explore', 'non_repo_route'],
    ['https://github.com/cooleryu', 'profile_only'],
    ['https://github.com/cooleryu/opengeo/issues', 'non_repo_subpath'],
    ['https://github.com/cooleryu/opengeo/issues/42', 'non_repo_subpath'],
    ['https://github.com/cooleryu/opengeo/pull/12', 'non_repo_subpath'],
    ['https://github.com/cooleryu/opengeo/pulls', 'non_repo_subpath'],
    ['https://github.com/cooleryu/opengeo/tree/main/..', 'non_repo_subpath'],
  ];

  for (const [url, expectedReason] of invalidPaths) {
    const res = classifyGitHubUrl(url);
    assert.equal(res.kind, 'unsupported_github_path', `Expected unsupported_github_path for ${url}`);
    assert.equal(res.reason, expectedReason, `Unexpected reason for ${url}`);
  }
});

test('analyzeReadme detects image-only H1 (<picture><img> and Markdown), first-paragraph value prop, and quickstart', () => {
  const imageOnlyHtmlH1 = `
<div align="center">
  <h1>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.png">
      <img alt="OpenTrip" src="docs/logo-light.png" width="320">
    </picture>
  </h1>
</div>

[![License](https://img.shields.io/badge/license-GPL2-blue.svg)](LICENSE)

[English](README_en.md) | [Docs](https://120.26.5.224:7861/intro)

Self-hosted AI travel itinerary planner that builds day-by-day routes from local preferences in Docker.

## Quick Start

\`\`\`bash
docker compose up -d
\`\`\`
`;

  const parsed = analyzeReadme(imageOnlyHtmlH1);
  assert.equal(parsed.present, true);
  assert.equal(parsed.imageOnlyH1, true);
  assert.equal(parsed.h1Text, null);
  assert.equal(parsed.h1ImageAlt, 'OpenTrip');
  assert.equal(parsed.hasClearValueProp, true);
  assert.match(parsed.firstParagraph, /Self-hosted AI travel itinerary planner/);
  assert.equal(parsed.hasQuickstart, true);
  assert.equal(parsed.englishReadmeLink, 'README_en.md');
  assert.equal(parsed.rawIpDemoUrl, 'https://120.26.5.224:7861/intro');

  // Markdown image-only H1 should also be caught.
  const mdImageH1 = `# ![Acme Logo](banner.svg)\n\nShort.\n`;
  const parsedMdImg = analyzeReadme(mdImageH1);
  assert.equal(parsedMdImg.imageOnlyH1, true);
  assert.equal(parsedMdImg.h1ImageAlt, 'Acme Logo');
  assert.equal(parsedMdImg.hasClearValueProp, false);

  // Local loopback URL in README (like 127.0.0.1:4327) must NOT be flagged as a public raw IP demo.
  const cleanReadme = `# OpenGEO\n\nOpen-source AI search visibility CLI for checking ChatGPT and Google AI answers locally.\n\nRun locally at http://127.0.0.1:4327 with \`npx skills add cooleryu/opengeo\`.\n`;
  const parsedClean = analyzeReadme(cleanReadme);
  assert.equal(parsedClean.imageOnlyH1, false);
  assert.equal(parsedClean.h1Text, 'OpenGEO');
  assert.equal(parsedClean.hasClearValueProp, true);
  assert.equal(parsedClean.hasQuickstart, true);
  assert.equal(parsedClean.rawIpDemoUrl, null);
});

test('analyzeHomepageField handles missing homepage, raw IP, shared subdomain, and custom domain cleanly', () => {
  const repoInfo = { owner: 'HelloLiang-hub', repo: 'OpenTrip', slug: 'helloliang-hub/opentrip' };

  const missing = analyzeHomepageField('', repoInfo, 'https://120.26.5.224:7861/intro');
  assert.equal(missing.status, 'missing');
  assert.ok(missing.nudge);
  assert.match(missing.nudge.title, /~\$10\/yr custom domain/);
  assert.match(missing.nudge.message, /Cloudflare Pages or GitHub Pages/);
  assert.match(missing.evidence, /120\.26\.5\.224:7861/);

  const rawIp = analyzeHomepageField('https://120.26.5.224:7861/intro', repoInfo);
  assert.equal(rawIp.status, 'ip_literal');
  assert.ok(rawIp.nudge);

  const shared = analyzeHomepageField('https://opentrip.github.io', repoInfo);
  assert.equal(shared.status, 'shared_subdomain');
  assert.ok(shared.nudge);

  const custom = analyzeHomepageField('https://getopengeo.com', { owner: 'cooleryu', repo: 'opengeo', slug: 'cooleryu/opengeo' });
  assert.equal(custom.status, 'custom_domain');
  assert.equal(custom.homepageHost, 'getopengeo.com');
  assert.equal(custom.nudge, null);
});

test('inspectGitHubRepo audits a full valid repo via mocked GitHub API', async () => {
  const calls = [];
  const fetchResource = async (targetUrl) => {
    calls.push(targetUrl);
    if (targetUrl === 'https://api.github.com/repos/cooleryu/opengeo') {
      return {
        status: 200,
        headers: {},
        truncated: false,
        text: JSON.stringify({
          full_name: 'cooleryu/opengeo',
          name: 'opengeo',
          description: 'Free, open-source MIT AI search visibility and GEO skill for Claude Code, Codex, and Cursor.',
          homepage: 'https://getopengeo.com',
          topics: ['geo', 'aeo', 'ai-search-visibility', 'claude-code'],
          language: 'TypeScript',
          license: { spdx_id: 'MIT' },
          stargazers_count: 24,
          forks_count: 6,
          archived: false,
          fork: false,
          default_branch: 'main',
        }),
      };
    }
    if (targetUrl === 'https://api.github.com/repos/cooleryu/opengeo/readme') {
      return {
        status: 200,
        headers: {},
        truncated: false,
        text: '# OpenGEO\n\nOpen-source AI search visibility (GEO) tool that checks live ChatGPT and Google AI Overviews locally.\n\n## Quick Start\n\n```bash\nnpx skills add cooleryu/opengeo\n```\n',
      };
    }
    if (targetUrl === 'https://api.github.com/repos/cooleryu/opengeo/releases/latest') {
      return {
        status: 200,
        headers: {},
        truncated: false,
        text: JSON.stringify({ tag_name: 'v0.5.0' }),
      };
    }
    return { status: 404, headers: {}, truncated: false, text: '' };
  };

  const report = await inspectGitHubRepo('https://github.com/cooleryu/opengeo', {
    fetchResource,
    now: () => new Date('2026-12-18T12:00:00Z'),
  });

  assert.equal(report.ok, true);
  assert.equal(report.mode, 'github_repo');
  assert.equal(report.repo.slug, 'cooleryu/opengeo');
  assert.equal(report.repo.stars, 24);
  assert.equal(report.repo.homepageHost, 'getopengeo.com');
  assert.equal(report.repo.latestReleaseTag, 'v0.5.0');
  assert.equal(report.summary.total, 8);
  assert.equal(report.summary.passed, 8);
  assert.equal(report.summary.failed, 0);
  assert.equal(report.homepageNudge, null);
  assert.match(report.nextStepSiteCheck, /opengeo-audit\.mjs page --url 'https:\/\/getopengeo\.com\/'/);
  assert.equal(calls.length, 3);

  const md = renderRepoAuditMarkdown(report);
  assert.match(md, /OpenGEO GitHub Repo AI Visibility Check: cooleryu\/opengeo/);
  assert.match(md, /8\/8 passed/);
  assert.match(md, /Next Step: Audit Your Custom Domain \(getopengeo\.com\)/);
});

test('inspectGitHubRepo supports monorepo subpath README and falls back to root README when subpath lacks one', async () => {
  const fetchWithPackageReadme = async (targetUrl) => {
    if (targetUrl === 'https://api.github.com/repos/acme/suite') {
      return {
        status: 200,
        headers: {},
        truncated: false,
        text: JSON.stringify({
          full_name: 'acme/suite',
          name: 'suite',
          description: 'Open-source developer automation toolkit and command-line runner for monorepos.',
          homepage: '',
          topics: ['cli', 'monorepo', 'automation'],
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          stargazers_count: 15,
          forks_count: 2,
          default_branch: 'main',
        }),
      };
    }
    if (targetUrl === 'https://api.github.com/repos/acme/suite/contents/packages/cli/README.md?ref=main') {
      return {
        status: 200,
        headers: {},
        truncated: false,
        text: '# Acme CLI\n\nCommand-line package inside Acme Suite for running local lint and visibility checks.\n\n```bash\nnpx acme-cli\n```\n',
      };
    }
    if (targetUrl === 'https://api.github.com/repos/acme/suite/releases/latest') {
      return { status: 404, headers: {}, truncated: false, text: '' };
    }
    return { status: 404, headers: {}, truncated: false, text: '' };
  };

  const monoReport = await inspectGitHubRepo('https://github.com/acme/suite/tree/main/packages/cli', {
    fetchResource: fetchWithPackageReadme,
  });
  assert.equal(monoReport.ok, true);
  assert.equal(monoReport.repo.monorepoSubpath, 'packages/cli');
  assert.equal(monoReport.repo.monorepoReadmeUsed, true);
  assert.equal(monoReport.readme.h1Text, 'Acme CLI');
  assert.ok(monoReport.homepageNudge);
  assert.equal(monoReport.checks.find((c) => c.id === 'gh_release_published')?.status, 'fail');

  // Now verify fallback to root README when subpath README returns 404.
  const fetchFallbackRoot = async (targetUrl) => {
    if (targetUrl.includes('/contents/packages/missing/README.md')) {
      return { status: 404, headers: {}, truncated: false, text: '' };
    }
    if (targetUrl === 'https://api.github.com/repos/acme/suite/readme?ref=main') {
      return {
        status: 200,
        headers: {},
        truncated: false,
        text: '# Acme Suite Root\n\nRoot workspace documentation describing all packages and how to build them locally.\n\n```bash\nnpm install\n```\n',
      };
    }
    return fetchWithPackageReadme(targetUrl);
  };

  const fallbackReport = await inspectGitHubRepo('https://github.com/acme/suite/tree/main/packages/missing', {
    fetchResource: fetchFallbackRoot,
  });
  assert.equal(fallbackReport.ok, true);
  assert.equal(fallbackReport.repo.monorepoSubpath, 'packages/missing');
  assert.equal(fallbackReport.repo.monorepoReadmeUsed, false);
  assert.equal(fallbackReport.readme.h1Text, 'Acme Suite Root');
});

test('inspectGitHubRepo flags image-only H1 and missing homepage nudge like real OSS repos', async () => {
  const fetchResource = async (targetUrl) => {
    if (targetUrl === 'https://api.github.com/repos/HelloLiang-hub/OpenTrip') {
      return {
        status: 200,
        headers: {},
        truncated: false,
        text: JSON.stringify({
          full_name: 'HelloLiang-hub/OpenTrip',
          name: 'OpenTrip',
          description: 'Self-hosted AI travel itinerary planner built with Python and Docker.',
          homepage: '',
          topics: [],
          language: 'Python',
          license: { spdx_id: 'GPL-2.0' },
          stargazers_count: 1,
          forks_count: 0,
          default_branch: 'main',
        }),
      };
    }
    if (targetUrl === 'https://api.github.com/repos/HelloLiang-hub/OpenTrip/readme') {
      return {
        status: 200,
        headers: {},
        truncated: false,
        text: '<h1><picture><img alt="OpenTrip" src="logo.png"></picture></h1>\n\nLive demo: https://120.26.5.224:7861/intro\n\nSelf-hosted AI travel itinerary planner for generating multi-day routes with your own LLM key.\n\n## Installation\n\n```bash\ndocker compose up -d\n```\n',
      };
    }
    if (targetUrl === 'https://api.github.com/repos/HelloLiang-hub/OpenTrip/releases/latest') {
      return { status: 404, headers: {}, truncated: false, text: '' };
    }
    return { status: 404, headers: {}, truncated: false, text: '' };
  };

  const report = await inspectGitHubRepo('https://github.com/HelloLiang-hub/OpenTrip', { fetchResource });
  assert.equal(report.ok, true);
  assert.equal(report.readme.imageOnlyH1, true);
  assert.equal(report.checks.find((c) => c.id === 'readme_h1_text')?.status, 'fail');
  assert.match(report.checks.find((c) => c.id === 'readme_h1_text')?.evidence ?? '', /Image-only H1/);
  assert.equal(report.checks.find((c) => c.id === 'gh_topics')?.status, 'fail');
  assert.equal(report.checks.find((c) => c.id === 'gh_homepage_custom_domain')?.status, 'fail');
  assert.equal(report.checks.find((c) => c.id === 'gh_release_published')?.status, 'fail');
  assert.equal(report.checks.find((c) => c.id === 'gh_license_present')?.status, 'pass');
  assert.equal(report.checks.find((c) => c.id === 'readme_quickstart')?.status, 'pass');
  assert.ok(report.homepageNudge);
  assert.match(report.homepageNudge.message, /~\$10\/yr custom domain/);
});

test('inspectGitHubRepo handles 404 missing/private repo cleanly', async () => {
  const fetchResource = async () => ({ status: 404, headers: {}, truncated: false, text: '' });
  const report = await inspectGitHubRepo('https://github.com/cooleryu/does-not-exist-repo', { fetchResource });
  assert.equal(report.ok, false);
  assert.equal(report.status, 'not_found');
  assert.equal(report.repo.slug, 'cooleryu/does-not-exist-repo');
  assert.match(report.error, /not found or private/i);
});

test('inspectGitHubRepo falls back to public HTML parsing when api.github.com returns 403/429 rate limit', async () => {
  const htmlSample = `<!doctype html>
<html>
<head>
  <meta name="description" content="Fast open-source JSON query engine written in Rust - acme/jql">
</head>
<body>
  <div class="BorderGrid">
    <span class="flex-auto"><a role="link" href="https://jql.dev">jql.dev</a></span>
    <a class="topic-tag" href="/topics/rust">rust</a>
    <a class="topic-tag" href="/topics/json">json</a>
    <a class="topic-tag" href="/topics/cli">cli</a>
    <a href="/acme/jql/blob/main/LICENSE">MIT license</a>
    <a href="/acme/jql/releases/tag/v1.4.2">v1.4.2</a>
    <span id="repo-stars-counter-star" title="1,240">1.2k</span>
  </div>
  <article class="markdown-body entry-content">
    <h1><picture><img alt="JQL Banner" src="banner.png"></picture></h1>
    <p>Fast open-source JSON query engine written in Rust for terminal pipelines and CI checks.</p>
    <h2>Installation</h2>
    <pre><code>cargo install jql</code></pre>
  </article>
</body>
</html>`;

  const fetchResource = async (targetUrl) => {
    if (targetUrl.startsWith('https://api.github.com/')) {
      return { status: 403, headers: { 'x-ratelimit-remaining': '0' }, truncated: false, text: '' };
    }
    if (targetUrl === 'https://github.com/acme/jql') {
      return { status: 200, headers: { 'content-type': 'text/html' }, truncated: false, text: htmlSample };
    }
    return { status: 404, headers: {}, truncated: false, text: '' };
  };

  const report = await inspectGitHubRepo('https://github.com/acme/jql', { fetchResource });
  assert.equal(report.ok, true);
  assert.equal(report.repo.source, 'html_fallback');
  assert.equal(report.repo.description, 'Fast open-source JSON query engine written in Rust');
  assert.deepEqual(report.repo.topics, ['rust', 'json', 'cli']);
  assert.equal(report.repo.homepageHost, 'jql.dev');
  assert.equal(report.repo.license, 'MIT');
  assert.equal(report.repo.hasRelease, true);
  assert.equal(report.repo.latestReleaseTag, 'v1.4.2');
  assert.equal(report.repo.stars, 1240);
  assert.equal(report.readme.imageOnlyH1, true);
  assert.equal(report.readme.hasQuickstart, true);
  assert.equal(report.checks.find((c) => c.id === 'gh_homepage_custom_domain')?.status, 'pass');
  assert.equal(report.checks.find((c) => c.id === 'readme_h1_text')?.status, 'fail');
});

test('runAuditCli supports repo command, auto-detection via page, --mode repo, --format md, --out, and rejects invalid GitHub paths', async () => {
  const parsed = parseAuditArgs(['page', '--url', 'https://github.com/cooleryu/opengeo', '--mode', 'repo', '--format', 'md']);
  assert.equal(parsed.command, 'page');
  assert.equal(parsed.options.mode, 'repo');
  assert.equal(parsed.options.format, 'md');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengeo-repo-test-'));
  const outFile = path.join(tmpDir, 'repo-audit.json');

  const mockFetch = async (targetUrl) => {
    if (targetUrl === 'https://api.github.com/repos/cooleryu/opengeo') {
      return {
        status: 200,
        headers: {},
        truncated: false,
        text: JSON.stringify({
          full_name: 'cooleryu/opengeo',
          name: 'opengeo',
          description: 'Free MIT AI search visibility CLI and skill for ChatGPT and Google AI checks.',
          homepage: 'https://getopengeo.com',
          topics: ['geo', 'aeo', 'seo'],
          language: 'TypeScript',
          license: { spdx_id: 'MIT' },
          stargazers_count: 24,
          forks_count: 6,
          default_branch: 'main',
        }),
      };
    }
    if (targetUrl === 'https://api.github.com/repos/cooleryu/opengeo/readme') {
      return {
        status: 200,
        headers: {},
        truncated: false,
        text: '# OpenGEO\n\nMIT open-source AI visibility CLI for auditing ChatGPT and Google AI Overviews locally.\n\n```bash\nnpx skills add cooleryu/opengeo\n```\n',
      };
    }
    if (targetUrl === 'https://api.github.com/repos/cooleryu/opengeo/releases/latest') {
      return { status: 404, headers: {}, truncated: false, text: '' };
    }
    return { status: 404, headers: {}, truncated: false, text: '' };
  };

  try {
    // 1. Auto-detection on `page` command writes JSON and returns Markdown summary when requested.
    const mdRun = await captureStdout(() =>
      runAuditCli(['page', '--url', 'https://github.com/cooleryu/opengeo', '--format', 'md', '--out', outFile], {
        fetchResource: mockFetch,
      }),
    );
    assert.equal(mdRun.code, 0);
    assert.match(mdRun.stdout, /# OpenGEO GitHub Repo AI Visibility Check: cooleryu\/opengeo/);
    assert.match(mdRun.stdout, /star OpenGEO on GitHub/i);
    const saved = JSON.parse(await fs.readFile(outFile, 'utf8'));
    assert.equal(saved.ok, true);
    assert.equal(saved.mode, 'github_repo');

    // 2. Explicit `repo` command returns JSON by default.
    const jsonRun = await captureStdout(() =>
      runAuditCli(['repo', '--url', 'https://github.com/cooleryu/opengeo'], { fetchResource: mockFetch }),
    );
    assert.equal(jsonRun.code, 0);
    const parsedOut = JSON.parse(jsonRun.stdout);
    assert.equal(parsedOut.repo.slug, 'cooleryu/opengeo');

    // 3. 404 returns exit code 1.
    const notFoundRun = await captureStdout(() =>
      runAuditCli(['repo', '--url', 'https://github.com/cooleryu/missing'], {
        fetchResource: async () => ({ status: 404, headers: {}, truncated: false, text: '' }),
      }),
    );
    assert.equal(notFoundRun.code, 1);
    assert.equal(JSON.parse(notFoundRun.stdout).status, 'not_found');

    // 4. Invalid non-repo GitHub paths (/issues, /pull) reject with UsageError and CLI subprocess exits 2.
    await assert.rejects(
      () => runAuditCli(['repo', '--url', 'https://github.com/cooleryu/opengeo/issues'], { fetchResource: mockFetch }),
      UsageError,
    );
    await assert.rejects(
      () => runAuditCli(['page', '--url', 'https://github.com/cooleryu/opengeo/pull/12'], { fetchResource: mockFetch }),
      UsageError,
    );
    await assert.rejects(
      () => runAuditCli(['page', '--url', 'https://example.com', '--mode', 'repo'], { fetchResource: mockFetch }),
      UsageError,
    );
    await assert.rejects(
      () => runAuditCli(['page', '--url', 'https://example.com', '--mode', 'bogus'], { fetchResource: mockFetch }),
      UsageError,
    );
    await assert.rejects(
      () => runAuditCli(['page', '--url', 'https://example.com', '--mode', 'page', '--format', 'html'], { fetchResource: mockFetch }),
      UsageError,
    );

    const subIssues = await runCliSubprocess(['repo', '--url', 'https://github.com/cooleryu/opengeo/issues']);
    assert.equal(subIssues.code, 2);
    assert.match(subIssues.stderr, /not a repository root/i);

    const subPull = await runCliSubprocess(['page', '--url', 'https://github.com/cooleryu/opengeo/pull/99']);
    assert.equal(subPull.code, 2);
    assert.match(subPull.stderr, /not a repository root/i);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('parseGitHubHtmlFallback strips default GitHub placeholder description and handles missing fields cleanly', () => {
  const html = `<html><head><meta name="description" content="Contribute to foo/bar development by creating an account on GitHub."></head><body></body></html>`;
  const res = parseGitHubHtmlFallback(html, { owner: 'foo', repo: 'bar', ref: null });
  assert.equal(res.metadata.description, '');
  assert.deepEqual(res.metadata.topics, []);
  assert.equal(res.metadata.homepage, '');
  assert.equal(res.hasRelease, false);

  const evalRes = evaluateGitHubRepo({
    parsed: { owner: 'foo', repo: 'bar', slug: 'foo/bar', canonicalUrl: 'https://github.com/foo/bar' },
    metadata: res.metadata,
    readmeText: res.readmeText,
    hasRelease: res.hasRelease,
    source: 'html_fallback',
  });
  assert.equal(evalRes.summary.passed, 0);
  assert.equal(evalRes.summary.failed, 8);
});

test('untrusted HTML edge cases: out-of-range entities, single-pass decoding, trailing Contribute suffix, apostrophes, malformed release tag, and commented headings', () => {
  const trickyHtml = `<html>
<head>
  <meta name="description" content="It's a &amp;lt;CLI&amp;gt; &#38;amp;&nbsp;tool &#99999999; &#x110000;. Contribute to acme/tool development by creating an account on GitHub.">
</head>
<body>
  <div class="BorderGrid">
    <a href="/acme/tool/blob/main/LICENSE">View license</a>
  </div>
  <a href="/acme/tool/releases/tag/100%ZZ">100%ZZ</a>
  <article class="markdown-body">
    <!-- <h1>Commented out heading</h1> -->
    <!--
    ## Quick Start
    -->
    <h1>Acme Tool &amp;lt;v1&amp;gt; &#99999999;</h1>
    <div class="markdown-heading"><h2>Overview</h2></div>
    <p>Open-source command-line tool that validates repository AI search signals locally without API keys.</p>
  </article>
</body>
</html>`;

  const parsed = parseGitHubHtmlFallback(trickyHtml, { owner: 'acme', repo: 'tool', ref: null });
  // Full description preserved across apostrophe, single-pass entity decoding, and trailing GitHub Contribute suffix stripped.
  assert.equal(parsed.metadata.description, "It's a &lt;CLI&gt; &amp; tool");
  assert.equal(parsed.metadata.licenseSpdx, 'NOASSERTION');
  // Malformed percent-encoding falls back to raw tag without throwing URIError.
  assert.equal(parsed.hasRelease, true);
  assert.equal(parsed.latestReleaseTag, '100%ZZ');

  const readme = analyzeReadme(parsed.readmeText);
  assert.equal(readme.h1Text, 'Acme Tool &lt;v1&gt;');
  assert.equal(readme.imageOnlyH1, false);
  assert.doesNotMatch(readme.firstParagraph ?? '', /\bOverview\b/);
  assert.match(readme.firstParagraph ?? '', /Open-source command-line tool/);
  // Commented-out "## Quick Start" must not be counted as an active heading or quickstart signal.
  assert.equal(readme.hasQuickstart, false);
  assert.deepEqual(readme.headings, ['Overview']);

  // Short description with GitHub Contribute suffix stripped must fail gh_about_description (< 35 chars) and NOASSERTION fails license.
  const evaluated = evaluateGitHubRepo({
    parsed: { owner: 'acme', repo: 'tool', slug: 'acme/tool', canonicalUrl: 'https://github.com/acme/tool' },
    metadata: { ...parsed.metadata, homepage: "https://acme.dev/$(id)/$USER/it's" },
    readmeText: parsed.readmeText,
    hasRelease: parsed.hasRelease,
    latestReleaseTag: parsed.latestReleaseTag,
    source: 'html_fallback',
  });
  assert.equal(evaluated.checks.find((c) => c.id === 'gh_about_description')?.status, 'fail');
  assert.equal(evaluated.checks.find((c) => c.id === 'gh_license_present')?.status, 'fail');
  // Rich About descriptions up to GitHub's 350-char cap must pass without an artificial 240-char penalty.
  const richAbout = evaluateGitHubRepo({
    parsed: { owner: 'acme', repo: 'tool', slug: 'acme/tool', canonicalUrl: 'https://github.com/acme/tool' },
    metadata: {
      ...parsed.metadata,
      description:
        'OpenGEO (getopengeo.com): Free, open-source (MIT) AI SEO & GEO skill for Claude Code, Codex, Antigravity & Cursor. Tracks AI search visibility from real ChatGPT & Google AI Overviews answers in a local browser (no extra API key), splits brand mentions from site citations, drafts edits from cited rival pages, and verifies fixes.',
    },
    readmeText: parsed.readmeText,
    hasRelease: true,
    latestReleaseTag: 'v0.6.0',
    source: 'github_api',
  });
  assert.equal(richAbout.checks.find((c) => c.id === 'gh_about_description')?.status, 'pass');
  // Untrusted homepage URL must be single-quoted for POSIX shells so $(id) and $USER never expand.
  assert.equal(
    evaluated.nextStepSiteCheck,
    "node opengeo-audit.mjs page --url 'https://acme.dev/$(id)/$USER/it'\\''s'",
  );
});

test('buildGitHubRequestHeaders trims GITHUB_TOKEN and only attaches it to https://api.github.com on standard port 443', () => {
  const token = '  ghp_test_token_value\n';

  const apiHttps = buildGitHubRequestHeaders('https://api.github.com/repos/cooleryu/opengeo', {
    accept: 'application/vnd.github+json',
    githubToken: token,
  });
  assert.equal(apiHttps.Authorization, 'Bearer ghp_test_token_value');
  assert.equal(apiHttps['X-GitHub-Api-Version'], '2022-11-28');

  const apiExplicit443 = buildGitHubRequestHeaders('https://api.github.com:443/repos/cooleryu/opengeo', { githubToken: token });
  assert.equal(apiExplicit443.Authorization, 'Bearer ghp_test_token_value');

  // Protocol downgrade (HTTP), non-standard port, github.com HTML, and raw.githubusercontent.com MUST strip Authorization.
  for (const unsafeUrl of [
    'http://api.github.com/repos/cooleryu/opengeo',
    'https://api.github.com:8443/repos/cooleryu/opengeo',
    'https://github.com/cooleryu/opengeo',
    'https://raw.githubusercontent.com/cooleryu/opengeo/main/README.md',
    'https://evil.example/api.github.com',
  ]) {
    const headers = buildGitHubRequestHeaders(unsafeUrl, { githubToken: token });
    assert.equal(headers.Authorization, undefined, `Authorization must not be sent to ${unsafeUrl}`);
    assert.equal(headers['X-GitHub-Api-Version'], undefined, `API version header must not be sent to ${unsafeUrl}`);
  }
});

test('a centered link bar with bold or emphasized links is not the README first paragraph', () => {
  for (const [open, close] of [['<strong>', '</strong>'], ['<b>', '</b>'], ['<em>', '</em>'], ['<span class="cta">', '</span>']]) {
    const parsed = analyzeReadme(`<div align="center">

<h1>Acme</h1>

<p>
  ${open}<a href="https://acme.test/">Check my site free</a>${close} \u00b7
  <a href="https://acme.test/report">Live report</a> \u00b7
  <a href="#quick-start">Install skill</a> \u00b7
  <a href="README.zh-CN.md">Other language</a>
</p>

</div>

**Acme** is an open-source command-line tool that checks whether AI search engines can read your site.
`);
    assert.match(parsed.firstParagraph, /open-source command-line tool/);
    assert.equal(parsed.hasClearValueProp, true);
  }
  // Bold prose that merely contains a link is still a real first paragraph.
  const prose = analyzeReadme('# Acme\n\n<strong>Acme</strong> is a <a href="https://acme.test/">self-hosted</a> planner | tracker for small teams.\n');
  assert.match(prose.firstParagraph, /planner/);
});

test('the OpenGEO README opens with its product definition', async () => {
  const readme = await fs.readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(analyzeReadme(readme).firstParagraph, /^OpenGEO .*free, actively maintained/);
});
