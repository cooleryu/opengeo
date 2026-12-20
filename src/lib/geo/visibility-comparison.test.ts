import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeTileStatus } from '../../components/geo/project-overview/overview-format';
import { buildSituationVerdict } from '../../components/geo/project-overview/situation-verdict';
import type { AnswerAuditRecord, AuditedResearchRow } from './overview-metrics';
import type { ResearchBatch, ResearchObservation, ResearchQuestion } from './research-types';
import { buildVisibilityComparison, isContaminatedObservation } from './visibility-comparison';

const PROJECT = {
  name: 'AcmeGeo',
  siteUrl: 'https://acmegeo.com',
  repositoryUrl: 'https://github.com/acme/acmegeo',
};

function makeObs(overrides: Partial<ResearchObservation> & { id: string }): ResearchObservation {
  return {
    engine: 'chatgpt',
    entryType: 'web_answer',
    language: 'en',
    query: 'What are the best open-source AI search visibility tools?',
    recordedAt: '2026-12-10T10:00:00Z',
    status: 'not_observed',
    summary: '1. Otterly.AI and 2. Peec AI.',
    conditions: JSON.stringify({ mode: 'search', loginState: 'signed_out' }),
    sources: [],
    evidencePath: `ev/${overrides.id}.json`,
    answerPath: `ev/${overrides.id}.md`,
    ...overrides,
  };
}

function makeAudit(
  obs: ResearchObservation,
  questionId: string,
  overrides: Partial<AnswerAuditRecord> = {},
): AnswerAuditRecord {
  return {
    observationId: obs.id,
    projectId: 'p1',
    batchId: 'b1',
    questionId,
    engine: obs.engine,
    language: obs.language,
    recordedAt: obs.recordedAt,
    evidencePath: obs.answerPath ?? obs.evidencePath,
    answerComplete: true,
    analysisStatus: 'complete',
    method: 'agent',
    mention: 'no',
    citation: 'no',
    mentionEvidence: 'Not mentioned.',
    citationEvidence: 'Not cited.',
    officialUrls: [],
    recommendedCompetitors: [{ name: 'Otterly.AI', url: 'https://otterly.ai' }],
    ...overrides,
  };
}

function makeQuestion(
  id: string,
  en: string,
  observations: ResearchObservation[],
  category: ResearchQuestion['category'] = 'comparison',
): ResearchQuestion {
  return {
    id,
    category,
    en,
    zh: '',
    decision: 'search_now',
    valueReason: '',
    evidenceBasis: '',
    answerability: '',
    gaps: [],
    decisionReason: '',
    reviewPath: '',
    observations,
    diagnosis: { observed: '', hypothesis: '', nextStep: '' },
  };
}

function makeBatch(questions: ResearchQuestion[], answerAudits: AnswerAuditRecord[]): ResearchBatch {
  return {
    id: 'b1',
    projectId: 'p1',
    date: '2026-12-10',
    productSummary: '',
    contributionSummary: '',
    scopeNote: '',
    reportPath: '',
    sourceAuditPath: '',
    reviewPath: '',
    nextStep: '',
    questions,
    deferredQuestions: [],
    answerAudits,
  };
}

test('separates mention gain from websiteCitation loss when canonical siteUrl drops while GitHub repo citation stays', () => {
  const query = 'What are the best open-source AI search visibility tools?';
  const round1 = makeObs({
    id: 'browser:r1',
    recordedAt: '2026-12-10T10:00:00Z',
    summary: '1. Otterly.AI leads hosted monitoring.',
  });
  const round2 = makeObs({
    id: 'browser:r2',
    recordedAt: '2026-12-15T10:00:00Z',
    summary: '1. AcmeGeo leads local browser audits ahead of 2. Otterly.AI.',
  });

  const audit1 = makeAudit(round1, 'q1', {
    mention: 'no',
    citation: 'yes',
    officialUrls: ['https://acmegeo.com/docs', 'https://github.com/acme/acmegeo'],
    citationEvidence: 'Cited both website docs and GitHub repository.',
  });
  // Round 2: gained mention AND #1 pick, kept GitHub citation (citation === 'yes'!), BUT lost https://acmegeo.com!
  const audit2 = makeAudit(round2, 'q1', {
    mention: 'yes',
    citation: 'yes',
    mentionEvidence: 'Named first.\nQuote: 1. AcmeGeo leads local browser audits',
    officialUrls: ['https://github.com/acme/acmegeo', 'https://github.com/acme/acmegeo/releases'],
    citationEvidence: 'Cited GitHub repository only.',
  });

  const batch = makeBatch([makeQuestion('q1', query, [round1, round2])], [audit1, audit2]);
  const cmp = buildVisibilityComparison(batch, { language: 'en', project: PROJECT });

  assert.equal(cmp.comparablePairs, 1);
  assert.equal(cmp.hasHistory, true);
  const slot = cmp.slots[0];
  assert.equal(slot.headState, 'comparable');
  assert.equal(slot.mention, 'gained');
  assert.equal(slot.websiteCitation, 'lost');
  assert.equal(slot.firstPick, 'gained');
  assert.deepEqual(slot.removedOfficialUrls, ['https://acmegeo.com/docs']);
  assert.deepEqual(slot.addedOfficialUrls, ['https://github.com/acme/acmegeo/releases']);

  assert.equal(cmp.totals.mention.net, 1);
  assert.equal(cmp.totals.websiteCitation.net, -1);
  assert.equal(cmp.totals.firstPick.net, 1);
});

test('never displays stale prior gain when latest head is pending_review, contaminated, or non-AI web_search', () => {
  const query = 'Which tools verify ChatGPT citations locally?';
  const r1 = makeObs({ id: 'browser:r1', query, recordedAt: '2026-12-10T10:00:00Z' });
  const r2 = makeObs({
    id: 'browser:r2',
    query,
    recordedAt: '2026-12-12T10:00:00Z',
    summary: '1. AcmeGeo verifies ChatGPT citations locally.',
  });
  const a1 = makeAudit(r1, 'q1', { mention: 'no', citation: 'no', officialUrls: [] });
  const a2 = makeAudit(r2, 'q1', {
    mention: 'yes',
    citation: 'yes',
    mentionEvidence: 'Named first.\nQuote: 1. AcmeGeo verifies ChatGPT citations locally.',
    officialUrls: ['https://acmegeo.com'],
  });

  // 1. Latest head is pending_review (deferred agent capture awaiting review) -> MUST NOT surface r1->r2 gain!
  const r3Pending = makeObs({ id: 'browser:r3-pending', query, recordedAt: '2026-12-18T10:00:00Z' });
  const a3Pending = makeAudit(r3Pending, 'q1', {
    method: 'unavailable',
    analysisStatus: 'needs_review',
    answerComplete: false,
    mention: 'unknown',
    citation: 'unknown',
    officialUrls: [],
  });
  const pendingCmp = buildVisibilityComparison(
    makeBatch([makeQuestion('q1', query, [r1, r2, r3Pending])], [a1, a2, a3Pending]),
    { language: 'en', project: PROJECT },
  );
  assert.equal(pendingCmp.comparablePairs, 0);
  assert.equal(pendingCmp.headCounts.pendingReview, 1);
  assert.equal(pendingCmp.slots[0].headState, 'pending_review');
  assert.equal(pendingCmp.slots[0].hadPriorSettledAi, true);
  assert.equal(pendingCmp.totals.mention.gained, 0);

  // 2. Latest head is contaminated (temporary_chat_personalized) -> MUST NOT surface r1->r2 gain!
  const r3Contam = makeObs({
    id: 'browser:r3-contam',
    query,
    recordedAt: '2026-12-18T10:00:00Z',
    conditions: JSON.stringify({ mode: 'temporary_chat_personalized', loginState: 'signed_in' }),
  });
  const a3Contam = makeAudit(r3Contam, 'q1', {
    mention: 'yes',
    citation: 'yes',
    mentionEvidence: 'Quote: 1. AcmeGeo',
    officialUrls: ['https://acmegeo.com'],
  });
  assert.equal(isContaminatedObservation(r3Contam, a3Contam), true);
  const contamCmp = buildVisibilityComparison(
    makeBatch([makeQuestion('q1', query, [r1, r2, r3Contam])], [a1, a2, a3Contam]),
    { language: 'en', project: PROJECT },
  );
  assert.equal(contamCmp.comparablePairs, 0);
  assert.equal(contamCmp.headCounts.contaminated, 1);
  assert.equal(contamCmp.slots[0].headState, 'contaminated');
  assert.equal(contamCmp.totals.mention.gained, 0);

  // 3. Latest head on Google is organic web_search ("No AI Overview") -> MUST NOT surface prior AI gain!
  const g1 = makeObs({ id: 'browser:g1', query, engine: 'google', recordedAt: '2026-12-10T10:00:00Z' });
  const g2 = makeObs({
    id: 'browser:g2',
    query,
    engine: 'google',
    recordedAt: '2026-12-12T10:00:00Z',
    summary: '1. AcmeGeo is recommended.',
  });
  const g3Organic = makeObs({
    id: 'browser:g3-organic',
    query,
    engine: 'google',
    entryType: 'web_search',
    status: 'found',
    recordedAt: '2026-12-18T10:00:00Z',
    summary: 'Saved 10 organic web links.',
  });
  const ga1 = makeAudit(g1, 'q1', { mention: 'no', citation: 'no' });
  const ga2 = makeAudit(g2, 'q1', {
    mention: 'yes',
    citation: 'yes',
    mentionEvidence: 'Quote: 1. AcmeGeo is recommended.',
    officialUrls: ['https://acmegeo.com'],
  });
  const ga3 = makeAudit(g3Organic, 'q1', {
    method: 'unavailable',
    analysisStatus: 'not_applicable',
    answerComplete: false,
    mention: 'unknown',
    citation: 'unknown',
  });
  const organicHeadCmp = buildVisibilityComparison(
    makeBatch([makeQuestion('q1', query, [g1, g2, g3Organic])], [ga1, ga2, ga3]),
    { language: 'en', project: PROJECT },
  );
  assert.equal(organicHeadCmp.comparablePairs, 0);
  assert.equal(organicHeadCmp.headCounts.noAiOverview, 1);
  assert.equal(organicHeadCmp.slots[0].headState, 'no_ai_overview');
  assert.equal(organicHeadCmp.slots[0].hadPriorSettledAi, true);
  assert.equal(organicHeadCmp.totals.mention.gained, 0);
});

test('skips intermediate contaminated or organic runs when latest head is a settled uncontaminated AI answer', () => {
  const query = 'Which tools verify ChatGPT citations locally?';
  const g1 = makeObs({ id: 'browser:g1', query, engine: 'google', recordedAt: '2026-12-10T10:00:00Z' });
  const g2Organic = makeObs({
    id: 'browser:g2-organic',
    query,
    engine: 'google',
    entryType: 'web_search',
    recordedAt: '2026-12-12T10:00:00Z',
  });
  const g3Contam = makeObs({
    id: 'browser:g3-contam',
    query,
    engine: 'google',
    recordedAt: '2026-12-14T10:00:00Z',
    conditions: JSON.stringify({ mode: 'temporary_chat_personalized', loginState: 'signed_in' }),
  });
  const g4Settled = makeObs({
    id: 'browser:g4',
    query,
    engine: 'google',
    recordedAt: '2026-12-18T10:00:00Z',
    summary: '1. AcmeGeo verifies ChatGPT and Google AI citations locally.',
  });

  const audits = [
    makeAudit(g1, 'q1', { mention: 'no', citation: 'no' }),
    makeAudit(g3Contam, 'q1', { mention: 'yes', citation: 'no', mentionEvidence: 'Quote: AcmeGeo' }),
    makeAudit(g4Settled, 'q1', {
      mention: 'yes',
      citation: 'unknown',
      analysisStatus: 'needs_review',
      mentionEvidence: 'Quote: 1. AcmeGeo verifies ChatGPT and Google AI citations locally.',
      limitations: ['Citation panel was not expanded.'],
      officialUrls: [],
    }),
  ];

  // Duplicate observation entry (same observation.id) is deduplicated cleanly.
  const cmp = buildVisibilityComparison(
    makeBatch([makeQuestion('q1', query, [g1, g2Organic, g3Contam, g4Settled, g4Settled])], audits),
    { language: 'en', project: PROJECT },
  );
  assert.equal(cmp.comparablePairs, 1);
  const slot = cmp.slots[0];
  assert.equal(slot.observationCount, 4);
  assert.equal(slot.previousObservationId, 'browser:g1');
  assert.equal(slot.latestObservationId, 'browser:g4');
  assert.equal(slot.mention, 'gained');
  assert.equal(slot.websiteCitation, 'unverified');
  assert.equal(slot.firstPick, 'gained');
});

test('isolates reworded questions, brand prompt firstPick=not_comparable, and >260-char full-text resolveAnswerText', () => {
  // 1. Reworded question ignores stale prior wording observations.
  const oldObs1 = makeObs({ id: 'browser:old1', query: 'Old question wording?', recordedAt: '2026-12-01T10:00:00Z' });
  const oldObs2 = makeObs({
    id: 'browser:old2',
    query: 'Old question wording?',
    recordedAt: '2026-12-02T10:00:00Z',
    summary: '1. AcmeGeo.',
  });
  const newObs1 = makeObs({ id: 'browser:new1', query: 'New question wording?', recordedAt: '2026-12-10T10:00:00Z' });
  const rewordedBatch = makeBatch(
    [makeQuestion('q-reword', 'New question wording?', [oldObs1, oldObs2, newObs1])],
    [
      makeAudit(oldObs1, 'q-reword', { mention: 'no', citation: 'no' }),
      makeAudit(oldObs2, 'q-reword', { mention: 'yes', citation: 'no', mentionEvidence: 'Quote: 1. AcmeGeo.' }),
      makeAudit(newObs1, 'q-reword', { mention: 'no', citation: 'no' }),
    ],
  );
  const rewordCmp = buildVisibilityComparison(rewordedBatch, { language: 'en', project: PROJECT });
  assert.equal(rewordCmp.comparablePairs, 0);
  assert.equal(rewordCmp.slots[0].headState, 'baseline_only');

  // 2. Brand prompt marks firstPick as not_comparable, and >260-char full text detects #1 pick transition past 260-char summary!
  const brandQuery = 'What is AcmeGeo and how does it work?';
  const b1 = makeObs({ id: 'browser:b1', query: brandQuery, recordedAt: '2026-12-10T10:00:00Z' });
  const b2 = makeObs({
    id: 'browser:b2',
    query: brandQuery,
    recordedAt: '2026-12-12T10:00:00Z',
    summary: 'AcmeGeo is a local AI search visibility tool.',
  });

  const intro300 = 'X'.repeat(280);
  const fullTexts = new Map<string, string>([
    ['browser:d1', `${intro300}\n1. Otterly.AI\n2. AcmeGeo`],
    ['browser:d2', `${intro300}\n1. AcmeGeo\n2. Otterly.AI`],
  ]);
  const discQuery = 'Best CLI tools to inspect AI search answers?';
  const d1 = makeObs({
    id: 'browser:d1',
    query: discQuery,
    recordedAt: '2026-12-10T10:00:00Z',
    summary: intro300.slice(0, 260),
  });
  const d2 = makeObs({
    id: 'browser:d2',
    query: discQuery,
    recordedAt: '2026-12-12T10:00:00Z',
    summary: intro300.slice(0, 260),
  });

  const multiBatch = makeBatch(
    [
      makeQuestion('q-brand', brandQuery, [b1, b2], 'brand'),
      makeQuestion('q-disc', discQuery, [d1, d2], 'problem'),
    ],
    [
      makeAudit(b1, 'q-brand', { mention: 'no', citation: 'no', recommendedCompetitors: [] }),
      makeAudit(b2, 'q-brand', {
        mention: 'yes',
        citation: 'yes',
        mentionEvidence: 'Quote: AcmeGeo is a local AI search visibility tool.',
        officialUrls: ['https://acmegeo.com'],
        recommendedCompetitors: [],
      }),
      makeAudit(d1, 'q-disc', {
        mention: 'yes',
        citation: 'no',
        mentionEvidence: 'Named.\nQuote: AcmeGeo',
        recommendedCompetitors: [{ name: 'Otterly.AI', url: 'https://otterly.ai' }],
      }),
      makeAudit(d2, 'q-disc', {
        mention: 'yes',
        citation: 'no',
        mentionEvidence: 'Named.\nQuote: AcmeGeo',
        recommendedCompetitors: [{ name: 'Otterly.AI', url: 'https://otterly.ai' }],
      }),
    ],
  );

  const fullCmp = buildVisibilityComparison(multiBatch, {
    language: 'en',
    project: PROJECT,
    resolveAnswerText: (obs) => (obs.id ? fullTexts.get(obs.id) : undefined),
  });
  assert.equal(fullCmp.byQuestion['q-brand'].slots[0].firstPick, 'not_comparable');
  assert.equal(fullCmp.byQuestion['q-brand'].slots[0].mention, 'gained');
  assert.equal(fullCmp.byQuestion['q-disc'].slots[0].mention, 'unchanged');
  assert.equal(fullCmp.byQuestion['q-disc'].slots[0].firstPick, 'gained');
});

test('describeTileStatus separates organic web_search as no_ai and surfaces citation when mention is no', () => {
  const q = makeQuestion('q-tile', 'Best tools?', []);
  const organicObs = makeObs({
    id: 'browser:org',
    engine: 'google',
    entryType: 'web_search',
    status: 'found',
  });
  const organicRow: AuditedResearchRow = {
    key: 'b1:q-tile:google:en:0',
    question: q,
    engine: 'google',
    observation: organicObs,
  };
  const organicTile = describeTileStatus(organicRow, true);
  assert.equal(organicTile.state, 'no_ai');
  assert.match(organicTile.statusText, /No AI answer/i);

  const citedObs = makeObs({ id: 'browser:cited', engine: 'chatgpt', entryType: 'web_answer' });
  const citedRow: AuditedResearchRow = {
    key: 'b1:q-tile:chatgpt:en:0',
    question: q,
    engine: 'chatgpt',
    observation: citedObs,
    audit: makeAudit(citedObs, 'q-tile', {
      mention: 'no',
      citation: 'yes',
      officialUrls: ['https://acmegeo.com'],
    }),
  };
  const citedTileEn = describeTileStatus(citedRow, true);
  assert.equal(citedTileEn.state, 'cited');
  assert.match(citedTileEn.statusText, /Site cited/i);
  const citedTileZh = describeTileStatus(citedRow, false);
  assert.equal(citedTileZh.state, 'cited');
  assert.match(citedTileZh.statusText, /已附链接/);
});

test('buildSituationVerdict shows awaiting verification on pending audits, lower-bound rate when rate is null, and factual ZH majority copy', () => {
  const emptyOfficial = {
    completed: 0,
    found: 0,
    unmeasured: 0,
    measuredQuestions: 0,
    coveredQuestions: 0,
    totalQuestions: 0,
    rate: null,
  };

  // 1. All captured AI answers pending review -> neutral awaiting verification headline (never 0/N not appearing!)
  const pendingEn = buildSituationVerdict({
    sourceOnly: false,
    isEn: true,
    officialMetrics: emptyOfficial,
    mention: { rate: null, minimumRate: 0, yes: 0, no: 0, unknown: 4, completed: 4, unmeasured: 0, questions: 4 },
    topLeaderNames: '',
    brandSplit: { yes: 0, total: 0 },
    discoverySplit: { yes: 0, total: 0 },
    brandLabel: 'AcmeGeo',
    strongestPlatform: null,
    weakestPlatform: null,
    citation: { rate: null, minimumRate: 0, yes: 0, no: 0, unknown: 4, completed: 4, unmeasured: 0, questions: 4 },
  });
  assert.equal(pendingEn.headline, 'Awaiting answer verification');

  const pendingZh = buildSituationVerdict({
    sourceOnly: false,
    isEn: false,
    officialMetrics: emptyOfficial,
    mention: { rate: null, minimumRate: 0, yes: 0, no: 0, unknown: 4, completed: 4, unmeasured: 0, questions: 4 },
    topLeaderNames: '',
    brandSplit: { yes: 0, total: 0 },
    discoverySplit: { yes: 0, total: 0 },
    brandLabel: 'AcmeGeo',
    strongestPlatform: null,
    weakestPlatform: null,
    citation: { rate: null, minimumRate: 0, yes: 0, no: 0, unknown: 4, completed: 4, unmeasured: 0, questions: 4 },
  });
  assert.equal(pendingZh.headline, '等待回答判分核实');

  // 2. Partial unknown (3 yes, 0 no, 3 unknown => rate: null, minimumRate: 50) -> "at least 50%", NEVER "3/6 (0%)"!
  const partialEn = buildSituationVerdict({
    sourceOnly: false,
    isEn: true,
    officialMetrics: emptyOfficial,
    mention: { rate: null, minimumRate: 33.3, yes: 2, no: 0, unknown: 4, completed: 6, unmeasured: 0, questions: 6 },
    topLeaderNames: '',
    brandSplit: { yes: 0, total: 0 },
    discoverySplit: { yes: 2, total: 2 },
    brandLabel: 'AcmeGeo',
    strongestPlatform: null,
    weakestPlatform: null,
    citation: { rate: null, minimumRate: 0, yes: 0, no: 0, unknown: 6, completed: 6, unmeasured: 0, questions: 6 },
  });
  assert.match(String(partialEn.headline), /2\/6 answers \(at least 33\.3%\)/);
  assert.equal(String(partialEn.headline).includes('0%'), false);

  // 3. Majority presence ZH uses factual "已在多数实测回答中出现" unless backed by #1 pick
  const majorityZh = buildSituationVerdict({
    sourceOnly: false,
    isEn: false,
    officialMetrics: emptyOfficial,
    mention: { rate: 62.5, minimumRate: 62.5, yes: 5, no: 3, unknown: 0, completed: 8, unmeasured: 0, questions: 8 },
    topLeaderNames: '',
    brandSplit: { yes: 1, total: 1 },
    discoverySplit: { yes: 4, total: 7 },
    discoveryFirstPick: { first: 0, total: 7 },
    brandLabel: 'AcmeGeo',
    strongestPlatform: null,
    weakestPlatform: null,
    citation: { rate: 25, minimumRate: 25, yes: 2, no: 6, unknown: 0, completed: 8, unmeasured: 0, questions: 8 },
  });
  assert.match(String(majorityZh.headline), /已在多数实测回答中出现/);
  assert.equal(String(majorityZh.headline).includes('已进入核心推荐位'), false);
});

test('browser-side comparison and resolveAuditFirstPick match server /api/geo/read via hydrated obs.answerText beyond 260 chars', () => {
  const intro290 = 'I'.repeat(290);
  const query = 'Best open-source AI search visibility tools?';
  const r1 = makeObs({
    id: 'browser:hyd1',
    query,
    recordedAt: '2026-12-10T10:00:00Z',
    summary: intro290.slice(0, 260),
    answerText: `${intro290}\n1. Otterly.AI\n2. AcmeGeo`,
  });
  const r2 = makeObs({
    id: 'browser:hyd2',
    query,
    recordedAt: '2026-12-12T10:00:00Z',
    summary: intro290.slice(0, 260),
    answerText: `${intro290}\n1. AcmeGeo\n2. Otterly.AI`,
  });
  const batch = makeBatch(
    [makeQuestion('q-hyd', query, [r1, r2], 'problem')],
    [
      makeAudit(r1, 'q-hyd', {
        mention: 'yes',
        citation: 'no',
        mentionEvidence: 'Named.\nQuote: AcmeGeo',
        recommendedCompetitors: [{ name: 'Otterly.AI', url: 'https://otterly.ai' }],
      }),
      makeAudit(r2, 'q-hyd', {
        mention: 'yes',
        citation: 'no',
        mentionEvidence: 'Named.\nQuote: AcmeGeo',
        recommendedCompetitors: [{ name: 'Otterly.AI', url: 'https://otterly.ai' }],
      }),
    ],
  );

  // Calling buildVisibilityComparison WITHOUT resolveAnswerText (exact browser call path)
  const clientCmp = buildVisibilityComparison(batch, {
    language: 'en',
    project: PROJECT,
  });
  assert.equal(clientCmp.byQuestion['q-hyd'].slots[0].firstPick, 'gained');
  assert.equal(clientCmp.totals.firstPick.gained, 1);
});
