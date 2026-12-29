import assert from 'node:assert/strict';
import test from 'node:test';
import { runAuditCli } from '../plugin/skills/ai-search-visibility-check/scripts/opengeo-audit.mjs';
import { detectVendorSignals } from '../plugin/skills/ai-search-visibility-check/scripts/vendor-signals.mjs';

const SITE = 'toolreviews.example';
const signals = (html) => detectVendorSignals(html, SITE);

test('each sign that a site sells software is reported once', () => {
  assert.deepEqual(signals('<a href="/pricing">See options</a>'), ['pricing_nav']);
  assert.deepEqual(signals('<a href="https://www.toolreviews.example/x">Plans &amp; Pricing</a>'), ['pricing_nav']);
  assert.deepEqual(signals('<button>Book a live demo</button>'), ['trial_demo_cta']);
  assert.deepEqual(signals('<a href="/join" aria-label="Create your free account"><svg></svg></a>'), ['signup_cta']);
  assert.deepEqual(signals('<script type="application/ld+json">{"@type":["Product","SoftwareApplication"]}</script>'), ['software_jsonld']);
  assert.deepEqual(signals('<button>Start free trial</button><button>Start free trial</button>'), ['trial_demo_cta'], 'a trial button is not also a sign-up');
  assert.deepEqual(
    signals('<a href="/plans/">Plans</a><button>Get started</button><button>Request a demo</button>'),
    ['pricing_nav', 'trial_demo_cta', 'signup_cta'],
  );
});

test('an ordinary editorial page raises no signals', () => {
  assert.deepEqual(signals(null), []);
  assert.deepEqual(signals(''), []);
  assert.deepEqual(signals('<p>We compared pricing, free trials and demos of 12 tools.</p>'), []);
  assert.deepEqual(signals('<a href="https://acme.example/pricing">Pricing</a>'), [], 'a link to the pricing of a reviewed product');
  assert.deepEqual(signals('<button>Sign up for our newsletter</button>'), []);
  assert.deepEqual(signals('<!-- <button>Start free trial</button> --><script>"<button>Book a demo</button>"</script>'), []);
});

/** Runs `page` on canned responses, without any network access. */
async function pageJson(respond, { cdpUrl = '', renderHtml } = {}) {
  const write = process.stdout.write;
  let stdout = '';
  process.stdout.write = (chunk) => {
    stdout += chunk;
    return true;
  };
  try {
    const args = ['page', '--url', `https://${SITE}/`, '--no-robots', ...(cdpUrl ? ['--cdp-url', cdpUrl] : [])];
    await runAuditCli(args, {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async () => ({ truncated: false, headers: { 'content-type': 'text/html' }, ...respond }),
      ...(renderHtml ? { renderHtml } : {}),
    });
  } finally {
    process.stdout.write = write;
  }
  return JSON.parse(stdout);
}

test('the page command reports vendorSignals, and null when a bot wall hides the site', async () => {
  const text = `<html><body><h1>Best tools</h1><p>${'Honest reviews of every tool. '.repeat(20)}</p><a href="/pricing">Pricing</a><button>Start free trial</button></body></html>`;
  const challenge = '<html><title>Just a moment...</title><body>Checking your browser before accessing the site.</body></html>';
  assert.deepEqual((await pageJson({ status: 200, text })).vendorSignals, ['pricing_nav', 'trial_demo_cta']);

  const walled = await pageJson({ status: 403, text: challenge, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } });
  assert.equal(walled.coverage.blocked, true);
  assert.equal(walled.vendorSignals, null);

  const rescuedByCdp = await pageJson(
    { status: 403, text: challenge, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } },
    { cdpUrl: 'http://127.0.0.1:9222', renderHtml: async () => text },
  );
  assert.equal(rescuedByCdp.coverage.renderedAvailable, true);
  assert.deepEqual(rescuedByCdp.vendorSignals, ['pricing_nav', 'trial_demo_cta']);

  const staticOkCdpBlocked = await pageJson(
    { status: 200, text },
    { cdpUrl: 'http://127.0.0.1:9222', renderHtml: async () => challenge },
  );
  assert.equal(staticOkCdpBlocked.coverage.renderedAvailable, false);
  assert.deepEqual(staticOkCdpBlocked.vendorSignals, ['pricing_nav', 'trial_demo_cta']);
});
