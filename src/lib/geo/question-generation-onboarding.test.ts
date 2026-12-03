import './test-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { analyzeProjectOnboarding } from './project-onboarding-analysis';
import { createProjectOnboarding, getProjectOnboarding, reviseProjectOnboarding } from './project-onboarding-store';
import { getGeoState, getQuestionGeneration, getQuestionPlan, handleGeoAction, startOnboardingQuestionGeneration, type QuestionGenerationRuntime } from './store';
import { buildInitialQuestionPlan } from './question-planner';
import { withGeoProject } from './projects';
import type { PublicSource } from './project-public-source';
import type { QuestionGenerationProgress } from './question-types';

const priorData = process.env.DATA_DIR;
const priorFetch = globalThis.fetch;
let temporary: string;
beforeEach(() => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-question-chain-'));
  process.env.DATA_DIR = temporary;
  globalThis.fetch = async () => { throw new Error('Synthetic chain must never call a live provider'); };
});
afterEach(() => {
  if (priorData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = priorData;
  globalThis.fetch = priorFetch;
  fs.rmSync(temporary, { recursive: true, force: true });
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
const understood = { summary: '公开资料介绍了一个文档编辑工具。', audience: '需要整理公开文档的作者。',
  capabilities: ['资料声明可以编辑文档，尚未实测。'], unknowns: ['实际效果尚未验证。'] };
const readSource = async (url: string): Promise<PublicSource> => ({ url, contentType: 'text/plain', readAt: '2026-11-03T08:00:00Z',
  text: 'A documentation editor for organizing reusable guides. It supports editing and exporting local documentation. These are public claims, not verified product outcomes.' });
type Generate = NonNullable<QuestionGenerationRuntime['generate']>;
const create = () => createProjectOnboarding({ kind: 'company', url: `https://example.com/${path.basename(temporary)}` }).project.id;
async function settled(id: string) {
  for (let i = 0; i < 20; i++) {
    const job = withGeoProject(id, getQuestionGeneration);
    if (job && !['queued', 'running'].includes(job.status)) return job;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.fail('Synthetic job did not settle');
}

test('entry understanding and explicit retry reuse saved progress after a failed review', async () => {
  const id = create();
  const releaseReview = deferred();
  let planningCalls = 0;
  let proposalCalls = 0;
  let reviewCalls = 0;
  const resumedWith: string[][] = [];
  // Stands in for the planner: saves two steps, then fails its first review.
  const generate: Generate = async (seed, positioning, runtime) => {
    const saved = (runtime?.resume ?? []).map(checkpoint => checkpoint.key);
    resumedWith.push(saved);
    if (!saved.includes('directions')) {
      planningCalls++;
      runtime?.onProgress?.({ stage: 'planning', message: 'Synthetic directions',
        checkpoint: { key: 'directions', title: 'Needs', items: ['整理可复用的文档步骤'] } });
    }
    if (!saved.includes('draft-1')) {
      proposalCalls++;
      runtime?.onProgress?.({ stage: 'generating', message: 'Synthetic drafts',
        checkpoint: { key: 'draft-1', title: 'Drafts', items: ['怎样整理公开文档中的使用步骤？'] } });
    }
    reviewCalls++;
    runtime?.onProgress?.({ stage: 'reviewing', message: 'Synthetic review' });
    if (reviewCalls === 1) throw new Error('Synthetic interrupted review');
    await releaseReview.promise;
    return { ...buildInitialQuestionPlan(seed), positioning, source: 'model' };
  };
  await analyzeProjectOnboarding(id, { readSource, research: false, model: { generateObject: async () => understood },
    questionGeneration: { generate } });
  assert.equal(getProjectOnboarding(id)?.status, 'ready');
  assert.ok(withGeoProject(id, getQuestionGeneration), 'ready understanding already has its durable continuation');
  const failed = await settled(id);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.checkpoints?.map(value => value.key), ['directions', 'draft-1']);
  await withGeoProject(id, async () => {
    const plan = getQuestionPlan();
    await handleGeoAction({ action: 'start_question_generation', planId: plan.id, revision: plan.revision,
      positioning: understood.summary, requestId: 'retry-saved-review' }, { questionGenerationRuntime: { generate } });
  });
  for (let attempt = 0; attempt < 30 && reviewCalls < 2; attempt++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reviewCalls, 2, `Question preparation stopped before resumed review: ${JSON.stringify(withGeoProject(id, getQuestionGeneration))}`);
  assert.deepEqual(resumedWith[1], ['directions', 'draft-1'], 'the retry receives the saved progress');
  await withGeoProject(id, async () => {
    for (let i = 0; i < 3; i++) assert.equal(getGeoState().questionGeneration?.stage, 'reviewing');
    const plan = getQuestionPlan();
    const duplicate = await handleGeoAction({ action: 'start_question_generation', planId: plan.id,
      revision: plan.revision, positioning: understood.summary, requestId: 'other-window' });
    assert.equal(duplicate.questionGeneration?.status, 'running');
    assert.equal(duplicate.questionPlan.candidates.length, 0);
  });
  releaseReview.resolve();
  assert.equal((await settled(id)).status, 'completed');
  const state = withGeoProject(id, getGeoState);
  assert.equal(state.questionPlan.source, 'model');
  assert.equal(state.questionPlan.revision, 2);
  assert.equal(planningCalls, 1);
  assert.equal(proposalCalls, 1);
  assert.equal(reviewCalls, 2, 'only the unfinished review was requested again');
  startOnboardingQuestionGeneration(id);
  assert.deepEqual([planningCalls, proposalCalls, reviewCalls], [1, 1, 2], 'replaying the continuation does not generate again');
});

test('correction starts latest work while the prior model is pending and only the new understanding can save', async () => {
  const id = create();
  const holdOld = deferred();
  let calls = 0;
  let reads = 0;
  const generate: Generate = async (seed, positioning, runtime) => {
    calls++;
    if (calls === 1) await holdOld.promise;
    runtime?.onProgress?.({ stage: 'reviewing', message: 'Synthetic review' });
    return { ...buildInitialQuestionPlan(seed), positioning, source: 'model' };
  };
  await analyzeProjectOnboarding(id, { research: false, readSource: async url => { reads++; return readSource(url); },
    model: { generateObject: async () => understood }, questionGeneration: { generate } });
  const oldId = withGeoProject(id, getQuestionGeneration)?.id;
  reviseProjectOnboarding(id, '改为面向技术写作者，关注文档复用。', 'correction-1');
  assert.equal(withGeoProject(id, getQuestionGeneration)?.status, 'superseded');
  const summary = '面向技术写作者的文档复用工具。';
  await analyzeProjectOnboarding(id, { research: false, readSource: async () => { throw new Error('Correction must reuse saved sources'); },
    model: { generateObject: async () => ({ ...understood, summary }) }, questionGeneration: { generate } });
  assert.equal((await settled(id)).status, 'completed');
  holdOld.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  const state = withGeoProject(id, getGeoState);
  assert.notEqual(state.questionGeneration?.id, oldId);
  assert.equal(state.questionGeneration?.positioning, summary);
  assert.equal(state.questionPlan.positioning, summary);
  assert.equal(state.questionPlan.revision, 2, 'superseded output was never saved');
  assert.equal(calls, 2);
  assert.equal(reads, 1);
});

test('question failure preserves successful understanding; retry is explicit and synchronous generation remains compatible', async () => {
  const id = create();
  let failedCalls = 0;
  await analyzeProjectOnboarding(id, { readSource, research: false, model: { generateObject: async () => understood },
    questionGeneration: { generate: async () => { failedCalls++; throw new Error('Synthetic question failure'); } } });
  assert.equal((await settled(id)).status, 'failed');
  assert.equal(getProjectOnboarding(id)?.status, 'ready');
  startOnboardingQuestionGeneration(id);
  assert.equal(withGeoProject(id, getGeoState).questionGeneration?.status, 'failed');
  assert.equal(failedCalls, 1);
  const progress: QuestionGenerationProgress[] = [];
  await withGeoProject(id, async () => {
    const plan = getQuestionPlan();
    await assert.rejects(
      handleGeoAction({ action: 'generate_questions', planId: plan.id, revision: plan.revision,
        positioning: understood.summary, requestId: 'explicit-failing-retry' }, {
        questionGenerationRuntime: { generate: async () => { throw new Error('生成的问题未通过原文依据检查'); } },
      }),
      (err: unknown) => {
        const coded = err as { code?: string; status?: number; params?: { reason?: string } };
        assert.equal(coded.code, 'invalid_request');
        assert.equal(coded.status, 422);
        assert.equal(coded.params?.reason, 'question_prep_incomplete');
        return true;
      },
    );
    const state = await handleGeoAction({ action: 'generate_questions', planId: plan.id, revision: plan.revision,
      positioning: understood.summary, requestId: 'explicit-retry' }, {
      onQuestionProgress: value => progress.push(value), questionGenerationRuntime: { generate: async (seed, positioning, runtime) => {
        runtime?.onProgress?.({ stage: 'reviewing', message: 'Synthetic review' });
        return { ...buildInitialQuestionPlan(seed), positioning, source: 'model' };
      } },
    });
    assert.equal(state.questionGeneration?.status, 'completed');
    assert.equal(state.questionPlan.revision, 2);
  });
  assert.deepEqual(progress.map(value => value.stage), ['preparing', 'reviewing', 'saving']);
});
