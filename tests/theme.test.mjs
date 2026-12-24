import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  compileRunnerScript,
  compileRunnerSource,
  isSecondaryCodexTarget,
  parsePort,
  preferredPorts,
  readManifest,
  resolveInsideRoot,
  selectCodexPageTargets,
  validateManifestShape,
} from '../runtime/theme-lib.mjs';
import { ensureBaselineBackup, verifyStaticCompatibility } from '../runtime/compat-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANAGER = path.join(ROOT, 'runtime', 'cosmic-manager.mjs');

function runManager(args) {
  return spawnSync(process.execPath, [MANAGER, ...args], {
    encoding: 'utf8',
    cwd: ROOT,
  });
}

test('manifest and sources stay internally consistent', async () => {
  const manifest = await readManifest();
  validateManifestShape(manifest);
  const sources = JSON.parse(await fs.readFile(path.join(ROOT, 'assets', 'sources.json'), 'utf8'));
  assert.equal(sources.length, manifest.backgrounds.length);
  for (const bg of manifest.backgrounds) {
    const source = sources.find((item) => item.slug === bg.slug);
    assert.ok(source, `missing source for ${bg.slug}`);
    assert.equal(source.webp, bg.file);
    await fs.access(path.join(ROOT, bg.file));
    await fs.access(path.join(ROOT, source.jpg));
  }
});

test('resolveInsideRoot rejects path traversal and absolute paths', () => {
  assert.throws(() => resolveInsideRoot(ROOT, '../secret.txt'), /outside theme root/);
  assert.throws(() => resolveInsideRoot(ROOT, '/tmp/passwd'), /absolute asset path/);
  const resolved = resolveInsideRoot(ROOT, 'theme/cosmic-odyssey.css');
  assert.equal(resolved, path.join(ROOT, 'theme', 'cosmic-odyssey.css'));
});

test('compileRunnerScript produces valid injectable JavaScript', async () => {
  const manifest = await readManifest();
  const compiled = await compileRunnerScript(manifest, { forceConfig: true });
  assert.match(compiled, /\}\)\(\{.*\}\);$/s);
  assert.doesNotThrow(() => new vm.Script(compiled));
  assert.match(compiled, /"forceConfig":true/);
  assert.match(compileRunnerSource('((payload) => { return payload; })();', { ok: true }), /\(\{"ok":true\}\);$/);
  assert.throws(() => compileRunnerSource('console.log(1)', {}), /Invalid runtime script wrapper/);
});

test('secondary Codex overlay pages are not treated as the workspace shell', () => {
  const main = {
    type: 'page',
    url: 'app://-/index.html',
    title: 'Codex',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9335/devtools/page/main',
  };
  const overlay = {
    type: 'page',
    url: 'app://-/index.html?initialRoute=%2Favatar-overlay',
    title: 'Avatar',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9335/devtools/page/overlay',
  };
  assert.equal(isSecondaryCodexTarget(overlay), true);
  assert.equal(isSecondaryCodexTarget(main), false);
  const selected = selectCodexPageTargets([overlay, main, { type: 'webview', url: 'https://example.com' }]);
  assert.deepEqual(selected.map((t) => t.url), [main.url]);
});

test('CLI help, invalid input, and import safety', async () => {
  const help = runManager(['help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Cosmic Odyssey/);
  assert.match(help.stdout, /uninstall/);

  const badBg = runManager(['bg', 'not-a-bg']);
  assert.equal(badBg.status, 1);
  assert.match(badBg.stderr, /Invalid background/);

  const badPort = runManager(['status', '--port', '99999']);
  assert.equal(badPort.status, 1);
  assert.match(badPort.stderr, /Invalid CDP port/);

  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(MANAGER)})`], {
    encoding: 'utf8',
    cwd: ROOT,
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout.trim(), '');
});

test('static compatibility passes for the checked-in theme assets', async () => {
  const manifest = await readManifest();
  const result = await verifyStaticCompatibility(manifest, ROOT);
  assert.equal(result.compatible, true, result.errors.join('; '));
  assert.equal(result.errors.length, 0);
});

test('static compatibility fails when a background path escapes the theme root', async () => {
  const manifest = await readManifest();
  const tampered = structuredClone(manifest);
  tampered.backgrounds[0].file = '../outside.webp';
  const result = await verifyStaticCompatibility(tampered, ROOT);
  assert.equal(result.compatible, false);
  assert.ok(result.errors.some((err) => /outside theme root|unreadable/.test(err)));
});

test('baseline backup writes a snapshot without touching Codex install files', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cosmic-odyssey-'));
  const snapshot = await ensureBaselineBackup(tmp);
  assert.equal(typeof snapshot.createdAt, 'string');
  const again = await ensureBaselineBackup(tmp);
  assert.equal(again.createdAt, snapshot.createdAt);
  const raw = await fs.readFile(path.join(tmp, 'backups', 'baseline-snapshot.json'), 'utf8');
  assert.match(raw, /never modifies files inside WindowsApps/);
  await fs.rm(tmp, { recursive: true, force: true });
});

test('port parsing and preferred port order', async () => {
  assert.equal(parsePort(undefined), 9335);
  assert.equal(parsePort('9229'), 9229);
  assert.throws(() => parsePort('abc'), /Invalid CDP port/);
  const manifest = await readManifest();
  assert.deepEqual(preferredPorts(manifest, [9335]).slice(0, 3), [9335, 9229, 9222]);
});

test('validate script succeeds', () => {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'validate.mjs')], {
    encoding: 'utf8',
    cwd: ROOT,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /"ok": true/);
});
