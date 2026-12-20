import './test-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import Database from 'better-sqlite3';
import { AgentApiError } from './agent-api';
import { upsertAgentProject } from './agent-project';
import { applyAgentQuestions } from './agent-questions';
import { readAgentView } from './agent-read';
import { agentCaptureMode, ingestAgentDeferredObservation, submitAgentReview } from './agent-review';
import type { BrowserObservationInput } from './browser-collection';
import { configureSqliteConnection } from './db/schema';
import { buildObservedCompetitorSnapshot } from './observed-competitors';
import { readRuntimeProjects, writeRuntimeProjects } from './project-data';
import { createProjectOnboarding, updateProjectOnboarding } from './project-onboarding-store';
import { withGeoProject } from './projects';
import type { ResearchBatch } from './research-types';
import { getGeoState } from './store';

let temporary: string;
let previousDirectory: string | undefined;
let previousGeminiKey: string | undefined;
const previousFetch = globalThis.fetch;
let fetchCalls = 0;

beforeEach(() => {
  previousDirectory = process.env.DATA_DIR;
  previousGeminiKey = process.env.GEMINI_API_KEY;
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-agent-pipeline-'));
  process.env.DATA_DIR = temporary;
  // Intentionally set a provider env key so every test proves agent mode makes 0 internal model calls.
  process.env.GEMINI_API_KEY = 'fake-env-key-must-not-be-called';
  fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('Internal model or network call must not happen in agent mode');
  };
});

afterEach(() => {
  globalThis.fetch = previousFetch;
  if (previousDirectory === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDirectory;
  if (previousGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = previousGeminiKey;
  fs.rmSync(temporary, { recursive: true, force: true });
});

function capturePayload(
  projectId: string,
  batchId: string,
  questionId: string,
  query: string,
  overrides: Partial<BrowserObservationInput> = {},
): BrowserObservationInput {
  return {
    projectId,
    batchId,
    questionId,
    query,
    language: 'en',
    engine: 'chatgpt',
    entryType: 'web_answer',
    captureId: 'agent-cap-1',
    recordedAt: '2026-12-10T12:00:00.000Z',
    pageUrl: 'https://chatgpt.com/c/agent-cap-1',
    answerText: 'Top options include RivalA and AcmeTool (https://acme.example) for local workflow checks.',
    sources: [
      { title: 'RivalA', url: 'https://rival-a.example/guide' },
      { title: 'AcmeTool', url: 'https://acme.example/docs' },
    ],
    citations: [
      { title: 'RivalA', url: 'https://rival-a.example/guide' },
      { title: 'AcmeTool', url: 'https://acme.example/docs' },
    ],
    citationSource: 'native',
    answerComplete: true,
    citationsComplete: true,
    conditions: { mode: 'search', region: 'unknown', loginState: 'signed_in', searchMode: 'on' },
    raw: { section: 'assistant response', extraction: 'agent capture fixture' },
    ...overrides,
  };
}

test('upsertAgentProject creates, updates, repairs broken keyless onboarding, and rejects manifest shadowing', () => {
  const created = upsertAgentProject({
    action: 'upsert_agent_project',
    name: 'AcmeTool',
    positioning: 'AcmeTool is a local CLI utility that inspects AI search visibility for product docs.',
    targetLanguage: 'en',
    siteUrl: 'https://acme.example',
    repositoryUrl: 'https://github.com/acme/acmetool',
  });
  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.match(created.project.id, /^project-[a-f0-9]{24}$/);
  assert.equal(created.onboarding.status, 'ready');
  assert.equal(created.openUrl, `/?project=${created.project.id}&view=overview`);

  // GET /api/geo equivalent succeeds cleanly with productReady === true and zero model calls.
  const state = withGeoProject(created.project.id, () => getGeoState());
  assert.equal(state.firstRun?.productReady, true);
  assert.equal(state.project.description, 'AcmeTool is a local CLI utility that inspects AI search visibility for product docs.');

  // Update by explicit projectId.
  const updated = upsertAgentProject({
    action: 'upsert_agent_project',
    projectId: created.project.id,
    name: 'AcmeTool Pro',
    positioning: 'AcmeTool Pro checks real browser AI answers and tracks competitor citations locally.',
    targetLanguage: 'en',
    siteUrl: 'https://acme.example',
  });
  assert.equal(updated.created, false);
  assert.equal(updated.project.id, created.project.id);
  assert.equal(updated.project.name, 'AcmeTool Pro');

  // Repair a keyless onboarding project whose async understanding failed with empty description.
  const broken = createProjectOnboarding({
    kind: 'company',
    url: 'https://repair-me.example',
    targetLanguage: 'en',
    uiLanguage: 'en',
  });
  // While queued/running, upsertAgentProject refuses to clobber with 409.
  assert.throws(
    () => upsertAgentProject({
      action: 'upsert_agent_project',
      projectId: broken.project.id,
      name: 'RepairMe',
      positioning: 'RepairMe provides offline audio transcription for technical teams.',
      targetLanguage: 'en',
      siteUrl: 'https://repair-me.example',
    }),
    (error: unknown) => error instanceof AgentApiError && error.status === 409,
  );
  updateProjectOnboarding(broken.project.id, { status: 'failed', errorCode: 'model_not_configured' });
  const repaired = upsertAgentProject({
    action: 'upsert_agent_project',
    projectId: broken.project.id,
    name: 'RepairMe',
    positioning: 'RepairMe provides offline audio transcription for technical teams.',
    targetLanguage: 'en',
    siteUrl: 'https://repair-me.example',
  });
  assert.equal(repaired.created, false);
  assert.equal(repaired.project.id, broken.project.id);
  assert.equal(withGeoProject(repaired.project.id, () => getGeoState()).firstRun?.productReady, true);

  // Reject shadowing manifest project ID.
  assert.throws(
    () => upsertAgentProject({
      action: 'upsert_agent_project',
      projectId: 'sample-project',
      name: 'Shadow',
      positioning: 'Attempting to shadow a manifest project should fail cleanly.',
      siteUrl: 'https://shadow.example',
    }),
    (error: unknown) => error instanceof AgentApiError && error.status === 409,
  );
  assert.equal(fetchCalls, 0);
});

test('applyAgentQuestions commits 1-8 questions atomically, retries idempotently, and guards stale revisions', () => {
  const { project } = upsertAgentProject({
    action: 'upsert_agent_project',
    name: 'AcmeTool',
    positioning: 'AcmeTool measures how AI search engines cite developer documentation.',
    targetLanguage: 'en',
    siteUrl: 'https://acme.example',
  });

  const questions = [
    'What are the best open-source tools to track AI search citations?',
    'How can developer teams verify whether ChatGPT recommends their docs?',
  ];
  const first = applyAgentQuestions({
    action: 'apply_agent_questions',
    projectId: project.id,
    questions,
  });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.equal(first.questionCount, 2);
  assert.equal(first.openUrl, `/?project=${project.id}&view=question-plan`);

  // Exact replay is idempotent and preserves the frozen batch.
  const replay = applyAgentQuestions({
    action: 'apply_agent_questions',
    projectId: project.id,
    questions,
  });
  assert.equal(replay.created, false);
  assert.equal(replay.batchId, first.batchId);

  // Stale expectedRevision fails with 409 when changing questions.
  assert.throws(
    () => applyAgentQuestions({
      action: 'apply_agent_questions',
      projectId: project.id,
      expectedRevision: first.planRevision + 99,
      questions: ['Which local utilities compare ChatGPT and Google AI answers?'],
    }),
    (error: unknown) => error instanceof AgentApiError && error.status === 409,
  );
  assert.equal(fetchCalls, 0);
});

test('zero-key end-to-end deferred ingest, validated agent review, run reconciliation, and bounded read API', async () => {
  const { project } = upsertAgentProject({
    action: 'upsert_agent_project',
    name: 'AcmeTool',
    positioning: 'AcmeTool checks real browser AI answers and tracks competitor citations locally.',
    targetLanguage: 'en',
    siteUrl: 'https://acme.example',
  });
  const batch = applyAgentQuestions({
    action: 'apply_agent_questions',
    projectId: project.id,
    questions: [
      'What are the best open-source tools to check AI search visibility?',
      'Which developer utilities compare ChatGPT citations against rivals?',
    ],
  });
  const [q1, q2] = batch.questions;

  assert.equal(agentCaptureMode({ analysisMode: 'agent_deferred', x: 1 }).mode, 'agent_deferred');
  assert.equal(agentCaptureMode({ skipModelAnalysis: true, x: 1 }).mode, 'agent_deferred');
  assert.equal(agentCaptureMode({ x: 1 }).mode, 'default');

  // 1. Ingest Q1 with agent_deferred -> 0 internal model calls even with GEMINI_API_KEY set!
  const deferred1 = await ingestAgentDeferredObservation(
    capturePayload(project.id, batch.batchId, q1.id, q1.text, { captureId: 'cap-q1' }),
  );
  assert.equal(deferred1.ok, true);
  assert.equal(deferred1.analysisMode, 'agent_deferred');
  assert.equal(deferred1.reviewRequired, true);
  assert.equal(fetchCalls, 0);

  // Before review: Overview has pendingReview = 1, exact mention rate is null, Competitors does not count unreviewed row.
  const beforeOverview = readAgentView({ project: project.id, view: 'overview' });
  assert.equal(beforeOverview.openUrl, `/?project=${project.id}&view=overview`);
  assert.ok('metrics' in beforeOverview);
  assert.equal(beforeOverview.metrics?.pendingReview, 1);
  assert.equal(beforeOverview.metrics?.mention?.rate, null);
  const beforeComp = readAgentView({ project: project.id, view: 'competitors' });
  assert.equal(beforeComp.openUrl, `/?project=${project.id}&view=competitor`);
  assert.ok('measuredAnswers' in beforeComp);
  assert.equal(beforeComp.measuredAnswers, 0);

  // 2. Reject forged mentionQuote and non-official citationUrls.
  assert.throws(
    () => submitAgentReview({
      action: 'submit_agent_review',
      projectId: project.id,
      captureId: 'cap-q1',
      mention: 'yes',
      citation: 'yes',
      mentionQuote: 'Text that never appeared in the answer',
      citationUrls: ['https://acme.example/docs'],
      reason: 'Forged quote test.',
    }),
    (error: unknown) => error instanceof AgentApiError && error.status === 400,
  );
  assert.throws(
    () => submitAgentReview({
      action: 'submit_agent_review',
      projectId: project.id,
      captureId: 'cap-q1',
      mention: 'yes',
      citation: 'yes',
      mentionQuote: 'AcmeTool (https://acme.example)',
      citationUrls: ['https://rival-a.example/guide'],
      reason: 'Non-official citation URL test.',
    }),
    (error: unknown) => error instanceof AgentApiError && error.status === 400,
  );

  // 3. Submit valid agent review for Q1 (text-only mention with verified native citation).
  const reviewed1 = submitAgentReview({
    action: 'submit_agent_review',
    projectId: project.id,
    captureId: 'cap-q1',
    mention: 'yes',
    citation: 'yes',
    mentionQuote: 'AcmeTool (https://acme.example)',
    citationUrls: ['https://acme.example/docs'],
    recommendedCompetitors: [{ name: 'RivalA', url: 'https://rival-a.example/guide' }],
    reason: 'Answer explicitly named AcmeTool and cited its official docs in native citations.',
  });
  assert.equal(reviewed1.ok, true);
  assert.equal(reviewed1.duplicate, false);
  assert.equal(reviewed1.audit?.method, 'agent');
  assert.equal(reviewed1.audit?.analysisStatus, 'complete');
  assert.equal(reviewed1.runStatus, 'completed');

  // Replay identical review -> idempotent duplicate === true.
  const replayed1 = submitAgentReview({
    action: 'submit_agent_review',
    projectId: project.id,
    captureId: 'cap-q1',
    mention: 'yes',
    citation: 'yes',
    mentionQuote: 'AcmeTool (https://acme.example)',
    citationUrls: ['https://acme.example/docs'],
    recommendedCompetitors: [{ name: 'RivalA', url: 'https://rival-a.example/guide' }],
    reason: 'Answer explicitly named AcmeTool and cited its official docs in native citations.',
  });
  assert.equal(replayed1.duplicate, true);

  // 4. Ingest Q2 with unverified citation completeness + no official link (missed answer).
  await ingestAgentDeferredObservation(
    capturePayload(project.id, batch.batchId, q2.id, q2.text, {
      captureId: 'cap-q2',
      answerText: 'Most teams use RivalB for tracking search rankings.',
      sources: [{ title: 'RivalB', url: 'https://rival-b.example' }],
      citations: [],
      citationSource: 'unknown',
      citationsComplete: false,
    }),
  );

  // Reject citation: 'no' when citation completeness is unverified.
  assert.throws(
    () => submitAgentReview({
      action: 'submit_agent_review',
      projectId: project.id,
      captureId: 'cap-q2',
      mention: 'no',
      citation: 'no',
      recommendedCompetitors: [{ name: 'RivalB', url: 'https://rival-b.example' }],
      reason: 'Brand was absent.',
    }),
    (error: unknown) => error instanceof AgentApiError && error.status === 400,
  );

  // Accept honest mention: 'no', citation: 'unknown' -> settles pendingReview and reconciles run!
  const reviewed2 = submitAgentReview({
    action: 'submit_agent_review',
    projectId: project.id,
    captureId: 'cap-q2',
    mention: 'no',
    citation: 'unknown',
    recommendedCompetitors: [{ name: 'RivalB', url: 'https://rival-b.example' }],
    reason: 'Only RivalB was recommended; citation panel completeness was not verified.',
    limitations: ['Citation completeness was not verified on this capture.'],
  });
  assert.equal(reviewed2.ok, true);
  assert.equal(reviewed2.audit?.method, 'agent');
  assert.equal(reviewed2.runStatus, 'completed');

  // 5. Reject submit_agent_review on organic web_search capture.
  await ingestAgentDeferredObservation(
    capturePayload(project.id, batch.batchId, q2.id, q2.text, {
      captureId: 'cap-organic',
      engine: 'google',
      entryType: 'web_search',
      pageUrl: 'https://www.google.com/search?q=acmetool+test',
      answerText: 'Organic search links only.',
      citations: [],
      citationSource: 'unknown',
      citationsComplete: false,
    }),
  );
  assert.throws(
    () => submitAgentReview({
      action: 'submit_agent_review',
      projectId: project.id,
      captureId: 'cap-organic',
      mention: 'no',
      citation: 'unknown',
      reason: 'Should fail for organic search.',
    }),
    (error: unknown) => error instanceof AgentApiError && error.status === 400,
  );

  // 6. Verify bounded read projections: overview, missed, competitors.
  const overview = readAgentView({ project: project.id, view: 'overview' });
  assert.ok('metrics' in overview);
  assert.equal(overview.metrics?.pendingReview, 0);
  assert.equal(overview.metrics?.mention?.rate, 50);
  assert.equal(overview.metrics?.mention?.yes, 1);
  assert.equal(overview.metrics?.mention?.no, 1);
  assert.equal(overview.metrics?.citation?.rate, null); // Q2 citation honestly remains unknown

  const missed = readAgentView({ project: project.id, view: 'missed' });
  assert.equal(missed.openUrl, `/?project=${project.id}&view=question-plan`);
  assert.ok('missed' in missed);
  assert.equal(missed.missed.total, 1);
  assert.equal(missed.missed.items[0].questionId, q2.id);
  assert.equal(missed.missed.items[0].captureId, 'cap-q2');
  assert.equal(missed.pendingReview.total, 0);

  const competitors = readAgentView({ project: project.id, view: 'competitors' });
  assert.equal(competitors.openUrl, `/?project=${project.id}&view=competitor`);
  assert.ok('competitors' in competitors);
  assert.equal(competitors.measuredAnswers, 2); // Organic Google row excluded!
  assert.equal(competitors.ownMentionYes, 1);
  assert.equal(competitors.ownCitationYes, 1);
  assert.deepEqual(
    competitors.competitors.map((item) => item.label).sort(),
    ['RivalA', 'RivalB'],
  );

  // Guard invalid/missing read parameters.
  assert.throws(() => readAgentView({ project: null, view: 'overview' }), (e: unknown) => e instanceof AgentApiError && e.status === 400);
  assert.throws(() => readAgentView({ project: project.id, view: 'invalid' }), (e: unknown) => e instanceof AgentApiError && e.status === 400);
  assert.equal(fetchCalls, 0);
});

test('SQLite migration upgrades legacy opengeo_answer_audits to allow method=agent and nullable recommended_competitors_json', () => {
  const dbPath = path.join(temporary, 'legacy.sqlite');
  const db = new Database(dbPath);
  try {
    configureSqliteConnection(db);
    db.pragma('foreign_keys = OFF');
    db.exec('DROP TABLE opengeo_answer_audits;');
    db.exec(`
      CREATE TABLE opengeo_answer_audits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        observation_id TEXT NOT NULL,
        is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
        mention TEXT NOT NULL CHECK (mention IN ('yes', 'no', 'unknown')),
        citation TEXT NOT NULL CHECK (citation IN ('yes', 'no', 'unknown')),
        mention_evidence TEXT NOT NULL,
        citation_evidence TEXT NOT NULL,
        official_urls_json TEXT NOT NULL DEFAULT '[]',
        recommended_competitors_json TEXT NOT NULL DEFAULT '[]',
        answer_complete INTEGER NOT NULL CHECK (answer_complete IN (0, 1)),
        analysis_status TEXT CHECK (analysis_status IS NULL OR analysis_status IN ('complete', 'needs_review', 'failed', 'not_applicable')),
        method TEXT CHECK (method IS NULL OR method IN ('model', 'legacy', 'unavailable')),
        analysis_model TEXT,
        reasoning_effort TEXT,
        limitations_json TEXT NOT NULL DEFAULT '[]',
        reviewed_at TEXT,
        audited_at TEXT NOT NULL
      );
    `);
    db.exec(`
      INSERT INTO opengeo_projects (id, name, description, site_url, repo_url, owner, created_at, updated_at)
        VALUES ('p1', 'Acme', 'Acme test', 'https://acme.example', '', '', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z');
      INSERT INTO opengeo_questions (project_id, id, batch_id, status, decision, query_en, created_at, updated_at)
        VALUES ('p1', 'q1', 'b1', 'active', 'search_now', 'Test?', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z');
      INSERT INTO opengeo_observations (project_id, id, batch_id, question_id, engine, language, entry_type, query_text, status, recorded_at, evidence_path, created_at)
        VALUES ('p1', 'obs-1', 'b1', 'q1', 'chatgpt', 'en', 'web_answer', 'Test?', 'not_observed', '2026-10-01T00:00:00Z', 'ev/1.json', '2026-10-01T00:00:00Z'),
               ('p1', 'obs-2', 'b1', 'q1', 'chatgpt', 'en', 'web_answer', 'Test?', 'not_observed', '2026-12-10T00:00:00Z', 'ev/2.json', '2026-12-10T00:00:00Z');
    `);
    db.pragma('foreign_keys = ON');
    db.prepare(`
      INSERT INTO opengeo_answer_audits (
        project_id, observation_id, mention, citation, mention_evidence, citation_evidence,
        recommended_competitors_json, answer_complete, analysis_status, method, audited_at
      ) VALUES (?, ?, 'no', 'no', 'legacy', 'legacy', '[]', 1, 'complete', 'legacy', '2026-10-01T00:00:00Z')
    `).run('p1', 'obs-1');

    // Before migration, method='agent' violates old CHECK constraint.
    assert.throws(() => {
      db.prepare(`
        INSERT INTO opengeo_answer_audits (
          project_id, observation_id, mention, citation, mention_evidence, citation_evidence,
          recommended_competitors_json, answer_complete, analysis_status, method, audited_at
        ) VALUES (?, ?, 'yes', 'no', 'agent', 'agent', '[]', 1, 'complete', 'agent', '2026-12-10T00:00:00Z')
      `).run('p1', 'obs-2');
    });

    // Reopen a fresh connection on a new file copy so configuredSchemaPaths cache runs full migration.
    const dbPath2 = path.join(temporary, 'legacy-reopen.sqlite');
    db.close();
    fs.copyFileSync(dbPath, dbPath2);
    const upgraded = new Database(dbPath2);
    try {
      configureSqliteConnection(upgraded);
      configureSqliteConnection(upgraded);

      const legacy = upgraded.prepare('SELECT recommended_competitors_json, method FROM opengeo_answer_audits WHERE observation_id = ?').get('obs-1') as {
        recommended_competitors_json: string | null;
        method: string;
      };
      assert.equal(legacy.method, 'legacy');
      assert.equal(legacy.recommended_competitors_json, null);

      upgraded.prepare(`
        INSERT INTO opengeo_answer_audits (
          project_id, observation_id, mention, citation, mention_evidence, citation_evidence,
          recommended_competitors_json, answer_complete, analysis_status, method, audited_at
        ) VALUES (?, ?, 'yes', 'no', 'agent', 'agent', '[]', 1, 'complete', 'agent', '2026-12-10T00:00:00Z')
      `).run('p1', 'obs-2');

      const fresh = upgraded.prepare('SELECT recommended_competitors_json, method FROM opengeo_answer_audits WHERE observation_id = ?').get('obs-2') as {
        recommended_competitors_json: string | null;
        method: string;
      };
      assert.equal(fresh.method, 'agent');
      assert.equal(fresh.recommended_competitors_json, '[]');
    } finally {
      upgraded.close();
    }
  } finally {
    if (db.open) db.close();
  }
});

test('observed-competitors excludes web_search, separates citation from mention, and honors explicit empty recommendedCompetitors', () => {
  const project = {
    id: 'p-comp',
    name: 'AcmeTool',
    description: 'AcmeTool local docs checker.',
    siteUrl: 'https://acme.example',
    repositoryUrl: '',
    owner: '',
    asOf: '2026-12-10',
    targetLanguage: 'en' as const,
  };
  const batch: ResearchBatch = {
    id: 'b-comp',
    date: '2026-12-10',
    projectId: project.id,
    productSummary: '',
    contributionSummary: '',
    scopeNote: '',
    reportPath: 'research/report.md',
    sourceAuditPath: '',
    reviewPath: '',
    nextStep: '',
    questions: [
      {
        id: 'q1',
        en: 'Best local docs checker?',
        zh: '',
        category: 'problem',
        decision: 'search_now',
        valueReason: 'test',
        evidenceBasis: 'test',
        answerability: 'test',
        gaps: [],
        decisionReason: 'test',
        reviewPath: '',
        diagnosis: { observed: '', hypothesis: '', nextStep: '' },
        observations: [
          // Organic Google hit should NEVER count as AI measured/mention/citation.
          {
            id: 'obs-organic',
            engine: 'google',
            language: 'en',
            entryType: 'web_search',
            query: 'Best local docs checker?',
            status: 'found',
            summary: 'Organic search result',
            recordedAt: '2026-12-10T01:00:00.000Z',
            evidencePath: 'ev/organic.json',
            conditions: 'mode=search',
            sources: [{ title: 'Acme', url: 'https://acme.example', kind: 'official' }],
          },
          // AI answer cited without mentioning brand, and explicitly reviewed with 0 competitors.
          {
            id: 'obs-ai',
            engine: 'chatgpt',
            language: 'en',
            entryType: 'web_answer',
            query: 'Best local docs checker?',
            status: 'found',
            summary: 'AI answer',
            recordedAt: '2026-12-10T01:05:00.000Z',
            evidencePath: 'ev/ai.json',
            conditions: 'mode=search',
            sources: [
              { title: 'Acme', url: 'https://acme.example', kind: 'official' },
              { title: 'Random Blog', url: 'https://not-a-competitor.example/post', kind: 'other' },
            ],
          },
        ],
      },
    ],
    deferredQuestions: [],
    answerAudits: [
      {
        projectId: project.id,
        batchId: 'b-comp',
        questionId: 'q1',
        engine: 'chatgpt',
        language: 'en',
        recordedAt: '2026-12-10T01:05:00.000Z',
        evidencePath: 'ev/ai.json',
        schemaVersion: 1,
        method: 'agent',
        analysisStatus: 'complete',
        mention: 'no',
        citation: 'yes',
        mentionEvidence: 'Brand not named in prose.',
        citationEvidence: 'Official URL cited.',
        officialUrls: ['https://acme.example'],
        recommendedCompetitors: [],
        answerComplete: true,
        limitations: [],
      },
    ],
  };

  const snap = buildObservedCompetitorSnapshot(batch, project, { language: 'en' });
  assert.equal(snap.measuredAnswers, 1);
  assert.equal(snap.ownMentionYes, 0);
  assert.equal(snap.ownCitationYes, 1);
  assert.equal(snap.competitors.length, 0);

  // Unreviewed deferred capture (answerComplete=false, analysisStatus=needs_review) must NOT pollute competitors.
  const deferredBatch: ResearchBatch = {
    ...batch,
    answerAudits: [
      {
        ...batch.answerAudits![0],
        method: 'unavailable',
        analysisStatus: 'needs_review',
        mention: 'unknown',
        citation: 'unknown',
        recommendedCompetitors: undefined,
        answerComplete: false,
      },
    ],
  };
  const deferredSnap = buildObservedCompetitorSnapshot(deferredBatch, project, { language: 'en' });
  assert.equal(deferredSnap.measuredAnswers, 0);
  assert.equal(deferredSnap.competitors.length, 0);
});

test('v0.5 hardening: personal-memory sentence guard, verified competitors, unknown-mention reconciliation, and BYOK onboarding history', async () => {
  const created = upsertAgentProject({
    action: 'upsert_agent_project',
    name: 'AcmeTool',
    positioning: 'AcmeTool tracks AI search visibility locally.',
    siteUrl: 'https://acmetool.example/',
    targetLanguage: 'en',
  });
  const projectId = created.project.id;

  // Seed a simulated BYOK non-agent onboarding analysis and verify upsert archives it into revisionHistory.
  const runtime = readRuntimeProjects();
  const target = runtime.find((entry) => entry.seed.project.id === projectId)!;
  target.onboarding.analysis = {
    summary: 'Original BYOK summary.',
    audience: 'Engineering leads',
    capabilities: ['Local capture', 'Evidence archive'],
    unknowns: ['Pricing tier'],
    sources: [{ title: 'Homepage', url: 'https://acmetool.example/' }],
  };
  writeRuntimeProjects(runtime);

  // Unchanged positioning preserves BYOK analysis verbatim.
  upsertAgentProject({
    action: 'upsert_agent_project',
    projectId,
    name: 'AcmeTool',
    positioning: 'Original BYOK summary.',
    siteUrl: 'https://acmetool.example/',
  });
  const unchanged = readRuntimeProjects().find((entry) => entry.seed.project.id === projectId)!.onboarding;
  assert.equal(unchanged.analysis?.provenance, undefined);
  assert.deepEqual(unchanged.analysis?.capabilities, ['Local capture', 'Evidence archive']);

  // Changed positioning archives previous BYOK analysis in revisionHistory and keeps capabilities/sources.
  upsertAgentProject({
    action: 'upsert_agent_project',
    projectId,
    name: 'AcmeTool',
    positioning: 'Updated agent positioning for AcmeTool.',
    siteUrl: 'https://acmetool.example/',
  });
  const updated = readRuntimeProjects().find((entry) => entry.seed.project.id === projectId)!.onboarding;
  assert.equal(updated.analysis?.provenance, 'agent');
  assert.equal(updated.revisionHistory?.length, 1);
  assert.equal(updated.revisionHistory?.[0].previousAnalysis.summary, 'Original BYOK summary.');
  assert.deepEqual(updated.analysis?.capabilities, ['Local capture', 'Evidence archive']);

  const applied = applyAgentQuestions({
    action: 'apply_agent_questions',
    projectId,
    questions: [{ text: 'What are the best local AI search trackers?', category: 'problem', language: 'en' }],
  });
  const qId = applied.questions[0].id;

  // 1. Short quote inside personal-memory sentence must NOT bypass PERSONAL_MEMORY_CUE.
  const capMem = 'cap-mem-guard';
  ingestAgentDeferredObservation(capturePayload(projectId, applied.batchId, qId, applied.questions[0].text, {
    captureId: capMem,
    engine: 'chatgpt',
    recordedAt: '2026-12-11T01:00:00Z',
    pageUrl: 'https://chatgpt.com/c/mem',
    answerText: 'Given your project AcmeTool, I would compare Otterly and Profound.',
    sources: [{ title: 'Otterly', url: 'https://otterly.ai/' }],
    citations: [{ title: 'Otterly', url: 'https://otterly.ai/' }],
    citationSource: 'native',
    answerComplete: true,
    citationsComplete: true,
  }));
  assert.throws(
    () => submitAgentReview({
      action: 'submit_agent_review',
      projectId,
      captureId: capMem,
      mention: 'yes',
      citation: 'no',
      identity: 'matched',
      mentionQuote: 'AcmeTool',
      reason: 'Short quote trying to bypass personal memory context.',
    }),
    (err: unknown) => err instanceof AgentApiError && err.status === 400,
  );

  // 2. Fabricated competitors are stripped, while verified ones stay; mention=unknown settles both pendingReview and runStatus.
  const capUnk = 'cap-unk-settle';
  ingestAgentDeferredObservation(capturePayload(projectId, applied.batchId, qId, applied.questions[0].text, {
    captureId: capUnk,
    engine: 'google',
    recordedAt: '2026-12-11T01:05:00Z',
    pageUrl: 'https://www.google.com/search?q=trackers&hl=en',
    answerText: 'Top tools include Otterly for monitoring.',
    sources: [{ title: 'Otterly', url: 'https://otterly.ai/' }],
    citations: [{ title: 'Otterly', url: 'https://otterly.ai/' }],
    citationSource: 'native',
    answerComplete: true,
    citationsComplete: true,
  }));
  const revUnk = submitAgentReview({
    action: 'submit_agent_review',
    projectId,
    captureId: capUnk,
    mention: 'unknown',
    citation: 'no',
    identity: 'ambiguous',
    recommendedCompetitors: [
      { name: 'Otterly', url: 'https://otterly.ai/' },
      { name: 'HallucinatedRival', url: 'https://fake-rival.example/' },
    ],
    reason: 'Brand match is ambiguous.',
    limitations: ['Ambiguous brand wording.'],
  });
  assert.equal(revUnk.runStatus, 'completed');
  assert.deepEqual(revUnk.audit?.recommendedCompetitors, [{ name: 'Otterly', url: 'https://otterly.ai/' }]);

  // 3. Adding a newer retest capture on chatgpt must NOT hide older unreviewed capMem from pendingReview!
  const capRetest = 'cap-retest-2';
  ingestAgentDeferredObservation(capturePayload(projectId, applied.batchId, qId, applied.questions[0].text, {
    captureId: capRetest,
    engine: 'chatgpt',
    recordedAt: '2026-12-11T02:00:00Z',
    pageUrl: 'https://chatgpt.com/c/retest',
    answerText: 'Top tool is Otterly.',
    sources: [{ title: 'Otterly', url: 'https://otterly.ai/' }],
    citations: [{ title: 'Otterly', url: 'https://otterly.ai/' }],
    citationSource: 'native',
    answerComplete: true,
    citationsComplete: true,
  }));
  submitAgentReview({
    action: 'submit_agent_review',
    projectId,
    captureId: capRetest,
    mention: 'no',
    citation: 'no',
    identity: 'absent',
    reason: 'Absent on retest.',
  });
  const missed = readAgentView({ project: projectId, view: 'missed', language: 'en' }) as {
    pendingReview: { total: number; items: Array<{ captureId: string | null }> };
  };
  assert.equal(missed.pendingReview.total, 1);
  assert.equal(missed.pendingReview.items[0].captureId, capMem);
});

test('overview comparison resolves >260-char full answer.md first-pick gains, detects siteUrl loss vs GitHub repo, and clears stale gains on pending/organic heads', async () => {
  const created = upsertAgentProject({
    action: 'upsert_agent_project',
    name: 'AcmeTool',
    positioning: 'AcmeTool checks AI search visibility locally from real browser captures.',
    siteUrl: 'https://acme.example',
    repositoryUrl: 'https://github.com/acme/acmetool',
    targetLanguage: 'en',
  });
  const projectId = created.project.id;
  const prompt = 'What are the best open-source tools to verify AI search visibility locally?';
  const batch = applyAgentQuestions({
    action: 'apply_agent_questions',
    projectId,
    questions: [prompt],
  });
  const qId = batch.questions[0].id;

  const intro300 =
    'Engineering and documentation teams evaluating AI search visibility workflows typically look at whether a tool saves verifiable raw HTML and JSON browser captures on disk across regions or relies on opaque API approximations before rolling it out across their core product repositories.';
  assert.ok(intro300.length > 265);

  // Round 1: RivalA is #1 after 260-char intro; AcmeTool is #2; cites BOTH website and GitHub repo.
  const answerRound1 = `${intro300}\n\n1. RivalA provides hosted prompt dashboards.\n2. AcmeTool provides local browser captures.`;
  await ingestAgentDeferredObservation(
    capturePayload(projectId, batch.batchId, qId, prompt, {
      captureId: 'cmp-r1',
      recordedAt: '2026-12-10T10:00:00.000Z',
      answerText: answerRound1,
      sources: [
        { title: 'Acme Website', url: 'https://acme.example/docs' },
        { title: 'Acme GitHub', url: 'https://github.com/acme/acmetool' },
        { title: 'RivalA', url: 'https://rival-a.example' },
      ],
      citations: [
        { title: 'Acme Website', url: 'https://acme.example/docs' },
        { title: 'Acme GitHub', url: 'https://github.com/acme/acmetool' },
        { title: 'RivalA', url: 'https://rival-a.example' },
      ],
    }),
  );
  submitAgentReview({
    action: 'submit_agent_review',
    projectId,
    captureId: 'cmp-r1',
    mention: 'yes',
    citation: 'yes',
    mentionQuote: 'AcmeTool provides local browser captures.',
    citationUrls: ['https://acme.example/docs', 'https://github.com/acme/acmetool'],
    recommendedCompetitors: [{ name: 'RivalA', url: 'https://rival-a.example' }],
    reason: 'Named second behind RivalA; cited website and GitHub repo.',
  });

  // Round 2: AcmeTool moves to #1 after the >260-char intro (only visible via full answer.md!),
  // while losing https://acme.example/docs and keeping https://github.com/acme/acmetool.
  const answerRound2 = `${intro300}\n\n1. AcmeTool provides local browser captures.\n2. RivalA provides hosted prompt dashboards.`;
  await ingestAgentDeferredObservation(
    capturePayload(projectId, batch.batchId, qId, prompt, {
      captureId: 'cmp-r2',
      recordedAt: '2026-12-14T10:00:00.000Z',
      answerText: answerRound2,
      sources: [
        { title: 'Acme GitHub', url: 'https://github.com/acme/acmetool' },
        { title: 'RivalA', url: 'https://rival-a.example' },
      ],
      citations: [
        { title: 'Acme GitHub', url: 'https://github.com/acme/acmetool' },
        { title: 'RivalA', url: 'https://rival-a.example' },
      ],
    }),
  );
  submitAgentReview({
    action: 'submit_agent_review',
    projectId,
    captureId: 'cmp-r2',
    mention: 'yes',
    citation: 'yes',
    mentionQuote: 'AcmeTool provides local browser captures.',
    citationUrls: ['https://github.com/acme/acmetool'],
    recommendedCompetitors: [{ name: 'RivalA', url: 'https://rival-a.example' }],
    reason: 'Moved to #1 ahead of RivalA; only GitHub repo remains cited.',
  });

  const afterR2 = readAgentView({ project: projectId, view: 'overview' });
  assert.ok('comparison' in afterR2 && afterR2.comparison);
  assert.equal(afterR2.comparison.comparablePairs, 1);
  assert.equal(afterR2.comparison.totals.mention.unchanged, 1);
  assert.equal(afterR2.comparison.totals.websiteCitation.lost, 1);
  assert.equal(afterR2.comparison.totals.firstPick.gained, 1);
  assert.deepEqual(afterR2.comparison.removedOfficialUrls, ['https://acme.example/docs']);
  assert.equal(afterR2.comparison.items[0].websiteCitation, 'lost');
  assert.equal(afterR2.comparison.items[0].firstPick, 'gained');

  // Round 3: Ingest deferred unreviewed capture -> head flips to pending_review, clearing stale r1->r2 gain!
  await ingestAgentDeferredObservation(
    capturePayload(projectId, batch.batchId, qId, prompt, {
      captureId: 'cmp-r3-pending',
      recordedAt: '2026-12-18T10:00:00.000Z',
      answerText: answerRound2,
    }),
  );
  const afterR3Pending = readAgentView({ project: projectId, view: 'overview' });
  assert.ok('comparison' in afterR3Pending && afterR3Pending.comparison);
  assert.equal(afterR3Pending.comparison.comparablePairs, 0);
  assert.equal(afterR3Pending.comparison.headCounts.pendingReview, 1);
  assert.equal(afterR3Pending.comparison.totals.firstPick.gained, 0);
  assert.equal(afterR3Pending.comparison.items[0].headState, 'pending_review');
  assert.equal(fetchCalls, 0);
});
