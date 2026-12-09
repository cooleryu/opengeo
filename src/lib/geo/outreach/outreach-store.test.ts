import '../test-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULT_PROJECT_ID } from '../projects';
import {
  getOutreachRecord,
  readOutreachRecords,
  upsertOutreachRecord,
} from './outreach-store';

let temporaryDir: string;
let prevDataDir: string | undefined;

beforeEach(() => {
  prevDataDir = process.env.DATA_DIR;
  temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-outreach-store-test-'));
  process.env.DATA_DIR = temporaryDir;
});

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDataDir;
  fs.rmSync(temporaryDir, { recursive: true, force: true });
});

test('outreach store persists and updates records per project cleanly with atomic writes', () => {
  assert.deepEqual(readOutreachRecords(DEFAULT_PROJECT_ID), []);

  const saved = upsertOutreachRecord(DEFAULT_PROJECT_ID, {
    id: 'awesome:deeflect/awesome-geo',
    kind: 'awesome_pr',
    title: 'deeflect/awesome-geo',
    subtitle: 'AI cited list',
    targetUrl: 'https://github.com/deeflect/awesome-geo',
    status: 'prepared',
    awesomePrDraft: {
      upstreamOwner: 'deeflect',
      upstreamRepo: 'awesome-geo',
      defaultBranch: 'main',
      sectionHeading: 'Open-Source Tools',
      insertedLine: '- [OpenGEO](https://github.com/cooleryu/opengeo) - Local-first GEO audit tool.',
      contextSnippet: '+ - [OpenGEO](https://github.com/cooleryu/opengeo) - Local-first GEO audit tool.',
      prTitle: 'Add OpenGEO under Open-Source Tools',
      prBody: 'Adding OpenGEO.',
    },
    updatedAt: new Date().toISOString(),
  });

  assert.equal(saved.status, 'prepared');
  const loaded = getOutreachRecord(DEFAULT_PROJECT_ID, 'awesome:deeflect/awesome-geo');
  assert.equal(loaded?.awesomePrDraft?.sectionHeading, 'Open-Source Tools');

  const completed = upsertOutreachRecord(DEFAULT_PROJECT_ID, {
    ...saved,
    status: 'completed',
    resultUrl: 'https://github.com/deeflect/awesome-geo/pull/12',
    completedAt: new Date().toISOString(),
  });
  assert.equal(readOutreachRecords(DEFAULT_PROJECT_ID).length, 1);
  assert.equal(completed.resultUrl, 'https://github.com/deeflect/awesome-geo/pull/12');
});

test('outreach store isolates projects and falls back safely on malformed JSON', () => {
  upsertOutreachRecord(DEFAULT_PROJECT_ID, {
    id: 'dir:alternativeto',
    kind: 'directory_listing',
    title: 'AlternativeTo',
    subtitle: 'Directory',
    targetUrl: 'https://alternativeto.net/',
    status: 'completed',
    resultUrl: 'https://alternativeto.net/software/opengeo-ai/',
    completedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  assert.equal(readOutreachRecords(DEFAULT_PROJECT_ID).length, 1);
  assert.deepEqual(readOutreachRecords('sample-project-two'), []);
  assert.equal(getOutreachRecord('sample-project-two', 'dir:alternativeto'), null);

  const corruptFile = path.join(temporaryDir, 'data', 'outreach-actions.json');
  fs.writeFileSync(corruptFile, '{not-valid-json', 'utf8');
  assert.deepEqual(readOutreachRecords(DEFAULT_PROJECT_ID), []);
});
