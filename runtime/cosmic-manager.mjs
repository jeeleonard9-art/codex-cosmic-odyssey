#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  appendCompatLog,
  ensureBaselineBackup,
  verifyLiveDomContract,
  verifyPostInjectHealth,
  verifyStaticCompatibility,
} from './compat-check.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT_DIR, 'manifest.json');
const CSS_PATH = path.join(ROOT_DIR, 'theme', 'cosmic-odyssey.css');
const RUNTIME_JS_PATH = path.join(ROOT_DIR, 'theme', 'cosmic-odyssey-runtime.js');
const STATE_PATH = path.join(ROOT_DIR, 'logs', 'runtime-state.json');

const DEFAULT_PORTS = [9335, 9229, 9222];

class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    socket.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (!msg.id) return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else waiter.resolve(msg.result || {});
    };
    socket.onerror = () => {
      for (const w of this.pending.values()) w.reject(new Error('CDP WebSocket error'));
      this.pending.clear();
    };
  }

  static async connect(wsUrl) {
    const socket = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error(`Cannot connect to ${wsUrl}`));
    });
    return new CdpClient(socket);
  }

  call(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try { this.socket.close(); } catch {}
  }
}

async function readManifest() {
  return JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8'));
}

async function writeManifest(manifest) {
  await fs.writeFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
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
    return list.filter((t) => t.type === 'page' && t.url?.startsWith('app://'));
  } catch {
    return [];
  }
}

async function findLiveTargets(preferredPorts = DEFAULT_PORTS) {
  for (const port of [...new Set(preferredPorts)]) {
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
  for (const c of candidates) {
    try {
      await fs.access(c);
      return c;
    } catch {}
  }
  throw new Error('Could not find chatgpt-desktop.exe execution alias or Codex executable.');
}

async function isCodexProcessRunning() {
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq ChatGPT.exe']);
    return stdout.toLowerCase().includes('chatgpt.exe');
  } catch {
    return false;
  }
}

async function quitCodexGracefully() {
  // Prefer native Electron Browser.close via CDP if debuggable so windows/session flush cleanly
  const existing = await findLiveTargets();
  if (existing?.targets?.[0]) {
    try {
      const client = await CdpClient.connect(existing.targets[0].webSocketDebuggerUrl);
      await client.call('Browser.close').catch(() => undefined);
      client.close();
    } catch {}
  } else {
    await execFileAsync('taskkill', ['/IM', 'ChatGPT.exe']).catch(() => undefined);
  }

  const softDeadline = Date.now() + 4_000;
  while (Date.now() < softDeadline) {
    if (!(await isCodexProcessRunning())) return;
    await new Promise((r) => setTimeout(r, 250));
  }

  // Fallback for Windows Electron tray/background processes that ignore soft WM_CLOSE
  await execFileAsync('taskkill', ['/F', '/T', '/IM', 'ChatGPT.exe']).catch(() => undefined);
  const hardDeadline = Date.now() + 12_000;
  while (Date.now() < hardDeadline) {
    if (!(await isCodexProcessRunning())) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Codex (ChatGPT.exe) did not exit cleanly.');
}

async function launchCodexWithCdp(port = 9335, forceRelaunch = false) {
  const existing = await findLiveTargets([port, ...DEFAULT_PORTS]);
  if (existing && !forceRelaunch) {
    // Re-trigger Electron second-instance activation so minimized/tray windows restore & focus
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
    const found = await findLiveTargets([port, ...DEFAULT_PORTS]);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Codex launched from ${exe} but did not open CDP on port ${port} within 30s.`);
}

async function compileRunnerScript(manifest, forceConfig = false) {
  const css = await fs.readFile(CSS_PATH, 'utf8');
  const runtimeRaw = (await fs.readFile(RUNTIME_JS_PATH, 'utf8')).trim();
  const backgrounds = [];
  for (const bg of manifest.backgrounds) {
    const filePath = path.join(ROOT_DIR, bg.file);
    const bytes = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mime = ext === '.webp' ? 'image/webp' : ext === '.png' ? 'image/png' : 'image/jpeg';
    backgrounds.push({
      slug: bg.slug,
      name: bg.name,
      focalPoint: bg.focalPoint || '50% 48%',
      dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
    });
  }
  const payloadObj = {
    version: manifest.version,
    css,
    config: manifest.config,
    backgrounds,
    forceConfig,
  };
  const marker = '})();';
  const idx = runtimeRaw.lastIndexOf(marker);
  if (idx === -1) throw new Error('Invalid runtime script wrapper');
  return `${runtimeRaw.slice(0, idx)}})(${JSON.stringify(payloadObj)});`;
}

async function restoreNative(options = {}) {
  const manifest = await readManifest();
  if (options.disableInManifest) {
    manifest.config.enabled = false;
    await writeManifest(manifest);
  }
  const state = await readRuntimeState();
  const found = await findLiveTargets(state?.port ? [state.port, ...DEFAULT_PORTS] : DEFAULT_PORTS);
  let restoredPages = 0;
  if (found) {
    for (const target of found.targets) {
      const client = await CdpClient.connect(target.webSocketDebuggerUrl);
      try {
        for (const reg of state?.registrations || []) {
          if (reg.targetId === target.id) {
            await client.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: reg.identifier }).catch(() => undefined);
          }
        }
        await client.call('Runtime.evaluate', {
          expression: `if (typeof globalThis.__COSMIC_ODYSSEY_RESTORE__ === 'function') globalThis.__COSMIC_ODYSSEY_RESTORE__(${JSON.stringify(options.reason || '')});`,
          awaitPromise: true,
        });
        restoredPages += 1;
      } finally {
        client.close();
      }
    }
  }
  await writeRuntimeState({ active: false, restoredAt: new Date().toISOString(), reason: options.reason || null });
  return { status: 'restored', restoredPages, enabled: manifest.config.enabled };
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

  let found = await findLiveTargets([port, ...DEFAULT_PORTS]);
  if ((!found || relaunch) && launch) {
    found = await launchCodexWithCdp(port, relaunch);
  }
  if (!found) {
    throw new Error('No running debuggable Codex instance found. Run with --launch or start via Cosmic Odyssey launcher.');
  }

  // Verify live DOM contract before injecting (allowing cold-boot React hydration up to 10s)
  for (const target of found.targets) {
    const client = await CdpClient.connect(target.webSocketDebuggerUrl);
    try {
      const domCheck = await verifyLiveDomContract((m, p) => client.call(m, p), { waitMs: 10_000 });
      if (!domCheck.ok) {
        await appendCompatLog(ROOT_DIR, 'ERROR', 'Live DOM contract mismatch; refusing injection', domCheck);
        if (manifest.config.autoCompatGuard) {
          manifest.config.enabled = false;
          await writeManifest(manifest);
          await restoreNative({ reason: 'DOM structure changed in new Codex version' });
        }
        throw new Error(`Live DOM contract failed: ${JSON.stringify(domCheck)}`);
      }
    } finally {
      client.close();
    }
  }

  const prevState = await readRuntimeState();
  const scriptSource = await compileRunnerScript(manifest, forceConfig);
  const registrations = [];

  for (const target of found.targets) {
    const client = await CdpClient.connect(target.webSocketDebuggerUrl);
    try {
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
    } finally {
      client.close();
    }
  }

  // Wait briefly for CSS cascade, then run post-injection health check
  await new Promise((r) => setTimeout(r, 900));
  const healthResults = [];
  for (const target of found.targets) {
    const client = await CdpClient.connect(target.webSocketDebuggerUrl);
    try {
      const h = await verifyPostInjectHealth((m, p) => client.call(m, p));
      healthResults.push({ targetId: target.id, ...h });
      if (!h.ok && manifest.config.autoCompatGuard) {
        await appendCompatLog(ROOT_DIR, 'ERROR', 'Post-injection health check failed; auto-restoring native UI', h);
        await restoreNative({ disableInManifest: true, reason: 'Post-injection readability/layout check failed' });
        throw new Error(`Auto-recovery triggered: post-injection check failed (${JSON.stringify(h)})`);
      }
    } finally {
      client.close();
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
      const client = await CdpClient.connect(t.webSocketDebuggerUrl);
      try {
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
        pages.push({ targetId: t.id, title: t.title, ...JSON.parse(ev.result.value) });
      } finally {
        client.close();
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
    cdpPort: found?.port || null,
    livePages: pages,
    stateFile: STATE_PATH,
  };
}

async function watchLoop() {
  await appendCompatLog(ROOT_DIR, 'INFO', 'Cosmic Odyssey Watcher started');
  while (true) {
    try {
      const manifest = await readManifest();
      if (manifest.config.enabled) {
        const found = await findLiveTargets();
        if (found) {
          let needsInject = false;
          for (const t of found.targets) {
            const client = await CdpClient.connect(t.webSocketDebuggerUrl);
            try {
              const ev = await client.call('Runtime.evaluate', {
                expression: `JSON.stringify({ theme: document.documentElement.dataset.cosmicOdyssey || '', paused: Boolean(globalThis.__COSMIC_ODYSSEY_USER_PAUSED__) })`,
                returnByValue: true,
              });
              const st = JSON.parse(ev.result?.value || '{}');
              if (st.theme !== 'active' && !st.paused) {
                needsInject = true;
              }
            } finally {
              client.close();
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
    } catch {}
    await new Promise((r) => setTimeout(r, 2500));
  }
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args.shift() || 'status';
  const hasFlag = (f) => args.includes(f);
  const portIdx = args.indexOf('--port');
  const port = portIdx !== -1 ? Number(args[portIdx + 1]) : 9335;

  if (cmd === 'enable' || cmd === 'apply') {
    console.log(JSON.stringify(await applyTheme({ launch: hasFlag('--launch'), relaunch: hasFlag('--relaunch'), port }), null, 2));
  } else if (cmd === 'disable' || cmd === 'restore') {
    console.log(JSON.stringify(await restoreNative({ disableInManifest: true, reason: 'User requested restore' }), null, 2));
  } else if (cmd === 'launch') {
    console.log(JSON.stringify(await applyTheme({ launch: true, relaunch: hasFlag('--relaunch'), port }), null, 2));
  } else if (cmd === 'bg') {
    const slug = args[0];
    const manifest = await readManifest();
    if (!slug || !manifest.backgrounds.some((b) => b.slug === slug)) {
      throw new Error(`Invalid background "${slug}". Valid options: ${manifest.backgrounds.map((b) => b.slug).join(', ')}`);
    }
    manifest.config.activeBackground = slug;
    manifest.config.enabled = true;
    await writeManifest(manifest);
    const live = await findLiveTargets();
    if (live) {
      console.log(JSON.stringify(await applyTheme({ port: live.port, forceConfig: true }), null, 2));
    } else {
      console.log(JSON.stringify({ status: 'updated', activeBackground: slug, note: 'Codex is not running; will take effect on next launch.' }, null, 2));
    }
  } else if (cmd === 'scope') {
    const scope = args[0];
    if (!['home', 'workspace'].includes(scope)) throw new Error('Usage: scope <home|workspace>');
    const manifest = await readManifest();
    manifest.config.backgroundScope = scope;
    await writeManifest(manifest);
    const live = await findLiveTargets();
    if (live) console.log(JSON.stringify(await applyTheme({ port: live.port, forceConfig: true }), null, 2));
    else console.log(JSON.stringify({ status: 'updated', backgroundScope: scope }, null, 2));
  } else if (cmd === 'intensity') {
    const intensity = args[0];
    if (!['quiet', 'balanced', 'vivid'].includes(intensity)) throw new Error('Usage: intensity <quiet|balanced|vivid>');
    const manifest = await readManifest();
    manifest.config.intensity = intensity;
    await writeManifest(manifest);
    const live = await findLiveTargets();
    if (live) console.log(JSON.stringify(await applyTheme({ port: live.port, forceConfig: true }), null, 2));
    else console.log(JSON.stringify({ status: 'updated', intensity }, null, 2));
  } else if (cmd === 'compat') {
    const manifest = await readManifest();
    const stat = await verifyStaticCompatibility(manifest, ROOT_DIR);
    const live = await findLiveTargets();
    let dom = null;
    if (live?.targets[0]) {
      const client = await CdpClient.connect(live.targets[0].webSocketDebuggerUrl);
      try {
        dom = await verifyLiveDomContract((m, p) => client.call(m, p));
      } finally {
        client.close();
      }
    }
    console.log(JSON.stringify({ static: stat, liveDom: dom }, null, 2));
  } else if (cmd === 'backup') {
    console.log(JSON.stringify(await ensureBaselineBackup(ROOT_DIR), null, 2));
  } else if (cmd === 'watch') {
    await watchLoop();
  } else if (cmd === 'status') {
    console.log(JSON.stringify(await getStatus(), null, 2));
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }
}

main().catch(async (err) => {
  const message = err?.message || String(err);
  console.error('[Cosmic Odyssey Error]', message);
  await appendCompatLog(ROOT_DIR, 'ERROR', 'CLI command failed', { args: process.argv.slice(2), error: message }).catch(() => undefined);
  process.exitCode = 1;
});
