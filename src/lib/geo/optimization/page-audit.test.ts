import '../test-fixtures';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createModelTransport } from '../../agent-hub';
import { isAllowedWorkspaceInspectionPath } from '../agents/project-tools';
import { projectDataDirectory, withGeoProject } from '../projects';
import {
  answerSignalMapperAgent,
  answerSignalReducerAgent,
  applyPageFindingBatch,
  applySurgicalPatchToContent,
  buildEngineAnswerShards,
  buildLiveWebChangeBrief,
  buildResolvedAfterBlock,
  buildScreenshotNeedles,
  buildSectionExcerpt,
  buildSiteFacts,
  checkAuditFindings,
  chooseAuditContent,
  cleanScreenshotQuote,
  computeCompactUnifiedDiff,
  computeCompetitorPosition,
  detectOverlappingPatchPreviews,
  extractKeySiteLinks,
  extractStructuredMarkdownFromHtml,
  findExcerptLineOffset,
  isPatchAlreadyAppliedInSection,
  listAuditableTargets,
  markPageAuditFindingsLive,
  normalizeScreenshotText,
  parsePageSections,
  previewPageFindingBatch,
  previewPageFindingPatch,
  publishPageFindingsToGitHub,
  readAuditContentSnapshot,
  readLatestPageAudit,
  resolveFindingSection,
  runPageContentAudit,
  salvageAuditFindings,
  sectionSurgicalPatcherAgent,
  selectRelevantVerifiedQuotes,
  summarizePageFacts,
  updatePageFindingStatus,
  verifyCompetitorQuotes,
  type AnswerShardItem,
  type PageAuditRecord,
} from './page-audit';
import { sliceContextKeepingLiveAddendum } from './action-board-context';
import { OptimizationStateError } from './repository';

test('parsePageSections splits Markdown cleanly by H2 while ignoring headings inside fenced code blocks', () => {
  const md = [
    '# OpenGEO',
    '',
    'Track AI visibility locally.',
    '',
    '```md',
    '## Not A Real Heading',
    '```',
    '',
    '## Quick Start',
    'Run `npm run dev`.',
    '',
    '## FAQ',
    'MIT licensed.',
  ].join('\n');

  const sections = parsePageSections(md);
  assert.equal(sections.length, 3);
  assert.equal(sections[0].id, 'S0');
  assert.equal(sections[0].heading, 'OpenGEO');
  assert.equal(sections[0].startLine, 1);
  assert.equal(sections[0].endLine, 8);
  assert.equal(sections[1].id, 'S1');
  assert.equal(sections[1].heading, 'Quick Start');
  assert.equal(sections[1].startLine, 9);
  assert.equal(sections[2].id, 'S2');
  assert.equal(sections[2].heading, 'FAQ');
});

test('buildEngineAnswerShards separates ChatGPT and Google into balanced parallel shards', () => {
  const mk = (engine: 'chatgpt' | 'google', idx: number): AnswerShardItem => ({
    questionId: `Q${idx}`,
    engine,
    query: `prompt ${idx}`,
    mention: 'no',
    citation: 'no',
    answerText: `Full answer text for ${engine} #${idx}`,
    sources: [{ title: 'Example', url: 'https://example.com' }],
  });

  const items: AnswerShardItem[] = [
    ...Array.from({ length: 8 }, (_, i) => mk('chatgpt', i + 1)),
    ...Array.from({ length: 6 }, (_, i) => mk('google', i + 1)),
  ];

  const shards = buildEngineAnswerShards(items, {
    maxPerShard: 4,
    uiLanguage: 'zh',
    projectName: 'OpenGEO',
  });

  assert.equal(shards.length, 4);
  assert.equal(shards[0].engine, 'chatgpt');
  assert.equal(shards[0].items.length, 4);
  assert.equal(shards[1].engine, 'chatgpt');
  assert.equal(shards[1].items.length, 4);
  assert.equal(shards[2].engine, 'google');
  assert.equal(shards[2].items.length, 3);
  assert.equal(shards[3].engine, 'google');
  assert.equal(shards[3].items.length, 3);
});

test('applySurgicalPatchToContent safely replaces or inserts without disturbing surrounding sections', () => {
  const original = [
    '# OpenGEO',
    '',
    'A local tool.',
    '',
    '## Quick Start',
    'Run `npm run dev` locally.',
  ].join('\n');

  const replaced = applySurgicalPatchToContent(original, {
    insertionMode: 'replace',
    beforeExcerpt: 'A local tool.',
    afterExcerpt: 'OpenGEO is an open-source, local-first AI search visibility workbench.',
  });
  assert.match(replaced.patchedContent, /local-first AI search visibility workbench\./);
  assert.match(replaced.patchedContent, /## Quick Start\nRun `npm run dev` locally\./);

  const inserted = applySurgicalPatchToContent(original, {
    insertionMode: 'insert_after',
    beforeExcerpt: 'A local tool.',
    afterExcerpt: 'It compares ChatGPT and Google AI answers with zero SaaS fees.',
  });
  assert.match(
    inserted.patchedContent,
    /A local tool\.\n\nIt compares ChatGPT and Google AI answers with zero SaaS fees\./,
  );

  const diff = computeCompactUnifiedDiff('A local tool.', 'OpenGEO is an open-source tool.', 3);
  assert.match(diff, /@@ -3,1 \+3,1 @@/);
  assert.match(diff, /- A local tool\./);
  assert.match(diff, /\+ OpenGEO is an open-source tool\./);
});

test('AgentHub registers all 4 page-audit strategies and runs Map-Reduce cleanly', async () => {
  const { defaultAgentHub } = await import('../../agent-hub');
  assert.ok(defaultAgentHub.get('answer-signal-mapper'));
  assert.ok(defaultAgentHub.get('answer-signal-reducer'));
  assert.ok(defaultAgentHub.get('page-section-auditor'));
  assert.ok(defaultAgentHub.get('section-surgical-patcher'));

  const transport = createModelTransport({
    provider: 'deepseek',
    baseURL: 'https://api.deepseek.com',
    apiKey: 'synthetic-key',
    models: ['deepseek-chat'],
    fetchImpl: async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const sys = body.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
      if (sys.includes('只负责阅读')) {
        const userPayload = JSON.parse(body.messages.filter((m) => m.role === 'user').at(-1)!.content) as { engine: 'chatgpt' | 'google' };
        return new Response(
          JSON.stringify({
            model: 'deepseek-chat',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    engine: userPayload.engine,
                    categoryLabels: ['open-source AI visibility tracker'],
                    competitorAngles: [{ competitor: 'Elmo', praisedFor: 'self-hosted tracking' }],
                    buyerCriteria: ['local run without subscription'],
                    projectPerception: '未提及目标项目',
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          model: 'deepseek-chat',
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  dominantCategory: '开源本地 AI 搜索可见度工具',
                  platformDifferences: {
                    chatgpt: '偏好开源 GitHub 工具与 Awesome 榜单',
                    google: '偏好 Reddit 讨论帖与工具对比文',
                  },
                  topCompetitorAngles: [
                    { dimension: '本地零月费运行', competitors: ['Elmo'], engines: ['chatgpt', 'google'] },
                  ],
                  mustAnswerCriteria: ['支持哪些 AI 平台', '如何零订阅本地运行'],
                  summary: '两大引擎均未提及本项目，竞品凭开源对比表占据推荐位。',
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    },
  });

  const mr = await defaultAgentHub.mapReduce({
    mapSpec: answerSignalMapperAgent,
    mapInputs: [
      {
        engine: 'chatgpt',
        shardIndex: 1,
        shardTotal: 1,
        uiLanguage: 'zh',
        projectName: 'opengeo',
        items: [
          {
            questionId: 'Q1',
            engine: 'chatgpt',
            query: 'open source GEO tools',
            mention: 'no',
            citation: 'no',
            answerText: 'Elmo is an open-source self-hosted AI visibility tracker.',
            sources: [],
          },
        ],
      },
      {
        engine: 'google',
        shardIndex: 1,
        shardTotal: 1,
        uiLanguage: 'zh',
        projectName: 'opengeo',
        items: [
          {
            questionId: 'Q1',
            engine: 'google',
            query: 'open source GEO tools',
            mention: 'no',
            citation: 'no',
            answerText: 'Developers discuss GEO trackers on Reddit.',
            sources: [],
          },
        ],
      },
    ],
    reduceSpec: answerSignalReducerAgent,
    buildReduceInput: (shards) => ({ projectName: 'opengeo', uiLanguage: 'zh' as const, shards }),
    concurrency: 2,
    projectId: 'sample-project',
    transport,
  });

  assert.equal(mr.mapped.length, 2);
  assert.match(mr.output.platformDifferences.chatgpt, /GitHub/);
  assert.match(mr.output.platformDifferences.google, /Reddit/);
});

test('extractStructuredMarkdownFromHtml turns arbitrary SaaS HTML into clean section-chunkable Markdown', () => {
  const html = `
    <!doctype html>
    <html>
      <head><title>Acme Invoice SaaS</title><style>.x{color:red}</style></head>
      <body>
        <nav><a href="/login">Sign in</a></nav>
        <main>
          <h1>Automated invoicing for small agencies</h1>
          <p>Acme Invoice helps design and engineering studios send recurring bills and reconcile Stripe payouts automatically.</p>
          <h2>How we compare</h2>
          <table>
            <tr><th>Capability</th><th>Manual spreadsheets</th><th>Acme Invoice</th></tr>
            <tr><td>Recurring billing</td><td>Error prone</td><td>Automated Stripe sync</td></tr>
          </table>
          <h2>Pricing</h2>
          <ul>
            <li>Starter plan: Free for up to 5 active clients.</li>
            <li>Studio plan: $29/month flat for unlimited seats.</li>
          </ul>
        </main>
        <footer>Copyright Acme</footer>
      </body>
    </html>
  `;

  const md = extractStructuredMarkdownFromHtml(html, 'https://acme-invoice.example/');
  assert.match(md, /^# Automated invoicing for small agencies/m);
  assert.match(md, /## How we compare/);
  assert.match(md, /\| Capability \| Manual spreadsheets \| Acme Invoice \|/);
  assert.match(md, /## Pricing/);
  assert.equal(md.includes('Sign in'), false);
  assert.equal(md.includes('Copyright Acme'), false);

  const sections = parsePageSections(md);
  assert.equal(sections.length, 3);
  assert.equal(sections[1].heading, 'How we compare');
  assert.equal(sections[2].heading, 'Pricing');
});

test('buildLiveWebChangeBrief exports ready-to-paste CMS Markdown for pure website targets', () => {
  const audit: PageAuditRecord = {
    id: 'pa-saas-1',
    projectId: 'p-saas',
    targetAssetId: '__site_home__',
    targetLabel: 'acme-invoice.example',
    targetUrl: 'https://acme-invoice.example/',
    localFilePath: null,
    targetKind: 'live_web',
    targetLanguage: 'en',
    uiLanguage: 'en',
    shardStats: { totalAnswers: 10, chatgptAnswers: 5, googleAnswers: 5, shardCount: 4 },
    signalSheet: {
      dominantCategory: 'Agency invoicing software',
      platformDifferences: { chatgpt: 'Prefers flat pricing clarity', google: 'Prefers comparison tables' },
      topCompetitorAngles: [],
      mustAnswerCriteria: ['Pricing', 'Stripe sync'],
      summary: 'Summary',
    },
    findings: [
      {
        id: 'f-1',
        category: 'missing_definition',
        impact: 'high',
        sectionId: 'S0',
        sectionHeading: 'Opening / Hero',
        startLine: 1,
        endLine: 5,
        sectionExcerpt: 'Automated invoicing for small agencies',
        anchorQuote: 'Automated invoicing for small agencies',
        title: 'Add clear pricing & audience definition in Hero',
        whyAiMissed: 'AI answers prefer a quotable 2-sentence definition with pricing model.',
        citedEngines: ['chatgpt', 'google'],
        codebaseFact: 'Pricing section lists Free starter + $29/mo flat Studio plan.',
        suggestedDirection: 'Add 2 sentences under H1.',
        status: 'open',
        patchPreview: {
          insertionMode: 'insert_after',
          beforeExcerpt: 'Automated invoicing for small agencies',
          afterExcerpt: 'Acme Invoice starts free for up to 5 clients and costs $29/month flat for studios.',
          plainSummary: 'Clarified flat pricing right under H1.',
          unifiedDiff: '@@ -1 +1 @@',
          generatedAt: new Date().toISOString(),
          model: 'test',
        },
      },
    ],
    progress: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const brief = buildLiveWebChangeBrief(audit, ['f-1']);
  assert.match(brief, /# acme-invoice\.example — Page Update Brief/);
  assert.match(brief, /Insert right after the matched block/);
  assert.match(brief, /\$29\/month flat for studios/);
});

test('isAllowedWorkspaceInspectionPath enforces strict allowlist and blocks secrets under data/', () => {
  // Allowed source & metadata files
  assert.equal(isAllowedWorkspaceInspectionPath('package.json'), true);
  assert.equal(isAllowedWorkspaceInspectionPath('LICENSE'), true);
  assert.equal(isAllowedWorkspaceInspectionPath('README.md'), true);
  assert.equal(isAllowedWorkspaceInspectionPath('README.zh-CN.md'), true);
  assert.equal(isAllowedWorkspaceInspectionPath('docs/quickstart.md'), true);
  assert.equal(isAllowedWorkspaceInspectionPath('src/lib/geo/types.ts'), true);

  // Blocked secrets, config, traversal, and binary files
  assert.equal(isAllowedWorkspaceInspectionPath('data/geo-settings.json'), false);
  assert.equal(isAllowedWorkspaceInspectionPath('data/chatgpt-private/connection.json'), false);
  assert.equal(isAllowedWorkspaceInspectionPath('./data/geo-settings.json'), false);
  assert.equal(isAllowedWorkspaceInspectionPath('.env'), false);
  assert.equal(isAllowedWorkspaceInspectionPath('.env.local'), false);
  assert.equal(isAllowedWorkspaceInspectionPath('../package.json'), false);
  assert.equal(isAllowedWorkspaceInspectionPath('docs/../data/geo-settings.json'), false);
  assert.equal(isAllowedWorkspaceInspectionPath('src/.secret.ts'), false);
  assert.equal(isAllowedWorkspaceInspectionPath('next.config.mjs'), false);
  assert.equal(isAllowedWorkspaceInspectionPath('docs/diagram.png'), false);
});

test('applyPageFindingBatch never overwrites stored snapshots and markPageAuditFindingsLive logs real liveUrl', () => {
  const projectId = 'sample-project';
  const nowIso = new Date().toISOString();
  const auditFile = withGeoProject(projectId, () => path.join(projectDataDirectory(), 'page-audit.json'));
  const snapshotPath = path.join(process.env.GEO_WORKSPACE!, 'fixtures', projectId, 'site-home.md');
  fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
  const originalSnapshot = '# SampleProject\n\nOriginal stored evidence snapshot.\n';
  fs.writeFileSync(snapshotPath, originalSnapshot, 'utf8');

  const storedAudit: PageAuditRecord = {
    id: 'pa-no-local',
    projectId,
    targetAssetId: 'site-home',
    targetLabel: 'SampleProject Home',
    targetUrl: 'https://example.com/sample-project/',
    localFilePath: null,
    targetKind: 'live_web',
    targetLanguage: 'en',
    uiLanguage: 'en',
    shardStats: { totalAnswers: 4, chatgptAnswers: 2, googleAnswers: 2, shardCount: 2 },
    signalSheet: {
      dominantCategory: 'Workflow tool',
      platformDifferences: { chatgpt: 'Direct', google: 'Concise' },
      topCompetitorAngles: [],
      mustAnswerCriteria: ['Clarity'],
      summary: 'Summary',
    },
    findings: [
      {
        id: 'f-no-local-1',
        category: 'missing_definition',
        impact: 'high',
        sectionId: 'S0',
        sectionHeading: 'Opening / Hero',
        startLine: 1,
        endLine: 3,
        sectionExcerpt: originalSnapshot,
        anchorQuote: 'Original stored evidence snapshot.',
        title: 'Clarify hero sentence',
        whyAiMissed: 'Needs direct category statement.',
        citedEngines: ['chatgpt'],
        codebaseFact: 'Verified from page text.',
        suggestedDirection: 'Clarify opening.',
        status: 'open',
        patchPreview: {
          insertionMode: 'replace',
          beforeExcerpt: 'Original stored evidence snapshot.',
          afterExcerpt: 'Updated definition paragraph.',
          plainSummary: 'Updated opening',
          unifiedDiff: '@@ -1 +1 @@',
          generatedAt: nowIso,
        },
      },
    ],
    progress: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  fs.mkdirSync(path.dirname(auditFile), { recursive: true });
  fs.writeFileSync(auditFile, JSON.stringify({ version: 1, latest: storedAudit }, null, 2), 'utf8');

  // Must refuse to overwrite stored evidence snapshots when no writable local repo file exists
  assert.throws(
    () => applyPageFindingBatch(projectId, ['f-no-local-1']),
    /没有可写的本地仓库文件/,
  );
  assert.equal(fs.readFileSync(snapshotPath, 'utf8'), originalSnapshot);

  // markPageAuditFindingsLive requires a real http(s) URL
  assert.throws(
    () => markPageAuditFindingsLive(projectId, ['f-no-local-1'], { liveUrl: '' }),
    /有效的线上公开链接/,
  );
  assert.throws(
    () => markPageAuditFindingsLive(projectId, ['f-no-local-1'], { liveUrl: 'javascript:alert(1)' }),
    /http:\/\/ 或 https:\/\//,
  );

  // With a valid live URL, records shippedRecord & closes loop without touching snapshot
  const marked = markPageAuditFindingsLive(projectId, ['f-no-local-1'], {
    liveUrl: 'https://example.com/sample-project/',
  });
  assert.equal(marked.shippedRecord.liveUrl, 'https://example.com/sample-project/');
  assert.deepEqual(marked.shippedRecord.findingIds, ['f-no-local-1']);
  assert.equal(marked.audit.findings[0].status, 'applied');
  assert.equal(marked.audit.shippedRecords?.length, 1);
  assert.equal(fs.readFileSync(snapshotPath, 'utf8'), originalSnapshot);
  assert.equal(readLatestPageAudit(projectId)?.shippedRecords?.[0]?.liveUrl, 'https://example.com/sample-project/');
});

test('rows inserted after a table row or list item stay in the same table or list', () => {
  const table = '| A | B |\n| --- | --- |\n| one | two |\n\nNext paragraph.';
  const rows = applySurgicalPatchToContent(table, { insertionMode: 'insert_after', beforeExcerpt: '| one | two |', afterExcerpt: '| three | four |' });
  assert.equal(rows.patchedContent, '| A | B |\n| --- | --- |\n| one | two |\n| three | four |\n\nNext paragraph.');
  const list = applySurgicalPatchToContent('- first\n- second\n\nAfter.', { insertionMode: 'insert_after', beforeExcerpt: '- second', afterExcerpt: '- third' });
  assert.equal(list.patchedContent, '- first\n- second\n- third\n\nAfter.');
  const paragraph = applySurgicalPatchToContent('| one | two |\n\nEnd.', { insertionMode: 'insert_after', beforeExcerpt: '| one | two |', afterExcerpt: 'A new paragraph.' });
  assert.equal(paragraph.patchedContent, '| one | two |\n\nA new paragraph.\n\nEnd.');
});

test('publishing a GitHub README pushes the chosen edits onto the remote file and logs them live once', () => {
  const projectId = 'sample-project';
  const gitRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-page-publish-'));
  const git = (args: string[], cwd?: string) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    const bareDir = path.join(gitRoot, 'remote.git');
    const seedDir = path.join(gitRoot, 'seed');
    git(['init', '--bare', bareDir]);
    git(['clone', bareDir, seedDir]);
    git(['config', 'user.name', 'Tester'], seedDir);
    git(['config', 'user.email', 'tester@example.com'], seedDir);
    git(['checkout', '-b', 'main'], seedDir);
    // The remote has a newer line the local audit never saw; it must survive the publish.
    fs.writeFileSync(path.join(seedDir, 'README.md'), '# SampleProject\n\nOld intro.\n\n| Tool | Note |\n| --- | --- |\n| A | first |\n\nAdded on GitHub later.\n');
    git(['add', 'README.md'], seedDir);
    git(['commit', '-m', 'init'], seedDir);
    git(['push', '-u', 'origin', 'main'], seedDir);

    const nowIso = new Date().toISOString();
    const finding = (id: string, patch: { insertionMode: 'replace' | 'insert_after'; beforeExcerpt: string; afterExcerpt: string }) => ({
      id, category: 'missing_definition', impact: 'high', sectionId: 'S0', sectionHeading: 'Opening', startLine: 1, endLine: 3,
      sectionExcerpt: '', anchorQuote: patch.beforeExcerpt, title: id, whyAiMissed: '', citedEngines: ['chatgpt'],
      codebaseFact: '', suggestedDirection: '', status: 'applied',
      patchPreview: { ...patch, plainSummary: id, unifiedDiff: '', generatedAt: nowIso },
    });
    const audit = {
      id: 'pa-github', projectId, targetAssetId: 'readme', targetLabel: 'README.md',
      targetUrl: 'https://github.com/example/sample-project/blob/main/README.md', localFilePath: null,
      targetKind: 'repo_doc', targetLanguage: 'en', uiLanguage: 'en',
      shardStats: { totalAnswers: 2, chatgptAnswers: 1, googleAnswers: 1, shardCount: 1 },
      signalSheet: { dominantCategory: '', platformDifferences: { chatgpt: '', google: '' }, topCompetitorAngles: [], mustAnswerCriteria: [], summary: '' },
      findings: [
        finding('intro', { insertionMode: 'replace', beforeExcerpt: 'Old intro.', afterExcerpt: 'SampleProject checks AI answers locally.' }),
        finding('row', { insertionMode: 'insert_after', beforeExcerpt: '| A | first |', afterExcerpt: '| B | second |' }),
      ],
      progress: [], createdAt: nowIso, updatedAt: nowIso,
    } as unknown as PageAuditRecord;
    const auditFile = withGeoProject(projectId, () => path.join(projectDataDirectory(), 'page-audit.json'));
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    fs.writeFileSync(auditFile, JSON.stringify({ version: 1, latest: audit }), 'utf8');

    const options = { remoteUrlOverride: bareDir, branchOverride: 'main' };
    const first = withGeoProject(projectId, () => publishPageFindingsToGitHub(projectId, ['intro', 'row'], options));
    assert.equal(first.changed, true);
    assert.equal(first.shippedRecord.liveUrl, 'https://github.com/example/sample-project/blob/main/README.md');
    assert.deepEqual(first.shippedRecord.findingIds, ['intro', 'row']);
    const remoteReadme = () => git(['show', 'main:README.md'], bareDir);
    assert.equal(remoteReadme(), '# SampleProject\n\nSampleProject checks AI answers locally.\n\n| Tool | Note |\n| --- | --- |\n| A | first |\n| B | second |\n\nAdded on GitHub later.');

    // Publishing again adds nothing twice and makes no new commit.
    const commits = git(['rev-list', '--count', 'main'], bareDir);
    const second = withGeoProject(projectId, () => publishPageFindingsToGitHub(projectId, ['intro', 'row'], options));
    assert.equal(second.changed, false);
    assert.equal(git(['rev-list', '--count', 'main'], bareDir), commits);

    // If the anchor text is gone on GitHub, nothing is pushed and the user is told to re-run the audit.
    git(['pull', '--ff-only'], seedDir);
    fs.writeFileSync(path.join(seedDir, 'README.md'), '# SampleProject\n\nRewritten elsewhere.\n');
    git(['commit', '-am', 'rewrite'], seedDir);
    git(['push'], seedDir);
    const rewritten = remoteReadme();
    assert.throws(
      () => withGeoProject(projectId, () => publishPageFindingsToGitHub(projectId, ['row'], options)),
      (error: unknown) => (error as { code?: string }).code === 'github_publish_remote_changed',
    );
    assert.equal(remoteReadme(), rewritten);
  } finally {
    fs.rmSync(gitRoot, { recursive: true, force: true });
  }
});

test('extractStructuredMarkdownFromHtml preserves inline pricing cards and h4 tier headings while dropping chrome', () => {
  const html = `
    <!doctype html>
    <html>
      <body>
        <nav><a href="/login">Login</a></nav>
        <main>
          <h1>Cloud Database Platform</h1>
          <h2>Pricing Tiers</h2>
          <section>
            <h4>Team Plan</h4>
            <div><span>$19</span><span>/mo</span></div>
            <div><strong>20% off</strong><span>annual billing</span></div>
            <div>+2</div>
          </section>
          <h2>Integrations</h2>
          <p>Connect directly with GitHub Actions, Vercel, and Terraform in minutes.</p>
        </main>
        <footer>All rights reserved</footer>
      </body>
    </html>
  `;
  const md = extractStructuredMarkdownFromHtml(html, 'https://acme-db.example/');
  assert.match(md, /#### Team Plan/);
  assert.match(md, /\$19\/mo/);
  assert.match(md, /20% off annual billing/);
  assert.match(md, /\+2/);
  assert.equal(md.includes('Login'), false);
  assert.equal(md.includes('All rights reserved'), false);
});

test('chooseAuditContent prefers structured live markdown and falls back to stored copy when live page is thin', () => {
  const structured = [
    '# Acme',
    '## Features',
    'Acme automates billing, invoice reconciliation, and multi-currency payouts for modern finance teams across dozens of countries.',
    '## Pricing',
    'Starter is free up to 5 users; Growth is $49/month with unlimited seats, priority support, SSO, and full Stripe integration.',
    '## Security',
    'SOC 2 Type II certified with audit logging, SAML SSO, role-based access control, and regional data residency options.',
  ].join('\n\n');
  const pickedLive = chooseAuditContent(structured, 'Old flat snapshot text.');
  assert.equal(pickedLive.source, 'live');
  assert.match(pickedLive.markdown, /## Pricing/);

  const pickedStored = chooseAuditContent('Loading app...', 'Stored onboarding snapshot text.');
  assert.equal(pickedStored.source, 'snapshot');
  assert.equal(pickedStored.markdown, 'Stored onboarding snapshot text.');
});

test('buildEngineAnswerShards passes full answers over 3200 chars and enforces maxPerShard under skewed lengths', () => {
  const mk = (idx: number, len: number): AnswerShardItem => ({
    questionId: `Q${idx}`,
    engine: 'chatgpt',
    query: `query ${idx}`,
    mention: 'no',
    citation: 'no',
    answerText: `Answer #${idx} ` + 'x'.repeat(len),
    sources: Array.from({ length: 15 }, (_, s) => ({ title: `S${s}`, url: `https://example.com/${s}` })),
  });
  const skewed = [mk(1, 100), mk(2, 100), mk(3, 100), mk(4, 100), mk(5, 100), mk(6, 10_000)];
  const shards = buildEngineAnswerShards(skewed, {
    maxPerShard: 4,
    charBudget: 6_000,
    uiLanguage: 'en',
    projectName: 'Acme',
  });
  assert.ok(shards.every((s) => s.items.length <= 4));
  const longItem = shards.flatMap((s) => s.items).find((i) => i.questionId === 'Q6');
  assert.ok(longItem && longItem.answerText.length > 9_000);
  assert.equal(longItem?.sources.length, 12);
});

test('verifyCompetitorQuotes keeps verbatim quotes with code-computed positions and drops fabricated quotes', () => {
  const answer =
    'For knowledge bases, Confluence leads on enterprise permissions while Coda excels at programmable docs and Linear stays fast for issue tracking.';
  const shard = {
    engine: 'chatgpt' as const,
    shardIndex: 1,
    shardTotal: 1,
    uiLanguage: 'en' as const,
    projectName: 'Notion',
    items: [
      {
        questionId: 'Q1',
        engine: 'chatgpt' as const,
        query: 'best team wiki',
        mention: 'no' as const,
        citation: 'no' as const,
        answerText: answer,
        sources: [],
      },
    ],
  };
  const verified = verifyCompetitorQuotes([
    {
      shard,
      output: {
        engine: 'chatgpt',
        categoryLabels: ['team wiki'],
        competitorAngles: [
          {
            competitor: 'Coda',
            praisedFor: 'programmable docs',
            quote: 'Coda excels at programmable docs',
            questionId: 'Q1',
          },
          {
            competitor: 'Confluence',
            praisedFor: 'enterprise permissions',
            quote: 'Confluence is the cheapest free tool ever',
            questionId: 'Q1',
          },
          {
            competitor: 'GhostTool',
            praisedFor: 'invented',
            quote: 'Coda excels at programmable docs',
            questionId: 'Q1',
          },
        ],
        buyerCriteria: ['permissions'],
        projectPerception: 'not mentioned',
      },
    },
  ]);

  assert.equal(verified.length, 1);
  assert.equal(verified[0].competitor, 'Coda');
  assert.equal(verified[0].quote, 'Coda excels at programmable docs');
  assert.equal(verified[0].position, 2);
  assert.equal(computeCompetitorPosition(answer, 'UnknownBrand', ['Confluence', 'Coda']), null);
});

test('checkAuditFindings rejects unanchored quotes and salvageAuditFindings keeps valid anchored findings', () => {
  const sections = [
    { id: 'S0', content: '# Acme\n\nAutomate recurring agency billing with Stripe sync.' },
    { id: 'S1', content: '## Pricing\n\nStarter is free and Studio is $29/mo flat.' },
  ];
  const validFinding = {
    category: 'missing_definition' as const,
    impact: 'high' as const,
    sectionId: 'S0',
    anchorQuote: 'Automate recurring agency billing with Stripe sync.',
    title: 'Clarify opening',
    whyAiMissed: 'Needs pricing signal',
    citedEngines: ['chatgpt' as const],
    codebaseFact: 'Found on pricing section',
    suggestedDirection: 'Mention pricing in hero',
  };
  const badQuoteFinding = {
    ...validFinding,
    sectionId: 'S1',
    anchorQuote: 'This exact sentence does not exist anywhere on the page.',
    title: 'Fabricated quote finding',
  };

  assert.equal(checkAuditFindings([validFinding], sections), null);
  assert.match(checkAuditFindings([validFinding, badQuoteFinding], sections) ?? '', /anchorQuote/);
  const salvaged = salvageAuditFindings({ findings: [validFinding, badQuoteFinding] }, sections);
  assert.equal(salvaged?.findings.length, 1);
  assert.equal(salvaged?.findings[0].sectionId, 'S0');
});

test('extractKeySiteLinks and buildSiteFacts read same-origin saved assets regardless of ownership and skip blog posts', async () => {
  const html = `
    <html><body>
      <nav>
        <a href="/blog/pricing-announcement">Pricing Update</a>
        <a href="/pricing">Pricing</a>
        <a href="/integrations">Integrations</a>
        <a href="https://other-domain.example/pricing">Other</a>
      </nav>
    </body></html>
  `;
  const links = extractKeySiteLinks(html, 'https://www.acme.example/product/ai', 3);
  assert.deepEqual(links, ['https://www.acme.example/pricing', 'https://www.acme.example/integrations']);

  const facts = await buildSiteFacts('sample-project', {
    targetUrl: 'https://www.acme.example/product/ai',
    assets: [
      {
        id: 'sub-1',
        ownership: 'external',
        type: 'landing_page',
        language: 'en',
        status: 'published',
        title: 'Acme Enterprise Search',
        summary: 'Enterprise search across workplace apps',
        publishedAt: '2026-12-01',
        evidencePaths: [],
        publicUrl: 'https://www.acme.example/product/enterprise-search',
        sourcePath: '',
        markdown: '## Enterprise Search\n- Connects Slack, Jira, and Google Drive with role-based permissions.\n- Included in Business plans starting at $20/user/mo.',
      },
    ],
    reader: async (url) => {
      if (url.endsWith('/product/ai')) {
        return { url, text: html };
      }
      if (url.endsWith('/pricing')) {
        return {
          url,
          text: '<main><h1>Pricing</h1><h2>Plans</h2><p>Free plan available. Plus plan costs $10/member/mo.</p></main>',
        };
      }
      return {
        url,
        text: '<main><h1>Integrations</h1><p>Native connectors for Slack, GitHub, Jira, and Salesforce.</p></main>',
      };
    },
  });

  assert.equal(facts.length, 3);
  assert.ok(facts.some((p) => p.url.endsWith('/product/enterprise-search')));
  assert.ok(facts.some((p) => p.url.endsWith('/pricing') && p.facts.some((f) => f.includes('$10/member/mo'))));
  assert.ok(facts.some((p) => p.url.endsWith('/integrations')));
  assert.equal(summarizePageFacts('## H\n- $19/mo\n').facts[0], '$19/mo');
});

test('resolveFindingSection never silently falls back to S0 and readAuditContentSnapshot blocks path traversal', () => {
  const sections = parsePageSections('# Acme\n\nIntro line.\n\n## Pricing\n\nStarter is $19/mo.\n');
  assert.equal(
    resolveFindingSection(sections, {
      sectionId: 'S9',
      sectionHeading: 'Pricing',
      anchorQuote: 'Starter is $19/mo.',
    })?.id,
    'S1',
  );
  assert.equal(
    resolveFindingSection(sections, {
      sectionId: 'S1',
      sectionHeading: 'Deleted Heading',
      anchorQuote: 'Completely removed text that no longer exists.',
    }),
    null,
  );
  assert.equal(readAuditContentSnapshot('sample-project', '../page-audit.json'), null);
});

test('screenshot pure helpers fold typographic punctuation and build ordered quote-then-heading needles', () => {
  assert.equal(normalizeScreenshotText('“AI\u00A0agents”\u200B — built\u2019s fast'), '"ai agents" - built\'s fast');
  assert.equal(cleanScreenshotQuote('- **[Notion AI](https://notion.com/ai)** works with `Slack`'), 'Notion AI works with Slack');
  const needles = buildScreenshotNeedles(
    'Automate every recurring invoice and reconcile Stripe payouts automatically across global teams.',
    'Opening / Hero',
  );
  assert.equal(needles[0].kind, 'quote');
  assert.equal(needles[0].text.length, 40);
  assert.equal(needles[1].kind, 'quote');
  assert.equal(needles[1].text.length, 24);
  assert.equal(needles[2].kind, 'quote');
  assert.equal(needles[3].kind, 'heading');
  assert.equal(needles[3].text, 'hero');
});

test('applySurgicalPatchToContent enforces section scope and unique matches while preserving CRLF, indentation, and insert_after deduplication', () => {
  const repeatedDoc = [
    '# Product',
    '',
    'Get started free',
    '',
    '## Pricing',
    '  - Starter plan: $10/mo',
    '  - Get started free',
    '',
    '## Footer',
    'Get started free',
  ].join('\r\n');

  // Unscoped patch with repeated anchor must throw ambiguity error instead of patching hero blindly
  assert.throws(
    () =>
      applySurgicalPatchToContent(repeatedDoc, {
        insertionMode: 'replace',
        beforeExcerpt: 'Get started free',
        afterExcerpt: 'Start 14-day trial',
      }),
    /出现多次/,
  );

  // Scoped to Footer section (lines 9-10) patches ONLY Footer and preserves CRLF
  const footerPatched = applySurgicalPatchToContent(
    repeatedDoc,
    {
      insertionMode: 'replace',
      beforeExcerpt: 'Get started free',
      afterExcerpt: 'Start 14-day trial',
    },
    { sectionRange: { startLine: 9, endLine: 10 } },
  );
  assert.ok(footerPatched.patchedContent.includes('\r\n'));
  assert.ok(footerPatched.patchedContent.startsWith('# Product\r\n\r\nGet started free\r\n'));
  assert.ok(footerPatched.patchedContent.endsWith('## Footer\r\nStart 14-day trial'));

  // Leading indentation is preserved when inserting after an indented bullet, and accidental repeated anchor in insert_after is stripped
  const indented = applySurgicalPatchToContent(
    repeatedDoc,
    {
      insertionMode: 'insert_after',
      beforeExcerpt: '  - Starter plan: $10/mo',
      afterExcerpt: '  - Starter plan: $10/mo\n  - Team plan: $25/mo',
    },
    { sectionRange: { startLine: 5, endLine: 8 } },
  );
  assert.ok(indented.patchedContent.includes('  - Starter plan: $10/mo\r\n  - Team plan: $25/mo\r\n  - Get started free'));

  // sectionSurgicalPatcherAgent.validate rejects ambiguous anchors and duplicated insert_after prefixes
  const dupSection = { id: 'S1', heading: 'Pricing', startLine: 1, endLine: 4, content: '## Pricing\nTry free\nCompare plans\nTry free' };
  const fakeCtx = { projectId: 'sample-project', allowWriteTools: false };
  const fakeInput = { targetLabel: 'README.md', targetLanguage: 'en' as const, uiLanguage: 'en' as const, finding: {} as never, section: dupSection };
  assert.match(
    sectionSurgicalPatcherAgent.validate!(
      { insertionMode: 'replace', beforeExcerpt: 'Try free', afterExcerpt: 'Start free', plainSummary: 'Update CTA.' },
      fakeInput,
      fakeCtx,
    ) ?? '',
    /出现多次/,
  );
  assert.match(
    sectionSurgicalPatcherAgent.validate!(
      { insertionMode: 'insert_after', beforeExcerpt: 'Compare plans', afterExcerpt: 'Compare plans\nNew tier details.', plainSummary: 'Add tier.' },
      fakeInput,
      fakeCtx,
    ) ?? '',
    /不要重复抄写/,
  );

  // detectOverlappingPatchPreviews catches containment + partial span overlap within the same section only
  const sectionText = 'Alpha beta gamma delta epsilon.';
  const overlaps = detectOverlappingPatchPreviews([
    { findingId: 'f1', sectionId: 'S0', beforeExcerpt: 'Alpha beta gamma', sectionContent: sectionText },
    { findingId: 'f2', sectionId: 'S0', beforeExcerpt: 'gamma delta', sectionContent: sectionText },
    { findingId: 'f3', sectionId: 'S1', beforeExcerpt: 'Alpha beta gamma', sectionContent: sectionText },
  ]);
  assert.deepEqual(overlaps, [['f1', 'f2']]);
});

test('previewPageFindingBatch preserves surviving previews when one finding fails and annotates overlapping edits', async () => {
  const projectId = 'sample-project';
  const snapshotDir = withGeoProject(projectId, () => path.join(projectDataDirectory(), 'live-page-snapshots'));
  fs.mkdirSync(snapshotDir, { recursive: true });
  const snapFile = 'live-page-snapshots/audit-batch3-partial.md';
  const snapContent = '# Acme\n\nAcme builds fast team wikis with Slack sync.\n\n## Pricing\n\nStarter is $10/mo.\n';
  fs.writeFileSync(withGeoProject(projectId, () => path.join(projectDataDirectory(), snapFile)), snapContent, 'utf8');

  const nowIso = new Date().toISOString();
  const audit: PageAuditRecord = {
    id: 'pa-partial-test',
    projectId,
    targetAssetId: '__live_site_home__',
    targetLabel: 'acme.com',
    targetUrl: 'https://acme.com',
    targetKind: 'live_web',
    targetLanguage: 'en',
    uiLanguage: 'en',
    contentSource: 'live',
    contentSnapshotFile: snapFile,
    shardStats: { totalAnswers: 2, chatgptAnswers: 1, googleAnswers: 1, shardCount: 1 },
    signalSheet: {
      dominantCategory: 'Team Wiki',
      platformDifferences: { chatgpt: 'c', google: 'g' },
      topCompetitorAngles: [],
      mustAnswerCriteria: [],
      summary: 'Summary',
    },
    findings: [
      {
        id: 'f-ok-1',
        category: 'missing_definition',
        impact: 'high',
        sectionId: 'S0',
        sectionHeading: 'Acme',
        startLine: 1,
        endLine: 4,
        sectionExcerpt: 'Acme builds fast team wikis with Slack sync.',
        anchorQuote: 'Acme builds fast team wikis',
        title: 'Clarify category',
        whyAiMissed: 'No category',
        citedEngines: ['chatgpt'],
        codebaseFact: 'Team wiki',
        suggestedDirection: 'Clarify',
        status: 'open',
      },
      {
        id: 'f-ok-2',
        category: 'competitor_angle_gap',
        impact: 'medium',
        sectionId: 'S0',
        sectionHeading: 'Acme',
        startLine: 1,
        endLine: 4,
        sectionExcerpt: 'Acme builds fast team wikis with Slack sync.',
        anchorQuote: 'team wikis with Slack sync.',
        title: 'Clarify integrations',
        whyAiMissed: 'No integrations',
        citedEngines: ['google'],
        codebaseFact: 'Slack sync',
        suggestedDirection: 'Clarify integrations',
        status: 'open',
      },
      {
        id: 'f-fail-3',
        category: 'answer_coverage_gap',
        impact: 'medium',
        sectionId: 'S1',
        sectionHeading: 'Pricing',
        startLine: 5,
        endLine: 7,
        sectionExcerpt: 'Starter is $10/mo.',
        anchorQuote: 'Starter is $10/mo.',
        title: 'Expand pricing',
        whyAiMissed: 'Thin pricing',
        citedEngines: ['chatgpt'],
        codebaseFact: '$10/mo',
        suggestedDirection: 'Add team tier',
        status: 'open',
      },
    ],
    progress: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const auditFile = withGeoProject(projectId, () => path.join(projectDataDirectory(), 'page-audit.json'));
  fs.writeFileSync(auditFile, JSON.stringify({ version: 1, latest: audit }), 'utf8');

  const transport = {
    provider: 'test',
    async complete(req: { messages: Array<{ role: string; content: string | null }> }) {
      const userMsg = req.messages.find((m) => m.role === 'user')?.content ?? '';
      if (userMsg.includes('Expand pricing')) {
        throw new Error('simulated single-finding timeout');
      }
      if (userMsg.includes('Clarify integrations')) {
        return {
          model: 'test-model',
          latencyMs: 1,
          message: {
            role: 'assistant' as const,
            content: JSON.stringify({
              insertionMode: 'replace',
              beforeExcerpt: 'team wikis with Slack sync.',
              afterExcerpt: 'team wikis with native Slack and Jira sync.',
              plainSummary: 'Names Slack and Jira sync.',
            }),
          },
        };
      }
      return {
        model: 'test-model',
        latencyMs: 1,
        message: {
          role: 'assistant' as const,
          content: JSON.stringify({
            insertionMode: 'replace',
            beforeExcerpt: 'Acme builds fast team wikis',
            afterExcerpt: 'Acme is an AI knowledge base and team wiki',
            plainSummary: 'Clarifies positioning.',
          }),
        },
      };
    },
  };

  const updated = await previewPageFindingBatch(projectId, ['f-ok-1', 'f-ok-2', 'f-fail-3'], {
    transport,
    concurrency: 2,
  });
  const f1 = updated.findings.find((f) => f.id === 'f-ok-1');
  const f2 = updated.findings.find((f) => f.id === 'f-ok-2');
  const f3 = updated.findings.find((f) => f.id === 'f-fail-3');
  assert.ok(f1?.patchPreview);
  assert.ok(f2?.patchPreview);
  assert.equal(f3?.patchPreview, undefined);
  assert.match(f1.patchPreview.plainSummary, /overlaps another edit/i);
  assert.match(f2.patchPreview.plainSummary, /overlaps another edit/i);
});

test('computeCompetitorPosition and verifyCompetitorQuotes work on Chinese prose without ASCII spaces', () => {
  const zhAnswer = '国内团队推荐使用飞书和Peec AI，其次也可以看看Profoundly不同但Profound支持企业监控。';
  assert.equal(computeCompetitorPosition(zhAnswer, '飞书', ['飞书', 'Peec AI', 'Profound']), 1);
  assert.equal(computeCompetitorPosition(zhAnswer, 'Peec AI', ['飞书', 'Peec AI', 'Profound']), 2);
  assert.equal(computeCompetitorPosition(zhAnswer, 'Profound', ['飞书', 'Peec AI', 'Profound']), 3);
  // ASCII word boundary still prevents partial English word match inside "Profoundly"
  assert.equal(computeCompetitorPosition('It is profoundly different.', 'Profound', ['Profound']), null);

  const verified = verifyCompetitorQuotes([
    {
      shard: {
        engine: 'chatgpt',
        shardIndex: 1,
        shardTotal: 1,
        uiLanguage: 'zh',
        projectName: 'Acme',
        items: [{ questionId: 'Q1', engine: 'chatgpt', query: '推荐工具', mention: 'no', citation: 'no', answerText: zhAnswer, sources: [] }],
      },
      output: {
        engine: 'chatgpt',
        categoryLabels: ['协同工具'],
        competitorAngles: [
          { competitor: '飞书', praisedFor: '团队协作', quote: '国内团队推荐使用飞书和Peec AI', questionId: 'Q1' },
          { competitor: 'Peec AI', praisedFor: 'AI 监控', quote: '推荐使用飞书和Peec AI', questionId: 'Q1' },
        ],
        buyerCriteria: [],
        projectPerception: '未提及',
      },
    },
  ]);
  assert.equal(verified.length, 2);
  assert.equal(verified[0].position, 1);
  assert.equal(verified[1].position, 2);
});

test('isPublicRenderableUrl blocks private hosts, extractStructuredMarkdownFromHtml keeps repeated tier features, and buildSiteFacts prefers live pricing over stale saved assets', async () => {
  const { isPublicRenderableUrl } = await import('./page-audit-web');
  assert.equal(isPublicRenderableUrl('http://127.0.0.1:3000/secret'), false);
  assert.equal(isPublicRenderableUrl('http://localhost:8080/admin'), false);
  assert.equal(isPublicRenderableUrl('https://www.acme.example/pricing'), true);

  const pricingHtml = `
    <main>
      <h1>Pricing</h1>
      <h2>Starter</h2>
      <ul><li>Priority email support</li><li>$10/mo</li></ul>
      <h2>Business</h2>
      <ul><li>Priority email support</li><li>$25/mo</li></ul>
    </main>
  `;
  const md = extractStructuredMarkdownFromHtml(pricingHtml, 'https://www.acme.example/pricing');
  const supportMatches = md.match(/Priority email support/g) ?? [];
  assert.equal(supportMatches.length, 2, 'repeated features across pricing tiers must not be dropped');

  const facts = await buildSiteFacts('sample-project', {
    targetUrl: 'https://www.acme.example/',
    assets: [
      {
        id: 'stale-pricing',
        ownership: 'owned',
        type: 'landing_page',
        language: 'en',
        status: 'published',
        title: 'Pricing',
        summary: 'Old pricing',
        publishedAt: '2025-01-01',
        evidencePaths: [],
        publicUrl: 'https://www.acme.example/pricing',
        sourcePath: '',
        markdown: '## Pricing\n- Old legacy price $5/mo.',
      },
    ],
    reader: async (url) => {
      if (url === 'https://www.acme.example/') {
        return { url, text: '<html><body><nav><a href="/pricing">Pricing</a></nav></body></html>' };
      }
      return { url, text: '<main><h1>Pricing</h1><p>Current Pro plan costs $19/mo.</p></main>' };
    },
  });
  const pricingPage = facts.find((p) => p.url.endsWith('/pricing'));
  assert.ok(pricingPage);
  assert.ok(pricingPage.facts.some((f) => f.includes('$19/mo')));
  assert.equal(pricingPage.facts.some((f) => f.includes('$5/mo')), false);
});

test('mixed-EOL preservation, trimmed-match indentation, line offsets, and section-scoped idempotency hold', () => {
  // Mixed EOLs: untouched CRLF lines remain CRLF while LF section stays LF
  const mixed = '# Title\n\n## Intro\n  - Old item\n  - Second item\n\n## Footer\r\nKeep CRLF here\r\n';
  const res = applySurgicalPatchToContent(
    mixed,
    {
      insertionMode: 'replace',
      beforeExcerpt: '- Old item\n- Second item',
      afterExcerpt: '- Updated item\n- Kept nested',
    },
    { sectionRange: { startLine: 3, endLine: 6 }, uiLanguage: 'en' },
  );
  assert.ok(res.patchedContent.includes('  - Updated item\n  - Kept nested\n'), 'preserves 2-space indent on tolerant match');
  assert.ok(res.patchedContent.includes('## Footer\r\nKeep CRLF here\r\n'), 'untouched CRLF lines stay CRLF');
  assert.equal(res.patchedContent.startsWith('# Title\n\n## Intro\n'), true, 'untouched LF lines stay LF');

  // Exact excerpt line offset inside section + resolved insert_after diff block
  const secText = '## Pricing\nLine two\nLine three\nStart free trial today\nLine five';
  assert.equal(findExcerptLineOffset(secText, 'Start free trial today'), 3);
  const resolvedAfter = buildResolvedAfterBlock({
    insertionMode: 'insert_after',
    beforeExcerpt: 'Start free trial today',
    afterExcerpt: 'No credit card required.',
  });
  const diff = computeCompactUnifiedDiff('Start free trial today', resolvedAfter, 10 + 3);
  assert.match(diff, /^@@ -13,/);
  assert.ok(diff.includes('  Start free trial today'));
  assert.ok(diff.includes('+ No credit card required.'));

  // Substring-tightening replace must NOT be treated as already applied while beforeExcerpt still exists
  const tightening = {
    insertionMode: 'replace' as const,
    beforeExcerpt: 'Start free trial today',
    afterExcerpt: 'Start free trial',
  };
  assert.equal(isPatchAlreadyAppliedInSection(secText, tightening), false);
  assert.equal(
    isPatchAlreadyAppliedInSection('## Pricing\nStart free trial\nLine five', tightening),
    true,
  );

  // Substring-expanding replace MUST be detected as already applied on re-push/re-apply (never duplicates prose)
  const expanding = {
    insertionMode: 'replace' as const,
    beforeExcerpt: 'Starts at $19/mo',
    afterExcerpt: 'Starts at $19/mo for teams with SSO and SOC2.',
  };
  assert.equal(isPatchAlreadyAppliedInSection('## Pricing\nStarts at $19/mo\n', expanding), false);
  assert.equal(
    isPatchAlreadyAppliedInSection('## Pricing\nStarts at $19/mo for teams with SSO and SOC2.\n', expanding),
    true,
  );

  // Repeated occurrence of beforeExcerpt inside afterExcerpt MUST also be recognized as already applied
  const multiExpand = {
    insertionMode: 'replace' as const,
    beforeExcerpt: '$19/mo',
    afterExcerpt: 'Starter is $19/mo; Pro is $19/mo per seat.',
  };
  assert.equal(
    isPatchAlreadyAppliedInSection('## Pricing\nStarter is $19/mo; Pro is $19/mo per seat.\n', multiExpand),
    true,
  );

  // Straddling occurrences of beforeExcerpt across afterExcerpt's boundary MUST return false (not yet applied)
  assert.equal(
    isPatchAlreadyAppliedInSection('## Pricing\nStart free trial today\n', {
      insertionMode: 'replace',
      beforeExcerpt: 'free trial today',
      afterExcerpt: 'Start free trial',
    }),
    false,
  );
  assert.equal(
    isPatchAlreadyAppliedInSection('ab_ab', {
      insertionMode: 'replace',
      beforeExcerpt: 'ab',
      afterExcerpt: 'ab_a',
    }),
    false,
  );
});

test('handleGuardedPlaywrightRoute blocks SSRF redirects and non-standard ports even after host caching while allowing public redirects', async () => {
  const { handleGuardedPlaywrightRoute } = await import('./page-audit-egress');
  const hostCache = new Map<string, boolean>();
  const lookup = async (hostname: string) => {
    if (hostname === 'public.example' || hostname === 'cdn.public.example') {
      return [{ address: '93.184.216.34', family: 4 }];
    }
    return [{ address: '127.0.0.1', family: 4 }];
  };

  // 1. Public URL redirecting to loopback 127.0.0.1:4327 -> MUST abort without fetching loopback
  const fetchedUrls1: string[] = [];
  let aborted1 = '';
  let fulfilled1 = false;
  await handleGuardedPlaywrightRoute(
    {
      request: () => ({ url: () => 'https://public.example/start', method: () => 'GET' }),
      continue: async () => { throw new Error('must not call route.continue on HTTP egress'); },
      abort: async (code) => { aborted1 = code ?? 'aborted'; },
      fetch: async (opts) => {
        fetchedUrls1.push(opts?.url ?? '');
        assert.equal(opts?.maxRedirects, 0);
        return { status: () => 302, headers: () => ({ location: 'http://127.0.0.1:4327/api/geo/settings' }) };
      },
      fulfill: async () => { fulfilled1 = true; },
    },
    hostCache,
    { lookup },
  );
  assert.equal(aborted1, 'blockedbyclient');
  assert.equal(fulfilled1, false);
  assert.deepEqual(fetchedUrls1, ['https://public.example/start']);

  // 2. Cached public host requested on non-standard port :8080 -> MUST abort BEFORE using hostCache
  let aborted2 = '';
  let fetched2 = false;
  await handleGuardedPlaywrightRoute(
    {
      request: () => ({ url: () => 'https://public.example:8080/internal', method: () => 'GET' }),
      continue: async () => { throw new Error('must not continue'); },
      abort: async (code) => { aborted2 = code ?? 'aborted'; },
      fetch: async () => { fetched2 = true; return { status: () => 200, headers: () => ({}) }; },
      fulfill: async () => {},
    },
    hostCache,
    { lookup },
  );
  assert.equal(aborted2, 'blockedbyclient');
  assert.equal(fetched2, false);

  // 3. Public URL redirecting to cloud metadata 169.254.169.254 -> MUST abort
  let aborted3 = '';
  await handleGuardedPlaywrightRoute(
    {
      request: () => ({ url: () => 'https://public.example/meta', method: () => 'GET' }),
      continue: async () => { throw new Error('must not continue'); },
      abort: async (code) => { aborted3 = code ?? 'aborted'; },
      fetch: async () => ({ status: () => 307, headers: () => ({ location: 'http://169.254.169.254/latest/meta-data/' }) }),
      fulfill: async () => { throw new Error('must not fulfill'); },
    },
    hostCache,
    { lookup },
  );
  assert.equal(aborted3, 'blockedbyclient');

  // 4. Legitimate public redirect (public.example -> cdn.public.example) -> MUST follow and fulfill
  const fetchedUrls4: string[] = [];
  let fulfilled4 = false;
  await handleGuardedPlaywrightRoute(
    {
      request: () => ({ url: () => 'https://public.example/go', method: () => 'GET' }),
      continue: async () => { throw new Error('must not continue'); },
      abort: async (code) => { throw new Error(`unexpected abort: ${code}`); },
      fetch: async (opts) => {
        const u = opts?.url ?? '';
        fetchedUrls4.push(u);
        if (u === 'https://public.example/go') {
          return { status: () => 301, headers: () => ({ location: 'https://cdn.public.example/final' }) };
        }
        return { status: () => 200, headers: () => ({ 'content-type': 'text/html' }) };
      },
      fulfill: async () => { fulfilled4 = true; },
    },
    hostCache,
    { lookup },
  );
  assert.equal(fulfilled4, true);
  assert.deepEqual(fetchedUrls4, ['https://public.example/go', 'https://cdn.public.example/final']);

  // 5. Cross-origin POST -> 302 redirect strips sensitive headers, strips POST content headers, and uses requestFetch with GET
  let redirectCall: { url: string; method: string; headers?: Record<string, string>; maxRedirects: number } | null = null;
  let fulfilled5 = false;
  await handleGuardedPlaywrightRoute(
    {
      request: () => ({
        url: () => 'https://public.example/submit',
        method: () => 'POST',
        headers: () => ({
          authorization: 'Bearer secret',
          cookie: 'sid=123',
          origin: 'https://public.example',
          'content-type': 'application/json',
          'content-length': '42',
          accept: 'text/html',
        }),
      }),
      continue: async () => { throw new Error('must not continue'); },
      abort: async (code) => { throw new Error(`unexpected abort: ${code}`); },
      fetch: async () => ({ status: () => 302, headers: () => ({ location: 'https://cdn.public.example/done' }) }),
      fulfill: async () => { fulfilled5 = true; },
    },
    hostCache,
    {
      lookup,
      requestFetch: async (url, opts) => {
        redirectCall = { url, ...opts };
        return { status: () => 200, headers: () => ({ 'content-type': 'text/html' }) };
      },
    },
  );
  assert.equal(fulfilled5, true);
  assert.ok(redirectCall);
  assert.equal((redirectCall as { method: string }).method, 'GET');
  const sentHeaders = (redirectCall as { headers?: Record<string, string> }).headers ?? {};
  assert.equal(sentHeaders.authorization, undefined);
  assert.equal(sentHeaders.cookie, undefined);
  assert.equal(sentHeaders.origin, undefined);
  assert.equal(sentHeaders['content-type'], undefined);
  assert.equal(sentHeaders['content-length'], undefined);
  assert.equal(sentHeaders.accept, 'text/html');

  // 6. Multi-hop cross-origin redirect (A -> B/1 -> B/2) + 307 POST: sticky crossOrigin stripping AND body-header stripping
  const hopCalls: Array<{ url: string; method: string; headers?: Record<string, string> }> = [];
  let fulfilled6 = false;
  await handleGuardedPlaywrightRoute(
    {
      request: () => ({
        url: () => 'https://public.example/hop0',
        method: () => 'POST',
        headers: () => ({
          authorization: 'Bearer top-secret',
          cookie: 'session=abc',
          origin: 'https://public.example',
          'content-type': 'application/json',
          'content-length': '128',
          accept: '*/*',
        }),
      }),
      continue: async () => { throw new Error('must not continue'); },
      abort: async (code) => { throw new Error(`unexpected abort: ${code}`); },
      fetch: async () => ({ status: () => 307, headers: () => ({ location: 'https://cdn.public.example/step1' }) }),
      fulfill: async () => { fulfilled6 = true; },
    },
    hostCache,
    {
      lookup,
      requestFetch: async (url, opts) => {
        hopCalls.push({ url, method: opts.method, headers: opts.headers });
        if (url === 'https://cdn.public.example/step1') {
          return { status: () => 307, headers: () => ({ location: 'https://cdn.public.example/step2' }) };
        }
        return { status: () => 200, headers: () => ({ 'content-type': 'text/html' }) };
      },
    },
  );
  assert.equal(fulfilled6, true);
  assert.equal(hopCalls.length, 2);
  for (const call of hopCalls) {
    assert.equal(call.headers?.authorization, undefined, 'auth must stay stripped across all hops');
    assert.equal(call.headers?.cookie, undefined, 'cookie must stay stripped across all hops');
    assert.equal(call.headers?.origin, undefined, 'origin must stay stripped across all hops');
    assert.equal(call.headers?.['content-length'], undefined, 'content-length must be stripped when no body sent');
    assert.equal(call.headers?.['content-type'], undefined, 'content-type must be stripped when no body sent');
  }
});

test('resolveFindingSection rejects ambiguous duplicate headings and multi-section quotes without guessing', () => {
  const sections = parsePageSections([
    '# Doc',
    '## Overview',
    'First overview with shared CTA.',
    '## Overview',
    'Second overview with shared CTA.',
  ].join('\n'));
  // Ambiguous duplicate heading with non-matching sectionId and shared quote -> null (never byHeading[0])
  assert.equal(
    resolveFindingSection(sections, {
      sectionId: 'S9',
      sectionHeading: 'Overview',
      anchorQuote: 'shared CTA',
    }),
    null,
  );
  // Ambiguous multi-section quote when heading changed -> null
  assert.equal(
    resolveFindingSection(sections, {
      sectionId: 'S9',
      sectionHeading: 'Renamed Heading',
      anchorQuote: 'shared CTA',
    }),
    null,
  );
  // Disambiguated by unique quote inside duplicate heading -> returns exact section
  const uniqueSections = parsePageSections([
    '## Details',
    'Alpha detail text here.',
    '## Details',
    'Beta unique detail text here.',
  ].join('\n'));
  assert.equal(
    resolveFindingSection(uniqueSections, {
      sectionId: 'S9',
      sectionHeading: 'Details',
      anchorQuote: 'Beta unique detail text here.',
    })?.id,
    'S1',
  );
});

test('verifyCompetitorQuotes requires competitor name near quote; buildSectionExcerpt centers stripped Markdown; selectRelevantVerifiedQuotes does not pad unrelated quotes', () => {
  const answerText = [
    '- **Profound**: Enterprise dashboard with deep analytics.',
    '',
    '- **Otterly**: Simple weekly prompt checks for small marketing teams.',
  ].join('\n');
  const verified = verifyCompetitorQuotes([
    {
      shard: {
        items: [{ questionId: 'Q1', engine: 'chatgpt', query: 'best geo tools', answerText }],
      },
      output: {
        competitorAngles: [
          // Cross-competitor misattribution: Otterly's quote attributed to Profound -> must be dropped
          {
            competitor: 'Profound',
            praisedFor: 'simplicity',
            quote: 'Simple weekly prompt checks for small marketing teams.',
            questionId: 'Q1',
          },
          // Enclosing bullet line names Otterly -> must be kept
          {
            competitor: 'Otterly',
            praisedFor: 'simplicity',
            quote: 'Simple weekly prompt checks for small marketing teams.',
            questionId: 'Q1',
          },
        ],
      },
    },
  ]);
  assert.equal(verified.length, 1);
  assert.equal(verified[0].competitor, 'Otterly');

  // Stripped-Markdown anchor deep in section centers around match instead of top 420 chars
  const padding = 'Introductory filler sentence repeated here. '.repeat(20);
  const deepSection = {
    id: 'S1',
    heading: 'Features',
    startLine: 1,
    endLine: 30,
    content: `## Features\n\n${padding}\n\nCheck **[SOC2 Type II](https://example.com/security)** controls before rollout.\n\nTail.`,
  };
  const excerptRes = buildSectionExcerpt(deepSection, 'Check SOC2 Type II controls before rollout.');
  assert.ok(excerptRes.excerpt.includes('SOC2 Type II'), 'must center around deep stripped-Markdown match');

  // sliceContextKeepingLiveAddendum preserves all live addendum headings fairly
  const hugeCompList = `## Live Observed AI-Cited Competitors & Sources (auto-refreshed)\n${'- Comp\n'.repeat(200)}`;
  const quotesAddendum = '## Verified AI Competitor Quotes (auto-refreshed)\n- Otterly: "Simple weekly prompt checks."';
  const sliced = sliceContextKeepingLiveAddendum(`# Base\n${'x'.repeat(2500)}\n\n${hugeCompList}\n\n${quotesAddendum}`, 2500);
  assert.ok(sliced.includes('Verified AI Competitor Quotes (auto-refreshed)'));
});

test('auditId staleness guard, concurrent preview merge, overlap rejection, and GitHub tightening/idempotency work end-to-end', async () => {
  const prevDataDir = process.env.DATA_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-audit-guards-'));
  process.env.DATA_DIR = tmpDir;
  try {
    const projectId = 'sample-project';
    const dataDir = withGeoProject(projectId, () => projectDataDirectory());
    fs.mkdirSync(dataDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const record: PageAuditRecord = {
      id: 'pa-current',
      projectId,
      targetAssetId: 'asset-readme',
      targetLabel: 'README.md',
      targetUrl: 'https://github.com/example/sample-project/blob/main/README.md',
      localFilePath: null,
      targetKind: 'repo_doc',
      targetLanguage: 'en',
      uiLanguage: 'en',
      shardStats: { totalAnswers: 1, chatgptAnswers: 1, googleAnswers: 0, shardCount: 1 },
      signalSheet: {
        dominantCategory: 'GEO',
        platformDifferences: { chatgpt: 'a', google: 'b' },
        topCompetitorAngles: [],
        mustAnswerCriteria: [],
        summary: 'summary',
        verifiedQuotes: [
          {
            competitor: 'Otterly',
            praisedFor: 'tracking',
            quote: 'Otterly tracks prompts.',
            engine: 'chatgpt',
            questionId: 'Q1',
            query: 'best tools',
            position: 1,
          },
        ],
      },
      findings: [
        {
          id: 'f-1',
          category: 'missing_definition',
          impact: 'high',
          sectionId: 'S0',
          sectionHeading: 'SampleProject',
          startLine: 1,
          endLine: 5,
          sectionExcerpt: 'SampleProject overview',
          anchorQuote: 'SampleProject',
          title: 'Clarify opening',
          whyAiMissed: 'unclear',
          citedEngines: ['chatgpt'],
          codebaseFact: 'verified',
          suggestedDirection: 'tighten',
          status: 'open',
          patchPreview: {
            insertionMode: 'replace',
            beforeExcerpt: 'Start free trial today',
            afterExcerpt: 'Start free trial',
            plainSummary: 'Tighten CTA',
            unifiedDiff: '@@ -1,1 +1,1 @@',
            generatedAt: nowIso,
          },
        },
        {
          id: 'f-2',
          category: 'answer_coverage_gap',
          impact: 'medium',
          sectionId: 'S0',
          sectionHeading: 'SampleProject',
          startLine: 1,
          endLine: 5,
          sectionExcerpt: 'SampleProject overview',
          anchorQuote: 'SampleProject',
          title: 'Second finding',
          whyAiMissed: 'missing detail',
          citedEngines: ['chatgpt'],
          codebaseFact: 'verified',
          suggestedDirection: 'expand',
          status: 'open',
        },
      ],
      progress: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    fs.writeFileSync(path.join(dataDir, 'page-audit.json'), JSON.stringify({ version: 1, latest: record }, null, 2));

    // P2-6: selectRelevantVerifiedQuotes returns [] when filters match nothing (no unrelated padding)
    assert.deepEqual(selectRelevantVerifiedQuotes(projectId, { questionIds: ['Q-OTHER'] }), []);
    assert.equal(selectRelevantVerifiedQuotes(projectId, { questionIds: ['Q1'] }).length, 1);

    // P0-1: stale expectedAuditId rejects with 409 page_audit_stale across mutation APIs
    assert.throws(
      () => updatePageFindingStatus(projectId, 'f-1', 'dismissed', { expectedAuditId: 'pa-old' }),
      (err: unknown) => err instanceof OptimizationStateError && err.status === 409 && err.code === 'page_audit_stale',
    );
    assert.throws(
      () => markPageAuditFindingsLive(projectId, ['f-1'], { liveUrl: 'https://example.com', expectedAuditId: 'pa-old' }),
      (err: unknown) => err instanceof OptimizationStateError && err.status === 409 && err.code === 'page_audit_stale',
    );
    await assert.rejects(
      () => previewPageFindingPatch(projectId, 'f-1', { expectedAuditId: 'pa-old' }),
      (err: unknown) => err instanceof OptimizationStateError && err.status === 409 && err.code === 'page_audit_stale',
    );

    // P1-1: publishPageFindingsToGitHub applies substring-tightening edit AND second push reuses shippedRecord
    const bareRepo = path.join(tmpDir, 'remote.git');
    const seedWork = path.join(tmpDir, 'seed-work');
    execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore' });
    execFileSync('git', ['clone', bareRepo, seedWork], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seedWork });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seedWork });
    fs.writeFileSync(path.join(seedWork, 'README.md'), '# SampleProject\n\nStart free trial today.\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: seedWork });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: seedWork, stdio: 'ignore' });
    execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: seedWork, stdio: 'ignore' });

    const firstPush = publishPageFindingsToGitHub(projectId, ['f-1'], {
      remoteUrlOverride: bareRepo,
      branchOverride: 'main',
      expectedAuditId: 'pa-current',
    });
    assert.equal(firstPush.changed, true, 'substring-tightening edit must actually push');
    assert.equal(firstPush.audit.shippedRecords?.length, 1);

    const secondPush = publishPageFindingsToGitHub(projectId, ['f-1'], {
      remoteUrlOverride: bareRepo,
      branchOverride: 'main',
      expectedAuditId: 'pa-current',
    });
    assert.equal(secondPush.changed, false);
    assert.equal(secondPush.audit.shippedRecords?.length, 1, 'idempotent re-push must not duplicate shippedRecords');
    assert.equal(secondPush.shippedRecord.id, firstPush.shippedRecord.id);

    // P1-2: concurrent dismissal on f-2 is preserved when previewPageFindingPatch completes for f-1
    const snapshotRel = 'live-page-snapshots/audit-pa-current.md';
    const snapshotAbs = path.join(dataDir, snapshotRel);
    fs.mkdirSync(path.dirname(snapshotAbs), { recursive: true });
    fs.writeFileSync(snapshotAbs, '# SampleProject\n\nStart free trial today.\n\nSecond paragraph detail.\n', 'utf8');
    const recWithSnap: PageAuditRecord = {
      ...readLatestPageAudit(projectId)!,
      contentSnapshotFile: snapshotRel,
      findings: readLatestPageAudit(projectId)!.findings.map((f) =>
        f.id === 'f-1' ? { ...f, status: 'open', patchPreview: undefined } : f,
      ),
    };
    fs.writeFileSync(path.join(dataDir, 'page-audit.json'), JSON.stringify({ version: 1, latest: recWithSnap }, null, 2));

    const mergedAfterPreview = await previewPageFindingPatch(projectId, 'f-1', {
      expectedAuditId: 'pa-current',
      transport: {
        provider: 'test',
        async complete() {
          // Simulate user dismissing f-2 while f-1 preview is being drafted
          updatePageFindingStatus(projectId, 'f-2', 'dismissed', { expectedAuditId: 'pa-current' });
          return {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                insertionMode: 'replace',
                beforeExcerpt: 'Start free trial today.',
                afterExcerpt: 'Start free trial.',
                plainSummary: 'Shorten CTA.',
              }),
            },
            model: 'mock',
            latencyMs: 1,
          };
        },
      },
    });
    assert.equal(mergedAfterPreview.findings.find((f) => f.id === 'f-2')?.status, 'dismissed', 'concurrent dismissal must survive preview save');
    assert.ok(mergedAfterPreview.findings.find((f) => f.id === 'f-1')?.patchPreview, 'new preview must be attached');

    // P1-5 & P1-6: applyPageFindingBatch rejects overlapping selected edits & skips duplicate/already-applied edits
    const localDocPath = path.join(tmpDir, 'LOCAL_README.md');
    fs.writeFileSync(localDocPath, '# SampleProject\n\nStart free trial today.\n', 'utf8');
    // Verify overlap pre-check directly on two findings targeting overlapping excerpts in S0
    const overlaps = detectOverlappingPatchPreviews([
      { findingId: 'f-1', sectionId: 'S0', beforeExcerpt: 'Start free trial today.', sectionContent: '# SampleProject\n\nStart free trial today.' },
      { findingId: 'f-2', sectionId: 'S0', beforeExcerpt: 'free trial today', sectionContent: '# SampleProject\n\nStart free trial today.' },
    ]);
    assert.deepEqual(overlaps, [['f-1', 'f-2']]);

    // P1-9: loadFullMeasuredAnswers skips organic web_search and incomplete answers
    const { ensureProjectRelationalData, withProjectDb } = await import('../db');
    ensureProjectRelationalData(projectId);
    const evDir = path.join(dataDir, 'geo-evidence');
    fs.mkdirSync(evDir, { recursive: true });
    fs.writeFileSync(path.join(evDir, 'bad-serp.md'), 'SERP_ONLY_NOISE_SHOULD_NEVER_ENTER_MAPPER', 'utf8');
    fs.writeFileSync(path.join(evDir, 'good-answer.md'), 'REAL_AI_ANSWER_CONTENT_ONLY', 'utf8');
    withProjectDb(projectId, (db, id) => {
      const q = db.prepare("SELECT id FROM opengeo_questions WHERE project_id = ? AND status = 'active' LIMIT 1").get(id) as { id: string };
      // Clear existing observations for deterministic check
      db.prepare('DELETE FROM opengeo_answer_audits WHERE project_id = ?').run(id);
      db.prepare('DELETE FROM opengeo_observations WHERE project_id = ?').run(id);
      // seq 1: valid web_answer
      db.prepare(
        `INSERT INTO opengeo_observations (project_id, id, batch_id, question_id, engine, entry_type, language, query_text, recorded_at, created_at, status, summary, conditions_text, evidence_path, answer_path, sources_json)
         VALUES (?, 'obs-good', 'batch-1', ?, 'google', 'web_answer', 'en', 'test query', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 'not_observed', 'good', '', 'data/geo-evidence/good-answer.md', 'data/geo-evidence/good-answer.md', '[]')`,
      ).run(id, q.id);
      // seq 2: newer organic web_search row that MUST NOT shadow obs-good
      db.prepare(
        `INSERT INTO opengeo_observations (project_id, id, batch_id, question_id, engine, entry_type, language, query_text, recorded_at, created_at, status, summary, conditions_text, evidence_path, answer_path, sources_json)
         VALUES (?, 'obs-serp', 'batch-1', ?, 'google', 'web_search', 'en', 'test query', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z', 'not_observed', 'serp', '', 'data/geo-evidence/bad-serp.md', NULL, '[]')`,
      ).run(id, q.id);
    });
    const repoDocTarget = listAuditableTargets(projectId).find((t) => t.targetKind === 'repo_doc');
    const seenMapperPayloads: string[] = [];
    await runPageContentAudit(projectId, {
      assetId: repoDocTarget?.assetId,
      uiLanguage: 'en',
      captureLiveScreenshots: false,
      transport: {
        provider: 'test',
        async complete(req) {
          const sys = req.messages[0]?.content ?? '';
          const usr = req.messages[1]?.content ?? '';
          if (sys.includes('answer-signal-mapper') || usr.includes('"answers"')) {
            seenMapperPayloads.push(usr);
            return {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  engine: 'google',
                  categoryLabels: ['AI tools'],
                  competitorAngles: [],
                  buyerCriteria: ['speed'],
                  projectPerception: 'not mentioned',
                }),
              },
              model: 'mock',
              latencyMs: 1,
            };
          }
          if (usr.includes('"shards"')) {
            return {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  dominantCategory: 'AI tools',
                  platformDifferences: { chatgpt: 'a', google: 'b' },
                  topCompetitorAngles: [],
                  mustAnswerCriteria: ['speed'],
                  summary: 'summary',
                }),
              },
              model: 'mock',
              latencyMs: 1,
            };
          }
          const parsed = JSON.parse(usr) as { sections: Array<{ id: string; content: string }> };
          const sec = parsed.sections[0];
          const firstLine = sec.content.split('\n').find((l) => l.trim().length > 8)?.trim() ?? sec.content.slice(0, 30);
          return {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                findings: [
                  {
                    category: 'missing_definition',
                    impact: 'high',
                    sectionId: sec.id,
                    anchorQuote: firstLine,
                    title: 'Add definition',
                    whyAiMissed: 'Opening lacks a clear one-sentence definition for buyers.',
                    citedEngines: ['google'],
                    codebaseFact: 'Verified in project description.',
                    suggestedDirection: 'Add a direct product category sentence.',
                  },
                ],
              }),
            },
            model: 'mock',
            latencyMs: 1,
          };
        },
      },
    });
    assert.ok(seenMapperPayloads.some((p) => p.includes('REAL_AI_ANSWER_CONTENT_ONLY')));
    assert.equal(seenMapperPayloads.some((p) => p.includes('SERP_ONLY_NOISE_SHOULD_NEVER_ENTER_MAPPER')), false);
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

