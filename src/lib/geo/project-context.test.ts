import './test-fixtures';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';
import {
  getProjectContextPath,
  projectContextExists,
  readProjectContext,
  readProjectContextForAgents,
  writeProjectContext,
} from './project-context';
import { projectDataDirectory, resolveGeoProject, withGeoProject } from './projects';

const previousDataDir = process.env.DATA_DIR;
let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-context-'));
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('readProjectContext synthesizes without creating files, and writeProjectContext persists maintainer edits', () => {
  const projectId = resolveGeoProject('sample-project');
  assert.equal(projectContextExists(projectId), false);

  const initial = readProjectContext(projectId);
  assert.equal(initial.source, 'synthesized');
  assert.match(initial.markdown, /Project Fact Sheet/);
  assert.equal(fs.existsSync(getProjectContextPath(projectId)), false);
  assert.equal(fs.existsSync(path.join(tempDir, 'data', 'db.sqlite')), false);

  const custom = '# SampleProject\n\n- Core audience: Solo indie developers\n';
  const savedPath = writeProjectContext(projectId, custom);
  assert.equal(fs.existsSync(savedPath), true);
  assert.equal(projectContextExists(projectId), true);

  const reread = readProjectContext(projectId);
  assert.equal(reread.source, 'file');
  assert.equal(reread.markdown, custom);
});

test('readProjectContextForAgents appends live site facts and verified quotes without modifying project-context.md', () => {
  const projectId = resolveGeoProject('sample-project');
  const custom = '# SampleProject\n\n- Maintainer note: keep tone concise.\n';
  writeProjectContext(projectId, custom);

  const auditFile = withGeoProject(projectId, () => path.join(projectDataDirectory(), 'page-audit.json'));
  fs.mkdirSync(path.dirname(auditFile), { recursive: true });
  fs.writeFileSync(
    auditFile,
    JSON.stringify({
      version: 1,
      latest: {
        siteFactsPages: ['https://example.com/pricing', 'https://example.com/integrations'],
        signalSheet: {
          verifiedQuotes: [
            {
              competitor: 'RivalOne',
              quote: 'RivalOne offers transparent per-seat pricing.',
              engine: 'chatgpt',
              position: 1,
            },
          ],
        },
      },
    }),
    'utf8',
  );

  const forAgents = readProjectContextForAgents(projectId);
  assert.match(forAgents.markdown, /Maintainer note: keep tone concise/);
  assert.match(forAgents.markdown, /https:\/\/example\.com\/pricing/);
  assert.match(forAgents.markdown, /RivalOne \(chatgpt #1\): "RivalOne offers transparent per-seat pricing\."/);

  // Editor read and file on disk remain strictly untouched.
  const editorView = readProjectContext(projectId);
  assert.equal(editorView.markdown, custom);
  assert.equal(fs.readFileSync(getProjectContextPath(projectId), 'utf8'), custom);
});
