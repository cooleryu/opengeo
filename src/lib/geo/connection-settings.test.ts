import './test-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { GET, PUT } from '@/app/api/geo/settings/route';
import {
  getGeoConnectionSettings,
  getGeoModelConnection,
  loadGeoModel,
  saveGeoConnectionSettings,
} from './connection-settings';
import { withGeoProject } from './projects';

const environmentNames = [
  'DATA_DIR',
  'OPENGEO_LLM_MODEL',
  'OPENGEO_LLM_API_KEY',
  'OPENGEO_LLM_BASE_URL',
  'DEEPSEEK_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
];
let previousEnvironment: Array<[string, string | undefined]>;
let temporary: string;
const previousFetch = globalThis.fetch;

beforeEach(() => {
  previousEnvironment = environmentNames.map((name) => [name, process.env[name]]);
  for (const name of environmentNames) delete process.env[name];
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-settings-'));
  process.env.DATA_DIR = temporary;
  globalThis.fetch = async () => {
    throw new Error('Unexpected network request');
  };
});
afterEach(() => {
  globalThis.fetch = previousFetch;
  for (const [name, value] of previousEnvironment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(temporary, { recursive: true, force: true });
});
const settingsFile = () => path.join(temporary, 'data/geo-settings.json');

test('environment fallback, blank-key preservation and shared settings never expose secrets', async () => {
  Object.assign(process.env, {
    OPENGEO_LLM_MODEL: 'original-model',
    OPENGEO_LLM_API_KEY: 'synthetic-model-key',
    OPENGEO_LLM_BASE_URL: 'https://api.deepseek.com/v1',
    DEEPSEEK_API_KEY: 'synthetic-ds-key',
  });
  assert.equal(getGeoConnectionSettings().model.source, 'environment');
  assert.equal(getGeoConnectionSettings().model.provider, 'deepseek');
  assert.equal(fs.existsSync(settingsFile()), false);
  saveGeoConnectionSettings({ section: 'model', values: { model: 'next-model', apiKey: '' } });
  assert.equal(getGeoModelConnection().apiKey, 'synthetic-model-key');
  assert.equal(getGeoModelConnection().model, 'next-model');
  assert.equal(fs.statSync(settingsFile()).mode & 0o777, 0o600);
  const saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  assert.equal(saved.model.apiKey, undefined, 'environment credentials are not unnecessarily copied');
  assert.deepEqual(withGeoProject('sample-project-two', getGeoConnectionSettings), getGeoConnectionSettings());
  const response = await GET(
    new NextRequest('http://127.0.0.1:4327/api/geo/settings', { headers: { host: '127.0.0.1:4327' } }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const serialized = await response.text();
  assert.equal(serialized.includes('synthetic-'), false);
  assert.equal(serialized.includes('apiKey'), false);
});

test('invalid settings and endpoint changes without a new key leave the previous file intact', async () => {
  saveGeoConnectionSettings({
    section: 'model',
    values: { provider: 'custom', baseURL: 'https://first.example.test/v1', model: 'first', apiKey: 'synthetic-first' },
  });
  const previous = fs.readFileSync(settingsFile(), 'utf8');
  for (const input of [
    { section: 'model', values: { provider: 'unknown' } },
    { section: 'model', values: { model: '' } },
    { section: 'model', values: { baseURL: 'https://secret-user:secret-key@example.test/v1' } },
    { section: 'model', values: { baseURL: 'https://example.test/v1?key=secret-key' } },
    { section: 'model', values: { baseURL: 'https://second.example.test/v1', apiKey: '' } },
    { section: 'model', values: { provider: 'deepseek' } },
    { section: 'unknown', values: { apiKey: 'synthetic-key' } },
  ]) {
    assert.throws(() => saveGeoConnectionSettings(input));
    assert.equal(fs.readFileSync(settingsFile(), 'utf8'), previous);
  }
  const request = new NextRequest('http://localhost/api/geo/settings', {
    method: 'PUT',
    headers: { host: '127.0.0.1:4327', origin: 'http://unrelated.example', 'content-type': 'application/json' },
    body: JSON.stringify({ section: 'model', values: { apiKey: 'synthetic-rejected' } }),
  });
  assert.equal((await PUT(request)).status, 403);
  const rebind = new NextRequest('http://evil.test/api/geo/settings', {
    method: 'PUT',
    headers: { host: 'evil.test', origin: 'http://evil.test', 'content-type': 'application/json' },
    body: JSON.stringify({ section: 'model', values: { apiKey: 'synthetic-rejected' } }),
  });
  assert.equal((await PUT(rebind)).status, 403);
  const malformed = new NextRequest('http://127.0.0.1:4327/api/geo/settings', {
    method: 'PUT',
    headers: { host: '127.0.0.1:4327', origin: 'http://127.0.0.1:4327', 'content-type': 'application/json' },
    body: '{"apiKey":"synthetic-private',
  });
  const response = await PUT(malformed);
  assert.equal(response.status, 400);
  assert.equal((await response.text()).includes('synthetic-private'), false);
  assert.equal(fs.readFileSync(settingsFile(), 'utf8'), previous);
});

test('saving takes effect on the next real model request without a restart', async () => {
  const calls: Array<{ url: string; key: string | null; model: string }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    assert.ok(url.startsWith('https://first.example.test/') || url.startsWith('https://second.example.test/'));
    calls.push({ url, key: new Headers(init?.headers).get('authorization'), model: JSON.parse(String(init?.body)).model });
    return new Response(
      JSON.stringify({
        id: 'synthetic',
        object: 'chat.completion',
        created: 1,
        model: 'synthetic',
        choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}', refusal: null }, finish_reason: 'stop' }],
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );
  };
  saveGeoConnectionSettings({
    section: 'model',
    values: { provider: 'custom', baseURL: 'https://first.example.test/v1', model: 'first', apiKey: 'synthetic-first' },
  });
  const input = { schema: z.object({ ok: z.boolean() }), messages: [{ role: 'user' as const, content: 'Return JSON with ok=true.' }] };
  assert.deepEqual(await (await loadGeoModel()).generateObject(input), { ok: true });
  saveGeoConnectionSettings({
    section: 'model',
    values: { baseURL: 'https://second.example.test/v1', model: 'second', apiKey: 'synthetic-second' },
  });
  assert.deepEqual(await (await loadGeoModel()).generateObject(input), { ok: true });
  assert.deepEqual(calls, [
    { url: 'https://first.example.test/v1/chat/completions', key: 'Bearer synthetic-first', model: 'first' },
    { url: 'https://second.example.test/v1/chat/completions', key: 'Bearer synthetic-second', model: 'second' },
  ]);
});

test('GEMINI_API_KEY and DEEPSEEK_API_KEY env select their providers', () => {
  Object.assign(process.env, { GEMINI_API_KEY: 'synthetic-gemini-key' });
  const geminiConn = getGeoModelConnection();
  assert.equal(geminiConn.provider, 'gemini');
  assert.equal(geminiConn.model, 'gemini-3.8-flash');
  assert.equal(geminiConn.configured, true);
  assert.equal(geminiConn.apiKey, 'synthetic-gemini-key');

  delete process.env.GEMINI_API_KEY;
  Object.assign(process.env, {
    OPENGEO_LLM_MODEL: 'deepseek-flash',
    OPENGEO_LLM_BASE_URL: 'https://api.deepseek.com',
    DEEPSEEK_API_KEY: 'synthetic-ds-key',
  });
  const dsConn = getGeoModelConnection();
  assert.equal(dsConn.provider, 'deepseek');
  assert.equal(dsConn.configured, true);
  assert.equal(dsConn.apiKey, 'synthetic-ds-key');
});

test('DEEPSEEK_API_KEY alone is a complete configuration', () => {
  process.env.DEEPSEEK_API_KEY = 'synthetic-ds-key';
  assert.deepEqual(getGeoModelConnection(), {
    provider: 'deepseek',
    baseURL: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    apiKey: 'synthetic-ds-key',
    configured: true,
    source: 'environment',
  });

  process.env.OPENGEO_LLM_MODEL = 'deepseek-other';
  assert.equal(getGeoModelConnection().provider, 'deepseek');
  assert.equal(getGeoModelConnection().model, 'deepseek-other');
});

test('a DeepSeek key never redirects another configured provider', () => {
  process.env.DEEPSEEK_API_KEY = 'synthetic-ds-key';

  process.env.GEMINI_API_KEY = 'synthetic-gemini-key';
  assert.equal(getGeoModelConnection().provider, 'gemini');
  assert.equal(getGeoModelConnection().apiKey, 'synthetic-gemini-key');
  delete process.env.GEMINI_API_KEY;

  process.env.OPENGEO_LLM_MODEL = 'openai-model';
  process.env.OPENAI_API_KEY = 'synthetic-openai-key';
  assert.equal(getGeoModelConnection().provider, 'openai');
  assert.equal(getGeoModelConnection().apiKey, 'synthetic-openai-key');
  delete process.env.OPENAI_API_KEY;

  process.env.OPENGEO_LLM_API_KEY = 'synthetic-explicit-key';
  assert.equal(getGeoModelConnection().baseURL, 'https://api.openai.com/v1');
  assert.equal(getGeoModelConnection().apiKey, 'synthetic-explicit-key');
  delete process.env.OPENGEO_LLM_API_KEY;

  saveGeoConnectionSettings({
    section: 'model',
    values: { provider: 'openai', model: 'saved-model', apiKey: 'synthetic-saved' },
  });
  assert.equal(getGeoModelConnection().baseURL, 'https://api.openai.com/v1', 'a saved key only goes to its own provider');
});
