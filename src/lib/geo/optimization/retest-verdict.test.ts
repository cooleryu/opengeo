import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyRetest, type RetestVerdictInput } from './retest-verdict';

const HOUR = 3_600_000;
const shippedAtMs = Date.parse('2026-11-01T00:00:00Z');

function read(
  counts: { before: [number, number]; after: [number, number] },
  retestHoursAfterShip: number,
  nowHoursAfterShip: number,
) {
  const input: RetestVerdictInput = {
    before: { mention: counts.before[0], citation: counts.before[1] },
    after: { mention: counts.after[0], citation: counts.after[1] },
    shippedAtMs,
    retestAtMs: shippedAtMs + retestHoursAfterShip * HOUR,
    nowMs: shippedAtMs + nowHoursAfterShip * HOUR,
  };
  return classifyRetest(input);
}

test('an early upward retest is not a win: it reads exactly like an early flat one', () => {
  const up = read({ before: [1, 0], after: [4, 2] }, 10, 20);
  const flat = read({ before: [1, 0], after: [1, 0] }, 10, 20);
  assert.equal(up.verdict, 'indexing_window');
  assert.equal(flat.verdict, 'indexing_window');
  assert.equal(up.gain, 3);
  assert.equal(up.retestAfterShipHours, 10);
});

test('once the window has passed, an early retest of either direction asks for a fresh one', () => {
  assert.equal(read({ before: [1, 0], after: [4, 2] }, 10, 200).verdict, 'retest_due');
  assert.equal(read({ before: [1, 0], after: [1, 0] }, 10, 200).verdict, 'retest_due');
  assert.equal(read({ before: [2, 1], after: [0, 0] }, 71.9, 200).verdict, 'retest_due');
});

test('after indexing, a one-answer gain is too small to call', () => {
  assert.equal(read({ before: [1, 0], after: [2, 0] }, 96, 120).verdict, 'too_small');
  assert.equal(read({ before: [1, 0], after: [2, 1] }, 96, 120).verdict, 'too_small');
  assert.equal(read({ before: [0, 0], after: [0, 1] }, 96, 120).verdict, 'too_small');
});

test('after indexing, a gain of two or more answers is a lift', () => {
  assert.equal(read({ before: [1, 0], after: [3, 0] }, 72, 120).verdict, 'lift');
  assert.equal(read({ before: [1, 0], after: [1, 2] }, 200, 220).verdict, 'lift');
});

test('after indexing, no gain or a drop is no lift', () => {
  assert.equal(read({ before: [2, 1], after: [2, 1] }, 96, 120).verdict, 'no_lift');
  assert.equal(read({ before: [3, 1], after: [1, 0] }, 96, 120).verdict, 'no_lift');
});

test('an early retest stays unconfirmed even before the page has a clock', () => {
  const counts = { before: { mention: 1, citation: 0 }, after: { mention: 4, citation: 0 } };
  assert.equal(classifyRetest({ ...counts, shippedAtMs, retestAtMs: shippedAtMs + HOUR, nowMs: null }).verdict, 'indexing_window');
  assert.equal(classifyRetest({ ...counts, shippedAtMs, retestAtMs: shippedAtMs + 100 * HOUR, nowMs: null }).verdict, 'lift');
});

test('with no ship time there is nothing to call early; a missing retest time stays cautious', () => {
  const counts = { before: { mention: 1, citation: 0 }, after: { mention: 4, citation: 0 } };
  assert.equal(classifyRetest({ ...counts, shippedAtMs: null, retestAtMs: shippedAtMs, nowMs: shippedAtMs }).verdict, 'lift');
  assert.equal(classifyRetest({ ...counts, shippedAtMs, retestAtMs: Number.NaN, nowMs: shippedAtMs + 5 * HOUR }).verdict, 'indexing_window');
});
