import './test-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { GET as captureGet, POST as capturePost } from '@/app/api/geo/browser-observations/route';
import { POST as candidatesPost } from '@/app/api/geo/competitor-candidates/route';
import { POST as competitorPost } from '@/app/api/geo/competitor/route';
import { GET as evidenceGet } from '@/app/api/geo/evidence/route';
import { POST as orderPost } from '@/app/api/geo/overview-order/route';
import { GET as versionGet } from '@/app/api/geo/overview-version/route';
import { GET as contextGet, PUT as contextPut } from '@/app/api/geo/project-context/route';
import { GET as researchGet, POST as researchPost } from '@/app/api/geo/research/route';
import { GET as robotsGet } from '@/app/api/geo/robots-check/route';
import { POST as geoPost } from '@/app/api/geo/route';
import { CompetitorError } from './competitors';
import { routeErrorResponse } from './i18n-server';

const HAN = /\p{Script=Han}/u;
const ORIGIN = 'http://127.0.0.1:4327';

function request(pathname: string, language: string | null, method = 'GET', body?: unknown) {
  return new NextRequest(`${ORIGIN}/api/geo/${pathname}`, {
    method,
    headers: {
      host: '127.0.0.1:4327',
      origin: ORIGIN,
      'content-type': 'application/json',
      ...(language ? { 'accept-language': language } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

type Handler = (request: NextRequest) => Response | Promise<Response>;
const cases: Array<[string, Handler, string, string, unknown, number]> = [
  ['capture without ids', captureGet, 'browser-observations', 'GET', undefined, 400],
  ['capture with a bad shape', capturePost, 'browser-observations', 'POST', { projectId: 'sample-project' }, 400],
  ['competitor suggestions with a bad language', candidatesPost, 'competitor-candidates', 'POST', { projectId: 'sample-project', language: 'fr' }, 400],
  ['competitor with a bad body', competitorPost, 'competitor', 'POST', [], 400],
  ['competitor with an uncoded domain error', competitorPost, 'competitor', 'POST', { projectId: 'sample-project', target: 'nope' }, 400],
  ['evidence outside the project', evidenceGet, 'evidence?project=sample-project&path=nope.md', 'GET', undefined, 404],
  ['evidence for an unknown project', evidenceGet, 'evidence?project=missing', 'GET', undefined, 404],
  ['overview order without ids', orderPost, 'overview-order', 'POST', { projectId: 'sample-project' }, 400],
  ['overview version for an unknown project', versionGet, 'overview-version?project=missing', 'GET', undefined, 404],
  ['fact sheet for an unknown project', contextGet, 'project-context?project=missing', 'GET', undefined, 404],
  ['empty fact sheet', contextPut, 'project-context', 'PUT', { project: 'sample-project', markdown: ' ' }, 400],
  ['oversized fact sheet', contextPut, 'project-context', 'PUT', { project: 'sample-project', markdown: 'x'.repeat(70_000) }, 400],
  ['research with a bad filter', researchGet, 'research?project=sample-project&language=fr', 'GET', undefined, 400],
  ['retired search collection', researchPost, 'research', 'POST', { action: 'run' }, 410],
  ['robots check for an unknown project', robotsGet, 'robots-check?project=missing', 'GET', undefined, 404],
  ['main action with an uncoded domain error', geoPost, 'geo', 'POST', { projectId: 'sample-project', action: 'nope' }, 400],
];

for (const [name, handler, pathname, method, body, status] of cases) {
  test(`API errors follow the request language: ${name}`, async () => {
    for (const language of [null, 'en-US,en;q=0.9']) {
      const response = await handler(request(pathname, language, method, body));
      assert.equal(response.status, status);
      const payload = (await response.json()) as { error: string; code: string };
      assert.ok(payload.error && payload.code);
      assert.doesNotMatch(JSON.stringify(payload), HAN);
    }
    const zh = await handler(request(pathname, 'zh-CN,zh;q=0.9', method, body));
    assert.equal(zh.status, status);
    assert.match(((await zh.json()) as { error: string }).error, HAN);
  });
}

test('routeErrorResponse keeps statuses, hides untranslated text from English, and survives system errors', async () => {
  const message = '\u522b\u540d\u6700\u591a 12 \u4e2a\u3002';
  const missing = routeErrorResponse(new CompetitorError(message, 404), 'en', 'competitor_target_failed');
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'The requested item was not found.', code: 'not_found' });
  assert.equal((await routeErrorResponse(new CompetitorError(message), 'zh', 'competitor_target_failed').json()).error, message);

  const system = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  const failed = routeErrorResponse(system, 'en', 'evidence_unreadable');
  assert.equal(failed.status, 500);
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await failed.json(), {
    error: 'This file cannot be read right now.',
    code: 'evidence_unreadable',
    detail: 'EACCES: permission denied',
  });
});

test('API routes hold no hardcoded Chinese text', () => {
  for (const file of fs.globSync('src/app/api/**/route.ts')) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), HAN, file);
  }
});
