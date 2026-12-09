import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { POST as actionBoardPost } from '@/app/api/geo/action-board/route';
import { POST as competitorPost } from '@/app/api/geo/competitor/route';
import { POST as competitorCandidatesPost } from '@/app/api/geo/competitor-candidates/route';
import { POST as optimizationPost } from '@/app/api/geo/optimization/route';
import { POST as overviewOrderPost } from '@/app/api/geo/overview-order/route';
import { PUT as projectContextPut } from '@/app/api/geo/project-context/route';
import { POST as projectsPost } from '@/app/api/geo/projects/route';
import { POST as researchPost } from '@/app/api/geo/research/route';
import { POST as geoPost } from '@/app/api/geo/route';
import { PUT as settingsPut } from '@/app/api/geo/settings/route';
import { handleConnectionTestRequest } from './connection-test';
import { LocalRequestError, requireLocalRequest } from './local-request';

const request = (headers: Record<string, string> = {}) => new Request('http://localhost:4327/api/geo/optimization', {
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

test('local mutation routes reject DNS rebinding where Origin matches a non-loopback Host', async () => {
  const rebind = (pathname: string, method: 'POST' | 'PUT' = 'POST') =>
    new NextRequest(`http://attacker.test:4327${pathname}`, {
      method,
      headers: {
        host: 'attacker.test:4327',
        origin: 'http://attacker.test:4327',
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({}),
    });

  for (const response of [
    await optimizationPost(rebind('/api/geo/optimization')),
    await settingsPut(rebind('/api/geo/settings', 'PUT')),
    await handleConnectionTestRequest(rebind('/api/geo/settings/test')),
    await actionBoardPost(rebind('/api/geo/action-board')),
    await projectContextPut(rebind('/api/geo/project-context', 'PUT')),
    await projectsPost(rebind('/api/geo/projects')),
    await geoPost(rebind('/api/geo')),
    await researchPost(rebind('/api/geo/research')),
    await competitorPost(rebind('/api/geo/competitor')),
    await competitorCandidatesPost(rebind('/api/geo/competitor-candidates')),
    await overviewOrderPost(rebind('/api/geo/overview-order')),
  ]) {
    assert.equal(response.status, 403);
  }
});
