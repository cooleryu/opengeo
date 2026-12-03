import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserLaunchFailureCode, collectFailureReason, endsRound } from './collect-events.mjs';

const tagged = (code) => Object.assign(new Error('x'), { code });

test('failure reasons come from the error code, and a closed browser from its message', () => {
  assert.equal(collectFailureReason(tagged('ANSWER_TIMEOUT')), 'answer_timeout');
  assert.equal(collectFailureReason(tagged('NEEDS_HUMAN_HANDOFF')), 'handoff');
  assert.equal(collectFailureReason(tagged('MODEL_NOT_CONFIGURED')), 'model_not_configured');
  assert.equal(collectFailureReason(new Error('page.goto: Target page, context or browser has been closed')), 'browser_closed');
  assert.equal(collectFailureReason(new Error('页面状态未知')), 'unknown');
  assert.equal(collectFailureReason(undefined), 'unknown');
});

test('only failures that would repeat on every question end the round', () => {
  assert.equal(endsRound('model_not_configured'), true);
  assert.equal(endsRound('browser_closed'), true);
  assert.equal(endsRound('answer_timeout'), false);
  assert.equal(endsRound('no_answer'), false);
});

test('browser launch errors separate "not installed" from "still open" and anything else', () => {
  const notFound = [
    new Error("browserType.launchPersistentContext: Chromium distribution 'chrome' is not found at /Applications/Google Chrome.app"),
    new Error("browserType.launchPersistentContext: Chromium distribution 'msedge' is not found at /Applications/Microsoft Edge.app"),
    new Error("browserType.launchPersistentContext: Executable doesn't exist at /ms-playwright/chromium/chrome"),
  ];
  assert.equal(browserLaunchFailureCode(notFound), 'BROWSER_NOT_FOUND');
  assert.equal(
    browserLaunchFailureCode([notFound[0], new Error('Failed to create a ProcessSingleton for your profile directory.')]),
    'BROWSER_PROFILE_IN_USE',
  );
  assert.equal(browserLaunchFailureCode([notFound[0], new Error('Browser closed unexpectedly.')]), 'BROWSER_LAUNCH_FAILED');
  assert.equal(browserLaunchFailureCode([]), 'BROWSER_LAUNCH_FAILED');
});
