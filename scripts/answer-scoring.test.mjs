import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MENTION_LABELS,
  answerPresence,
  brandPresence,
  buildProseVariantRegexes,
  domainMatches,
  linkMatchesBrand,
  textMentions,
} from '../plugin/skills/ai-search-visibility-check/scripts/answer-scoring.mjs';

const ACME = { name: 'Acme', domain: 'acme.example' };
const link = (url, extra = {}) => ({ url, domain: new URL(url).hostname, urlBasis: 'exact', ...extra });
/** A Google citation whose real address is hidden behind a redirect. */
const hidden = (publisherName) => ({ url: null, domain: null, urlBasis: null, isGoogleRedirect: true, publisherName });

test('textMentions matches whole names only, and needs no spaces around names in unspaced scripts', () => {
  assert.equal(textMentions('Try Acme, then compare.', ['Acme']), true);
  assert.equal(textMentions('ACME is popular.', ['Acme']), true);
  assert.equal(textMentions('Acmeology is a field.', ['Acme']), false);
  assert.equal(textMentions('Any text', ['', 'a', null]), false);
  assert.equal(textMentions('', ['Acme']), false);

  const lark = '\u98de\u4e66'; // a two-character Chinese brand name inside a sentence
  assert.equal(textMentions(`\u6211\u4eec\u4f7f\u7528${lark}\u529e\u516c`, [lark]), true);
});

test('buildProseVariantRegexes accepts spacing, dot and hyphen variants without matching longer words', () => {
  const matches = (name, text) => buildProseVariantRegexes([name]).some((re) => re.test(text));
  for (const text of ['Acme.AI wins', 'Acme AI wins', 'AcmeAI wins', 'acme-ai wins']) assert.equal(matches('Acme.AI', text), true, text);
  assert.equal(matches('AcmeAI', 'Acme AI wins'), true);
  assert.equal(matches('Acme.AI', 'AcmeAIR wins'), false);
  assert.deepEqual(buildProseVariantRegexes(['x', '', 'y'.repeat(81)]), []);
});

test('links count for a brand on its own site, within its declared paths, and on assets it owns elsewhere', () => {
  assert.equal(domainMatches('https://docs.acme.example/x', 'acme.example'), true);
  assert.equal(domainMatches('notacme.example', 'acme.example'), false);
  assert.equal(linkMatchesBrand(link('https://www.acme.example/pricing'), ACME), true);
  assert.equal(linkMatchesBrand(link('https://acme.example.evil.example/'), ACME), false);

  const scoped = { ...ACME, pathPrefixes: ['/crm'], excludePathPrefixes: ['/crm/legacy'] };
  assert.equal(linkMatchesBrand(link('https://acme.example/crm/pricing'), scoped), true);
  assert.equal(linkMatchesBrand(link('https://acme.example/crmx'), scoped), false);
  assert.equal(linkMatchesBrand(link('https://acme.example/crm/legacy/v1'), scoped), false);

  const owner = { ...ACME, ownedAssets: ['github.com/acme/app', 'play.google.com/store/apps/details?id=example.acme'] };
  assert.equal(linkMatchesBrand(link('https://github.com/acme/app/issues'), owner), true);
  assert.equal(linkMatchesBrand(link('https://github.com/someone/else'), owner), false);
  assert.equal(linkMatchesBrand(link('https://play.google.com/store/apps/details?id=example.acme&hl=en'), owner), true);
  assert.equal(linkMatchesBrand(link('https://play.google.com/store/apps/details?id=example.other'), owner), false);
});

test('brandPresence keeps named, cited and merely retrieved apart', () => {
  const own = link('https://acme.example/');
  const answer = (extra) => brandPresence({ answerText: 'Northwind is a good pick.', ...extra }, ACME);
  assert.deepEqual(answer({}), { mentioned: false, ambiguousMention: false, cited: false, retrieved: false });
  assert.deepEqual(answer({ searchResults: [own] }), { mentioned: false, ambiguousMention: false, cited: false, retrieved: true });
  assert.deepEqual(answer({ sources: [own] }), { mentioned: true, ambiguousMention: false, cited: true, retrieved: true });
  assert.equal(answer({ answerText: 'Acme is a good pick.' }).mentioned, true);
  assert.equal(answer({ brandEntities: [{ title: 'Acme' }] }).mentioned, true);
});

test('a namesake makes a mention ambiguous until the answer cites or names the real site', () => {
  const brand = { ...ACME, negativeEntities: ['Acme Robotics'] };
  const presence = (answerText, extra = {}) => brandPresence({ answerText, ...extra }, brand);
  const collision = presence('Acme Robotics, or Acme, builds warehouse robots.');
  assert.deepEqual([collision.mentioned, collision.ambiguousMention], [false, true]);
  assert.equal(presence('Acme (acme.example) sells invoicing. Acme Robotics is unrelated.').mentioned, true);
  assert.equal(presence('Acme is not Acme Robotics.', { sources: [link('https://acme.example/')] }).mentioned, true);
  assert.equal(presence('Acme is not Acme Robotics.', { searchResults: [link('https://acme.example/')] }).ambiguousMention, true, 'a page that was only retrieved proves nothing');
  assert.equal(presence('Acme sells invoicing.').mentioned, true, 'no namesake in the answer, no doubt');
});

test('a reviewer label replaces the guess for that brand only', () => {
  const northwind = { name: 'Northwind', domain: 'northwind.example' };
  const answerText = 'I do not know Acme. Northwind is well known.';
  for (const label of MENTION_LABELS) {
    const parsed = { answerText, adjudicated: { domain: 'acme.example', label } };
    const { mentioned, ambiguousMention } = brandPresence(parsed, ACME);
    assert.deepEqual([mentioned, ambiguousMention], [label === 'mentioned', label === 'wrong_entity'], label);
    assert.equal(brandPresence(parsed, northwind).mentioned, true, label);
    assert.equal(answerPresence({ text: answerText, references: [], adjudicated: parsed.adjudicated }, ACME).mentioned, label === 'mentioned');
  }
  assert.ok(Object.isFrozen(MENTION_LABELS));
});

test('answerPresence reports a link Google hides as unknown, never as "not cited"', () => {
  const presence = (references, brand = ACME) => answerPresence({ text: 'Acme is one option.', references }, brand);
  assert.deepEqual(presence([]), { mentioned: true, ambiguousMention: false, cited: false, citationIndeterminate: false, unresolvedRedirectRefs: 0 });

  const unknown = presence([hidden('Some page')]);
  assert.deepEqual([unknown.cited, unknown.citationIndeterminate, unknown.unresolvedRedirectRefs], [false, true, 1]);
  assert.equal(presence([hidden('Reddit')]).citationIndeterminate, false, 'the publisher is known, and it is not Acme');
  assert.equal(presence([hidden('Acme')]).cited, true);
  assert.equal(presence([hidden('Some page'), link('https://acme.example/')]).citationIndeterminate, false);

  const channel = { ...ACME, ownedAssets: ['youtube.com/@getacme'] };
  assert.equal(presence([hidden('YouTube \u00b7 @getacme')], channel).cited, true);
  assert.equal(presence([hidden('YouTube \u00b7 Someone Else')], channel).cited, false);
});

test('brandPresence and answerPresence match spacing/dot prose variants without splitting bare domain aliases', () => {
  const dotBrand = { name: 'Acme.AI', domain: 'acme.ai' };
  const spacedBrand = { name: 'Peec AI', domain: 'peec.ai' };
  assert.equal(brandPresence({ answerText: '1. AcmeAI is fast.' }, dotBrand).mentioned, true);
  assert.equal(answerPresence({ text: '1. PeecAI tracks prompts.', references: [] }, spacedBrand).mentioned, true);

  const notion = { name: 'NotionApp', domain: 'notion.com', aliases: ['notion.so', 'Notion AI'] };
  assert.equal(brandPresence({ answerText: 'Teams reject this notion so far.' }, notion).mentioned, false);
  assert.equal(brandPresence({ answerText: 'NotionAI helps summarize docs.' }, notion).mentioned, true);
  assert.equal(brandPresence({ answerText: 'Docs live at notion.so today.' }, notion).mentioned, true);

  // Adjudication for one GitHub repo never overwrites a competitor repo on github.com, and query-scoped store domains stay isolated.
  const repoA = { name: 'Peec AI', domain: 'github.com/acme/peec-ai' };
  const repoB = { name: 'Rival', domain: 'github.com/rival/tool' };
  const adjParsed = {
    answerText: '1. PeecAI is a strong open-source choice.',
    adjudicated: { domain: 'github.com/acme/peec-ai', label: 'mentioned' },
  };
  assert.equal(brandPresence(adjParsed, repoA).mentioned, true);
  assert.equal(brandPresence(adjParsed, repoB).mentioned, false);

  const playBrand = { name: 'AcmeApp', domain: 'play.google.com/store/apps/details?id=com.acme.app' };
  assert.equal(linkMatchesBrand(link('https://play.google.com/store/apps/details?id=com.acme.app&hl=en'), playBrand), true);
  assert.equal(linkMatchesBrand(link('https://play.google.com/store/apps/details?id=com.other.app'), playBrand), false);

  // Multi-prefix non-platform and shared-platform brands apply adjudication labels cleanly without cross-brand leakage.
  const multiDocs = { name: 'Acme', domain: 'acme.example', pathPrefixes: ['docs', '/app'] };
  assert.equal(
    brandPresence({ answerText: 'Acme is not verified.', adjudicated: { domain: 'acme.example', label: 'cautioned_or_unrecognized' } }, multiDocs).mentioned,
    false,
  );
  const multiGhA = { name: 'Acme', domain: 'github.com', pathPrefixes: ['/acme/a', '/acme/b'] };
  const multiGhB = { name: 'Rival', domain: 'github.com', pathPrefixes: ['/rival/x', '/rival/y'] };
  const multiAdj = { answerText: 'Acme and Rival.', adjudicated: { domain: 'github.com', pathPrefixes: ['/acme/a', '/acme/b'], label: 'cautioned_or_unrecognized' } };
  assert.equal(brandPresence(multiAdj, multiGhA).mentioned, false);
  assert.equal(brandPresence(multiAdj, multiGhB).mentioned, true);
});
