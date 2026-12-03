import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LocalRequestError, requireLocalRequest } from './local-request';

const request = (headers: Record<string, string> = {}) => new Request('http://localhost:4327/api/geo/outreach', {
  method: 'POST', headers: { host: '127.0.0.1:4327', origin: 'http://127.0.0.1:4327',
    'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers },
});
const rejected = (error: unknown) => error instanceof LocalRequestError && error.code === 'forbidden_origin' && error.status === 403;

test('accepts actual Next normalized URL but only literal loopback authority', () => {
  assert.doesNotThrow(() => requireLocalRequest(request(), true));
  for (const host of ['example.com', 'localhost:4327', '127.0.0.1.evil.test', '127.0.0.1:4327@evil.test']) {
    assert.throws(() => requireLocalRequest(request({ host }), true), rejected);
  }
});
test('rejects cross-origin, cross-site, missing Origin, and form submissions', () => {
  const cases: Array<Record<string, string>> = [{origin:'https://evil.test'}, {'sec-fetch-site':'cross-site'}, {origin:''}, {'content-type':'text/plain'}];
  for (const headers of cases) {
    assert.throws(() => requireLocalRequest(request(headers), true), rejected);
  }
});
test('a read only needs the same origin, not a JSON body', () => {
  assert.doesNotThrow(() => requireLocalRequest(request({ origin: '', 'content-type': '' }), false));
  assert.throws(() => requireLocalRequest(request({ 'sec-fetch-site': 'cross-site' }), false), rejected);
});
