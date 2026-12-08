import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalSourceKey,
  sameCanonicalSource,
  unwrapSourceUrl,
} from './overview-sources';

test('canonicalSourceKey strips UTM parameters, fragments, trailing slashes, and www', () => {
  assert.equal(
    canonicalSourceKey('https://www.peec.ai/pricing/?utm_source=chatgpt.com#top'),
    'https://peec.ai/pricing',
  );
  assert.equal(
    sameCanonicalSource(
      'https://github.com/cooleryu/opengeo?utm_source=chatgpt.com',
      'https://github.com/cooleryu/opengeo/',
    ),
    true,
  );
  assert.equal(
    canonicalSourceKey('https://www.google.com/goto?url=OPAQUE1') ===
      canonicalSourceKey('https://www.google.com/goto?url=OPAQUE2'),
    false,
  );
  assert.equal(
    unwrapSourceUrl('https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Fguide'),
    'https://example.com/guide',
  );
});
