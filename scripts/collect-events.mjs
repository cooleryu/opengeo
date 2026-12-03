// Collection status for the in-app runner. The runner (src/lib/geo/browser-collect-events.ts)
// reads only lines that carry this prefix; the human-readable log lines stay free to change.
// Keep the prefix and the event shapes in step with that file.
export const COLLECT_EVENT_PREFIX = '@@opengeo-collect ';

export function formatCollectEvent(event) {
  return `${COLLECT_EVENT_PREFIX}${JSON.stringify(event)}`;
}

const REASON_BY_CODE = {
  NEEDS_HUMAN_HANDOFF: 'handoff',
  ANSWER_TIMEOUT: 'answer_timeout',
  NO_ANSWER: 'no_answer',
  MODEL_NOT_CONFIGURED: 'model_not_configured',
  PAGE_READ_FAILED: 'page_read_failed',
  SAVE_FAILED: 'save_failed',
  APP_UNREACHABLE: 'app_unreachable',
  NO_QUESTIONS: 'no_questions',
  BROWSER_NOT_FOUND: 'browser_not_found',
  BROWSER_PROFILE_IN_USE: 'browser_profile_in_use',
  BROWSER_LAUNCH_FAILED: 'browser_launch_failed',
};

/** Why a question (or the whole round) failed, as a stable code the app can translate. */
export function collectFailureReason(error) {
  const code = error?.code;
  if (typeof code === 'string' && REASON_BY_CODE[code]) return REASON_BY_CODE[code];
  const message = String(error?.message ?? error ?? '');
  if (/Target page, context or browser has been closed|Browser has been closed|browser has disconnected/i.test(message)) {
    return 'browser_closed';
  }
  return 'unknown';
}

// Asking the next question would fail the same way, so the round stops instead of skipping through.
const ROUND_ENDING_REASONS = new Set(['model_not_configured', 'app_unreachable', 'browser_closed']);

export function endsRound(reason) {
  return ROUND_ENDING_REASONS.has(reason);
}

/** Playwright's launch errors, sorted into: nothing installed, our profile still open, anything else. */
export function browserLaunchFailureCode(errors) {
  const messages = errors.map((error) => String(error?.message ?? error ?? ''));
  if (messages.some((message) => /ProcessSingleton|SingletonLock|already in use|profile appears to be in use/i.test(message))) {
    return 'BROWSER_PROFILE_IN_USE';
  }
  if (messages.length && messages.every((message) => /is not found at|Executable doesn't exist|not installed|ENOENT/i.test(message))) {
    return 'BROWSER_NOT_FOUND';
  }
  return 'BROWSER_LAUNCH_FAILED';
}
