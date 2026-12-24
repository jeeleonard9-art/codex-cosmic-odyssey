#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import {
  appendCompatLog,
  ensureBaselineBackup,
  getCodexPackageInfo,
  verifyLiveDomContract,
  verifyPostInjectHealth,
  verifyStaticCompatibility,
} from './compat-check.mjs';
import {
  ROOT_DIR,
  STATE_PATH,
  WATCHER_PID_PATH,
  assertSupportedNode,
  cliHelpText,
  compileRunnerScript,
  isDirectRun,
  parsePort,
  preferredPorts,
  readManifest,
  selectCodexPageTargets,
  VALID_INTENSITIES,
  VALID_SCOPES,
  writeManifest,
} from './theme-lib.mjs';

const execFileAsync = promisify(execFile);
const CDP_CALL_TIMEOUT_MS = 15_000;
const CDP_CONNECT_TIMEOUT_MS = 5_000;
const CODEX_PROCESS_NAMES = ['ChatGPT.exe', 'chatgpt-desktop.exe'];

class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    socket.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!msg.id) return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else waiter.resolve(msg.result || {});
    };
    const failPending = (reason) => {
      for (const w of this.pending.values()) {
        clearTimeout(w.timer);
        w.reject(new Error(reason));
      }
      this.pending.clear();
    };
    socket.onerror = () => failPending('CDP WebSocket error');
    socket.onclose = () => {
      this.closed = true;
      failPending('CDP WebSocket closed');
    };
  }

  static async connect(wsUrl) {
    const socket = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { socket.close(); } catch {}
        reject(new Error(`Timed out connecting to ${wsUrl}`));
      }, CDP_CONNECT_TIMEOUT_MS);
      socket.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`Cannot connect to ${wsUrl}`));
      };
    });
    return new CdpClient(socket);
  }

  call(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP WebSocket closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`CDP call timed out: ${method}`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    this.closed = true;
    try { this.socket.close(); } catch {}
  }
}

async function readRuntimeState() {
  try {
    return JSON.parse(await fs.readFile(STATE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

async function writeRuntimeState(state) {
  await fs.mkdir(path.dirname(STATE_PATH), { recursive: true });
  await fs.writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function targetsAt(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(700) });
    if (!res.ok) return [];
    const list = await res.json();
    return selectCodexPageTargets(list);
  } catch {
    return [];
  }
}

async function findLiveTargets(preferred = null) {
  const manifest = await readManifest().catch(() => null);
  const ports = preferredPorts(manifest, preferred || []);
  for (const port of ports) {
    const targets = await targetsAt(port);
    if (targets.length > 0) return { port, targets };
  }
  return null;
}

async function detectCodexLauncher() {
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(local, 'Microsoft', 'WindowsApps', 'chatgpt-desktop.exe'),
    path.join(local, 'Programs', 'Codex', 'Codex.exe'),
    path.join(local, 'Programs', 'ChatGPT', 'ChatGPT.exe'),
  ];
  const pkg = await getCodexPackageInfo();
  if (pkg?.InstallLocation) {
    candidates.push(path.join(pkg.InstallLocation, 'app', 'ChatGPT.exe'));
  }
  for (const c of candidates) {
    if (!c) continue;
    try {
      await fs.access(c);
      return c;
    } catch {}
  }
  throw new Error('Could not find chatgpt-desktop.exe execution alias or Codex executable.');
}

async function isCodexProcessRunning() {
  for (const image of CODEX_PROCESS_NAMES) {
    try {
      const { stdout } = await execFileAsync('tasklist', ['/FI', `IMAGENAME eq ${image}`]);
      if (stdout.toLowerCase().includes(image.toLowerCase())) return true;
    } catch {}
  }
  return false;
}

async function quitCodexGracefully() {
  const existing = await findLiveTargets();
  if (existing?.targets?.[0]) {
    try {
      const client = await CdpClient.connect(existing.targets[0].webSocketDebuggerUrl);
      await client.call('Browser.close').catch(() => undefined);
      client.close();
    } catch {}
  } else {
    for (const image of CODEX_PROCESS_NAMES) {
      await execFileAsync('taskkill', ['/IM', image]).catch(() => undefined);
    }
  }

  const softDeadline = Date.now() + 4_000;
  while (Date.now() < softDeadline) {
    if (!(await isCodexProcessRunning())) return;
    await new Promise((r) => setTimeout(r, 250));
  }

  for (const image of CODEX_PROCESS_NAMES) {
    await execFileAsync('taskkill', ['/F', '/T', '/IM', image]).catch(() => undefined);
  }
  const hardDeadline = Date.now() + 12_000;
  while (Date.now() < hardDeadline) {
    if (!(await isCodexProcessRunning())) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Codex (ChatGPT.exe) did not exit cleanly.');
}

async function launchCodexWithCdp(port = 9335, forceRelaunch = false) {
  const existing = await findLiveTargets([port]);
  if (existing && !forceRelaunch) {
    try {
      const exe = await detectCodexLauncher();
      const act = spawn(exe, ['--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${existing.port}`], {
        detached: true,
        stdio: 'ignore',
      });
      act.unref();
    } catch {}
    return existing;
  }

  if (await isCodexProcessRunning()) {
    await quitCodexGracefully();
  }
  const exe = await detectCodexLauncher();
  const child = spawn(exe, ['--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const found = await findLiveTargets([port]);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    `Codex launched from ${exe} but did not open CDP on port ${port} within 30s. ` +
      'If Codex was already running without debugging, quit it fully and launch again from the Cosmic Odyssey shortcut.',
  );
}

async function withTargetClient(target, fn) {
  const client = await CdpClient.connect(target.webSocketDebuggerUrl);
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

async function restoreNative(options = {}) {
  const manifest = await readManifest();
  if (options.disableInManifest) {
    manifest.config.enabled = false;
    await writeManifest(manifest);
  }
  const state = await readRuntimeState();
  const found = await findLiveTargets(state?.port ? [state.port] : []);
  let restoredPages = 0;
  const errors = [];
  if (found) {
    for (const target of found.targets) {
      try {
        await withTargetClient(target, async (client) => {
          for (const reg of state?.registrations || []) {
            if (reg.targetId === target.id) {
              await client.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: reg.identifier }).catch(() => undefined);
            }
          }
          await client.call('Runtime.evaluate', {
            expression: `if (typeof globalThis.__COSMIC_ODYSSEY_RESTORE__ === 'function') globalThis.__COSMIC_ODYSSEY_RESTORE__(${JSON.stringify(options.reason || '')});`,
            awaitPromise: true,
          });
        });
        restoredPages += 1;
      } catch (err) {
        errors.push({ targetId: target.id, error: err.message });
      }
    }
  }
  await writeRuntimeState({
    active: false,
    restoredAt: new Date().toISOString(),
    reason: options.reason || null,
    restoreErrors: errors.length ? errors : undefined,
  });
  return { status: 'restored', restoredPages, enabled: manifest.config.enabled, errors };
}

async function applyTheme({ launch = false, relaunch = false, port = 9335, forceConfig = false } = {}) {
  await ensureBaselineBackup(ROOT_DIR);
  const manifest = await readManifest();
  const staticCompat = await verifyStaticCompatibility(manifest, ROOT_DIR);
  if (staticCompat.warnings.length > 0) {
    await appendCompatLog(ROOT_DIR, 'WARN', 'Static compat check notices', staticCompat.warnings);
  }
  if (!staticCompat.compatible && manifest.config.autoCompatGuard) {
    manifest.config.enabled = false;
    await writeManifest(manifest);
    await appendCompatLog(ROOT_DIR, 'ERROR', 'Static compat check failed; auto-disabled theme', staticCompat.errors);
    throw new Error(`Compatibility check failed: ${staticCompat.errors.join('; ')}`);
  }

  let found = await findLiveTargets([port]);
  if ((!found || relaunch) && launch) {
    found = await launchCodexWithCdp(port, relaunch);
  }
  if (!found) {
    throw new Error('No running debuggable Codex instance found. Run with --launch or start via Cosmic Odyssey launcher.');
  }

  const injectable = [];
  for (const target of found.targets) {
    try {
      const domCheck = await withTargetClient(target, (client) =>
        verifyLiveDomContract((m, p) => client.call(m, p), { waitMs: 10_000 }),
      );
      if (!domCheck.ok) {
        await appendCompatLog(ROOT_DIR, 'WARN', 'Skipping page that failed the live DOM contract', {
          targetId: target.id,
          url: target.url,
          title: target.title,
          domCheck,
        });
        continue;
      }
      injectable.push(target);
    } catch (err) {
      await appendCompatLog(ROOT_DIR, 'WARN', 'Skipping page that could not be probed', {
        targetId: target.id,
        error: err.message,
      });
    }
  }

  if (injectable.length === 0) {
    await appendCompatLog(ROOT_DIR, 'ERROR', 'Live DOM contract mismatch; refusing injection', {
      pages: found.targets.map((t) => ({ id: t.id, url: t.url, title: t.title })),
    });
    if (manifest.config.autoCompatGuard) {
      manifest.config.enabled = false;
      await writeManifest(manifest);
      await restoreNative({ reason: 'DOM structure changed in new Codex version' });
    }
    throw new Error('Live DOM contract failed: no Codex workspace page matched the expected shell.');
  }

  const prevState = await readRuntimeState();
  const scriptSource = await compileRunnerScript(manifest, { forceConfig });
  const registrations = [];

  for (const target of injectable) {
    await withTargetClient(target, async (client) => {
      for (const reg of prevState?.registrations || []) {
        if (reg.targetId === target.id) {
          await client.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: reg.identifier }).catch(() => undefined);
        }
      }
      await client.call('Page.enable');
      if (launch) {
        await client.call('Page.bringToFront').catch(() => undefined);
      }
      const reg = await client.call('Page.addScriptToEvaluateOnNewDocument', { source: scriptSource });
      const evRes = await client.call('Runtime.evaluate', { expression: scriptSource, awaitPromise: true });
      if (evRes?.exceptionDetails) {
        throw new Error(`Renderer injection exception: ${evRes.exceptionDetails.exception?.description || evRes.exceptionDetails.text}`);
      }
      registrations.push({ targetId: target.id, identifier: reg.identifier });
    });
  }

  await new Promise((r) => setTimeout(r, 900));
  const healthResults = [];
  for (const target of injectable) {
    const h = await withTargetClient(target, (client) => verifyPostInjectHealth((m, p) => client.call(m, p)));
    healthResults.push({ targetId: target.id, ...h });
    if (!h.ok && manifest.config.autoCompatGuard) {
      await appendCompatLog(ROOT_DIR, 'ERROR', 'Post-injection health check failed; auto-restoring native UI', h);
      await restoreNative({ disableInManifest: true, reason: 'Post-injection readability/layout check failed' });
      throw new Error(`Auto-recovery triggered: post-injection check failed (${JSON.stringify(h)})`);
    }
  }

  manifest.config.enabled = true;
  await writeManifest(manifest);
  await writeRuntimeState({
    active: true,
    port: found.port,
    appliedAt: new Date().toISOString(),
    codexVersion: staticCompat.pkg?.Version || null,
    appVersion: staticCompat.asar?.appVersion || null,
    activeBackground: manifest.config.activeBackground,
    backgroundScope: manifest.config.backgroundScope,
    intensity: manifest.config.intensity,
    registrations,
  });

  await appendCompatLog(ROOT_DIR, 'INFO', 'Cosmic Odyssey applied cleanly', {
    port: found.port,
    pages: registrations.length,
    bg: manifest.config.activeBackground,
    codexVersion: staticCompat.pkg?.Version,
  });

  return {
    status: 'active',
    port: found.port,
    pagesThemed: registrations.length,
    activeBackground: manifest.config.activeBackground,
    backgroundScope: manifest.config.backgroundScope,
    intensity: manifest.config.intensity,
    codexVersion: staticCompat.pkg?.Version || null,
    warnings: staticCompat.warnings,
    health: healthResults,
  };
}

async function getStatus() {
  const manifest = await readManifest();
  const staticCompat = await verifyStaticCompatibility(manifest, ROOT_DIR);
  const found = await findLiveTargets();
  const pages = [];
  if (found) {
    for (const t of found.targets) {
      try {
        const parsed = await withTargetClient(t, async (client) => {
          const ev = await client.call('Runtime.evaluate', {
            expression: `JSON.stringify({
            theme: document.documentElement.dataset.cosmicOdyssey || null,
            page: document.documentElement.dataset.cosmicPage || null,
            scope: document.documentElement.dataset.cosmicScope || null,
            intensity: document.documentElement.dataset.cosmicIntensity || null,
            hasStage: !!document.getElementById('cosmic-odyssey-stage')
          })`,
            returnByValue: true,
          });
          return JSON.parse(ev.result.value);
        });
        pages.push({ targetId: t.id, title: t.title, url: t.url, ...parsed });
      } catch (err) {
        pages.push({ targetId: t.id, title: t.title, url: t.url, error: err.message });
      }
    }
  }
  return {
    enabledInConfig: manifest.config.enabled,
    activeBackground: manifest.config.activeBackground,
    backgroundScope: manifest.config.backgroundScope,
    intensity: manifest.config.intensity,
    codexVersion: staticCompat.pkg?.Version || null,
    appVersion: staticCompat.asar?.appVersion || null,
    compatOk: staticCompat.compatible,
    compatWarnings: staticCompat.warnings,
    compatErrors: staticCompat.errors,
    cdpPort: found?.port || null,
    livePages: pages,
    stateFile: STATE_PATH,
  };
}

async function writeWatcherPid() {
  await fs.mkdir(path.dirname(WATCHER_PID_PATH), { recursive: true });
  await fs.writeFile(WATCHER_PID_PATH, `${process.pid}\n`, 'utf8');
}

async function clearWatcherPid() {
  try {
    const current = (await fs.readFile(WATCHER_PID_PATH, 'utf8')).trim();
    if (current === String(process.pid)) await fs.unlink(WATCHER_PID_PATH);
  } catch {}
}

async function watchLoop() {
  await writeWatcherPid();
  const stop = async () => {
    await clearWatcherPid();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await appendCompatLog(ROOT_DIR, 'INFO', 'Cosmic Odyssey Watcher started');
  while (true) {
    try {
      const manifest = await readManifest();
      if (manifest.config.enabled) {
        const found = await findLiveTargets();
        if (found) {
          let needsInject = false;
          for (const t of found.targets) {
            try {
              const st = await withTargetClient(t, async (client) => {
                const ev = await client.call('Runtime.evaluate', {
                  expression: `JSON.stringify({ theme: document.documentElement.dataset.cosmicOdyssey || '', paused: Boolean(globalThis.__COSMIC_ODYSSEY_USER_PAUSED__) })`,
                  returnByValue: true,
                });
                return JSON.parse(ev.result?.value || '{}');
              });
              if (st.theme !== 'active' && !st.paused) {
                needsInject = true;
              }
            } catch (err) {
              await appendCompatLog(ROOT_DIR, 'WARN', 'Watcher could not probe a Codex page', {
                targetId: t.id,
                error: err.message,
              });
            }
          }
          if (needsInject) {
            try {
              const res = await applyTheme({ launch: false, port: found.port });
              console.log('[Watcher] Applied Cosmic Odyssey:', JSON.stringify(res));
            } catch (err) {
              console.error('[Watcher] Apply skipped/reverted:', err.message);
            }
          }
        }
      }
    } catch (err) {
      await appendCompatLog(ROOT_DIR, 'WARN', 'Watcher loop error', { error: err?.message || String(err) }).catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
}

function parseCli(argv) {
  const args = [...argv];
  const flags = new Set();
  const positionals = [];
  let port = 9335;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--help' || token === '-h') flags.add('help');
    else if (token === '--launch') flags.add('launch');
    else if (token === '--relaunch') flags.add('relaunch');
    else if (token === '--port') {
      port = parsePort(args[i + 1]);
      i += 1;
    } else if (token.startsWith('--port=')) {
      port = parsePort(token.slice('--port='.length));
    } else if (token.startsWith('-')) {
      throw new Error(`Unknown option: ${token}`);
    } else {
      positionals.push(token);
    }
  }
  return { flags, positionals, port };
}

async function applyLiveOrNote(live, payload) {
  if (live) {
    console.log(JSON.stringify(await applyTheme({ port: live.port, forceConfig: true }), null, 2));
  } else {
    console.log(JSON.stringify(payload, null, 2));
  }
}

async function main() {
  assertSupportedNode();
  const raw = process.argv.slice(2);
  if (raw.length === 0) {
    console.log(JSON.stringify(await getStatus(), null, 2));
    return;
  }
  const cmd = raw[0];
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(cliHelpText());
    return;
  }
  const { flags, positionals, port } = parseCli(raw.slice(1));
  if (flags.has('help')) {
    console.log(cliHelpText());
    return;
  }

  if (cmd === 'enable' || cmd === 'apply') {
    console.log(JSON.stringify(await applyTheme({
      launch: flags.has('launch'),
      relaunch: flags.has('relaunch'),
      port,
    }), null, 2));
  } else if (cmd === 'disable' || cmd === 'restore') {
    console.log(JSON.stringify(await restoreNative({ disableInManifest: true, reason: 'User requested restore' }), null, 2));
  } else if (cmd === 'launch') {
    console.log(JSON.stringify(await applyTheme({ launch: true, relaunch: flags.has('relaunch'), port }), null, 2));
  } else if (cmd === 'bg') {
    const slug = positionals[0];
    const manifest = await readManifest();
    if (!slug || !manifest.backgrounds.some((b) => b.slug === slug)) {
      throw new Error(`Invalid background "${slug}". Valid options: ${manifest.backgrounds.map((b) => b.slug).join(', ')}`);
    }
    manifest.config.activeBackground = slug;
    manifest.config.enabled = true;
    await writeManifest(manifest);
    const live = await findLiveTargets();
    await applyLiveOrNote(live, {
      status: 'updated',
      activeBackground: slug,
      note: 'Codex is not running; will take effect on next launch.',
    });
  } else if (cmd === 'scope') {
    const scope = positionals[0];
    if (!VALID_SCOPES.includes(scope)) throw new Error('Usage: scope <home|workspace>');
    const manifest = await readManifest();
    manifest.config.backgroundScope = scope;
    await writeManifest(manifest);
    const live = await findLiveTargets();
    await applyLiveOrNote(live, { status: 'updated', backgroundScope: scope });
  } else if (cmd === 'intensity') {
    const intensity = positionals[0];
    if (!VALID_INTENSITIES.includes(intensity)) throw new Error('Usage: intensity <quiet|balanced|vivid>');
    const manifest = await readManifest();
    manifest.config.intensity = intensity;
    await writeManifest(manifest);
    const live = await findLiveTargets();
    await applyLiveOrNote(live, { status: 'updated', intensity });
  } else if (cmd === 'compat') {
    const manifest = await readManifest();
    const stat = await verifyStaticCompatibility(manifest, ROOT_DIR);
    const live = await findLiveTargets();
    let dom = null;
    if (live?.targets[0]) {
      try {
        dom = await withTargetClient(live.targets[0], (client) =>
          verifyLiveDomContract((m, p) => client.call(m, p)),
        );
      } catch (err) {
        dom = { ok: false, error: err.message };
      }
    }
    console.log(JSON.stringify({ static: stat, liveDom: dom }, null, 2));
    if (!stat.compatible) process.exitCode = 1;
  } else if (cmd === 'backup') {
    console.log(JSON.stringify(await ensureBaselineBackup(ROOT_DIR), null, 2));
  } else if (cmd === 'watch') {
    await watchLoop();
  } else if (cmd === 'status') {
    console.log(JSON.stringify(await getStatus(), null, 2));
  } else if (cmd === 'uninstall') {
    const restored = await restoreNative({ disableInManifest: true, reason: 'User requested uninstall' });
    console.log(JSON.stringify({
      ...restored,
      note: 'Native Codex UI restored. Run scripts\\\\Uninstall.ps1 to remove shortcuts, the startup watcher, and generated launch files.',
    }, null, 2));
  } else {
    throw new Error(`Unknown command: ${cmd}\n\n${cliHelpText()}`);
  }
}

export {
  CdpClient,
  applyTheme,
  findLiveTargets,
  getStatus,
  restoreNative,
};

if (isDirectRun(import.meta.url)) {
  main().catch(async (err) => {
    const message = err?.message || String(err);
    console.error('[Cosmic Odyssey Error]', message);
    await appendCompatLog(ROOT_DIR, 'ERROR', 'CLI command failed', { args: process.argv.slice(2), error: message }).catch(() => undefined);
    process.exitCode = 1;
  });
}
