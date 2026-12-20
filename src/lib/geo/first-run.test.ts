import './test-fixtures';
import assert from 'node:assert/strict';
import test from 'node:test';
import { computeFirstRunState } from './store';
import type { ResearchBatch } from './research-types';

function makeBatch(
  observations: Array<{ engine: 'chatgpt' | 'google'; entryType?: 'web_answer' | 'api_answer' | 'web_search' }> = [],
  questionCount = 1,
): ResearchBatch {
  return {
    id: 'batch-1',
    projectId: 'proj-1',
    date: '2026-11-19',
    reportPath: 'report.md',
    questions: Array.from({ length: questionCount }, (_, idx) => ({
      id: `q-${idx + 1}`,
      kind: 'discovery',
      category: 'general',
      zh: `问题 ${idx + 1}`,
      en: `Question ${idx + 1}`,
      observations:
        idx === 0
          ? observations.map((obs, oIdx) => ({
              engine: obs.engine,
              entryType: obs.entryType,
              language: 'en',
              query: 'Question 1',
              status: 'not_observed',
              recordedAt: '2026-11-19T00:00:00Z',
              conditions: '{}',
              summary: 'Observed',
              evidencePath: `obs-${oIdx}.md`,
              sources: [],
            }))
          : [],
    })),
    deferredQuestions: [],
  } as unknown as ResearchBatch;
}

function countDone(state: ReturnType<typeof computeFirstRunState>): number {
  return Object.values(state).filter(Boolean).length;
}

test('firstRun checklist: 0/3 when no product, no questions, no answers (zero-key friendly)', () => {
  const state = computeFirstRunState({
    projectDescription: '',
    onboardingStatus: null,
    questionCount: 0,
    latestResearch: null,
  });
  assert.deepEqual(state, {
    productReady: false,
    questionsReady: false,
    answersReady: false,
  });
  assert.equal(countDone(state), 0);
});

test('firstRun checklist: 1/3 when product ready via description or onboardingStatus ready', () => {
  const byDescription = computeFirstRunState({
    projectDescription: 'Open-source AI search visibility measurement tool',
    onboardingStatus: null,
    questionCount: 0,
    latestResearch: null,
  });
  assert.equal(byDescription.productReady, true);
  assert.equal(countDone(byDescription), 1);

  const byOnboarding = computeFirstRunState({
    projectDescription: '',
    onboardingStatus: 'ready',
    questionCount: 0,
    latestResearch: null,
  });
  assert.deepEqual(byOnboarding, {
    productReady: true,
    questionsReady: false,
    answersReady: false,
  });
  assert.equal(countDone(byOnboarding), 1);
});

test('firstRun checklist: 2/3 questions confirmed but no AI answers (Google web_search does not count)', () => {
  const webSearchOnly = computeFirstRunState({
    onboardingStatus: 'ready',
    questionCount: 0,
    latestResearch: makeBatch([{ engine: 'google', entryType: 'web_search' }], 4),
  });
  assert.equal(webSearchOnly.questionsReady, true);
  assert.equal(webSearchOnly.answersReady, false);
  assert.equal(countDone(webSearchOnly), 2);
});

test('firstRun checklist: 3/3 (complete & hidden) when AI answers collected without requiring model key or Action Plan', () => {
  for (const obs of [
    { engine: 'chatgpt' as const, entryType: 'web_answer' as const },
    { engine: 'google' as const, entryType: 'web_answer' as const },
    { engine: 'chatgpt' as const, entryType: 'api_answer' as const },
    { engine: 'chatgpt' as const },
  ]) {
    const state = computeFirstRunState({
      onboardingStatus: 'ready',
      questionCount: 4,
      latestResearch: makeBatch([obs], 4),
    });
    assert.equal(state.answersReady, true);
    assert.equal(countDone(state), 3);
  }
});
