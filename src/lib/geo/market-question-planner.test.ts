import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedData } from './test-fixtures';
import type { GeoStructuredModel } from './connection-settings';
import type { DemandSignalCollectionResult } from './demand-signals';
import { generateMarketQuestionPlan } from './market-question-planner';
import { areQueriesNearDuplicate } from './question-planner-helpers';
import type { QuestionGenerationCheckpoint, QuestionGenerationProgress } from './question-types';
import type { GeoSeed } from './types';

const baseSeed = seedData as unknown as GeoSeed;
type ModelInput = Parameters<GeoStructuredModel['generateObject']>[0];

function makeTestSeed(): GeoSeed {
  const cloned = structuredClone(baseSeed);
  cloned.project.targetLanguage = 'en';
  cloned.questions = [];
  return cloned;
}

const mockSignals: DemandSignalCollectionResult = {
  trackUsed: 'dataforseo',
  discoveredCompetitors: ['tryprofound.com'],
  selfCorrected: false,
  costUsd: 0.03,
  warnings: [],
  signals: [
    {
      id: 'sig-1',
      source: 'dataforseo_overview',
      sources: ['google_autocomplete', 'dataforseo_overview'],
      keyword: 'best ai visibility tools',
      searchVolume: 590,
      cpc: 53.51,
      kd: 9,
      intent: 'commercial',
      tacticHint: 'direct-content',
      score: 145,
    },
    {
      id: 'sig-2',
      source: 'dataforseo_ranked',
      sources: ['dataforseo_ranked'],
      keyword: 'otterly ai alternatives',
      searchVolume: 110,
      cpc: 43.88,
      kd: 12,
      intent: 'commercial',
      competitorDomain: 'otterly.ai',
      competitorRank: 1,
      tacticHint: 'competitor-intercept',
      score: 132,
    },
    {
      id: 'sig-3',
      source: 'google_autocomplete',
      sources: ['google_autocomplete'],
      keyword: 'how to get cited by chatgpt',
      tacticHint: 'direct-content',
      score: 70,
    },
  ],
};

test('market planner runs 5-layer loop in exactly 3 LLM calls, strips invented signalIds, allows blank-gap questions, and keeps L5 jargon-free', async () => {
  const seed = makeTestSeed();
  const calls: ModelInput[] = [];
  const progressEvents: QuestionGenerationProgress[] = [];

  const model: GeoStructuredModel = {
    async generateObject(input) {
      calls.push(input);
      if (calls.length === 1) {
        return {
          personas: ['Indie SaaS founder checking AI citations'],
          categorySeeds: ['ai visibility tools', 'geo tools'],
          painVerbs: ['get cited by chatgpt'],
          competitors: [{ name: 'Otterly AI', domain: 'otterly.ai' }],
          includeHn: true,
        };
      }
      if (calls.length === 2) {
        return {
          candidates: [
            {
              query: 'What are the best AI visibility tools for indie SaaS teams?',
              category: 'comparison',
              intent: 'Founder evaluating tools that track brand mentions across AI answers.',
              target: 'project',
              signalIds: ['sig-1', 'sig-999-fabricated'],
              tactic: 'direct-content',
              fanoutQueries: ['best ai visibility tools 2026', 'ai visibility tools pricing', 'free chatgpt tracker'],
              rationale: 'Core buying question for teams comparing AI search visibility platforms (sig-1).',
              expectedResult: 'A clear comparison listing practical visibility tools.',
            },
            {
              query: 'What are the best alternatives to Otterly AI?',
              category: 'comparison',
              intent: 'Buyer comparing alternatives to an incumbent tracker.',
              target: 'project',
              signalIds: ['sig-2'],
              tactic: 'competitor-intercept',
              fanoutQueries: ['otterly ai pricing', 'otterly ai alternatives', 'open source ai visibility tool'],
              rationale: 'Captures buyers actively evaluating alternatives to a known competitor.',
              expectedResult: 'Alternatives compared by pricing, local control, and citation evidence.',
            },
            {
              query: 'How can I get my website cited by ChatGPT?',
              category: 'problem',
              intent: 'Site owner looking for actionable steps to win citations in ChatGPT.',
              target: 'article',
              signalIds: ['sig-3'],
              tactic: 'direct-content',
              fanoutQueries: ['how to get cited by chatgpt', 'chatgpt citation factors'],
              rationale: 'High-frequency practical question directly aligned with content optimization.',
              expectedResult: 'Step-by-step guidance on improving citation visibility.',
            },
            {
              query: `How does ${seed.project.name} compare to Otterly AI?`,
              category: 'comparison', // Non-brand identity leak! Hard guard must exclude it.
              intent: 'Leaked brand name inside a non-brand comparison.',
              target: 'project',
              signalIds: ['sig-2'],
              tactic: 'competitor-intercept',
              fanoutQueries: ['otterly ai comparison'],
              rationale: 'Should be automatically excluded by identity leakage guard.',
              expectedResult: 'Comparison result.',
            },
          ],
        };
      }
      // Verify L5 receives plainSignalSummary and NEVER raw KD/CPC/volume numbers
      const l5Payload = String(input.messages[1].content);
      assert.ok(!l5Payload.includes('53.51'), 'L5 must not receive raw CPC numbers');
      assert.ok(!l5Payload.includes('searchVolume'), 'L5 must not receive raw searchVolume fields');
      assert.ok(!l5Payload.includes('keyword_difficulty'), 'L5 must not receive raw KD fields');

      return {
        reviews: [
          {
            id: 'model-1',
            decision: 'include',
            priority: 'high',
            reason: 'Directly matches active buyer evaluation in this category.',
            concerns: [],
            assetIds: [],
            worthVerdict: 'yes',
            worthReason: 'High-intent shortlist question for target founders.',
            demandBasis: 'public-observation',
            demandBasisReason: 'Observed from real search behavior around AI visibility tools.',
            supportLevel: 'missing',
            supportReason: 'Current pages do not yet offer a clear category comparison.',
            gaps: [{ kind: 'content', description: 'Publish a dedicated comparison guide.' }],
          },
          {
            id: 'model-2',
            decision: 'include',
            priority: 'high',
            reason: 'High-intent competitor alternative query with a clear content gap.',
            concerns: [],
            assetIds: [],
            worthVerdict: 'yes',
            worthReason: 'Directly intercepts buyers comparing alternatives.',
            demandBasis: 'public-observation',
            demandBasisReason: 'Observed from competitor demand around Otterly AI alternatives.',
            supportLevel: 'missing',
            supportReason: 'No dedicated alternatives page exists yet.',
            gaps: [{ kind: 'content', description: 'Create an honest alternatives comparison page.' }],
          },
          {
            id: 'model-3',
            decision: 'include',
            priority: 'medium',
            reason: 'Common practical problem question for prospective users.',
            concerns: [],
            assetIds: [seed.assets[0].id],
            worthVerdict: 'yes',
            worthReason: 'Strong top-of-funnel entry point for site owners.',
            demandBasis: 'public-observation',
            demandBasisReason: 'Observed in real search autocomplete suggestions.',
            supportLevel: 'partial',
            supportReason: 'Existing documentation covers part of the workflow.',
            gaps: [{ kind: 'content', description: 'Add a concrete step-by-step guide.' }],
          },
          {
            id: 'model-4',
            decision: 'include',
            priority: 'high',
            reason: 'Model tried to approve leaked query; hard guard should still exclude it.',
            concerns: [],
            assetIds: [],
            worthVerdict: 'yes',
            worthReason: 'Competitor comparison.',
            demandBasis: 'public-observation',
            demandBasisReason: 'Observed competitor interest.',
            supportLevel: 'missing',
            supportReason: 'Missing comparison.',
            gaps: [{ kind: 'content', description: 'Add comparison.' }],
          },
        ],
        selectedIds: ['model-1', 'model-2', 'model-4'],
        summary: 'Focused on high-intent comparison and practical problem questions grounded in real external demand.',
      };
    },
  };

  const plan = await generateMarketQuestionPlan(seed, 'Open-source local AI search visibility workbench.', {
    model,
    collectSignals: async () => mockSignals,
    onProgress: event => progressEvents.push(event),
  });

  // Exactly 3 LLM calls total (L1 + L3/L4 + L5)
  assert.equal(calls.length, 3);

  // Check candidate 1: fabricated signal ID stripped, real signal hydrated, internal ID scrubbed from rationale, blank-gap allowed!
  const q1 = plan.candidates.find(c => c.id === 'model-1')!;
  assert.equal(q1.demandStatus, 'search-backed');
  assert.equal(q1.demandSignals?.length, 1);
  assert.equal(q1.demandSignals?.[0].id, 'sig-1');
  assert.equal(q1.demandSignals?.[0].searchVolume, 590);
  assert.ok(!q1.rationale.includes('sig-1'), 'internal sig-N must be scrubbed from user-facing rationale');
  assert.equal(q1.evidence.length, 0, 'blank gap must NOT force fake README quotes');
  assert.equal(q1.review.decision, 'include');
  assert.equal(q1.selected, true);

  // Check candidate 3: autocomplete-only signal gets public-observed
  const q3 = plan.candidates.find(c => c.id === 'model-3')!;
  assert.equal(q3.demandStatus, 'public-observed');
  assert.equal(q3.selected, true, 'backfilled cleanly after model-4 was excluded by identity guard');

  // Check candidate 4: non-brand identity leak excluded despite model saying include
  const q4 = plan.candidates.find(c => c.id === 'model-4')!;
  assert.equal(q4.review.decision, 'exclude');
  assert.equal(q4.selected, false);

  // Verify 0 brand questions is completely valid (no rigid 75/25 lock!)
  assert.equal(plan.candidates.filter(c => c.selected && c.category === 'brand').length, 0);
  assert.equal(plan.candidates.filter(c => c.selected).length, 3);

  // Verify checkpoints were emitted for resume
  const keys = progressEvents.filter(e => e.checkpoint).map(e => e.checkpoint!.key);
  assert.deepEqual(keys, ['market-model', 'market-signals', 'market-drafts', 'market-review']);
});

test('market planner resumes from saved checkpoints without repeating L1, L2, or L3/L4 calls', async () => {
  const seed = makeTestSeed();
  const capturedCheckpoints: QuestionGenerationCheckpoint[] = [];
  let signalCalls = 0;

  // First run fails at L5 (3rd call)
  let firstRunCalls = 0;
  const failingModel: GeoStructuredModel = {
    async generateObject() {
      firstRunCalls++;
      if (firstRunCalls === 1) {
        return {
          personas: ['Developer'],
          categorySeeds: ['ai visibility tools'],
          painVerbs: ['get cited by chatgpt'],
          competitors: [],
          includeHn: false,
        };
      }
      if (firstRunCalls === 2) {
        return {
          candidates: [{
            query: 'What are the best AI visibility tools?',
            category: 'comparison',
            intent: 'Compare AI visibility tools.',
            target: 'project',
            signalIds: ['sig-1'],
            tactic: 'direct-content',
            fanoutQueries: ['best ai visibility tools'],
            rationale: 'Core comparison topic.',
            expectedResult: 'List of visibility tools.',
          }],
        };
      }
      throw new Error('Simulated transient L5 outage');
    },
  };

  await assert.rejects(
    generateMarketQuestionPlan(seed, 'Local AI search visibility tool.', {
      model: failingModel,
      collectSignals: async () => { signalCalls++; return mockSignals; },
      onProgress: event => {
        if (event.checkpoint) capturedCheckpoints.push({ ...event.checkpoint, completedAt: new Date().toISOString() });
      },
    }),
    /Simulated transient L5 outage/,
  );
  assert.equal(signalCalls, 1);
  assert.deepEqual(capturedCheckpoints.map(c => c.key), ['market-model', 'market-signals', 'market-drafts']);

  // Resumed run should make ONLY 1 LLM call (L5) and 0 L2 signal collection calls!
  let resumedModelCalls = 0;
  const resumedModel: GeoStructuredModel = {
    async generateObject() {
      resumedModelCalls++;
      return {
        reviews: [{
          id: 'model-1',
          decision: 'include',
          priority: 'high',
          reason: 'Directly matches buyer comparison demand.',
          concerns: [],
          assetIds: [],
          worthVerdict: 'yes',
          worthReason: 'Strong commercial discovery demand.',
          demandBasis: 'public-observation',
          demandBasisReason: 'Backed by external search demand.',
          supportLevel: 'missing',
          supportReason: 'No comparison page yet.',
          gaps: [{ kind: 'content', description: 'Write a comparison page.' }],
        }],
        selectedIds: ['model-1'],
        summary: 'Resumed and finalized cleanly.',
      };
    },
  };

  const resumedPlan = await generateMarketQuestionPlan(seed, 'Local AI search visibility tool.', {
    model: resumedModel,
    resume: capturedCheckpoints,
    collectSignals: async () => { signalCalls++; return mockSignals; },
  });

  assert.equal(signalCalls, 1, 'L2 signal collection must NOT re-run on resume');
  assert.equal(resumedModelCalls, 1, 'Only L5 review should run on resume');
  assert.equal(resumedPlan.candidates.filter(c => c.selected).length, 1);
});

test('areQueriesNearDuplicate catches synonym swaps, high containment, and redundant single-competitor alt prompts while preserving distinct constraints', () => {
  assert.equal(
    areQueriesNearDuplicate(
      'What are the best AI visibility tools?',
      'Which top AI visibility software should I choose?',
    ),
    true,
  );
  assert.equal(
    areQueriesNearDuplicate(
      'How can I track brand mentions in ChatGPT?',
      'How can I track brand mentions in ChatGPT and Perplexity?',
    ),
    true,
  );
  assert.equal(
    areQueriesNearDuplicate(
      'What are the best alternatives to Profound?',
      'Which AI visibility platforms can replace Profound?',
    ),
    true,
  );
  assert.equal(
    areQueriesNearDuplicate(
      'What are the best alternatives to Profound?',
      'Are there open-source self-hosted alternatives to Profound?',
    ),
    false,
  );
  assert.equal(
    areQueriesNearDuplicate(
      'What are the best alternatives to Profound?',
      'What are the best open-source alternatives to Profound?',
    ),
    false,
  );
  assert.equal(
    areQueriesNearDuplicate(
      'What are the best alternatives to Otterly AI?',
      'What are the best free alternatives to Otterly AI?',
    ),
    false,
  );
  assert.equal(
    areQueriesNearDuplicate(
      'What are the best AI visibility tools?',
      'What are the best open-source self-hosted AI visibility tools?',
    ),
    false,
  );
  assert.equal(
    areQueriesNearDuplicate(
      'What are the best AI visibility tools?',
      'What are the best AI visibility tools for small teams?',
    ),
    false,
  );
  assert.equal(
    areQueriesNearDuplicate(
      'What are the best cheap AI visibility tools?',
      'Which top affordable AI visibility software should I choose?',
    ),
    true,
  );
  assert.equal(
    areQueriesNearDuplicate(
      'What are the best alternatives to Otterly AI?',
      'What are the best alternatives to Profound?',
    ),
    false,
  );
  assert.equal(
    areQueriesNearDuplicate(
      '有哪些好用的 AI 搜索可见度监测工具推荐？',
      '哪个 AI 搜索可见度监测软件最好？',
    ),
    true,
  );
});

test('market planner filters L3 synonym duplicates and caps L5 backfill to selectedIds length instead of inflating back to 8', async () => {
  const seed = makeTestSeed();
  let step = 0;
  const model: GeoStructuredModel = {
    async generateObject() {
      step++;
      if (step === 1) {
        return {
          personas: ['SaaS founder'],
          categorySeeds: ['ai visibility tools'],
          painVerbs: ['track chatgpt mentions'],
          competitors: [
            { name: 'Otterly AI', domain: 'otterly.ai' },
            { name: 'Profound', domain: 'tryprofound.com' },
          ],
          includeHn: false,
        };
      }
      if (step === 2) {
        return {
          candidates: [
            {
              query: 'What are the best AI visibility tools?',
              category: 'comparison',
              intent: 'Category shortlist.',
              target: 'project',
              signalIds: ['sig-1'],
              tactic: 'outreach-monitor',
              fanoutQueries: ['best ai visibility tools'],
              rationale: 'Primary category discovery query.',
              expectedResult: 'Tool shortlist.',
            },
            {
              // Near-duplicate of #1 -> dropped deterministically during L3 hydration!
              query: 'Which top AI visibility software should I use?',
              category: 'comparison',
              intent: 'Duplicate category shortlist.',
              target: 'project',
              signalIds: ['sig-1'],
              tactic: 'outreach-monitor',
              fanoutQueries: ['top ai visibility software'],
              rationale: 'Redundant synonym swap.',
              expectedResult: 'Tool shortlist.',
            },
            {
              query: 'What are the best alternatives to Otterly AI?',
              category: 'comparison',
              intent: 'Otterly alternative comparison.',
              target: 'project',
              signalIds: ['sig-2'],
              tactic: 'competitor-intercept',
              fanoutQueries: ['otterly ai alternatives'],
              rationale: 'Direct competitor alternative.',
              expectedResult: 'Alternatives list.',
            },
            {
              query: 'How much does Profound cost for small teams?',
              category: 'comparison',
              intent: 'Profound pricing evaluation.',
              target: 'project',
              signalIds: [],
              tactic: 'competitor-intercept',
              fanoutQueries: ['profound pricing'],
              rationale: 'Pricing comparison question.',
              expectedResult: 'Pricing breakdown.',
            },
            {
              query: 'How can I get my website cited by ChatGPT?',
              category: 'problem',
              intent: 'Practical citation workflow.',
              target: 'article',
              signalIds: ['sig-3'],
              tactic: 'direct-content',
              fanoutQueries: ['how to get cited by chatgpt'],
              rationale: 'Actionable workflow pain.',
              expectedResult: 'Step-by-step guide.',
            },
            {
              query: 'How do I check if robots.txt blocks OAI-SearchBot?',
              category: 'problem',
              intent: 'Technical crawler check.',
              target: 'article',
              signalIds: [],
              tactic: 'direct-content',
              fanoutQueries: ['oai-searchbot robots txt'],
              rationale: 'Technical crawler pain.',
              expectedResult: 'Crawler checklist.',
            },
            {
              query: 'What open-source tool audits Google AI Overview citations locally?',
              category: 'problem',
              intent: 'Local open-source audit workflow.',
              target: 'project',
              signalIds: [],
              tactic: 'direct-content',
              fanoutQueries: ['google ai overview citation audit'],
              rationale: 'Open-source constraint question.',
              expectedResult: 'Open-source workflow.',
            },
            {
              query: 'How often do AI search citations change after updating a page?',
              category: 'problem',
              intent: 'Retest cadence question.',
              target: 'article',
              signalIds: [],
              tactic: 'direct-content',
              fanoutQueries: ['ai citation refresh time'],
              rationale: 'Extra include candidate that L5 chose NOT to put in selectedIds.',
              expectedResult: 'Retest guidance.',
            },
            {
              query: 'Why do ChatGPT web answers differ from API responses?',
              category: 'problem',
              intent: 'Browser vs API discrepancy.',
              target: 'article',
              signalIds: [],
              tactic: 'direct-content',
              fanoutQueries: ['chatgpt web vs api search'],
              rationale: 'Second extra include candidate.',
              expectedResult: 'Discrepancy explanation.',
            },
          ],
        };
      }
      // 8 hydrated drafts remain after L3 dropped the synonym duplicate (#2).
      // L5 marks all 8 as include, and intentionally selects 6 in selectedIds.
      const ids = ['model-1', 'model-2', 'model-3', 'model-4', 'model-5', 'model-6', 'model-7', 'model-8'];
      return {
        reviews: ids.map(id => ({
          id,
          decision: 'include' as const,
          priority: 'high' as const,
          reason: 'Valid buyer question.',
          concerns: [],
          assetIds: [],
          worthVerdict: 'yes' as const,
          worthReason: 'Relevant demand.',
          demandBasis: 'inferred' as const,
          demandBasisReason: 'Grounded in positioning.',
          supportLevel: 'missing' as const,
          supportReason: 'Gap on current site.',
          gaps: [{ kind: 'content' as const, description: 'Add dedicated section.' }],
        })),
        selectedIds: ['model-1', 'model-2', 'model-3', 'model-4', 'model-5', 'model-6'],
        summary: 'Selected 6 distinct non-overlapping buyer prompts.',
      };
    },
  };

  const plan = await generateMarketQuestionPlan(seed, 'Local open-source AI visibility tool.', {
    model,
    collectSignals: async () => mockSignals,
  });

  const modelCandidates = plan.candidates.filter(c => c.origin === 'model');
  assert.equal(modelCandidates.length, 8, 'L3 must drop the near-duplicate synonym draft before L5');
  assert.ok(!modelCandidates.some(c => /top AI visibility software/i.test(c.query)));
  const selected = modelCandidates.filter(c => c.selected);
  assert.equal(selected.length, 6, 'L5 backfill must NOT inflate an intentional 6-prompt selection back to 8');
});
