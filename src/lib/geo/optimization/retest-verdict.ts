/**
 * How to read a same-question retest after a change shipped.
 *
 * One collection round is one sample per question, and answers move between runs on their own.
 * A retest that ran before search engines could index the change therefore says little in
 * either direction, and a gain carried by a single answer sits inside that noise: neither is
 * shown as a win until a later round confirms it. (Asking every question several times would
 * multiply the person's model spend, so the honest reading lives in the wording instead.)
 */
export type RetestVerdict =
  /** Ran under 72h after shipping, and the 7-day indexing window is still open. */
  | 'indexing_window'
  /** That early retest is the latest one, and the indexing window has passed. */
  | 'retest_due'
  /** Ran after the window, and at least two more answers mention or cite the site. */
  | 'lift'
  /** Ran after the window, and the gain is a single answer. */
  | 'too_small'
  /** Ran after the window, and nothing moved up. */
  | 'no_lift';

export const EARLY_RETEST_HOURS = 72;
export const INDEXING_WINDOW_HOURS = 7 * 24;
/** The smallest gain, in answers, that reads as more than run-to-run variation. */
export const MIN_CONFIRMED_GAIN = 2;

const HOUR_MS = 3_600_000;

export interface RetestVerdictInput {
  before: { mention: number; citation: number };
  after: { mention: number; citation: number };
  shippedAtMs: number | null;
  retestAtMs: number | null;
  /** Null before the page has a clock (first server render): an early retest then stays in the window. */
  nowMs: number | null;
}

export function classifyRetest(input: RetestVerdictInput): {
  verdict: RetestVerdict;
  elapsedHours: number | null;
  retestAfterShipHours: number | null;
  gain: number;
} {
  const known = (value: number | null): value is number => value !== null && Number.isFinite(value);
  const { shippedAtMs, retestAtMs, nowMs } = input;
  const elapsedHours =
    known(nowMs) && known(shippedAtMs) ? Math.max(0, (nowMs - shippedAtMs) / HOUR_MS) : null;
  const retestAfterShipHours =
    known(shippedAtMs) && known(retestAtMs) ? (retestAtMs - shippedAtMs) / HOUR_MS : null;
  const gain = Math.max(
    input.after.mention - input.before.mention,
    input.after.citation - input.before.citation,
  );
  // Whether the retest ran early needs only the two timestamps. Missing the retest time, a known
  // ship time stays cautious; with no ship time at all there is nothing to call it early against.
  const early =
    retestAfterShipHours !== null ? retestAfterShipHours < EARLY_RETEST_HOURS : elapsedHours !== null;
  const verdict: RetestVerdict = early
    ? elapsedHours !== null && elapsedHours >= INDEXING_WINDOW_HOURS
      ? 'retest_due'
      : 'indexing_window'
    : gain >= MIN_CONFIRMED_GAIN
      ? 'lift'
      : gain === 1
        ? 'too_small'
        : 'no_lift';
  return { verdict, elapsedHours, retestAfterShipHours, gain };
}
