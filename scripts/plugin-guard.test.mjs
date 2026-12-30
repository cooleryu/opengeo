import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The plugin ships as a standalone folder: users copy it without the repository or node_modules.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLUGIN_DIR = path.join(ROOT, 'plugin');
const SKILLS_DIR = path.join(PLUGIN_DIR, 'skills');
const PURE_MODULES = [
  'page-forensics.mjs',
  'audit-report.mjs',
  'answer-capture.mjs',
  'answer-scoring.mjs',
  'site-check.mjs',
  'github-repo.mjs',
  'vendor-signals.mjs',
];

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

const relative = (file) => path.relative(ROOT, file);
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));

function skillDirOf(file) {
  const [skill] = path.relative(SKILLS_DIR, file).split(path.sep);
  return path.join(SKILLS_DIR, skill);
}

function moduleSpecifiers(source) {
  const patterns = [
    /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm,
    /^\s*export\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  return patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1]));
}

function withoutComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

// Numeric ranges so this file itself stays free of the characters it looks for.
function isCjk(codePoint) {
  return (
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0x3000 && codePoint <= 0x303f) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef)
  );
}

const pluginFiles = listFiles(PLUGIN_DIR);
const scriptFiles = pluginFiles.filter((file) => /\.(?:mjs|cjs|js)$/.test(file));

test('plugin scripts import only node: built-ins and files inside their own skill folder', () => {
  assert.ok(scriptFiles.length >= 4);
  for (const file of scriptFiles) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(withoutComments(source), /\brequire\s*\(/, `${relative(file)} must not use require()`);
    const skillDir = skillDirOf(file);
    for (const specifier of moduleSpecifiers(source)) {
      if (specifier.startsWith('node:')) continue;
      assert.match(specifier, /^\.\.?\//, `${relative(file)} imports "${specifier}"; only node: or relative paths are allowed`);
      const target = path.resolve(path.dirname(file), specifier);
      assert.ok(
        target.startsWith(skillDir + path.sep),
        `${relative(file)} imports "${specifier}", which leaves ${relative(skillDir)}`,
      );
      assert.ok(fs.existsSync(target), `${relative(file)} imports missing file "${specifier}"`);
    }
  }
});

test('shared audit modules stay pure: no node: imports, process, network, timers or top-level statements', () => {
  const dir = path.join(SKILLS_DIR, 'ai-search-visibility-check', 'scripts');
  for (const name of PURE_MODULES) {
    const source = fs.readFileSync(path.join(dir, name), 'utf8');
    const code = withoutComments(source);
    for (const specifier of moduleSpecifiers(source)) {
      assert.match(specifier, /^\.\//, `${name} may only import sibling modules, found "${specifier}"`);
    }
    assert.doesNotMatch(code, /\b(?:process|fetch|require|globalThis|console|setTimeout|setInterval|WebSocket|XMLHttpRequest)\b/, name);
    for (const [index, line] of code.split('\n').entries()) {
      if (!line || /^\s/.test(line)) continue;
      assert.match(
        line,
        /^(?:import |export (?:const|function) |const |function |[}\])])/,
        `${name}:${index + 1} is a top-level statement with possible side effects`,
      );
    }
  }
});

test('nothing under plugin/ contains CJK characters', () => {
  for (const file of pluginFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [index, line] of text.split('\n').entries()) {
      const hit = [...line].find((char) => isCjk(char.codePointAt(0)));
      assert.equal(hit, undefined, `${relative(file)}:${index + 1} contains U+${hit?.codePointAt(0).toString(16).toUpperCase()}`);
    }
  }
});

test('plugin manifests, skill metadata, CLI and marketplace listings agree', async () => {
  const pkg = readJson('package.json');
  const claude = readJson('plugin/.claude-plugin/plugin.json');
  const cursor = readJson('plugin/.cursor-plugin/plugin.json');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(claude.version, pkg.version);
  assert.equal(cursor.version, claude.version);
  assert.equal(cursor.mcpServers, '.mcp.json');
  assert.deepEqual(readJson('plugin/.mcp.json').mcpServers.opengeo, {
    type: 'http',
    url: 'https://mcp.getopengeo.com/mcp',
  });

  const skill = fs.readFileSync(path.join(SKILLS_DIR, 'ai-search-visibility-check', 'SKILL.md'), 'utf8');
  const escapedVersion = claude.version.replaceAll('.', '\\.');
  assert.match(skill, new RegExp(`^\\s+version: "${escapedVersion}"$`, 'm'));
  assert.match(skill, new RegExp(`OpenGEO-Audit/${escapedVersion}\\b`));
  assert.match(skill, new RegExp(`"skillVersion": "${escapedVersion}"`));

  const { AUDIT_CLI_VERSION } = await import('../plugin/skills/ai-search-visibility-check/scripts/opengeo-audit.mjs');
  assert.equal(AUDIT_CLI_VERSION, claude.version);

  const { QUICK_CHECK_VERSION, REDIRECT_LOOKUP_USER_AGENT } = await import('../plugin/skills/ai-search-visibility-check/scripts/quick-check.mjs');
  assert.match(REDIRECT_LOOKUP_USER_AGENT, new RegExp(`^OpenGEO-QuickCheck/${escapedVersion} `));
  assert.equal(QUICK_CHECK_VERSION, claude.version);

  for (const marketplace of ['.claude-plugin/marketplace.json', '.cursor-plugin/marketplace.json']) {
    const entry = readJson(marketplace).plugins.find((plugin) => plugin.name === claude.name);
    assert.equal(entry?.description, claude.description, `${marketplace} describes the plugin like plugin.json`);
  }
  assert.equal(cursor.description, claude.description);
});

const hasRootMcpConfig = fs.existsSync(path.join(ROOT, '.mcp.json'));
test('the project .mcp.json mirrors the plugin', { skip: !hasRootMcpConfig && 'create it with: cp plugin/.mcp.json .mcp.json' }, () => {
  assert.deepEqual(readJson('.mcp.json'), readJson('plugin/.mcp.json'));
});

test('the MCP registry manifest points at the same server as the plugin', () => {
  const plugin = readJson('plugin/.mcp.json');
  const server = readJson('server.json');
  assert.equal(server.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(server.name, 'com.getopengeo/mcp');
  assert.equal(server.title, 'OpenGEO Page Check');
  assert.match(server.version, /^\d+\.\d+\.\d+$/);
  // The registry rejects descriptions over 100 characters.
  assert.ok(server.description.length > 0 && server.description.length <= 100);
  assert.equal(server.websiteUrl, 'https://getopengeo.com/mcp');
  assert.deepEqual(server.repository, {
    url: 'https://github.com/cooleryu/opengeo',
    source: 'github',
    id: '1413166071',
  });
  assert.deepEqual(server.icons, [{
    src: 'https://getopengeo.com/assets/opengeo-logo.png',
    mimeType: 'image/png',
    sizes: ['160x160'],
  }]);
  assert.deepEqual(server.remotes, [{ type: 'streamable-http', url: plugin.mcpServers.opengeo.url }]);
});
