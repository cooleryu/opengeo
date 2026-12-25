import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const DEV_SERVER = fileURLToPath(new URL('./dev-server.mjs', import.meta.url));

function runInCheckout(prepare, args = []) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-dev-server-'));
  try {
    prepare(cwd);
    return spawnSync(process.execPath, [DEV_SERVER, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, NODE_OPTIONS: '', OPENGEO_DEV_MAX_MEM_MB: '1024' },
    });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

test('npm run dev starts the Next.js JS entry with node, without any node_modules/.bin shim', () => {
  // The fake checkout has no .bin folder: relying on next/next.cmd there fails on every platform.
  const result = runInCheckout((cwd) => {
    const bin = path.join(cwd, 'node_modules', 'next', 'dist', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(
      path.join(bin, 'next'),
      'console.log(JSON.stringify({ exec: process.execPath, args: process.argv.slice(2), options: process.env.NODE_OPTIONS }));\n',
    );
  }, ['--experimental-https']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    exec: process.execPath,
    args: ['dev', '--webpack', '--hostname', '127.0.0.1', '--port', '4327', '--experimental-https'],
    options: '--max-old-space-size=1024',
  });
});

test('npm run dev explains a missing install once instead of crash-looping', () => {
  const result = runInCheckout(() => {});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /npm install/);
  assert.doesNotMatch(result.stderr, /restarting|rapid crashes/);
});
