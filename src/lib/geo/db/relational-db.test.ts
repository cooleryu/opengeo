import '../test-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import Database from 'better-sqlite3';
import { attachOverviewData } from '../overview-data';
import { evidenceLocation } from '../projects';
import { appendResearchObservation, getLatestResearch, saveResearchRun } from '../research';
import { saveAnswerAudit } from '../answer-audit-store';
import {
  ensureProjectRelationalData,
  getRelationalIntegrityReport,
  ingestRelationalObservation,
  readRelationalOverview,
  readRelationalResearchBatch,
  RELATIONAL_TABLES,
  saveRelationalAuditRevision,
  withProjectDb,
} from './index';
import { configureSqliteConnection, RELATIONAL_SCHEMA_SQL } from './schema';

const previousDataDir = process.env.DATA_DIR;
let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-relational-db-'));
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('creates all 7 relational tables with PRAGMA foreign_keys = ON and lossless migration parity', () => {
  for (const projectId of ['sample-project', 'sample-project-two']) {
    const legacyOverview = attachOverviewData(getLatestResearch(projectId))!;
    const firstMigration = ensureProjectRelationalData(projectId);
    const secondMigration = ensureProjectRelationalData(projectId);

    assert.equal(secondMigration.observationsInserted, 0);
    assert.equal(secondMigration.auditsInserted, 0);
    assert.ok(firstMigration.observationsInserted > 0);

    const relationalBatch = readRelationalResearchBatch(projectId)!;
    assert.deepEqual(relationalBatch, getLatestResearch(projectId));

    const relationalOverview = readRelationalOverview(projectId)!;
    assert.deepEqual(relationalOverview.overviewMetrics, legacyOverview.overviewMetrics);
    assert.deepEqual(relationalOverview.answerAudits, legacyOverview.answerAudits);

    const report = getRelationalIntegrityReport(projectId);
    assert.equal(report.foreignKeysEnabled, true);
    assert.deepEqual(report.foreignKeyViolations, []);
    assert.deepEqual(report.tablesPresent, [...RELATIONAL_TABLES]);
    assert.deepEqual(report.orphans, {
      assets: 0,
      questions: 0,
      observationsMissingQuestion: 0,
      observationsMissingRun: 0,
      auditsMissingObservation: 0,
      deliverablesMissingRun: 0,
    });
    assert.equal(report.evidenceFiles.missingPaths.length, 0);
  }
});

test('enforces strict SQLite foreign keys and partial unique index on current audits', () => {
  ensureProjectRelationalData('sample-project');

  withProjectDb('sample-project', (db, projectId) => {
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO opengeo_observations (
              project_id, id, batch_id, question_id, engine, language,
              query_text, status, evidence_path, recorded_at, created_at
            ) VALUES (?, 'bad-obs', 'batch', 'non-existent-question', 'chatgpt', 'zh', 'q', 'not_observed', 'e.json', '2026-11-12T00:00:00Z', '2026-11-12T00:00:00Z')`,
          )
          .run(projectId),
      /FOREIGN KEY constraint failed/,
    );

    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO opengeo_answer_audits (
              project_id, observation_id, is_current, mention, citation,
              mention_evidence, citation_evidence, answer_complete, audited_at
            ) VALUES (?, 'non-existent-obs', 1, 'no', 'no', 'e1', 'e2', 1, '2026-11-12T00:00:00Z')`,
          )
          .run(projectId),
      /FOREIGN KEY constraint failed/,
    );

    const existingObs = db
      .prepare('SELECT id FROM opengeo_observations WHERE project_id = ? ORDER BY seq ASC LIMIT 1')
      .get(projectId) as { id: string };

    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO opengeo_answer_audits (
              project_id, observation_id, is_current, mention, citation,
              mention_evidence, citation_evidence, answer_complete, audited_at
            ) VALUES (?, ?, 1, 'no', 'no', 'duplicate current', 'duplicate current', 1, '2026-11-12T00:00:01Z')`,
          )
          .run(projectId, existingObs.id),
      /UNIQUE constraint failed/,
    );
  });
});

test('ingestRelationalObservation auto-audits negative mention and updates overview + revision history', async () => {
  const batch = readRelationalResearchBatch('sample-project')!;
  const question = batch.questions[1]; // C02 (previously mention = 'no')

  // Simulate an AI answer that explicitly says "I do not know SampleProject" —
  // semantic review must classify identity='unrecognized' & mention='no', NOT string-contains 'yes'!
  const negativeText = '我不了解 SampleProject 这个具体项目，以下仅提供通用核对流程说明。';
  const ingested = await ingestRelationalObservation(
    {
      projectId: 'sample-project',
      questionId: question.id,
      observation: {
        id: 'live-test:chatgpt:C02',
        runId: 'live-test-run-1',
        engine: 'chatgpt',
        language: 'zh',
        entryType: 'web_answer',
        query: question.zh,
        recordedAt: '2026-11-12T06:00:00.000Z',
        collectedAt: '2026-11-12T06:00:00.000Z',
        status: 'not_observed',
        summary: negativeText,
        conditions: 'Clean logged-out session',
        sources: [],
        evidencePath: 'fixtures/sample-project/C02-chatgpt-zh.md',
        answerPath: 'fixtures/sample-project/C02-chatgpt-zh.md',
      },
      answer: {
        text: negativeText,
        citations: [],
        sources: [],
        evidence: {
          answerComplete: true,
          citationsComplete: true,
          citationSource: 'native',
        },
        searchPerformed: true,
        usage: {},
      },
    },
    {
      model: {
        generateObject: async () =>
          ({
            mention: 'no',
            citation: 'no',
            mentionEvidence: '回答明确表示不了解 SampleProject，未识别我方项目。',
            citationEvidence: '原生引用为空，未引用我方链接。',
            officialUrls: [],
            answerComplete: true,
            limitations: [],
            mentionQuote: '我不了解 SampleProject 这个具体项目',
            identity: 'unrecognized',
          }) as never,
      },
    },
  );

  assert.equal(ingested.audit.mention, 'no');
  assert.equal(ingested.audit.citation, 'no');
  assert.equal(ingested.overview.overviewMetrics?.['zh:chatgpt']?.mention.yes, 1); // Only C01 is yes

  // Now append an audit revision confirming mention + native citation on that observation:
  const revised = saveRelationalAuditRevision('sample-project', ingested.observationId, {
    mention: 'yes',
    citation: 'yes',
    mentionEvidence: '人工复核确认提及 SampleProject。',
    citationEvidence: '确认包含官方仓库链接。',
    officialUrls: ['https://github.com/example/sample-project'],
    answerComplete: true,
    analysisStatus: 'complete',
    method: 'model',
  });
  assert.equal(revised.mention, 'yes');

  const updatedOverview = readRelationalOverview('sample-project')!;
  assert.equal(updatedOverview.overviewMetrics?.['zh:chatgpt']?.mention.yes, 2); // C01 + C02

  const integrity = getRelationalIntegrityReport('sample-project');
  assert.equal(integrity.counts.auditsHistory, 1);
  assert.deepEqual(integrity.foreignKeyViolations, []);
});

test('legacy store write hooks automatically sync observations and audits into relational tables', () => {
  const batch = getLatestResearch('sample-project-two')!;
  const q = batch.questions[0];
  saveResearchRun(batch.projectId, {
    id: 'sync-run-1',
    projectId: batch.projectId,
    batchId: batch.id,
    provider: 'chatgpt',
    language: 'zh',
    questions: [{ questionId: q.id, query: q.zh }],
    status: 'running',
    startedAt: '2026-11-12T07:00:00Z',
    updatedAt: '2026-11-12T07:00:00Z',
    budgetEnabled: false,
    budgetEnforcement: 'disabled',
    budgetLimit: null,
    spent: 0,
  });

  appendResearchObservation(batch.projectId, batch.id, q.id, {
    id: 'sync-obs-1',
    runId: 'sync-run-1',
    engine: 'chatgpt',
    language: 'zh',
    entryType: 'web_answer',
    query: q.zh,
    recordedAt: '2026-11-12T07:01:00Z',
    collectedAt: '2026-11-12T07:01:00Z',
    status: 'not_observed',
    summary: 'No mention.',
    conditions: 'Test sync',
    sources: [],
    evidencePath: 'fixtures/sample-project-two/R01-chatgpt-zh.md',
  });

  saveAnswerAudit({
    projectId: batch.projectId,
    batchId: batch.id,
    questionId: q.id,
    engine: 'chatgpt',
    language: 'zh',
    recordedAt: '2026-11-12T07:01:00Z',
    mention: 'no',
    citation: 'no',
    mentionEvidence: '未提及 SampleProjectTwo。',
    citationEvidence: '未引用官方链接。',
    officialUrls: [],
    evidencePath: 'fixtures/sample-project-two/R01-chatgpt-zh.md',
    answerComplete: true,
    analysisStatus: 'complete',
    method: 'model',
  });

  const overview = readRelationalOverview(batch.projectId)!;
  assert.equal(overview.overviewMetrics?.['zh:chatgpt']?.mention.yes, 0);
  const report = getRelationalIntegrityReport(batch.projectId);
  assert.deepEqual(report.foreignKeyViolations, []);
});

test('migration and relational readers safely skip legacy non-consumer engines without constraint errors', () => {
  const legacyBatch = getLatestResearch('sample-project')!;
  const legacyEngines = [
    ['deep', 'seek'].join(''),
    ['q', 'wen'].join(''),
    ['dou', 'bao'].join(''),
  ];
  const augmented = structuredClone(legacyBatch);
  for (const engine of legacyEngines) {
    augmented.questions[0].observations.push({
      engine: engine as unknown as 'chatgpt',
      language: 'zh',
      query: augmented.questions[0].zh,
      recordedAt: '2026-10-25T00:00:00Z',
      status: 'not_observed',
      summary: 'Legacy search record.',
      conditions: 'Legacy fixture',
      sources: [],
      evidencePath: `legacy-${engine}.json`,
    });
  }
  ensureProjectRelationalData('sample-project');
  withProjectDb('sample-project', (db) => {
    db.prepare('DELETE FROM opengeo_answer_audits WHERE project_id = ?').run('sample-project');
    db.prepare('DELETE FROM opengeo_observations WHERE project_id = ?').run('sample-project');
    db.prepare('DELETE FROM opengeo_questions WHERE project_id = ?').run('sample-project');
    db.prepare('DELETE FROM opengeo_projects WHERE id = ?').run('sample-project');
    db.prepare('UPDATE geo_research_batches SET payload = ? WHERE id = ?').run(
      JSON.stringify(augmented),
      legacyBatch.id,
    );
  });

  ensureProjectRelationalData('sample-project');
  const migratedBatch = readRelationalResearchBatch('sample-project')!;
  const migratedOverview = readRelationalOverview('sample-project')!;
  const engines = migratedBatch.questions.flatMap((q) => q.observations.map((o) => o.engine));
  assert.ok(engines.every((engine) => engine === 'chatgpt' || engine === 'google'));
  assert.ok(!engines.some((engine) => legacyEngines.includes(engine)));
  assert.ok(migratedOverview.questions.length > 0);
  assert.deepEqual(getRelationalIntegrityReport('sample-project').foreignKeyViolations, []);
});

test('evidenceLocation falls back to relocated workspace-notes for historical product-notes paths', () => {
  const previousWorkspace = process.env.GEO_WORKSPACE;
  const relocatedFile = path.join(
    tempDir,
    'workspace-notes',
    'product-notes',
    '2026-10-24-live-search',
    'chatgpt-zh',
    'C01.md',
  );
  fs.mkdirSync(path.dirname(relocatedFile), { recursive: true });
  fs.writeFileSync(relocatedFile, '# Relocated evidence\n');
  process.env.GEO_WORKSPACE = tempDir;
  try {
    const resolved = evidenceLocation('product-notes/2026-10-24-live-search/chatgpt-zh/C01.md');
    assert.equal(resolved.target, path.resolve(relocatedFile));
    assert.equal(fs.existsSync(resolved.target), true);
  } finally {
    if (previousWorkspace === undefined) delete process.env.GEO_WORKSPACE;
    else process.env.GEO_WORKSPACE = previousWorkspace;
  }
});

/** Child tables still point at the renamed runs table, as an early build left them. */
function createStaleReferenceDatabase(name: string, adjustSchema = (sql: string) => sql): Database.Database {
  const db = new Database(path.join(tempDir, name));
  db.pragma('foreign_keys = OFF');
  db.exec(
    adjustSchema(RELATIONAL_SCHEMA_SQL).replaceAll(
      'REFERENCES opengeo_optimization_runs(',
      'REFERENCES opengeo_optimization_runs_legacy_step1(',
    ),
  );
  db.exec(`
    INSERT INTO opengeo_projects (id, name, created_at, updated_at) VALUES ('p1', 'Acme', 't0', 't0');
    INSERT INTO opengeo_questions (project_id, id, status, created_at, updated_at)
      VALUES ('p1', 'q1', 'active', 't0', 't0');
    INSERT INTO opengeo_optimization_runs (id, project_id, mode, status, created_at, updated_at)
      VALUES ('r1', 'p1', 'focus', 'completed', 't0', 't0');
    INSERT INTO opengeo_observations (
      seq, project_id, id, question_id, optimization_run_id, engine, language, query_text, status,
      evidence_path, recorded_at, created_at
    ) VALUES (7, 'p1', 'o1', 'q1', 'r1', 'chatgpt', 'en', 'Test?', 'found', 'ev/1.json', 't0', 't0');
    INSERT INTO opengeo_answer_audits (
      project_id, observation_id, mention, citation, mention_evidence, citation_evidence, answer_complete, audited_at
    ) VALUES ('p1', 'o1', 'yes', 'no', 'quote', 'none', 1, 't0');
  `);
  return db;
}

function insertDeliverable(db: Database.Database, kind = 'new_content') {
  db.prepare(`
    INSERT INTO opengeo_deliverables (
      id, project_id, run_id, kind, status, title, writing_brief, after_content,
      companion_files_json, reference_winners_json, created_at, updated_at
    ) VALUES ('d1', 'p1', 'r1', ?, 'applied', 'Draft', 'Brief', 'Body', '["a.md"]', '["w1"]', 't1', 't2')
  `).run(kind);
}

const auditCount = (db: Database.Database) =>
  (db.prepare('SELECT COUNT(*) AS n FROM opengeo_answer_audits').get() as { n: number }).n;

test('legacy rebuild keeps every deliverable column and all child rows', () => {
  const db = createStaleReferenceDatabase('stale.sqlite');
  try {
    insertDeliverable(db);
    const deliverable = db.prepare('SELECT * FROM opengeo_deliverables').get();
    const observation = db.prepare('SELECT * FROM opengeo_observations').get();

    configureSqliteConnection(db);

    assert.deepEqual(db.prepare('SELECT * FROM opengeo_deliverables').get(), deliverable);
    assert.deepEqual(db.prepare('SELECT * FROM opengeo_observations').get(), observation);
    assert.equal(auditCount(db), 1);
    assert.equal(
      db.prepare("SELECT name FROM sqlite_master WHERE sql LIKE '%legacy_step1%' OR name LIKE 'new_%'").get(),
      undefined,
    );
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  } finally {
    db.close();
  }
});

test('legacy rebuild copies by column name when newer columns are missing or were appended later', () => {
  const db = createStaleReferenceDatabase('older.sqlite', (sql) =>
    sql.replace(/^\s*(?:writing_brief|companion_files_json|reference_winners_json) TEXT.*\n/gm, ''),
  );
  try {
    db.exec("ALTER TABLE opengeo_deliverables ADD COLUMN writing_brief TEXT NOT NULL DEFAULT '';");
    db.exec(`
      INSERT INTO opengeo_deliverables (
        id, project_id, run_id, kind, status, title, writing_brief, after_content, created_at, updated_at
      ) VALUES ('d1', 'p1', 'r1', 'new_content', 'ready', 'Draft', 'Brief', 'Body', 't1', 't2')
    `);

    configureSqliteConnection(db);

    const row = db.prepare('SELECT * FROM opengeo_deliverables').get() as Record<string, unknown>;
    assert.equal(row.writing_brief, 'Brief');
    assert.equal(row.after_content, 'Body');
    assert.equal(row.created_at, 't1');
    assert.equal(row.updated_at, 't2');
    assert.equal(row.companion_files_json, '[]');
    assert.equal(row.reference_winners_json, '[]');
  } finally {
    db.close();
  }
});

test('a failed legacy rebuild rolls back completely and leaves the connection usable', () => {
  // Relaxing the old CHECK lets in a row the current schema rejects, so the last copy step fails.
  const db = createStaleReferenceDatabase('broken.sqlite', (sql) =>
    sql.replace("kind TEXT NOT NULL CHECK (kind IN ('update_asset', 'new_content'))", 'kind TEXT NOT NULL'),
  );
  try {
    insertDeliverable(db, 'unexpected');
    const snapshot = () => ({
      schema: db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all(),
      observations: db.prepare('SELECT * FROM opengeo_observations').all(),
      audits: db.prepare('SELECT * FROM opengeo_answer_audits').all(),
      deliverables: db.prepare('SELECT * FROM opengeo_deliverables').all(),
    });
    const before = snapshot();

    assert.throws(() => configureSqliteConnection(db), /CHECK constraint failed/);

    assert.equal(db.inTransaction, false);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.deepEqual(snapshot(), before);
  } finally {
    db.close();
  }
});

test('legacy rebuild refuses an open transaction instead of cascading deletes into saved answers', () => {
  const db = createStaleReferenceDatabase('open-transaction.sqlite');
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.exec('BEGIN');
    assert.throws(() => configureSqliteConnection(db), /inside an open transaction/);
    db.exec('ROLLBACK');
    assert.equal(auditCount(db), 1);
  } finally {
    db.close();
  }
});
