import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  GITHUB_EMBEDDED_DATA_MAX_BYTES,
  analyzeHomepageField,
  analyzeReadme,
  classifyGitHubUrl,
  evaluateGitHubRepo,
  parseGitHubHtmlFallback,
  parseGitHubReleaseRedirect,
  renderRepoAuditMarkdown,
} from '../plugin/skills/ai-search-visibility-check/scripts/github-repo.mjs';
import {
  UsageError,
  buildGitHubRequestHeaders,
  fetchPinnedGitHubResource,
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

test('Primer React react-app.embeddedData HTML fallback extracts all 8/8 signals, ignores README release links, and probes /releases/latest', async () => {
  const embeddedPayload = {
    payload: {
      sidebarAbout: {
        description:
          'OpenGEO (getopengeo.com): Free MIT AI SEO & Generative Engine Optimization (GEO) skill & Remote MCP for Claude Code, Codex, Antigravity & Cursor.',
        formattedDescription: 'OpenGEO (getopengeo.com): Free MIT AI SEO &amp; Generative Engine Optimization',
        website: 'https://getopengeo.com',
        topics: [
          { name: 'GEO' },
          { name: 'aeo' },
          { name: 'ai-search-visibility' },
          { name: 'geo' },
          'Claude-Code',
          { topic: { name: 'mcp-server' } },
        ],
        stargazerCount: 27,
        forksCount: 8,
        ownerLogin: 'cooleryu',
        repoName: 'opengeo',
        sections: {
          releases: { releaseCount: 1, tagCount: 2 },
        },
        repo: {
          isPrivate: false,
          isFork: false,
          isArchived: false,
          license: { spdxId: 'MIT', name: 'MIT License' },
        },
      },
      codeViewLayoutRoute: {
        repo: {
          defaultBranch: 'main',
          name: 'opengeo',
          ownerLogin: 'cooleryu',
          isFork: false,
          isArchived: false,
        },
      },
      codeViewRepoRoute: {
        overview: {
          overviewFiles: [
            {
              displayName: 'README.md',
              path: 'README.md',
              tabName: 'README',
              preferredFileType: 'readme',
              richText:
                '<article class="markdown-body entry-content container-lg" itemprop="text">' +
                '<div class="markdown-heading"><h1 class="heading-element">OpenGEO: Free AI Search Visibility Skill</h1></div>' +
                '<p>OpenGEO is a free, MIT-licensed Generative Engine Optimization tool for checking ChatGPT and Google AI answers locally.</p>' +
                '<p>Earlier changelog: <a href="/cooleryu/opengeo/releases/tag/v0.1.0">v0.1.0</a> and inline <code>&lt;/script&gt;</code> mention.</p>' +
                '<h2>Quick Start</h2><pre><code>npx skills add cooleryu/opengeo</code></pre>' +
                '</article>',
            },
          ],
        },
      },
    },
  };

  // Escape `<` as `\u003c` just like GitHub's Rails JSON serializer so embedded `</script>` inside richText stays valid HTML5.
  const serializedJson = JSON.stringify(embeddedPayload).replace(/</g, '\\u003c');
  const primerHtml = `<!doctype html>
<html>
<head>
  <meta name="description" content="Truncated meta description - cooleryu/opengeo">
</head>
<body>
  <a rel="noopener" href="https:// unrelated-header-banner.example">Header promo link</a>
  <script type="application/json" data-target="react-partial.embeddedData">{"props":{"logged_in":false}}</script>
  <script nonce="csp-123" data-target='react-app.embeddedData' type="application/json">${serializedJson}</script>
</body>
</html>`;

  const probeCalls = [];
  const report = await inspectGitHubRepo('https://github.com/cooleryu/opengeo', {
    fetchResource: async (targetUrl, opts = {}) => {
      if (targetUrl.startsWith('https://api.github.com/')) {
        return { status: 429, headers: { 'x-ratelimit-remaining': '0' }, truncated: false, text: '' };
      }
      if (targetUrl === 'https://github.com/cooleryu/opengeo') {
        return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, truncated: false, text: primerHtml };
      }
      if (targetUrl === 'https://github.com/cooleryu/opengeo/releases/latest') {
        probeCalls.push(opts);
        return {
          status: 302,
          headers: { location: 'https://github.com/cooleryu/opengeo/releases/tag/v0.6.0' },
          truncated: false,
          text: '',
        };
      }
      return { status: 404, headers: {}, truncated: false, text: '' };
    },
  });

  assert.equal(report.ok, true);
  assert.equal(report.repo.source, 'html_fallback');
  assert.equal(report.summary.passed, 8);
  assert.equal(report.summary.failed, 0);
  assert.deepEqual(report.repo.topics, ['geo', 'aeo', 'ai-search-visibility', 'claude-code', 'mcp-server']);
  assert.equal(report.repo.homepage, 'https://getopengeo.com/');
  assert.equal(report.repo.homepageStatus, 'custom_domain');
  assert.equal(report.repo.license, 'MIT');
  assert.equal(report.repo.stars, 27);
  assert.equal(report.repo.forks, 8);
  // Must resolve v0.6.0 from /releases/latest rather than spoofing v0.1.0 from README prose.
  assert.equal(report.repo.hasRelease, true);
  assert.equal(report.repo.latestReleaseTag, 'v0.6.0');
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0].redirect, 'manual');
  assert.equal(probeCalls[0].followRedirects, false);
});

test('Primer React 0-topic, 0-homepage, 0-release, shared-host homepage, and monorepo /tree/ HTML fallback edge cases', async () => {
  const makePrimerHtml = (sidebarOverrides = {}, layoutRepoOverrides = {}) => {
    const data = {
      payload: {
        sidebarAbout: {
          description: 'Self-hosted developer tool for testing AI search readiness locally in Docker.',
          topics: [],
          stargazerCount: 3,
          forksCount: 1,
          sections: { releases: { releaseCount: 0, tagCount: 0 } },
          repo: {
            isFork: true,
            isArchived: true,
            license: { name: 'Custom Proprietary License' },
          },
          ...sidebarOverrides,
        },
        codeViewLayoutRoute: {
          repo: {
            defaultBranch: 'develop',
            isFork: true,
            isArchived: true,
            ...layoutRepoOverrides,
          },
        },
      },
    };
    return `<!doctype html><html><head></head><body>
      <a rel="noopener" href="https://status.example.org">Unrelated header link that must NOT become homepage</a>
      <script type="application/json" data-target="react-app.embeddedData">${JSON.stringify(data)}</script>
      <article class="markdown-body">
        <h1>Acme Repo</h1>
        <p>Self-hosted developer tool for testing AI search readiness locally in Docker containers.</p>
        <p>Dead link in README: <a href="/acme/zero/releases/tag/v0.0.1">v0.0.1</a></p>
        <pre><code>docker compose up -d</code></pre>
      </article>
    </body></html>`;
  };

  // 1. 0 topics, 0 homepage (must not scrape unrelated header link), custom NOASSERTION license, and /releases/latest -> /releases (0 releases)
  const zeroReport = await inspectGitHubRepo('https://github.com/acme/zero', {
    fetchResource: async (targetUrl) => {
      if (targetUrl.startsWith('https://api.github.com/')) return { status: 403, headers: {}, truncated: false, text: '' };
      if (targetUrl === 'https://github.com/acme/zero') {
        return { status: 200, headers: { 'content-type': 'text/html' }, truncated: false, text: makePrimerHtml() };
      }
      if (targetUrl === 'https://github.com/acme/zero/releases/latest') {
        return { status: 302, headers: { location: 'https://github.com/acme/zero/releases' }, truncated: false, text: '' };
      }
      return { status: 404, headers: {}, truncated: false, text: '' };
    },
  });

  assert.equal(zeroReport.ok, true);
  assert.deepEqual(zeroReport.repo.topics, []);
  assert.equal(zeroReport.repo.homepage, null);
  assert.equal(zeroReport.repo.homepageStatus, 'missing');
  assert.equal(zeroReport.repo.archived, true);
  assert.equal(zeroReport.repo.isFork, true);
  assert.equal(zeroReport.repo.license, null);
  assert.equal(zeroReport.checks.find((c) => c.id === 'gh_license_present')?.status, 'fail');
  assert.match(zeroReport.checks.find((c) => c.id === 'gh_license_present')?.evidence ?? '', /NOASSERTION/);
  assert.equal(zeroReport.repo.hasRelease, false);
  assert.equal(zeroReport.repo.latestReleaseTag, null);
  assert.equal(zeroReport.checks.find((c) => c.id === 'gh_release_published')?.status, 'fail');

  // 2. Shared-platform homepage (vercel.app) + monorepo /tree/develop/packages/cli HTML fallback + /releases/latest timeout
  const monoHtml = makePrimerHtml({
    website: 'https://acme-demo.vercel.app',
    topics: [{ name: 'cli' }, { name: 'monorepo' }, { name: 'docker' }],
    sections: { releases: { releaseCount: 2, tagCount: 2 } },
    repo: { isFork: false, isArchived: false, license: { spdxId: 'Apache-2.0' } },
  });

  const monoReport = await inspectGitHubRepo('https://github.com/acme/zero/tree/develop/packages/cli', {
    fetchResource: async (targetUrl) => {
      if (targetUrl.startsWith('https://api.github.com/')) return { status: 403, headers: {}, truncated: false, text: '' };
      if (targetUrl === 'https://github.com/acme/zero') {
        return { status: 200, headers: { 'content-type': 'text/html' }, truncated: false, text: monoHtml };
      }
      if (targetUrl === 'https://raw.githubusercontent.com/acme/zero/develop/packages/cli/README.md') {
        return {
          status: 200,
          headers: { 'content-type': 'text/plain' },
          truncated: false,
          text: '# Acme CLI Package\n\nSubpackage CLI inside the Acme monorepo for running local visibility checks in CI.\n\n```bash\nnpx @acme/cli check\n```\n',
        };
      }
      if (targetUrl === 'https://github.com/acme/zero/releases/latest') {
        // Simulate timeout (status 0)
        return { status: 0, headers: {}, truncated: false, text: '', error: 'The operation was aborted due to timeout' };
      }
      return { status: 404, headers: {}, truncated: false, text: '' };
    },
  });

  assert.equal(monoReport.ok, true);
  assert.equal(monoReport.repo.monorepoSubpath, 'packages/cli');
  assert.equal(monoReport.repo.monorepoReadmeUsed, true);
  assert.equal(monoReport.readme.h1Text, 'Acme CLI Package');
  assert.equal(monoReport.repo.homepageStatus, 'shared_subdomain');
  assert.equal(monoReport.repo.homepageHost, 'acme-demo.vercel.app');
  assert.equal(monoReport.repo.license, 'Apache-2.0');
  // Network timeout when releaseCount > 0 stays indeterminate (unknown) rather than crashing or false-failing.
  assert.equal(monoReport.repo.hasRelease, null);
  assert.equal(monoReport.checks.find((c) => c.id === 'gh_release_published')?.status, 'unknown');
});

test('parseGitHubReleaseRedirect and fetchPinnedGitHubResource enforce strict host/repo validation, URL-decoded tags, and never follow open redirects', async () => {
  const repo = { owner: 'cooleryu', repo: 'opengeo' };

  // Valid published release redirects across status codes, casing, relative paths, and encoded/slashed tags
  for (const status of [301, 302, 303, 307, 308]) {
    assert.deepEqual(
      parseGitHubReleaseRedirect(status, 'https://github.com/CoolerYu/OpenGEO/releases/tag/v0.6.0', repo),
      { hasRelease: true, latestReleaseTag: 'v0.6.0' },
    );
  }
  assert.deepEqual(
    parseGitHubReleaseRedirect(302, '/cooleryu/opengeo/releases/tag/v1.0.0%2Bbuild.42?utm=1#notes', repo),
    { hasRelease: true, latestReleaseTag: 'v1.0.0+build.42' },
  );
  assert.deepEqual(
    parseGitHubReleaseRedirect(302, 'https://www.github.com/cooleryu/opengeo/releases/tag/%40opengeo%2Fcli%400.6.0', repo),
    { hasRelease: true, latestReleaseTag: '@opengeo/cli@0.6.0' },
  );
  assert.deepEqual(
    parseGitHubReleaseRedirect(302, 'https://github.com/cooleryu/opengeo/releases/tag/@opengeo/cli@0.6.0', repo),
    { hasRelease: true, latestReleaseTag: '@opengeo/cli@0.6.0' },
  );
  assert.deepEqual(
    parseGitHubReleaseRedirect(302, 'https://github.com/cooleryu/opengeo/releases/tag/100%ZZ', repo),
    { hasRelease: true, latestReleaseTag: '100%ZZ' },
  );

  // 0 releases redirect (/releases), 404, open redirects, protocol/port downgrade, cross-repo, and dot traversal must NOT pass
  for (const badLocation of [
    'https://github.com/cooleryu/opengeo/releases',
    'https://github.com/cooleryu/opengeo/releases/',
    'https://github.com/cooleryu/opengeo/releases/tag/',
    'https://github.com/cooleryu/opengeo/releases/tag/..',
    'https://github.com/other-owner/opengeo/releases/tag/v0.6.0',
    'https://github.com/cooleryu/other-repo/releases/tag/v0.6.0',
    'https://evil.example/cooleryu/opengeo/releases/tag/v0.6.0',
    '//evil.example/cooleryu/opengeo/releases/tag/v0.6.0',
    'http://github.com/cooleryu/opengeo/releases/tag/v0.6.0',
    'https://github.com:8443/cooleryu/opengeo/releases/tag/v0.6.0',
    'https://user:pass@github.com/cooleryu/opengeo/releases/tag/v0.6.0',
    '',
  ]) {
    assert.deepEqual(
      parseGitHubReleaseRedirect(302, badLocation, repo),
      { hasRelease: false, latestReleaseTag: null },
      `Expected rejection for Location: ${badLocation}`,
    );
  }
  assert.deepEqual(parseGitHubReleaseRedirect(404, '', repo), { hasRelease: false, latestReleaseTag: null });
  assert.deepEqual(parseGitHubReleaseRedirect(200, '', repo), { hasRelease: false, latestReleaseTag: null });
  assert.deepEqual(parseGitHubReleaseRedirect(0, '', repo), { hasRelease: null, latestReleaseTag: null });
  assert.deepEqual(parseGitHubReleaseRedirect(503, '', repo), { hasRelease: null, latestReleaseTag: null });

  // Direct verification of fetchPinnedGitHubResource with redirect: 'manual'
  const requestedUrls = [];
  const lookedUpHosts = [];
  const mockLookup = async (host) => {
    lookedUpHosts.push(host);
    return [{ address: '140.82.114.4', family: 4 }];
  };
  const mockRequest = async (url, _addr, _maxBytes, _timeoutMs, opts) => {
    requestedUrls.push({ href: url.href, headers: opts.extraHeaders, kind: opts.kind });
    return {
      status: 302,
      headers: { location: 'https://evil.example/cooleryu/opengeo/releases/tag/v9.9.9' },
      text: '',
      truncated: false,
    };
  };

  const manualRes = await fetchPinnedGitHubResource('https://github.com/cooleryu/opengeo/releases/latest', {
    kind: 'redirect',
    redirect: 'manual',
    githubToken: 'ghp_secret_should_never_leak',
    lookup: mockLookup,
    request: mockRequest,
  });

  assert.equal(manualRes.status, 302);
  assert.equal(requestedUrls.length, 1);
  assert.deepEqual(lookedUpHosts, ['github.com']);
  assert.equal(requestedUrls[0].headers.Authorization, undefined);

  // Refuses non-GitHub hosts when probing release redirects
  await assert.rejects(
    () =>
      fetchPinnedGitHubResource('https://example.com/cooleryu/opengeo/releases/latest', {
        kind: 'redirect',
        redirect: 'manual',
        lookup: mockLookup,
        request: mockRequest,
      }),
    /Refusing non-GitHub release redirect probe/,
  );
});

test('parseGitHubHtmlFallback gracefully survives malformed, truncated, and oversized embeddedData JSON in < 5 ms on 380 KB HTML', () => {
  const parsedRepo = { owner: 'acme', repo: 'resilient', ref: null };

  // 1. Malformed JSON in first react-app.embeddedData falls back cleanly to legacy HTML + unclosed truncated <article>
  const malformedHtml = `<!doctype html><html><head>
    <meta name="description" content="Resilient open-source parser for untrusted GitHub HTML payloads - acme/resilient">
  </head><body>
    <script type="application/json" data-target="react-app.embeddedData">{"payload":{"sidebarAbout":{"topics":[BROKEN_JSON</script>
    <a class="topic-tag" href="/topics/parser">parser</a>
    <a class="topic-tag" href="/topics/security">security</a>
    <a class="topic-tag" href="/topics/nodejs">nodejs</a>
    <article class="markdown-body">
      <h1>Acme Resilient</h1>
      <p>Resilient open-source parser for untrusted GitHub HTML payloads even when truncated at 512 KB.</p>
      <pre><code>npm install acme-resilient</code></pre>`;

  const recovered = parseGitHubHtmlFallback(malformedHtml, parsedRepo);
  assert.equal(recovered.metadata.description, 'Resilient open-source parser for untrusted GitHub HTML payloads');
  assert.deepEqual(recovered.metadata.topics, ['parser', 'security', 'nodejs']);
  assert.equal(recovered.readmeComplete, false);
  const readmeEval = analyzeReadme(recovered.readmeText);
  assert.equal(readmeEval.h1Text, 'Acme Resilient');
  assert.equal(readmeEval.hasQuickstart, true);

  // 2. Oversized embeddedData (> GITHUB_EMBEDDED_DATA_MAX_BYTES) skips JSON.parse safely without throwing
  const giantPadding = 'x'.repeat(GITHUB_EMBEDDED_DATA_MAX_BYTES + 1024);
  const oversizedHtml = `<html><head><meta name="description" content="Oversized script guard test description for fallback safety."></head><body><script type="application/json" data-target="react-app.embeddedData">{"pad":"${giantPadding}"}</script></body></html>`;
  const oversizedRes = parseGitHubHtmlFallback(oversizedHtml, parsedRepo);
  assert.equal(oversizedRes.metadata.description, 'Oversized script guard test description for fallback safety.');

  // 3. Realistic ~375 KB Primer React HTML end-to-end parse + evaluateGitHubRepo (including analyzeReadme) benchmark
  const filler = '<div class="Box-row"><span>file-entry.ts</span></div>\n'.repeat(4200);
  const realisticReadmeHtml =
    '<article class="markdown-body entry-content container-lg" itemprop="text">' +
    '<div class="markdown-heading"><h1 class="heading-element">Benchmark GEO Repository</h1></div>' +
    '<p>High-speed Primer React payload benchmark repository for deterministic AI search visibility checks locally.</p>' +
    '<h2>Quick Start</h2><pre><code>npx skills add acme/resilient</code></pre>' +
    '<p>Detailed documentation section describing architecture, local browser verification, and citation evidence.</p>\n'.repeat(240) +
    '</article>';
  const realisticEmbedded = JSON.stringify({
    payload: {
      sidebarAbout: {
        description: 'High-speed Primer React payload benchmark repository for deterministic GEO checks.',
        website: 'https://benchmark.example.dev',
        topics: Array.from({ length: 20 }, (_, i) => ({ name: `topic-${i + 1}` })),
        stargazerCount: 512,
        forksCount: 32,
        sections: { releases: { releaseCount: 3, tagCount: 3 } },
        repo: { isFork: false, isArchived: false, license: { spdxId: 'MIT' } },
      },
      codeViewLayoutRoute: {
        repo: {
          defaultBranch: 'main',
          name: 'resilient',
          ownerLogin: 'acme',
          isFork: false,
          isArchived: false,
          treeEntries: Array.from({ length: 300 }, (_, i) => ({ name: `module-${i}.ts`, contentType: 'file' })),
        },
      },
      codeViewRepoRoute: {
        overview: {
          overviewFiles: [
            {
              preferredFileType: 'readme',
              displayName: 'README.md',
              richText: realisticReadmeHtml,
            },
          ],
        },
      },
    },
  }).replace(/</g, '\\u003c');
  const largePrimerHtml = `<!doctype html><html><head><title>Benchmark</title></head><body>${filler}<script type="application/json" data-target="react-app.embeddedData">${realisticEmbedded}</script><div id="readme">${realisticReadmeHtml}</div>${filler}</body></html>`;
  assert.ok(largePrimerHtml.length > 360_000 && realisticEmbedded.length > 45_000);

  const evalParsed = {
    owner: 'acme',
    repo: 'resilient',
    slug: 'acme/resilient',
    canonicalUrl: 'https://github.com/acme/resilient',
    ref: null,
    monorepoSubpath: null,
  };
  // Warm up once, then measure full parseGitHubHtmlFallback + evaluateGitHubRepo (including analyzeReadme) over 10 runs.
  const warm = parseGitHubHtmlFallback(largePrimerHtml, evalParsed);
  evaluateGitHubRepo({ parsed: evalParsed, metadata: warm.metadata, readmeText: warm.readmeText, hasRelease: true, latestReleaseTag: 'v1.0.0', source: 'html_fallback' });

  const start = performance.now();
  for (let i = 0; i < 10; i += 1) {
    const out = parseGitHubHtmlFallback(largePrimerHtml, evalParsed);
    const full = evaluateGitHubRepo({
      parsed: evalParsed,
      metadata: out.metadata,
      readmeText: out.readmeText,
      hasRelease: true,
      latestReleaseTag: 'v1.0.0',
      source: 'html_fallback',
    });
    assert.equal(full.summary.passed, 8);
  }
  const avgMs = (performance.now() - start) / 10;
  assert.ok(avgMs < 5, `Expected full Primer HTML parse + analyzeReadme < 5 ms, got ${avgMs.toFixed(2)} ms`);
});

test('P0 linear O(n) scaling: pathological unmatched Markdown brackets, unclosed HTML tags/comments, and 25K fake embeddedData tokens stay fast', () => {
  // Warm up once
  analyzeReadme('[a'.repeat(512));

  for (const [label, payload] of [
    ['unmatched [a x 48000', '[a'.repeat(48_000)],
    ['unmatched [a x 24000 + trailing ]', `${'[a'.repeat(24_000)}]`],
    ['unmatched [a x 24000 + valid link', `${'[a'.repeat(24_000)} [Docs](https://acme.dev)`],
    ['unmatched ![a x 24000', '![a'.repeat(24_000)],
    ['unclosed <a href><img src> x 8000', '<a href="x"><img src="y">'.repeat(8_000)],
    ['unclosed <!-- x 12000', '<!-- '.repeat(12_000)],
    ['unclosed <h1> x 12000', '<h1>'.repeat(12_000)],
  ]) {
    const t0 = performance.now();
    const res = analyzeReadme(payload);
    const elapsed = performance.now() - t0;
    assert.equal(res.present, true);
    assert.ok(elapsed < 20, `Expected linear O(n) README scan for ${label} (< 20 ms), got ${elapsed.toFixed(2)} ms`);
  }

  // Also ensure 22,000 literal "react-app.embeddedData" occurrences in body + 20 react-partial.embeddedData scripts never degrade extraction
  const fakeBody = 'react-app.embeddedData '.repeat(22_000);
  const twentyPartials = '<script type="application/json" data-target="react-partial.embeddedData">{"props":{}}</script>'.repeat(20);
  const realScript = `<script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({
    payload: { sidebarAbout: { description: 'Fast forward script scanner immune to body marker flooding.', topics: [{ name: 'geo' }] } },
  })}</script>`;
  const floodedHtml = `<html><body>${fakeBody}${twentyPartials}${realScript}</body></html>`;

  const t1 = performance.now();
  const parsed = parseGitHubHtmlFallback(floodedHtml, { owner: 'acme', repo: 'flood', ref: null });
  const dt1 = performance.now() - t1;
  assert.equal(parsed.metadata.description, 'Fast forward script scanner immune to body marker flooding.');
  assert.deepEqual(parsed.metadata.topics, ['geo']);
  assert.ok(dt1 < 20, `Expected forward <script> scan < 20 ms on 500 KB flooded HTML, got ${dt1.toFixed(2)} ms`);
});

test('P1 release-spoofing & truncated Primer metadata: unclosed/malformed/partial <script> blocks never spoof releases or false-fail truncated metadata', async () => {
  const repo = {
    owner: 'acme',
    repo: 'spoof',
    slug: 'acme/spoof',
    canonicalUrl: 'https://github.com/acme/spoof',
    ref: null,
    monorepoSubpath: null,
  };

  // 1. Truncated (unclosed) react-app.embeddedData containing a serialized README `/acme/spoof/releases/tag/v0.1.0` link
  const truncatedScriptHtml =
    '<!doctype html><html><head><meta name="description" content="Truncated Primer payload repository description that exceeds thirty-five chars."></head><body>' +
    '<script type="application/json" data-target="react-partial.embeddedData">{"href":"/acme/spoof/releases/tag/v0.0.9"}</script>' +
    '<script type="application/json" data-target="react-app.embeddedData">{"payload":{"codeViewRepoRoute":{"overview":{"overviewFiles":[{"preferredFileType":"readme","richText":"<a href=\\"/acme/spoof/releases/tag/v0.1.0\\">v0.1.0</a>' +
    'x'.repeat(2048); // Intentionally unclosed </script> simulating 512 KiB truncation

  const fb = parseGitHubHtmlFallback(truncatedScriptHtml, repo);
  assert.equal(fb.embeddedDataTruncated, true);
  assert.equal(fb.hasRelease, false);
  assert.equal(fb.latestReleaseTag, null);

  // Unrecovered Primer metadata (topics, homepage, license) must score 'unknown' instead of false 'fail' when truncated!
  const evalTruncated = evaluateGitHubRepo({
    parsed: repo,
    metadata: fb.metadata,
    readmeText: '# Acme Spoof\n\nTruncated HTML payload test with recovered raw README value proposition.\n\n```bash\nnpx acme-spoof\n```\n',
    hasRelease: false,
    latestReleaseTag: null,
    source: 'html_fallback',
  });
  assert.equal(evalTruncated.checks.find((c) => c.id === 'gh_about_description')?.status, 'pass');
  assert.equal(evalTruncated.checks.find((c) => c.id === 'gh_topics')?.status, 'unknown');
  assert.equal(evalTruncated.checks.find((c) => c.id === 'gh_homepage_custom_domain')?.status, 'unknown');
  assert.equal(evalTruncated.checks.find((c) => c.id === 'gh_license_present')?.status, 'unknown');
  assert.equal(evalTruncated.homepageNudge, null);

  // 2. Malformed (closed) <script> JSON containing `/acme/spoof/releases/tag/v0.1.0` must still be excluded from legacy release scraping
  const malformedSpoofHtml =
    '<html><body><script type="application/json" data-target="react-app.embeddedData">{"richText":"/acme/spoof/releases/tag/v0.1.0",BROKEN}</script></body></html>';
  const malformedFb = parseGitHubHtmlFallback(malformedSpoofHtml, repo);
  assert.equal(malformedFb.hasRelease, false);
  assert.equal(malformedFb.latestReleaseTag, null);

  // 3. Embedded draft / prerelease objects must NOT count as published releases, forcing /releases/latest probe
  for (const flag of [{ isDraft: true }, { draft: true }, { isPrerelease: true }, { prerelease: true }]) {
    const prereleaseHtml = `<html><body><script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({
      payload: {
        sidebarAbout: {
          description: 'Repository with only a pre-release candidate in embeddedData.',
          latestRelease: { tagName: 'v2.0.0-rc.1', ...flag },
        },
      },
    })}</script></body></html>`;
    const preFb = parseGitHubHtmlFallback(prereleaseHtml, repo);
    assert.equal(preFb.hasRelease, false);
    assert.equal(preFb.latestReleaseTag, null);
  }
});

test('P1 homepage validation: rejects leading-slash/relative/empty-authority inputs and classifies shared package registries as shared_subdomain', () => {
  const repo = { owner: 'acme', repo: 'pkg', slug: 'acme/pkg' };

  for (const invalidHomepage of [
    '/docs.acme.dev/start',
    '/README.md',
    '//docs.acme.dev',
    './docs/index.html',
    '../README.md',
    '\\docs.acme.dev',
    'https:///docs.acme.dev/start',
    'http://\\docs.acme.dev',
    'https://acme.dev/ with space',
  ]) {
    const res = analyzeHomepageField(invalidHomepage, repo);
    assert.equal(res.status, 'invalid', `Expected invalid for "${invalidHomepage}", got ${res.status}`);
    assert.equal(res.homepageUrl, null);
    assert.equal(res.homepageHost, null);
  }

  for (const registryUrl of [
    'https://www.npmjs.com/package/opengeo',
    'https://npmjs.org/package/opengeo',
    'https://pypi.org/project/opengeo/',
    'https://crates.io/crates/jql',
    'https://pkg.go.dev/github.com/acme/pkg',
    'https://hub.docker.com/r/acme/pkg',
    'https://www.docker.com/products/pkg',
    'https://jsr.io/@acme/pkg',
    'https://rubygems.org/gems/pkg',
    'https://packagist.org/packages/acme/pkg',
    'https://marketplace.visualstudio.com/items?itemName=acme.pkg',
  ]) {
    const res = analyzeHomepageField(registryUrl, repo);
    assert.equal(res.status, 'shared_subdomain', `Expected shared_subdomain for ${registryUrl}, got ${res.status}`);
    assert.ok(res.nudge);
  }
});

test('P1/P2 companion API reuse, renamed-repo effectiveParsed, and DNS-inclusive timeout budget in inspectGitHubRepo / fetchPinnedGitHubResource', async () => {
  // 1. Reuse already-succeeded API readme & release responses when metadata call hits 403, plus renamed-repo redirect
  const seenUrls = [];
  const truncatedRenamedHtml =
    '<!doctype html><html><head><meta name="description" content="Renamed enterprise CLI for checking AI search readiness locally - next-org/next-tool"></head><body>' +
    '<script type="application/json" data-target="react-app.embeddedData">{"payload":{"sidebarAbout":{"description":"Renamed enterprise CLI for checking AI search readiness locally.","website":"https://next-tool.dev","topics":[{"name":"cli"},{"name":"geo"},{"name":"audit"}],"repo":{"license":{"spdxId":"MIT"}}}}}</script>' +
    '</body></html>';

  const renamedReport = await inspectGitHubRepo('https://github.com/old-org/old-tool/tree/main/packages/cli', {
    fetchResource: async (targetUrl) => {
      seenUrls.push(targetUrl);
      if (targetUrl === 'https://api.github.com/repos/old-org/old-tool') {
        return { status: 403, headers: {}, truncated: false, text: '' };
      }
      if (targetUrl === 'https://api.github.com/repos/old-org/old-tool/contents/packages/cli/README.md?ref=main') {
        return {
          status: 200,
          headers: {},
          truncated: false,
          text: '# Next Tool CLI\n\nCompanion API README response reused directly without redundant raw fetch.\n\n```bash\nnpx next-tool\n```\n',
        };
      }
      if (targetUrl === 'https://api.github.com/repos/old-org/old-tool/releases/latest') {
        return {
          status: 200,
          headers: {},
          truncated: false,
          text: JSON.stringify({ tag_name: 'v2.4.0', draft: false, prerelease: false }),
        };
      }
      if (targetUrl === 'https://github.com/old-org/old-tool') {
        return {
          finalUrl: 'https://github.com/next-org/next-tool',
          status: 200,
          headers: { 'content-type': 'text/html' },
          truncated: false,
          text: truncatedRenamedHtml,
        };
      }
      return { status: 404, headers: {}, truncated: false, text: '' };
    },
  });

  assert.equal(renamedReport.ok, true);
  assert.equal(renamedReport.summary.passed, 8);
  assert.equal(renamedReport.repo.owner, 'next-org');
  assert.equal(renamedReport.repo.repo, 'next-tool');
  assert.equal(renamedReport.repo.slug, 'next-org/next-tool');
  assert.equal(renamedReport.repo.canonicalUrl, 'https://github.com/next-org/next-tool');
  assert.equal(renamedReport.fetch.canonicalUrl, 'https://github.com/next-org/next-tool');
  assert.equal(renamedReport.repo.monorepoSubpath, 'packages/cli');
  assert.equal(renamedReport.repo.monorepoReadmeUsed, true);
  assert.equal(renamedReport.repo.hasRelease, true);
  assert.equal(renamedReport.repo.latestReleaseTag, 'v2.4.0');
  // Neither raw.githubusercontent.com nor github.com/.../releases/latest should have been fetched!
  assert.equal(seenUrls.some((u) => u.includes('raw.githubusercontent.com')), false);
  assert.equal(seenUrls.some((u) => u.endsWith('/next-tool/releases/latest')), false);

  // 2. End-to-end DNS-inclusive deadline in fetchPinnedGitHubResource bounds slow dns.lookup + blocks off-GitHub redirects
  const t0 = performance.now();
  await assert.rejects(
    () =>
      fetchPinnedGitHubResource('https://github.com/cooleryu/opengeo/releases/latest', {
        kind: 'redirect',
        redirect: 'manual',
        timeoutMs: 80,
        lookup: () => new Promise((resolve) => setTimeout(() => resolve([{ address: '140.82.114.4', family: 4 }]), 500)),
        request: async () => ({ status: 302, headers: {}, text: '', truncated: false }),
      }),
    /Timed out/,
  );
  const elapsedDns = performance.now() - t0;
  assert.ok(elapsedDns < 350, `Expected DNS timeout at ~80 ms without waiting 500 ms, got ${elapsedDns.toFixed(1)} ms`);

  await assert.rejects(
    () =>
      fetchPinnedGitHubResource('https://github.com/old-org/old-tool', {
        kind: 'html',
        lookup: async () => [{ address: '140.82.114.4', family: 4 }],
        request: async () => ({
          status: 302,
          headers: { location: 'https://evil.example/next-org/next-tool' },
          text: '',
          truncated: false,
        }),
      }),
    /Refusing off-GitHub or insecure redirect/,
  );
});

test('P2 parity: embedded rawLines/tree README, case-insensitive OTHER/NONE/NOASSERTION license filter, #readme & nested <article>, and %2F.. / %00 tag rejection', () => {
  const repo = {
    owner: 'acme',
    repo: 'parity',
    slug: 'acme/parity',
    canonicalUrl: 'https://github.com/acme/parity',
    ref: 'main',
    monorepoSubpath: 'packages/core',
  };

  // 1. Embedded codeViewTreeRoute.tree.readme.rawLines + layoutRepo metadata fallback + non-README overviewFiles ignored
  const treeRouteHtml = `<html><body><script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({
    payload: {
      codeViewLayoutRoute: {
        repo: {
          defaultBranch: 'trunk',
          isArchived: true,
          isFork: true,
          stargazerCount: 99,
          forksCount: 12,
          language: 'Rust',
          license: { key: 'other', spdxId: 'Other', name: 'Other' },
        },
      },
      codeViewRepoRoute: {
        overview: {
          overviewFiles: [{ preferredFileType: 'license', displayName: 'LICENSE', text: 'MIT Permission...' }],
        },
      },
      codeViewTreeRoute: {
        tree: {
          readme: {
            rawLines: [
              '# Acme Parity Core',
              '',
              'Deterministic Rust core library inside the Acme monorepo for local readiness checks.',
              '',
              '```bash',
              'cargo add acme-parity',
              '```',
            ],
          },
        },
      },
    },
  })}</script></body></html>`;

  const treeFb = parseGitHubHtmlFallback(treeRouteHtml, repo);
  assert.equal(treeFb.metadata.archived, true);
  assert.equal(treeFb.metadata.isFork, true);
  assert.equal(treeFb.metadata.stars, 99);
  assert.equal(treeFb.metadata.forks, 12);
  assert.equal(treeFb.metadata.language, 'Rust');
  assert.equal(treeFb.metadata.licenseSpdx, 'NOASSERTION');
  assert.match(treeFb.readmeText, /# Acme Parity Core/);

  // Case-insensitive NOASSERTION / OTHER / NONE rejection in evaluateGitHubRepo
  for (const [rawLic, expectNoassertion] of [
    ['NOASSERTION', true],
    ['noassertion', true],
    ['Other', true],
    ['OTHER', true],
    ['NONE', false],
    ['none', false],
  ]) {
    const ev = evaluateGitHubRepo({
      parsed: repo,
      metadata: { ...treeFb.metadata, licenseSpdx: rawLic },
      readmeText: treeFb.readmeText,
      hasRelease: false,
    });
    assert.equal(ev.repo.license, null);
    const licCheck = ev.checks.find((c) => c.id === 'gh_license_present');
    assert.equal(licCheck?.status, 'fail');
    if (expectNoassertion) {
      assert.match(licCheck?.evidence ?? '', /NOASSERTION/);
    } else {
      assert.match(licCheck?.evidence ?? '', /No standard open-source license/);
    }
  }

  // 2. DOM <article>: 25 non-<article> markdown-body divs + earlier banner <article>, #readme anchor priority, and nested <article> depth tracking
  const nonArticles = '<div class="markdown-body">notice</div>'.repeat(25);
  const nestedDomHtml = `<html><body>
    ${nonArticles}
    <article class="markdown-body"><h1>Wrong Earlier Banner</h1></article>
    <div id="readme">
      <article class="markdown-body">
        <h1>Real Anchored README</h1>
        <article class="inner-callout"><p>Nested inner callout block inside README.</p></article>
        <p>Substantive product description placed after a nested article tag with a historical release link <a href="/acme/parity/releases/tag/v0.0.1">v0.0.1</a>.</p>
        <pre><code>npm install acme-parity</code></pre>
      </article>
    </div>
  </body></html>`;

  const nestedFb = parseGitHubHtmlFallback(nestedDomHtml, repo);
  assert.equal(nestedFb.hasRelease, false, 'Trailing README link after nested </article> must remain excluded');
  const nestedReadme = analyzeReadme(nestedFb.readmeText);
  assert.equal(nestedReadme.h1Text, 'Real Anchored README');
  assert.equal(nestedReadme.hasQuickstart, true);

  // 3. Percent-encoded slash dot-segments (%2F..) and control bytes (%00, %0a) rejected in release redirect tags
  for (const badTagLoc of [
    'https://github.com/acme/parity/releases/tag/old%2F..%2Fx',
    'https://github.com/acme/parity/releases/tag/..%2Fv1.0.0',
    'https://github.com/acme/parity/releases/tag/v1%2F.%2Fbuild',
    'https://github.com/acme/parity/releases/tag/v1%2F%2Fv2',
    'https://github.com/acme/parity/releases/tag/v1.0.0%00',
    'https://github.com/acme/parity/releases/tag/v1.0.0%0a',
    'https://github.com/acme/parity/releases/tag/v1.0.0%5Cevil',
  ]) {
    assert.deepEqual(
      parseGitHubReleaseRedirect(302, badTagLoc, repo),
      { hasRelease: false, latestReleaseTag: null },
      `Expected rejection for encoded tag Location: ${badTagLoc}`,
    );
  }
});

test('Round 2 regressions: ](a) flood O(n), inline backticks, HTML heading #28, all-article + script-in-article exclusion, expired raceDeadline unhandledRejection, companion root README priority & explicit ref recovery, and trailing-dot/20-topic parity', async () => {
  // A.1: `[x](a)` + `](a)`.repeat(24_000) stays strictly linear O(n) (< 15 ms vs 467 ms quadratic) + preserves inline backtick code spans
  analyzeReadme('[x](a)](a)');
  const t0 = performance.now();
  const floodRes = analyzeReadme(`[x](a)${'](a)'.repeat(24_000)}`);
  const floodMs = performance.now() - t0;
  assert.equal(floodRes.present, true);
  assert.ok(floodMs < 15, `Expected O(n) bounded backward bracket lookup (< 15 ms), got ${floodMs.toFixed(2)} ms`);

  const backtickReadme = analyzeReadme(
    '# Markdown `[label](link)` example\n\nInstall `a < b && c > d` safely in local workflows without losing inline code spans.\n',
  );
  assert.equal(backtickReadme.h1Text, 'Markdown `[label](link)` example');
  assert.match(backtickReadme.firstParagraph ?? '', /Install `a < b && c > d` safely/);

  const htmlCodeReadme = analyzeReadme(
    '<h1>Markdown <code>[label](link)</code> example</h1><p>Rendered HTML code tags also preserve [label](link) syntax.</p>',
  );
  assert.equal(htmlCodeReadme.h1Text, 'Markdown [label](link) example');

  // Round 3 P1: Markdown links whose label wraps inline backticks (`[`foo`](https://...)`) strip the URL cleanly
  // (and backticked navigation switcher bars are recognized without leaking long URLs into firstParagraph).
  const wrappedBacktickLinkReadme = analyzeReadme(
    '# Acme Tool\n\n[`English`](README_en.md) | [`Docs`](https://acme.dev/docs)\n\nSee [`foo`](https://github.com/acme/tool/blob/main/docs/reference.md) for details.\n',
  );
  assert.equal(wrappedBacktickLinkReadme.firstParagraph, 'See `foo` for details.');
  assert.equal(wrappedBacktickLinkReadme.firstParagraphChars, 22);
  assert.equal(wrappedBacktickLinkReadme.hasClearValueProp, false);

  // Round 3 P2: `<article id="readme" class="markdown-body">` (id attribute directly on <article>) wins over an earlier .markdown-body article
  const articleIdDirectlyHtml = `<html><body>
    <article class="markdown-body"><h1>Earlier Notice Banner</h1></article>
    <article id="readme" class="markdown-body"><h1>Direct Article ID README</h1><p>Primary repository README with id directly on the article element.</p></article>
  </body></html>`;
  const directIdFb = parseGitHubHtmlFallback(articleIdDirectlyHtml, {
    owner: 'acme',
    repo: 'direct-id',
    slug: 'acme/direct-id',
    canonicalUrl: 'https://github.com/acme/direct-id',
    ref: null,
  });
  assert.equal(analyzeReadme(directIdFb.readmeText).h1Text, 'Direct Article ID README');

  // Round 3 P2: raceDeadline rejects immediately if synchronous starter execution consumes the remaining budget
  await assert.rejects(
    () =>
      fetchPinnedGitHubResource('https://github.com/cooleryu/opengeo', {
        timeoutMs: 8,
        lookup: () => {
          const spinUntil = Date.now() + 20;
          while (Date.now() < spinUntil) {
            // simulate synchronous startup exceeding budget
          }
          return Promise.resolve([{ address: '140.82.114.4', family: 4 }]);
        },
        request: async () => ({ status: 200, headers: {}, text: '<html></html>', truncated: false }),
      }),
    /Timed out/,
  );

  // A.2: Zero unhandledRejection when deadline expires immediately (timeoutMs <= 0) OR when request rejects after timeout
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await assert.rejects(
      () =>
        fetchPinnedGitHubResource('https://github.com/cooleryu/opengeo', {
          timeoutMs: 0,
          lookup: async () => {
            throw new Error('late lookup failure');
          },
          request: async () => ({ status: 200, headers: {}, text: '<html></html>', truncated: false }),
        }),
      /Timed out/,
    );
    await assert.rejects(
      () =>
        fetchPinnedGitHubResource('https://github.com/cooleryu/opengeo', {
          timeoutMs: 15,
          lookup: async () => [{ address: '140.82.114.4', family: 4 }],
          request: () =>
            new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error('late socket abort after deadline')), 45);
            }),
        }),
      /Timed out/,
    );
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(unhandled.length, 0, `Expected 0 unhandledRejection events, got ${unhandled.length}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // A.3: HTML <h2>Installation</h2> at heading #28 still triggers hasQuickstart = true while capping outline display to 12
  const manyHtmlHeadings = Array.from({ length: 27 }, (_, idx) => `<h2>Section ${idx + 1}</h2><p>Notes.</p>`).join('\n');
  const heading28Readme = analyzeReadme(
    `<h1>Large Docs</h1><p>Comprehensive developer documentation for checking AI visibility locally.</p>${manyHtmlHeadings}<h2>Installation</h2><p>Download binary archive.</p>`,
  );
  assert.equal(heading28Readme.headings.length, 12);
  assert.equal(heading28Readme.hasQuickstart, true);

  // A.4: Second/unselected <article> release link exclusion, </article> inside <script> inside <article>, and 8,000 <script>"<article>"</script> binary-search speed
  const repo = { owner: 'acme', repo: 'multi', slug: 'acme/multi', canonicalUrl: 'https://github.com/acme/multi', ref: null };
  const multiArticleHtml = `<html><body>
    <article class="callout"><a href="/acme/multi/releases/tag/v0.0.1">Old unselected article link</a></article>
    <div id="readme">
      <article class="markdown-body">
        <h1>Acme Multi</h1>
        <script>const tpl = "</article>";</script>
        <p>Primary README content continues after script literal and hides <a href="/acme/multi/releases/tag/v0.0.2">v0.0.2</a>.</p>
        <pre><code>npx acme-multi</code></pre>
      </article>
    </div>
    <article class="footer-notes"><a href="/acme/multi/releases/tag/v0.0.3">Trailing second article link</a></article>
  </body></html>`;
  const multiFb = parseGitHubHtmlFallback(multiArticleHtml, repo);
  assert.equal(multiFb.hasRelease, false);
  assert.equal(multiFb.latestReleaseTag, null);
  assert.equal(analyzeReadme(multiFb.readmeText).hasQuickstart, true);

  const eightKScripts = '<script>"<article class=\\"markdown-body\\">x</article>"</script>'.repeat(8_000);
  const tScripts = performance.now();
  const scriptFloodFb = parseGitHubHtmlFallback(
    `<html><body>${eightKScripts}<article class="markdown-body"><h1>Fast</h1></article></body></html>`,
    repo,
  );
  const scriptFloodMs = performance.now() - tScripts;
  assert.equal(analyzeReadme(scriptFloodFb.readmeText).h1Text, 'Fast');
  assert.ok(scriptFloodMs < 25, `Expected O(S log S) script range skipping (< 25 ms), got ${scriptFloodMs.toFixed(2)} ms`);

  // A.5: (a) Prefer succeeded 200 OK companion API root README over non-empty default-branch HTML README;
  //      (b) Recover raw root README at explicit non-default ref (/tree/dev/missing-pkg) when API README also fails
  const defaultBranchHtml = `<html><body>
    <script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({
      payload: {
        sidebarAbout: {
          description: 'Branch-aware repository audit verification for companion and raw README fallbacks.',
          website: 'https://branch.acme.dev',
          topics: [{ name: 'cli' }, { name: 'geo' }, { name: 'audit' }],
          repo: { license: { spdxId: 'MIT' } },
        },
        codeViewLayoutRoute: { repo: { defaultBranch: 'main' } },
      },
    })}</script>
    <article class="markdown-body"><h1>Stale Main HTML Title</h1><p>Default branch HTML content that should yield to branch README.</p></article>
  </body></html>`;

  const companionRootWins = await inspectGitHubRepo('https://github.com/acme/branchy/tree/dev', {
    fetchResource: async (targetUrl) => {
      if (targetUrl === 'https://api.github.com/repos/acme/branchy') return { status: 403, headers: {}, truncated: false, text: '' };
      if (targetUrl === 'https://api.github.com/repos/acme/branchy/readme?ref=dev') {
        return {
          status: 200,
          headers: {},
          truncated: false,
          text: '# Dev Branch API README\n\nLossless API Markdown for the requested dev branch preferred over default-branch HTML.\n\n```bash\nnpx acme-branchy\n```\n',
        };
      }
      if (targetUrl === 'https://api.github.com/repos/acme/branchy/releases/latest') return { status: 404, headers: {}, truncated: false, text: '' };
      if (targetUrl === 'https://github.com/acme/branchy') return { status: 200, headers: { 'content-type': 'text/html' }, truncated: false, text: defaultBranchHtml };
      return { status: 404, headers: {}, truncated: false, text: '' };
    },
  });
  assert.equal(companionRootWins.readme.h1Text, 'Dev Branch API README');

  const rawRefRecovered = await inspectGitHubRepo('https://github.com/acme/branchy/tree/dev/missing-pkg', {
    fetchResource: async (targetUrl) => {
      if (targetUrl.startsWith('https://api.github.com/')) return { status: 403, headers: {}, truncated: false, text: '' };
      if (targetUrl === 'https://github.com/acme/branchy') return { status: 200, headers: { 'content-type': 'text/html' }, truncated: false, text: defaultBranchHtml };
      if (targetUrl === 'https://raw.githubusercontent.com/acme/branchy/dev/missing-pkg/README.md') {
        return { status: 404, headers: {}, truncated: false, text: '' };
      }
      if (targetUrl === 'https://raw.githubusercontent.com/acme/branchy/dev/README.md') {
        return {
          status: 200,
          headers: {},
          truncated: false,
          text: '# Dev Root Raw Fallback\n\nRecovered root README from explicit non-default ref dev when package README was absent.\n\n```bash\nnpx acme-dev\n```\n',
        };
      }
      if (targetUrl === 'https://github.com/acme/branchy/releases/latest') {
        return { status: 302, headers: { location: 'https://github.com/acme/branchy/releases' }, truncated: false, text: '' };
      }
      return { status: 404, headers: {}, truncated: false, text: '' };
    },
  });
  assert.equal(rawRefRecovered.readme.h1Text, 'Dev Root Raw Fallback');
  assert.equal(rawRefRecovered.repo.monorepoReadmeUsed, false);

  // A.6: nuget.org / pub.dev / hex.pm / cocoapods.org + trailing FQDN dot + 20-topic cap parity
  for (const sharedUrl of [
    'https://www.nuget.org/packages/Acme.Tool',
    'https://pub.dev/packages/acme_tool',
    'https://hex.pm/packages/acme_tool',
    'https://cocoapods.org/pods/AcmeTool',
    'https://www.npmjs.com./package/acme',
  ]) {
    const hp = analyzeHomepageField(sharedUrl, repo);
    assert.equal(hp.status, 'shared_subdomain', `Expected shared_subdomain for ${sharedUrl}, got ${hp.status}`);
  }
  const trailingDotCustom = analyzeHomepageField('https://getopengeo.com./', repo);
  assert.equal(trailingDotCustom.status, 'custom_domain');
  assert.equal(trailingDotCustom.homepageHost, 'getopengeo.com');
  assert.equal(analyzeHomepageField('https://bad..example.com', repo).status, 'invalid');

  const thirtyTopicsHtml = `<html><body>${Array.from({ length: 30 }, (_, i) => `<a class="topic-tag">topic-${i + 1}</a>`).join('')}</body></html>`;
  const cappedFb = parseGitHubHtmlFallback(thirtyTopicsHtml, repo);
  assert.equal(cappedFb.metadata.topics.length, 20);
  const cappedEval = evaluateGitHubRepo({
    parsed: repo,
    metadata: { ...cappedFb.metadata, topics: Array.from({ length: 30 }, (_, i) => `api-topic-${i + 1}`) },
    readmeText: '# Cap\n\nTopic cap parity check across API and HTML fallback modes.\n',
    hasRelease: false,
  });
  assert.equal(cappedEval.repo.topics.length, 20);
});
