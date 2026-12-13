import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MetricSummary } from '@/lib/geo/overview-metrics';
import { formatDirectMetric } from './overview-format';

function makeMetric(overrides: Partial<MetricSummary>): MetricSummary {
  return {
    rate: 0,
    minimumRate: 0,
    yes: 0,
    no: 0,
    unknown: 0,
    completed: 0,
    unmeasured: 0,
    questions: 8,
    ...overrides,
  };
}

test('formatDirectMetric uses calm zero-state with verified denominator when positives are 0', () => {
  const withPending = makeMetric({ yes: 0, no: 15, unknown: 1, completed: 16, rate: null });
  const zh = formatDirectMetric(withPending, 'mention', false, { unauditedCount: 1 });
  assert.equal(zh.isCalmZero, true);
  assert.equal(zh.primary, '尚未命中');
  assert.equal(zh.ringCenter, '0/15');
  assert.match(zh.subline, /15 条已核对均未见/);
  assert.match(zh.subline, /另 1 条分析中/);

  const en = formatDirectMetric(withPending, 'citation', true, { unauditedCount: 0 });
  assert.equal(en.isCalmZero, true);
  assert.equal(en.primary, 'None yet');
  assert.equal(en.ringCenter, '0/15');
  assert.match(en.subline, /0 of 15 verified/);
  assert.match(en.subline, /1 Couldn't verify/);

  const allVerifiedZero = makeMetric({ yes: 0, no: 16, unknown: 0, completed: 16, rate: 0 });
  const cleanZero = formatDirectMetric(allVerifiedZero, 'mention', true);
  assert.equal(cleanZero.isCalmZero, true);
  assert.equal(cleanZero.primary, 'None yet');
  assert.equal(cleanZero.ringCenter, '0/16');
  assert.equal(cleanZero.subline, '0 of 16 verified answers mentioned your brand');
});

test('formatDirectMetric restores full percentage gauge immediately when positives are non-zero', () => {
  const positive = makeMetric({ yes: 2, no: 14, unknown: 0, completed: 16, rate: 12.5 });
  const res = formatDirectMetric(positive, 'mention', true);
  assert.equal(res.isCalmZero, undefined);
  assert.equal(res.primary, '12.5%');
  assert.equal(res.ringCenter, '2/16');

  const partial = makeMetric({ yes: 2, no: 13, unknown: 1, completed: 16, rate: null });
  const partialRes = formatDirectMetric(partial, 'citation', false, { unauditedCount: 1 });
  assert.equal(partialRes.isCalmZero, undefined);
  assert.equal(partialRes.qualifier, '至少');
  assert.equal(partialRes.primary, '12.5%');
  assert.equal(partialRes.ringCenter, '2/16');
});

test('formatDirectMetric keeps analyzing state when all captured answers are still unverified', () => {
  const allUnknown = makeMetric({ yes: 0, no: 0, unknown: 4, completed: 4, rate: null });
  const res = formatDirectMetric(allUnknown, 'mention', true, { unauditedCount: 4 });
  assert.equal(res.isCalmZero, undefined);
  assert.equal(res.primary, 'Analyzing');
  assert.equal(res.ringCenter, '…');
});
