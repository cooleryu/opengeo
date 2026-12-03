import assert from 'node:assert/strict';
import { test } from 'node:test';
import { improvementModelSettings, loadImprovementModel } from './improvement-model';

test('improvements use the analysis model saved in Settings', async () => {
  const settings = improvementModelSettings({ configured: true, model: 'deepseek-flash' });
  assert.deepEqual(settings, { modelConfigured: true, modelName: 'deepseek-flash' });
  const apiModel = { generateObject: async () => ({ ok: true }) };
  assert.equal(await loadImprovementModel({ settings: () => settings, api: async () => apiModel }), apiModel);
});

test('without a saved analysis model, improvements stop before any model call', async () => {
  const settings = improvementModelSettings({ configured: false, model: 'deepseek-flash' });
  assert.deepEqual(settings, { modelConfigured: false, modelName: null });
  let calls = 0;
  await assert.rejects(loadImprovementModel({ settings: () => settings,
    api: async () => { calls++; return { generateObject: async () => ({}) }; } }), /设置/);
  assert.equal(calls, 0);
});
