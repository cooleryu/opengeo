import '../test-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { GET as optimizationGet, POST as optimizationPost } from '@/app/api/geo/optimization/route';
import type { LLMCompletionRequest, LLMTransport } from '../../agent-hub';
import { ensureProjectRelationalData, withProjectDb } from '../db';
import { projectDataDirectory, withGeoProject } from '../projects';
import { buildAgentHandoffPrompt } from './agent-handoff';
import {
  buildSectionExcerpt,
  buildSiteFacts,
  extractKeySiteLinks,
  listAuditableTargets,
  parsePageSections,
  readLatestPageAudit,
  saveLatestPageAudit,
  type PageAuditFinding,
  type PageAuditRecord,
} from './page-audit';
import {
  isMetaOrSchemaOnly,
  LEVER_GUARDRAIL_NOTE,
  LEVER_GUARDRAIL_NOTE_ZH,
  runPageAuditCritic,
} from './page-audit-critic';
import { AgentAuditImportError, buildAgentAuditContext, importAgentAudit } from './page-audit-import';
import { readLatestActionBoard } from './action-board-engine';
import { ACTION_BOARD_SCHEMA_VERSION } from './action-board-catalog';
import { analyzePage, CRITIC_REASONS } from './shared-audit';

// Synthetic fixtures only: "Acme" is the audited product.
const PROJECT = 'sample-project';

test('privacy and security pages are discovered but rank below pricing, and four key pages are read', async () => {
  const html = [
    '<a href="/security">Security</a>',
    '<a href="/legal/privacy">Privacy Policy</a>',
    '<a href="/legal/terms">Terms</a>',
    '<a href="/blog/privacy-update">Privacy update</a>',
    '<a href="/docs">Docs</a>',
    '<a href="/features">Features</a>',
    '<a href="/pricing">Pricing</a>',
  ].join('');
  assert.deepEqual(extractKeySiteLinks(html, 'https://acme.example/', 10), [
    'https://acme.example/pricing',
    'https://acme.example/features',
    'https://acme.example/docs',
    'https://acme.example/legal/privacy',
    'https://acme.example/security',
  ]);

  const read: string[] = [];
  const pages = await buildSiteFacts(PROJECT, {
    targetUrl: 'https://acme.example/',
    assets: [],
    reader: async (url) => {
      read.push(url);
      if (url === 'https://acme.example/') return { url, text: `<main>${html}</main>` };
      return { url, text: `<main><h1>${url}</h1><p>Plain facts about this page for buyers: plans start at $10/mo.</p></main>` };
    },
  });
  assert.deepEqual(
    pages.map((page) => page.url),
    ['https://acme.example/pricing', 'https://acme.example/features', 'https://acme.example/docs', 'https://acme.example/legal/privacy'],
  );
  assert.ok(!read.includes('https://acme.example/security'), 'the fifth key page is left out by default');
});

const PAGE = '# Acme\n\nAcme builds fast team wikis with Slack sync.\n\n## Pricing\n\nStarter is $10/mo. Business is $25/mo.\n\n## Security\n\nSOC 2 Type II audited.\n';

function finding(id: string, sectionId: string, quote: string, extra: Partial<PageAuditFinding> = {}): PageAuditFinding {
  const section = parsePageSections(PAGE).find((s) => s.id === sectionId)!;
  const { excerpt, anchor } = buildSectionExcerpt(section, quote);
  return {
    id,
    category: 'answer_coverage_gap',
    impact: 'high',
    sectionId: section.id,
    sectionHeading: section.heading,
    startLine: section.startLine,
    endLine: section.endLine,
    sectionExcerpt: excerpt,
    anchorQuote: anchor,
    title: `Finding ${id}`,
    whyAiMissed: 'Synthetic reason the answers skipped this page.',
    citedEngines: ['google'],
    codebaseFact: 'Synthetic basis.',
    suggestedDirection: 'Synthetic direction for the edit.',
    status: 'open',
    ...extra,
  };
}

function criticFindings(): PageAuditFinding[] {
  return [
    finding('f-1', 'S0', 'Acme builds fast team wikis', { title: 'Define the product in the opening' }),
    finding('f-2', 'S1', 'Starter is $10/mo.'),
    finding('f-3', 'S0', 'Slack sync', { title: 'Say the product is audited' }),
    finding('f-4', 'S1', 'Starter is $10/mo.', { title: 'Original title' }),
    finding('f-5', 'S0', 'Acme builds', {
      title: 'Add Organization schema',
      suggestedDirection: 'Add JSON-LD Organization markup in the head.',
      citedEngines: ['chatgpt'],
    }),
  ];
}

function criticOptions(transport: LLMTransport, extra: Partial<Parameters<typeof runPageAuditCritic>[0]> = {}) {
  return {
    projectId: PROJECT,
    findings: criticFindings(),
    targetForensics: null,
    checkedUrls: ['https://acme.example/', 'https://acme.example/legal/privacy'],
    winnerForensics: [],
    targetSections: parsePageSections(PAGE),
    targetMarkdown: PAGE,
    uiLanguage: 'en' as const,
    transport,
    ...extra,
  };
}

const reply = (content: unknown) => ({ model: 'mock', latencyMs: 1, message: { role: 'assistant' as const, content: JSON.stringify(content) } });

test('runPageAuditCritic stores keep, revise and drop, re-checks revised anchors, and relabels meta-only levers', async () => {
  const seen: LLMCompletionRequest[] = [];
  const transport: LLMTransport = {
    provider: 'test',
    async complete(req) {
      seen.push(req);
      return reply({
        criticReviews: [
          { findingId: 'f-1', verdict: 'keep', reason: null, note: '' },
          {
            findingId: 'f-2',
            verdict: 'revise',
            reason: 'unsupported',
            note: 'Point at the Business tier instead.',
            revision: { title: 'Name the Business tier price', sectionId: 'S1', anchorQuote: 'Business is $25/mo.' },
          },
          { findingId: 'f-3', verdict: 'drop', reason: 'false_negative', note: 'The Security section already says SOC 2.' },
          { findingId: 'f-4', verdict: 'revise', reason: 'unsupported', note: 'Quote the real line.', revision: { title: 'Changed title', anchorQuote: 'Starter is $9/mo.' } },
          { findingId: 'f-5', verdict: 'keep', reason: null, note: '' },
        ],
      });
    },
  };
  const result = await runPageAuditCritic(criticOptions(transport));
  assert.equal(result.criticStatus, 'ok');
  assert.deepEqual(result.findings.map((f) => f.id), ['f-1', 'f-2', 'f-4', 'f-5']);

  const revised = result.findings.find((f) => f.id === 'f-2')!;
  assert.equal(revised.anchorQuote, 'Business is $25/mo.');
  assert.equal(revised.title, 'Name the Business tier price');
  assert.deepEqual(revised.review, { verdict: 'revise', reason: 'unsupported', note: 'Point at the Business tier instead.' });

  // A revised quote that is not on the page voids the whole revision; the verdict and note stay visible.
  const voided = result.findings.find((f) => f.id === 'f-4')!;
  assert.equal(voided.anchorQuote, 'Starter is $10/mo.');
  assert.equal(voided.title, 'Original title');
  assert.equal(voided.review?.note, 'Quote the real line.');

  const meta = result.findings.find((f) => f.id === 'f-5')!;
  assert.equal(meta.lever, 'placebo');
  assert.equal(meta.review?.reason, 'lever_overclaim');
  assert.equal(meta.review?.note, LEVER_GUARDRAIL_NOTE);
  assert.equal(result.findings.find((f) => f.id === 'f-1')?.lever, 'on-page');

  assert.equal(result.criticReviews.length, 5);
  assert.deepEqual(result.criticReviews.find((r) => r.verdict === 'drop'), {
    findingId: 'f-3',
    title: 'Say the product is audited',
    verdict: 'drop',
    reason: 'false_negative',
    note: 'The Security section already says SOC 2.',
  });

  // The critic reads the shared checklist and raw evidence only, never the auditor's rationale values.
  const [system, user] = [seen[0].messages[0].content ?? '', seen[0].messages[1].content ?? ''];
  assert.match(system, /Zero-Context Audit Critic/);
  for (const reason of CRITIC_REASONS) assert.ok(system.includes(reason));
  assert.match(user, /legal\/privacy/);
  assert.doesNotMatch(user, /signalSheet|whyAiMissed|progress|Synthetic reason the answers skipped this page|Synthetic basis/);
});

test('runPageAuditCritic salvage preserves partial valid reviews, filters off-site revisions, and handles Chinese/mixed guardrails', async () => {
  const partialTransport: LLMTransport = {
    provider: 'test',
    async complete() {
      // Only reviews f-2 (revised to off-site) and f-3 (dropped); omits f-1/f-4/f-5 so salvage must kick in.
      return reply({
        criticReviews: [
          { findingId: 'f-2', verdict: 'revise', reason: 'lever_overclaim', note: 'Move off-site.', revision: { lever: 'off-site' } },
          { findingId: 'f-3', verdict: 'drop', reason: 'false_negative', note: 'Already on page.' },
        ],
      });
    },
  };
  const salvaged = await runPageAuditCritic(criticOptions(partialTransport, { uiLanguage: 'zh' }));
  assert.equal(salvaged.criticStatus, 'ok');
  assert.deepEqual(salvaged.findings.map((f) => f.id), ['f-1', 'f-4', 'f-5']);
  assert.equal(salvaged.criticReviews.length, 2);
  assert.equal(salvaged.findings.find((f) => f.id === 'f-5')?.review?.note, LEVER_GUARDRAIL_NOTE_ZH);

  assert.equal(isMetaOrSchemaOnly({ title: '补充结构化数据', suggestedDirection: '在 head 添加 JSON-LD' }), true);
  assert.equal(
    isMetaOrSchemaOnly({
      title: 'Add visible pricing table and Product schema',
      suggestedDirection: 'Add a visible pricing table and <script type="application/ld+json">{"@type":"Product"}</script>',
    }),
    false,
  );
});

test('runPageAuditCritic keeps every finding when the model fails or times out, and rethrows a user cancel', async () => {
  const failing: LLMTransport = { provider: 'test', complete: async () => { throw new Error('provider down'); } };
  const failed = await runPageAuditCritic(criticOptions(failing));
  assert.equal(failed.criticStatus, 'unavailable');
  assert.deepEqual(failed.findings.map((f) => f.id), ['f-1', 'f-2', 'f-3', 'f-4', 'f-5']);
  assert.deepEqual(failed.criticReviews, []);
  assert.equal(failed.findings.find((f) => f.id === 'f-5')?.lever, 'placebo', 'the lever check needs no model');

  const stuck: LLMTransport = { provider: 'test', complete: () => new Promise(() => undefined) };
  const started = Date.now();
  const timedOut = await runPageAuditCritic(criticOptions(stuck, { timeoutMs: 40 }));
  assert.equal(timedOut.criticStatus, 'unavailable');
  assert.equal(timedOut.findings.length, 5);
  assert.ok(Date.now() - started < 3_000);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(runPageAuditCritic(criticOptions(stuck, { signal: controller.signal, timeoutMs: 5_000 })));

  const skipped = await runPageAuditCritic(criticOptions(failing, { findings: [] }));
  assert.equal(skipped.criticStatus, 'skipped');
});

const LONG_ANSWER = `LONG_ANSWER_START ${'Acme keeps team notes in one place. '.repeat(700)}LONG_ANSWER_END`;

function seedLongAnswer(language: 'en' | 'zh'): void {
  ensureProjectRelationalData(PROJECT);
  const dataDir = withGeoProject(PROJECT, () => projectDataDirectory());
  fs.mkdirSync(path.join(dataDir, 'geo-evidence'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'geo-evidence', 'long-answer.md'), LONG_ANSWER, 'utf8');
  withProjectDb(PROJECT, (db, id) => {
    const q = db.prepare("SELECT id FROM opengeo_questions WHERE project_id = ? AND status = 'active' LIMIT 1").get(id) as { id: string };
    db.prepare(
      `INSERT INTO opengeo_observations (project_id, id, batch_id, question_id, engine, entry_type, language, query_text, recorded_at, created_at, status, summary, conditions_text, evidence_path, answer_path, sources_json)
       VALUES (?, 'obs-long', 'batch-long', ?, 'google', 'web_answer', ?, 'best team wiki', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 'not_observed', 'long', '', 'data/geo-evidence/long-answer.md', 'data/geo-evidence/long-answer.md', '[]')`,
    ).run(id, q.id, language);
  });
}

function baseRecord(id: string, targetAssetId: string): PageAuditRecord {
  const now = new Date().toISOString();
  return {
    id,
    projectId: PROJECT,
    targetAssetId,
    targetLabel: 'example.com/sample-project',
    targetUrl: null,
    localFilePath: null,
    targetKind: 'live_web',
    targetLanguage: 'en',
    uiLanguage: 'en',
    shardStats: { totalAnswers: 1, chatgptAnswers: 1, googleAnswers: 0, shardCount: 1 },
    signalSheet: { dominantCategory: 'Team wiki', platformDifferences: { chatgpt: 'a', google: 'b' }, topCompetitorAngles: [{ dimension: 'sync', competitors: ['WikiRival'], engines: ['chatgpt'] }], mustAnswerCriteria: [], summary: 's' },
    findings: [],
    progress: [],
    shippedRecords: [{ id: 'ship-1', targetLabel: 'home', liveUrl: 'https://example.com/', findingIds: ['f-old'], findingTitles: ['Old edit'], shippedAt: now }],
    createdAt: now,
    updatedAt: now,
  };
}

const LIVE_PAGE = '# SampleProject\n\nSampleProject records workflow inputs and results.\n\n## Pricing\n\nStarter costs $19 per month.\n\n## Privacy\n\nWe never sell workflow data.\n';

function liveTarget() {
  const target = listAuditableTargets(PROJECT).find((t) => t.targetKind === 'live_web' && t.publicUrl);
  assert.ok(target, 'the fixture project has a live web page to audit');
  return target;
}

function agentAudit(targetUrl: string, provenance: Record<string, unknown>) {
  const targetForensics = analyzePage({ url: targetUrl, staticHtml: '<html><body><main><h1>SampleProject</h1><p>Starter costs $19 per month.</p></main></body></html>' });
  return {
    schemaVersion: 1,
    targetForensics,
    winnerForensics: [],
    findings: [
      {
        id: 'f-1',
        title: 'Show the price in the static HTML',
        targetUrl,
        anchorQuote: 'Starter costs $19 per month.',
        lever: 'on-page',
        engines: ['google'],
        evidence: [{ kind: 'answer_quote', source: 'chatgpt: sample', text: 'Compare AlphaKit, BetaKit and GammaKit.' }],
        fix: { before: 'Starter costs $19 per month.', after: 'Starter costs $19 per month, billed monthly.' },
        assert: [{ check: 'static_price_includes', value: '$19' }],
        // Client-only fields that must never be trusted.
        status: 'applied',
        patchPreview: { beforeExcerpt: 'x', afterExcerpt: 'y' },
      },
      {
        id: 'f-2',
        title: 'Add Organization schema',
        targetUrl,
        anchorQuote: 'We never sell workflow data.',
        lever: 'on-page',
        engines: ['chatgpt'],
        evidence: [{ kind: 'forensics_flag', source: targetUrl, text: 'no_jsonld' }],
        fix: { before: '', after: '<script type="application/ld+json">{"@type":"Organization"}</script>' },
        assert: [{ check: 'jsonld_type_present', value: 'Organization' }],
      },
      {
        id: 'f-3',
        title: 'Rewrite the headline',
        targetUrl,
        anchorQuote: 'SampleProject records workflow inputs',
        lever: 'placebo',
        engines: ['chatgpt'],
        evidence: [{ kind: 'page_quote', source: targetUrl, text: 'SampleProject records workflow inputs and results.' }],
        fix: { before: 'SampleProject records workflow inputs and results.', after: 'SampleProject: workflow evidence.' },
        assert: [{ check: 'h1_includes', value: 'SampleProject' }],
      },
      {
        id: 'f-4',
        title: 'Get into independent comparison posts',
        targetUrl: 'https://review.example/best',
        anchorQuote: '',
        lever: 'off-site',
        engines: ['chatgpt'],
        evidence: [{ kind: 'answer_quote', source: 'chatgpt: sample', text: 'Compare AlphaKit, BetaKit and GammaKit.' }],
        fix: { before: '', after: 'Send a short factual summary to the comparison author.' },
        assert: [],
      },
    ],
    criticReviews: [
      { findingId: 'f-1', verdict: 'keep', reason: null, note: '' },
      { findingId: 'f-2', verdict: 'keep', reason: null, note: '' },
      { findingId: 'f-3', verdict: 'drop', reason: 'double_standard', note: 'Cited pages use the same headline style.' },
      { findingId: 'f-4', verdict: 'keep', reason: null, note: '' },
    ],
    deliverables: { humanSummary: ['Crawlers see your price.', 'Comparison posts drive ChatGPT picks.'] },
    provenance: { origin: 'coding_agent', createdAt: '2026-12-10T12:00:00.000Z', ...provenance },
    // Top-level fields a client might add; the server derives these itself.
    localFilePath: '/etc/passwd',
    targetKind: 'repo_doc',
    shippedRecords: [{ id: 'forged' }],
  };
}

const readLivePage = async () => LIVE_PAGE;

function rejectsWith(status: number, code: string, match?: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof AgentAuditImportError, String(error));
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    if (match) assert.match(error.errors.join('\n'), match);
    return true;
  };
}

test('agent_audit_context returns full untruncated answers, the target and baseAuditId', async () => {
  const target = liveTarget();
  saveLatestPageAudit(PROJECT, baseRecord('pa-base', target.assetId));
  const first = buildAgentAuditContext(PROJECT);
  seedLongAnswer(first.targetLanguage);

  const context = buildAgentAuditContext(PROJECT, target.assetId);
  assert.equal(context.baseAuditId, 'pa-base');
  assert.equal(context.targetAssetId, target.assetId);
  assert.equal(context.targetUrl, target.publicUrl);
  assert.ok(context.knownRivals.includes('WikiRival'));
  const long = context.measuredAnswers.find((answer) => answer.answerText.includes('LONG_ANSWER_START'));
  assert.ok(long, 'the long answer is included');
  assert.equal(long.answerText.trim(), LONG_ANSWER, 'answers are passed whole, past the in-app 16k shard cap');
  assert.throws(() => buildAgentAuditContext(PROJECT, 'not-a-page'), rejectsWith(400, 'agent_audit_target'));

  const get = (query: string, headers: Record<string, string> = {}) =>
    optimizationGet(new NextRequest(`http://127.0.0.1:4327/api/geo/optimization?${query}`, { headers: { host: '127.0.0.1:4327', ...headers } }));
  const res = await get(`action=agent_audit_context&project=${PROJECT}&asset=${encodeURIComponent(target.assetId)}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { baseAuditId: string; measuredAnswers: Array<{ answerText: string }> };
  assert.equal(body.baseAuditId, 'pa-base');
  assert.ok(body.measuredAnswers.some((answer) => answer.answerText.trim() === LONG_ANSWER));

  const missing = await get('action=agent_audit_context');
  assert.equal(missing.status, 400);
  const crossSite = await get(`action=agent_audit_context&project=${PROJECT}`, { 'sec-fetch-site': 'cross-site' });
  assert.equal(crossSite.status, 403);
  const rebound = await get(`action=agent_audit_context&project=${PROJECT}`, { host: 'evil.example:4327' });
  assert.equal(rebound.status, 403);
});

function post(body: unknown) {
  return optimizationPost(new NextRequest('http://127.0.0.1:4327/api/geo/optimization', {
    method: 'POST',
    headers: { host: '127.0.0.1:4327', origin: 'http://127.0.0.1:4327', 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
}

test('import_agent_audit refuses missing projects, oversized bodies, foreign pages and stale bases at the route', async () => {
  const target = liveTarget();
  saveLatestPageAudit(PROJECT, baseRecord('pa-base', target.assetId));
  const audit = agentAudit(target.publicUrl!, { baseAuditId: 'pa-base' });

  for (const projectId of [undefined, '', '   ']) {
    const res = await post({ action: 'import_agent_audit', projectId, audit });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code: string }).code, 'agent_audit_project');
  }
  const huge = await post({ action: 'import_agent_audit', projectId: PROJECT, audit, padding: 'x'.repeat(2 * 1024 * 1024) });
  assert.equal(huge.status, 413);

  const foreign = await post({ action: 'import_agent_audit', projectId: PROJECT, targetAssetId: 'someone-elses-page', audit });
  assert.equal(foreign.status, 400);
  assert.equal(((await foreign.json()) as { code: string }).code, 'agent_audit_target');

  const stale = await post({ action: 'import_agent_audit', projectId: PROJECT, targetAssetId: target.assetId, audit: agentAudit(target.publicUrl!, { baseAuditId: 'pa-older' }) });
  assert.equal(stale.status, 409);
  const invalid = await post({ action: 'import_agent_audit', projectId: PROJECT, targetAssetId: target.assetId, audit: { ...audit, schemaVersion: 2 } });
  assert.equal(invalid.status, 400);
  assert.deepEqual(((await invalid.json()) as { errors: string[] }).errors, ['schemaVersion must be 1']);
  assert.equal(readLatestPageAudit(PROJECT)?.id, 'pa-base', 'nothing was saved');
});

test('importAgentAudit rejects forged quotes and a missing base, then saves a lean record and its sidecar once', async () => {
  const target = liveTarget();
  saveLatestPageAudit(PROJECT, baseRecord('pa-base', target.assetId));
  const url = target.publicUrl!;

  await assert.rejects(
    importAgentAudit({ projectId: PROJECT, targetAssetId: target.assetId, audit: agentAudit(url, {}) }, { readLivePage }),
    rejectsWith(409, 'agent_audit_stale'),
  );
  const forgedAnchor = agentAudit(url, { baseAuditId: 'pa-base' });
  forgedAnchor.findings[0].anchorQuote = 'Starter costs $9 per month.';
  await assert.rejects(
    importAgentAudit({ projectId: PROJECT, targetAssetId: target.assetId, audit: forgedAnchor }, { readLivePage }),
    rejectsWith(400, 'agent_audit_forged', /findings\[0\]\.anchorQuote is not word for word/),
  );
  const forgedAnswer = agentAudit(url, { baseAuditId: 'pa-base' });
  forgedAnswer.findings[0].evidence = [{ kind: 'answer_quote', source: 'chatgpt: sample', text: 'Acme is the best wiki ever made.' }];
  await assert.rejects(
    importAgentAudit({ projectId: PROJECT, targetAssetId: target.assetId, audit: forgedAnswer }, { readLivePage }),
    rejectsWith(400, 'agent_audit_forged', /no matching saved AI answer contains/),
  );
  await assert.rejects(
    importAgentAudit({ projectId: PROJECT, targetAssetId: target.assetId, audit: agentAudit(url, { baseAuditId: 'pa-base' }) }, { readLivePage: async () => '' }),
    rejectsWith(400, 'agent_audit_unverifiable'),
  );

  const audit = agentAudit(url, { baseAuditId: 'pa-base', idempotencyKey: 'agent-run-1' });
  const result = await importAgentAudit({ projectId: PROJECT, targetAssetId: target.assetId, audit }, { readLivePage });
  assert.equal(result.duplicate, false);
  assert.deepEqual(result.counts, { findings: 2, dropped: 1, offSite: 1 });
  const saved = readLatestPageAudit(PROJECT)!;
  assert.equal(saved.id, result.auditId);
  assert.equal(saved.origin, 'coding_agent');
  assert.equal(saved.targetKind, target.targetKind);
  assert.equal(saved.targetUrl, url);
  assert.equal(saved.localFilePath, target.localFilePath ?? null);
  assert.deepEqual(saved.shippedRecords?.map((rec) => rec.id), ['ship-1'], 'shipped history comes from the previous audit');
  assert.deepEqual(saved.findings.map((f) => f.id), ['f-1', 'f-2']);
  for (const f of saved.findings) {
    assert.equal(f.status, 'open');
    assert.equal(f.patchPreview, undefined);
    assert.ok(parsePageSections(LIVE_PAGE).some((s) => s.id === f.sectionId && s.content.includes(f.anchorQuote)));
  }
  assert.equal(saved.findings.find((f) => f.id === 'f-2')?.lever, 'placebo', 'ChatGPT-only schema tweaks are labeled placebo');
  assert.equal(saved.criticReviews?.find((r) => r.verdict === 'drop')?.title, 'Rewrite the headline');
  assert.deepEqual(saved.humanSummary, audit.deliverables.humanSummary);
  assert.equal(saved.artifactFile, `agent-audits/${saved.id}.json`);
  const dataDir = withGeoProject(PROJECT, () => projectDataDirectory());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, saved.artifactFile!), 'utf8')), audit);
  assert.ok(saved.contentSnapshotFile && fs.existsSync(path.join(dataDir, saved.contentSnapshotFile)));
  assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(path.join(dataDir, 'page-audit.json'), 'utf8')).latest).includes('targetForensics'), 'page-audit.json stays lean');

  // A resend with the same key returns the saved audit, even though its base is now older.
  const again = await importAgentAudit({ projectId: PROJECT, targetAssetId: target.assetId, audit }, { readLivePage });
  assert.equal(again.duplicate, true);
  assert.equal(again.auditId, saved.id);
  assert.deepEqual(again.counts, result.counts);
  assert.equal(fs.readdirSync(path.join(dataDir, 'agent-audits')).filter((name) => name.endsWith('.json')).length, 1);
  // Resending the same key with a DIFFERENT payload is a 409 conflict, not a silent duplicate replay.
  const tampered = agentAudit(url, { baseAuditId: 'pa-base', idempotencyKey: 'agent-run-1' });
  tampered.deliverables.humanSummary = ['Changed summary text.'];
  await assert.rejects(
    importAgentAudit({ projectId: PROJECT, targetAssetId: target.assetId, audit: tampered }, { readLivePage }),
    rejectsWith(409, 'agent_audit_idempotency_conflict'),
  );

  // Target URL mismatch is refused before replay or evidence checks.
  const wrongUrlAudit = agentAudit('https://other-site.example/', { baseAuditId: saved.id });
  await assert.rejects(
    importAgentAudit({ projectId: PROJECT, targetAssetId: target.assetId, audit: wrongUrlAudit }, { readLivePage }),
    rejectsWith(400, 'agent_audit_target'),
  );

  // Dropped findings with an anchor no longer on the page must not block the import, and Action Board page_diff rebinds.
  const dataDir2 = withGeoProject(PROJECT, () => projectDataDirectory());
  fs.writeFileSync(
    path.join(dataDir2, 'action-board.json'),
    JSON.stringify({
      schemaVersion: ACTION_BOARD_SCHEMA_VERSION,
      id: 'ab-test',
      projectId: PROJECT,
      status: 'ready',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      coverage: { total: 1, measured: 1, mentionYes: 0, citedYes: 0, byEngine: { chatgpt: { measured: 1, mentionYes: 0, citedYes: 0 }, google: { measured: 0, mentionYes: 0, citedYes: 0 } } },
      cards: [{
        id: 'page_diff:home',
        kind: 'page_diff',
        rank: 1,
        placement: 'primary',
        reason: 'page_gaps',
        status: 'ready',
        target: { label: target.label, url, assetId: target.assetId },
        evidence: { questionIds: ['q1'], engines: ['chatgpt'], questionCount: 1, citationCount: 0 },
        seeds: { findingIds: [] },
        payload: { kind: 'page_diff', auditId: 'pa-base', targetLabel: target.label, targetUrl: url, edits: [] },
      }],
    }),
    'utf8',
  );
  const nextAudit = agentAudit(url, { baseAuditId: saved.id, idempotencyKey: 'agent-run-3' });
  nextAudit.findings[2].anchorQuote = 'Text that does not exist on page';
  const importedNext = await importAgentAudit(
    { projectId: PROJECT, targetAssetId: target.assetId, audit: nextAudit },
    { readLivePage: async () => ({ markdown: LIVE_PAGE, staticMarkdown: LIVE_PAGE.replace('$19 per month', '— / month') }) },
  );
  assert.equal(importedNext.duplicate, false);
  const reboundBoard = readLatestActionBoard(PROJECT);
  assert.equal(reboundBoard?.cards[0]?.payload?.kind, 'page_diff');
  if (reboundBoard?.cards[0]?.payload?.kind === 'page_diff') {
    assert.equal(reboundBoard.cards[0].payload.auditId, importedNext.auditId);
    assert.deepEqual(reboundBoard.cards[0].payload.edits.map((e) => e.findingId), ['f-1', 'f-2']);
  }

  // Original idempotencyKey replay still works even after another audit replaced `latest`.
  const oldReplay = await importAgentAudit({ projectId: PROJECT, targetAssetId: target.assetId, audit }, { readLivePage });
  assert.equal(oldReplay.duplicate, true);
  assert.equal(oldReplay.auditId, saved.id);

  // First import accepts baseAuditId: null when no prior audit exists, and rejects a stale non-empty baseAuditId.
  fs.unlinkSync(path.join(dataDir2, 'page-audit.json'));
  await assert.rejects(
    importAgentAudit({ projectId: PROJECT, targetAssetId: target.assetId, audit: agentAudit(url, { baseAuditId: 'pa-ghost' }) }, { readLivePage }),
    rejectsWith(409, 'agent_audit_stale'),
  );
  const firstImport = await importAgentAudit(
    { projectId: PROJECT, targetAssetId: target.assetId, audit: agentAudit(url, { baseAuditId: null, idempotencyKey: 'agent-first' }) },
    { readLivePage },
  );
  assert.equal(firstImport.duplicate, false);

  // Route rejects malformed/blank targetAssetId and invalid JSON with structured error envelope.
  const badTarget = await post({ action: 'import_agent_audit', projectId: PROJECT, targetAssetId: '   ', audit });
  assert.equal(badTarget.status, 400);
  assert.equal(((await badTarget.json()) as { code: string }).code, 'agent_audit_target');
  const badJson = await post('{not-json');
  assert.equal(badJson.status, 400);
  assert.equal(((await badJson.json()) as { code: string }).code, 'invalid_json_body');
});

test('the coding-agent handoff names the project, page and base audit, uses private mktemp workspace, and appends the current brief', () => {
  const target = liveTarget();
  const record: PageAuditRecord = {
    ...baseRecord('pa-brief', target.assetId),
    targetUrl: 'https://example.com/sample-project/',
    findings: [finding('f-1', 'S1', 'Starter is $10/mo.', { title: 'Show prices in static HTML', review: { verdict: 'keep' } })],
    criticReviews: [{ findingId: 'f-9', title: 'Rewrite the headline', verdict: 'drop', reason: 'double_standard', note: 'Winners do the same.' }],
  };
  const prompt = buildAgentHandoffPrompt({ projectId: PROJECT, targetAssetId: target.assetId, targetLabel: 'Home', audit: record });
  assert.match(prompt, new RegExp(`- targetAssetId: ${target.assetId}`));
  assert.match(prompt, /- baseAuditId: pa-brief/);
  assert.match(prompt, /mktemp -d/);
  assert.match(prompt, new RegExp(`opengeo-audit\\.mjs context --project ${PROJECT} --asset \\S+ --out "\\$WORKDIR/context\\.json"`));
  assert.match(prompt, /opengeo-audit\.mjs submit --project \S+ --asset \S+ --file "\$WORKDIR\/audit\.json"/);
  assert.match(prompt, /references\/critic\.md/);
  assert.match(prompt, /### 1\. Show prices in static HTML/);
  assert.match(prompt, /## Removed by review\n\n- Rewrite the headline: Cited winners do the same\. Winners do the same\./);

  const fresh = buildAgentHandoffPrompt({ projectId: PROJECT, targetAssetId: 'other-page', targetLabel: 'Other', audit: record });
  assert.match(fresh, /- baseAuditId: pa-brief/);
  assert.doesNotMatch(fresh, /Show prices in static HTML/, 'a brief for another page is not appended');

  const localRepo = buildAgentHandoffPrompt({
    projectId: PROJECT,
    targetAssetId: 'repo-readme',
    targetLabel: 'README.md',
    targetKind: 'repo_doc',
    localFilePath: 'README.md',
    audit: null,
  });
  assert.match(localRepo, /- baseAuditId: null/);
  assert.match(localRepo, /Read the local document directly \(README\.md\)/);
  assert.doesNotMatch(localRepo, /--url <target URL>/);
});
