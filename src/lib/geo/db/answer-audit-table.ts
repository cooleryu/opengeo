import type Database from 'better-sqlite3';

/**
 * Shared DDL for `opengeo_answer_audits`, used by the fresh schema and by the in-place upgrade.
 * `recommended_competitors_json` is nullable: NULL = competitors never reviewed (legacy fallback
 * may scrape cited sources), '[]' = a model/agent review that named no competitors.
 */
export function answerAuditTableSql(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    observation_id TEXT NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
    mention TEXT NOT NULL CHECK (mention IN ('yes', 'no', 'unknown')),
    citation TEXT NOT NULL CHECK (citation IN ('yes', 'no', 'unknown')),
    mention_evidence TEXT NOT NULL,
    citation_evidence TEXT NOT NULL,
    official_urls_json TEXT NOT NULL DEFAULT '[]',
    recommended_competitors_json TEXT,
    answer_complete INTEGER NOT NULL CHECK (answer_complete IN (0, 1)),
    analysis_status TEXT CHECK (
      analysis_status IS NULL OR analysis_status IN ('complete', 'needs_review', 'failed', 'not_applicable')
    ),
    method TEXT CHECK (method IS NULL OR method IN ('model', 'legacy', 'unavailable', 'agent')),
    analysis_model TEXT,
    reasoning_effort TEXT,
    limitations_json TEXT NOT NULL DEFAULT '[]',
    reviewed_at TEXT,
    audited_at TEXT NOT NULL,
    FOREIGN KEY (project_id, observation_id) REFERENCES opengeo_observations(project_id, id) ON DELETE CASCADE
  );`;
}

// Columns an older table may lack get a neutral value instead of failing the upgrade.
const COLUMN_FALLBACKS: Record<string, string> = {
  is_current: '1',
  official_urls_json: "'[]'",
  recommended_competitors_json: 'NULL',
  analysis_status: 'NULL',
  method: 'NULL',
  analysis_model: 'NULL',
  reasoning_effort: 'NULL',
  limitations_json: "'[]'",
  reviewed_at: 'NULL',
};
const COLUMNS = [
  'id', 'project_id', 'observation_id', 'is_current', 'mention', 'citation', 'mention_evidence',
  'citation_evidence', 'official_urls_json', 'recommended_competitors_json', 'answer_complete',
  'analysis_status', 'method', 'analysis_model', 'reasoning_effort', 'limitations_json', 'reviewed_at', 'audited_at',
];

function currentTableSql(db: Database.Database): string | undefined {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'opengeo_answer_audits'")
    .get() as { sql?: string } | undefined;
  return row?.sql;
}

const needsUpgrade = (sql: string | undefined): boolean => Boolean(sql && !sql.includes("'agent'"));

/**
 * Older databases restrict `method` to model/legacy/unavailable and force
 * `recommended_competitors_json NOT NULL DEFAULT '[]'`. Rebuild once (idempotent) so agent
 * verdicts are accepted and "not reviewed" stays distinct from "reviewed, none". Before this
 * upgrade no writer stored an explicit empty list, so every old '[]' becomes NULL.
 */
export function upgradeAnswerAuditTable(db: Database.Database): void {
  if (!needsUpgrade(currentTableSql(db))) return;
  const standalone = !db.inTransaction;
  if (standalone) db.pragma('foreign_keys = OFF');
  try {
    const rebuild = db.transaction(() => {
      if (!needsUpgrade(currentTableSql(db))) return; // Another connection finished first.
      const existing = new Set(
        (db.prepare("PRAGMA table_info('opengeo_answer_audits')").all() as Array<{ name: string }>).map(
          (column) => column.name,
        ),
      );
      const select = COLUMNS.map((column) => {
        if (column === 'recommended_competitors_json') {
          return existing.has(column) ? "NULLIF(recommended_competitors_json, '[]')" : 'NULL';
        }
        return existing.has(column) ? column : (COLUMN_FALLBACKS[column] ?? 'NULL');
      });
      db.exec('DROP TABLE IF EXISTS new_opengeo_answer_audits;');
      db.exec(answerAuditTableSql('new_opengeo_answer_audits'));
      db.exec(`INSERT INTO new_opengeo_answer_audits (${COLUMNS.join(', ')})
        SELECT ${select.join(', ')} FROM opengeo_answer_audits;`);
      db.exec('DROP TABLE opengeo_answer_audits;');
      db.exec('ALTER TABLE new_opengeo_answer_audits RENAME TO opengeo_answer_audits;');
    });
    if (standalone) rebuild.immediate();
    else rebuild();
  } finally {
    if (standalone) db.pragma('foreign_keys = ON');
  }
}
