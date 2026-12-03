import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveEvidenceQuote } from './question-planner-helpers';

test('resolveEvidenceQuote snaps markdown formatting, link stripping, whitespace and mild paraphrasing back to exact verbatim source text', () => {
  const readme = [
    '# OpenGEO',
    '- **Local-first**: runs on [Next.js](https://nextjs.org) with `SQLite` \u2014 no cloud account needed.',
    'OpenGEO tracks how ChatGPT, Perplexity, and Google AI Overviews cite your product and generates actionable fixes locally.',
    'Keep source passages with their original links\nacross every saved audit run.',
  ].join('\n');

  // Exact match
  const exact = 'OpenGEO tracks how ChatGPT, Perplexity, and Google AI Overviews cite your product and generates actionable fixes locally.';
  assert.equal(resolveEvidenceQuote(exact, [readme]), exact);

  // Markdown bold, backticks, inline link, em-dash, and list bullet stripped
  const strippedMd = 'Local-first: runs on Next.js with SQLite - no cloud account needed.';
  const snappedMd = resolveEvidenceQuote(strippedMd, [readme]);
  assert.ok(snappedMd && readme.includes(snappedMd), `Expected exact substring, got: ${snappedMd}`);
  assert.match(snappedMd!, /Next\.js/);

  // Newline collapsed to space
  const collapsed = 'Keep source passages with their original links across every saved audit run.';
  const snappedNewline = resolveEvidenceQuote(collapsed, [readme]);
  assert.ok(snappedNewline && readme.includes(snappedNewline));
  assert.match(snappedNewline!, /original links\nacross/);

  // Mild DeepSeek-style paraphrase (synonyms + omitted tail)
  const paraphrased = 'OpenGEO monitors how ChatGPT, Perplexity, and Google AI Overviews cite your product and creates actionable fixes.';
  const snappedParaphrase = resolveEvidenceQuote(paraphrased, [readme]);
  assert.equal(snappedParaphrase, exact);

  // Fabricated or unrelated text must NOT snap
  assert.equal(resolveEvidenceQuote('This product offers enterprise SSO and multi-region Kubernetes failover.', [readme]), null);
  assert.equal(resolveEvidenceQuote('UNSEEN_SOURCE_SENTINEL is real source text beyond the supplied excerpt.', [readme]), null);
});

