import './test-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { NextRequest } from 'next/server';
import { POST as competitorPost } from '@/app/api/geo/competitor/route';
import { POST as competitorCandidatesPost } from '@/app/api/geo/competitor-candidates/route';
import { POST as overviewOrderPost } from '@/app/api/geo/overview-order/route';
import { PUT as projectContextPut } from '@/app/api/geo/project-context/route';
import { POST as projectsPost } from '@/app/api/geo/projects/route';
import { POST as researchPost } from '@/app/api/geo/research/route';
import { POST as geoPost } from '@/app/api/geo/route';
import { PUT as settingsPut } from '@/app/api/geo/settings/route';
import { handleConnectionTestRequest } from './connection-test';
import { LocalRequestError, requireLocalRequest } from './local-request';

const request = (headers: Record<string, string> = {}) => new Request('http://localhost:4327/api/geo/projects', {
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
    await settingsPut(rebind('/api/geo/settings', 'PUT')),
    await handleConnectionTestRequest(rebind('/api/geo/settings/test')),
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

test('every GET route rejects DNS rebinding, localhost, and cross-site reads before doing any work', async () => {
  // Routes are discovered from disk so a new unguarded GET fails here.
  const files = fs
    .globSync('src/app/api/**/route.ts')
    .filter((file) => /export (?:async )?function GET\b/.test(fs.readFileSync(file, 'utf8')));
  assert.ok(files.length >= 14, `expected every GET route, found ${files.length}`);
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error('No network allowed');
  };
  try {
    for (const file of files) {
      const { GET } = (await import(pathToFileURL(path.resolve(file)).href)) as {
        GET: (request: NextRequest) => Response | Promise<Response>;
      };
      const pathname = path.dirname(path.relative('src/app', file)).split(path.sep).join('/');
      const attempts: Array<Record<string, string>> = [
        { host: 'attacker.test:4327', 'sec-fetch-site': 'same-origin' },
        { host: 'localhost:4327', 'sec-fetch-site': 'same-origin' },
        { host: '127.0.0.1:4327', 'sec-fetch-site': 'cross-site' },
      ];
      for (const headers of attempts) {
        const response = await GET(
          new NextRequest(`http://localhost:4327/${pathname}?project=sample-project`, { headers }),
        );
        assert.equal(response.status, 403, `${file} must reject ${JSON.stringify(headers)}`);
      }
    }
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
