import './test-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classifyCitedChannel,
  formatWriterTargetQuestions,
  loadActiveQuestionsWithPlanMeta,
  normalizeUrlMeta,
  pickUnifiedEntityKey,
} from './citation-classifier';
import {
  buildCompactCitationSummary,
  buildOptimizationStrategicBrief,
  buildOutreachDraftPayload,
  formatCitationLandscapeForContext,
} from './citation-landscape';
import { ensureProjectRelationalData, withProjectDb } from './db';
import { synthesizeProjectContextMarkdown } from './project-context';
import { createProjectOnboarding } from './project-onboarding-store';
import { withGeoProject } from './projects';

const originalDataDir = process.env.DATA_DIR;
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-citation-landscape-test-'));
process.env.DATA_DIR = testDataDir;

test.after(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

test('classifyCitedChannel separates all 5 channel types across GEO and non-GEO industries', () => {
  const roots = new Set(['peec.ai', 'tryprofound.com', 'captivateiq.com']);

  // Open self-serve channels (video, community, directories, awesome lists)
  assert.equal(classifyCitedChannel('https://www.youtube.com/watch?v=abc123', 'YouTube · Demo', roots), 'open_channel');
  assert.equal(classifyCitedChannel('https://www.reddit.com/r/sales/comments/123/best_commission_tool/', 'Reddit', roots), 'open_channel');
  assert.equal(classifyCitedChannel('https://www.g2.com/products/captivateiq/competitors/alternatives', 'G2', roots), 'open_channel');
  assert.equal(classifyCitedChannel('https://github.com/deeflect/awesome-geo', 'Awesome GEO', roots), 'open_channel');
  assert.equal(classifyCitedChannel('https://mcpmarket.com/server/open-geo', 'Open Geo', roots), 'open_channel');

  // Direct competitor open-source repos
  assert.equal(classifyCitedChannel('https://github.com/elmohq/elmo', 'GitHub repository', roots), 'direct_competitor_repo');
  assert.equal(classifyCitedChannel('https://github.com/AI2HU/gego', 'Gego', roots), 'direct_competitor_repo');

  // High-authority editorial / mega-platform sources
  assert.equal(classifyCitedChannel('https://www.semrush.com/blog/how-to-track-your-chatgpt-visibility/', 'Semrush', roots), 'authority_editorial');
  assert.equal(classifyCitedChannel('https://en.wikipedia.org/wiki/Sales_commission', 'Wikipedia', roots), 'authority_editorial');
  assert.equal(classifyCitedChannel('https://blog.hubspot.com/sales/commission-software', 'HubSpot', roots), 'authority_editorial');
  assert.equal(classifyCitedChannel('https://zapier.com/blog/best-ai-visibility-tool/', 'Zapier', roots), 'authority_editorial');

  // Direct commercial competitor sites (even on deep product/feature pages when domain is in roots)
  assert.equal(classifyCitedChannel('https://peec.ai/', 'Peec AI', roots), 'direct_competitor_site');
  assert.equal(classifyCitedChannel('https://www.tryprofound.com/features/answer-engine-insights/competitors', 'Profound', roots), 'direct_competitor_site');
  assert.equal(classifyCitedChannel('https://www.captivateiq.com/pricing', 'CaptivateIQ Pricing', roots), 'direct_competitor_site');

  // Independent third-party roundups & comparison blogs
  assert.equal(classifyCitedChannel('https://www.sitepoint.com/best-profound-ai-alternatives/', 'Profound AI Alternatives', roots), 'third_party_roundup');
  assert.equal(classifyCitedChannel('https://www.ansvisor.com/blog/open-source-aeo-geo-tools-for-ai-visibility', 'ansvisor.com', roots), 'third_party_roundup');
  assert.equal(classifyCitedChannel('https://www.selecthub.com/sales-commission/best-commission-software/', 'Best Commission Software', roots), 'third_party_roundup');
  assert.equal(classifyCitedChannel('https://senso.ai/prompts-content/how-to-track-llm-mentions-of-my-brand', 'senso.ai', roots), 'third_party_roundup');
});

test('normalizeUrlMeta preserves YouTube video IDs and pickUnifiedEntityKey merges vendor domain variants safely', () => {
  const yt = normalizeUrlMeta('https://www.youtube.com/watch?v=OGfXxYe-FKA&t=30');
  assert.equal(yt?.url, 'https://www.youtube.com/watch?v=OGfXxYe-FKA');

  const stems = new Set(['profound', 'peec', 'getapp']);
  assert.equal(pickUnifiedEntityKey('tryprofound.com', 'direct_competitor_site', null, stems).key, 'site:profound');
  assert.equal(pickUnifiedEntityKey('profound.io', 'direct_competitor_site', null, stems).key, 'site:profound');
  assert.equal(pickUnifiedEntityKey('getapp.com', 'direct_competitor_site', null, stems).key, 'site:getapp');
});

test('buildOptimizationStrategicBrief scopes strictly to active batch_id and AI answers, excludes Google organic web_search rows, and does not query opengeo_deliverables', () => {
  const created = createProjectOnboarding({
    kind: 'repository',
    url: 'https://github.com/acme/acmetrack',
    targetLanguage: 'en',
    uiLanguage: 'en',
    notes: 'Telemetry tracker for small engineering teams.',
  });
  const projectId = created.project.id;

  withGeoProject(projectId, () => {
    withProjectDb(projectId, (db, id) => {
      ensureProjectRelationalData(id, db);
      const activeBatchId = 'batch-active-2';
      const staleBatchId = 'batch-stale-1';
      const now = '2026-11-22T00:00:00.000Z';
      const later = '2026-11-23T00:00:00.000Z';
      const older = '2026-11-01T00:00:00.000Z';

      db.prepare('DELETE FROM opengeo_answer_audits WHERE project_id = ?').run(id);
      db.prepare('DELETE FROM opengeo_observations WHERE project_id = ?').run(id);
      db.prepare('DELETE FROM opengeo_questions WHERE project_id = ?').run(id);
      db.prepare('UPDATE opengeo_projects SET active_batch_id = ? WHERE id = ?').run(activeBatchId, id);

      // Seed a legacy row in opengeo_optimization_runs + opengeo_deliverables to prove citation-landscape never queries it.
      db.prepare(
        `INSERT INTO opengeo_optimization_runs (id, project_id, mode, status, created_at, updated_at)
         VALUES ('legacy-run-1', ?, 'focus', 'completed', ?, ?)`,
      ).run(id, older, older);
      db.prepare(
        `INSERT INTO opengeo_deliverables
          (id, project_id, run_id, priority, kind, format, status, title, destination, created_at, updated_at)
         VALUES ('legacy-deliv-1', ?, 'legacy-run-1', 1, 'new_content', 'rich_markdown', 'applied', 'Legacy Guide', 'docs/legacy.md', ?, ?)`,
      ).run(id, older, older);

      const insertQ = db.prepare(
        `INSERT INTO opengeo_questions (id, project_id, batch_id, status, decision, category, query_zh, query_en, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'search_now', ?, ?, ?, ?, ?, ?)`,
      );
      insertQ.run('q-brand', id, activeBatchId, 'active', 'brand', 'AcmeTrack 是什么？', 'What is AcmeTrack?', 1, now, now);
      insertQ.run('q-comp', id, activeBatchId, 'active', 'comparison', 'AcmeTrack 竞品替代？', 'What are the best alternatives to BigVendor?', 2, now, now);
      insertQ.run('q-arch', id, activeBatchId, 'archived', 'problem', '旧问题', 'Archived old question', 3, older, older);
      insertQ.run('q-other-batch', id, staleBatchId, 'active', 'problem', '其他批次问题', 'Other batch question', 4, older, older);

      db.exec(
        'CREATE TABLE IF NOT EXISTS geo_question_plans (seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, plan_id TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL)',
      );
      db.prepare(
        'INSERT INTO geo_question_plans (project_id, plan_id, revision, payload, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(
        id,
        `${id}-plan`,
        1,
        JSON.stringify({
          candidates: [
            {
              id: 'q-brand',
              tactic: 'brand-check',
              demandStatus: 'unverified',
              fanoutQueries: ['acmetrack github', 'acmetrack features'],
            },
            {
              id: 'q-comp',
              tactic: 'competitor-intercept',
              demandStatus: 'search-backed',
              fanoutQueries: ['bigvendor pricing', 'open source bigvendor alternatives', 'bigvendor vs rival'],
              demandSignals: [{ keyword: 'bigvendor alternatives', searchVolume: 640, cpc: 32.5, kd: 11 }],
            },
          ],
        }),
        now,
      );

      const insertObs = db.prepare(
        `INSERT INTO opengeo_observations
          (id, project_id, batch_id, question_id, engine, language, entry_type, query_text, recorded_at, collected_at, status, summary, conditions_text, sources_json, evidence_path, answer_path, created_at)
         VALUES (?, ?, ?, ?, ?, 'en', ?, ?, ?, ?, 'not_observed', ?, 'test', ?, '', NULL, ?)`,
      );
      const insertAudit = db.prepare(
        `INSERT INTO opengeo_answer_audits
          (project_id, observation_id, is_current, mention, citation, mention_evidence, citation_evidence, answer_complete, audited_at)
         VALUES (?, ?, 1, 'no', 'no', ?, 'No owned URL', 1, ?)`,
      );

      // 1. Stale older observation inside active batch (deduplicated out by seq DESC)
      insertObs.run(
        'obs-comp-old',
        id,
        activeBatchId,
        'q-comp',
        'google',
        'web_answer',
        'What are the best alternatives to BigVendor?',
        older,
        older,
        'Old answer citing stale site',
        JSON.stringify([{ title: 'Stale Old Site', url: 'https://staleoldsite.example/post' }]),
        older,
      );
      insertAudit.run(id, 'obs-comp-old', 'Old stale evidence', older);

      // 2. Active-batch Google AI Overview answer
      insertObs.run(
        'obs-comp-google',
        id,
        activeBatchId,
        'q-comp',
        'google',
        'web_answer',
        'What are the best alternatives to BigVendor?',
        now,
        now,
        'Compares BigVendor alternatives using Reddit and indie roundups',
        JSON.stringify([
          { title: 'BigVendor Alternatives Guide', url: 'https://indiecompare.io/blog/bigvendor-alternatives' },
          { title: 'Reddit · r/devops', url: 'https://www.reddit.com/r/devops/comments/abc/bigvendor_alternatives/' },
          { title: 'Semrush Guide', url: 'https://www.semrush.com/blog/monitoring-guide/' },
          { title: 'YouTube Demo', url: 'https://www.youtube.com/watch?v=demo123' },
        ]),
        now,
      );
      insertAudit.run(id, 'obs-comp-google', 'Lists RivalX and BigVendor', now);

      // 3. Active-batch ChatGPT api_answer (verifies both web_answer and api_answer are included)
      insertObs.run(
        'obs-comp-chatgpt',
        id,
        activeBatchId,
        'q-comp',
        'chatgpt',
        'api_answer',
        'What are the best alternatives to BigVendor?',
        now,
        now,
        'Recommends BigVendor and open-source RivalRepo',
        JSON.stringify([
          { title: 'Visit BigVendor', url: 'https://trybigvendor.com/' },
          { title: 'Website', url: 'https://bigvendor.io/' },
          { title: 'GitHub repository', url: 'https://github.com/rivalorg/rival-tracker' },
        ]),
        now,
      );
      insertAudit.run(id, 'obs-comp-chatgpt', 'Recommends BigVendor and rivalorg/rival-tracker', now);

      // 4. Newer Google organic web_search row in active batch (MUST NOT shadow web_answer or leak blue links!)
      insertObs.run(
        'obs-comp-google-organic',
        id,
        activeBatchId,
        'q-comp',
        'google',
        'web_search',
        'What are the best alternatives to BigVendor?',
        later,
        later,
        'Saved 10 organic search results without AI Overview',
        JSON.stringify([
          { title: 'Organic Blue Link Leak', url: 'https://organic-serp-leak.example/blog/top-tools' },
          { title: 'Reddit · r/devops', url: 'https://www.reddit.com/r/devops/comments/abc/bigvendor_alternatives/' },
        ]),
        later,
      );

      // 5. Observation from a stale non-active batch_id on active question q-comp (MUST NOT leak!)
      insertObs.run(
        'obs-stale-batch',
        id,
        staleBatchId,
        'q-comp',
        'chatgpt',
        'web_answer',
        'What are the best alternatives to BigVendor?',
        later,
        later,
        'Stale batch answer that must be excluded',
        JSON.stringify([{ title: 'Stale Batch Domain', url: 'https://stale-batch-leak.example/blog/guide' }]),
        later,
      );

      // 6. Active-batch brand question showing homonym confusion + a separate organic web_search row on brand question
      insertObs.run(
        'obs-brand-google',
        id,
        activeBatchId,
        'q-brand',
        'google',
        'web_answer',
        'What is AcmeTrack?',
        now,
        now,
        'Describes another project named AcmeTrack Logistics',
        JSON.stringify([{ title: 'AcmeTrack Logistics Directory', url: 'https://www.g2.com/products/acmetrack-logistics' }]),
        now,
      );
      insertAudit.run(id, 'obs-brand-google', 'Describes another project with the same name', now);

      insertObs.run(
        'obs-brand-chatgpt-organic',
        id,
        activeBatchId,
        'q-brand',
        'chatgpt',
        'web_search',
        'What is AcmeTrack?',
        later,
        later,
        'Non-AI search row',
        JSON.stringify([{ title: 'Non-AI Search Row', url: 'https://non-ai-search-leak.example/' }]),
        later,
      );

      // 7. Archived question observation
      insertObs.run(
        'obs-archived',
        id,
        activeBatchId,
        'q-arch',
        'google',
        'web_answer',
        'Archived old question',
        older,
        older,
        'Archived observation',
        JSON.stringify([{ title: 'Ghost Archived Page', url: 'https://ghost-archived.example/guide' }]),
        older,
      );
    });

    const brief = buildOptimizationStrategicBrief(projectId, { targetLanguage: 'en' });
    assert.equal(brief.coverage.totalQuestions, 2);
    assert.equal(brief.coverage.measuredAnswers, 3);
    assert.equal(brief.coverage.brand.homonymRisk, true);
    assert.deepEqual(
      brief.alreadyShipped.recentShippedDeliverables,
      [],
      'must not query opengeo_deliverables for shipped docs',
    );

    assert.ok(brief.citationLandscape.openChannel.some((c) => c.label === 'youtube.com'));
    assert.ok(brief.citationLandscape.openChannel.some((c) => c.label === 'reddit.com'));
    assert.ok(brief.citationLandscape.authorityEditorial.some((c) => c.label === 'semrush.com'));
    assert.ok(brief.citationLandscape.thirdPartyRoundups.some((c) => c.label === 'indiecompare.io'));
    assert.ok(brief.citationLandscape.directCompetitorRepos.some((c) => c.label === 'rivalorg/rival-tracker'));

    const bigVendor = brief.citationLandscape.directCompetitorSites.find((c) => c.label === 'bigvendor');
    assert.ok(bigVendor);
    assert.equal(bigVendor.domains.length, 2);

    const serializedLandscape = JSON.stringify(brief.citationLandscape);
    assert.equal(serializedLandscape.includes('organic-serp-leak.example'), false, 'Google web_search rows must not leak');
    assert.equal(serializedLandscape.includes('non-ai-search-leak.example'), false, 'web_search rows must not count as AI answers');
    assert.equal(serializedLandscape.includes('stale-batch-leak.example'), false, 'non-active batch_id rows must not leak');
    assert.equal(serializedLandscape.includes('ghost-archived.example'), false);
    assert.equal(serializedLandscape.includes('staleoldsite.example'), false);

    const compRow = brief.questionMatrix.find((q) => q.questionId === 'q-comp');
    assert.equal(compRow?.tactic, 'competitor-intercept');
    assert.equal(compRow?.demandStrength, 'strong');
    assert.equal(compRow?.ownedContentWedge, 'competitor_comparison');
    assert.deepEqual(compRow?.fanoutQueries, [
      'bigvendor pricing',
      'open source bigvendor alternatives',
      'bigvendor vs rival',
    ]);

    const ctxLines = formatCitationLandscapeForContext(brief).join('\n');
    assert.ok(ctxLines.includes('### Direct Competitors'));
    assert.ok(ctxLines.includes('### High-Authority Editorial Sources Cited'));
    assert.ok(ctxLines.includes('### Open Community, Video & Directory Channels Cited'));
    assert.equal(ctxLines.includes('organic-serp-leak.example'), false);

    const synthesizedContext = synthesizeProjectContextMarkdown(projectId);
    assert.ok(synthesizedContext.includes('## Observed AI-Cited Competitors & External Sources'));
    assert.ok(synthesizedContext.includes('indiecompare.io'));
    assert.equal(synthesizedContext.includes('organic-serp-leak.example'), false);
    assert.equal(synthesizedContext.includes('stale-batch-leak.example'), false);

    const compact = buildCompactCitationSummary(projectId, 'en');
    assert.ok(compact.thirdPartyRoundups.some((item) => item.label === 'indiecompare.io'));

    const enrichedQs = loadActiveQuestionsWithPlanMeta(projectId);
    assert.equal(enrichedQs.length, 2);
    const formattedWriterQs = formatWriterTargetQuestions(enrichedQs, 'en');
    assert.equal(formattedWriterQs.length, 2);

    const outreachPayload = buildOutreachDraftPayload(
      projectId,
      {
        title: 'Reddit · r/devops',
        targetUrl: 'https://www.reddit.com/r/devops/comments/abc/bigvendor_alternatives/',
      },
      {
        name: 'AcmeTrack',
        description: 'Telemetry tracker.',
        repositoryUrl: 'https://github.com/acme/acmetrack',
        siteUrl: 'https://acmetrack.dev',
      },
      '# AcmeTrack Fact Sheet',
    );
    assert.ok(outreachPayload.buyerPromptsCitingThisThread?.[0]?.includes('What are the best alternatives to BigVendor?'));
    assert.ok(
      outreachPayload.aiAnswerExcerpts?.[0]?.includes('Lists RivalX and BigVendor'),
      'outreach excerpts must read the AI web_answer row, not the newer organic web_search row',
    );
  });
});
