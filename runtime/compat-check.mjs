import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';

import { collectStaticAssetErrors, validateManifestShape } from './theme-lib.mjs';

const execFileAsync = promisify(execFile);
const MAX_ASAR_HEADER_BYTES = 32 * 1024 * 1024;

export async function getCodexPackageInfo() {
  try {
    const { stdout } = await execFileAsync('powershell', [
      '-NoProfile',
      '-Command',
      `Get-AppxPackage OpenAI.Codex | Select-Object Name, PackageFullName, Version, InstallLocation | ConvertTo-Json -Compress`,
    ]);
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.find((pkg) => pkg?.Name === 'OpenAI.Codex') || parsed[0] || null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function readAsarMetadata(installLocation) {
  if (!installLocation) return null;
  const asarPath = path.join(installLocation, 'app', 'resources', 'app.asar');
  try {
    const stat = await fs.stat(asarPath);
    const fh = await fs.open(asarPath, 'r');
    try {
      const hdr = Buffer.alloc(16);
      await fh.read(hdr, 0, 16, 0);
      const jsonSize = hdr.readUInt32LE(12);
      if (!jsonSize || jsonSize > MAX_ASAR_HEADER_BYTES || 16 + jsonSize > stat.size) {
        throw new Error(`Invalid app.asar header size: ${jsonSize}`);
      }
      const metaBuf = Buffer.alloc(jsonSize);
      await fh.read(metaBuf, 0, jsonSize, 16);
      const meta = JSON.parse(metaBuf.toString('utf8'));
      const pkgNode = meta?.files?.['package.json'];
      let pkg = null;
      if (pkgNode && pkgNode.offset !== undefined && pkgNode.size) {
        const pkgSize = Number(pkgNode.size);
        const pkgOffset = 16 + jsonSize + Number(pkgNode.offset);
        if (!Number.isInteger(pkgSize) || pkgSize <= 0 || pkgSize > MAX_ASAR_HEADER_BYTES || pkgOffset + pkgSize > stat.size) {
          throw new Error('Invalid app.asar package.json bounds');
        }
        const pkgBuf = Buffer.alloc(pkgSize);
        await fh.read(pkgBuf, 0, pkgSize, pkgOffset);
        pkg = JSON.parse(pkgBuf.toString('utf8'));
      }
      const metaHash = crypto.createHash('sha256').update(metaBuf).digest('hex').slice(0, 16);
      return {
        asarPath,
        asarSize: stat.size,
        asarMtime: stat.mtime.toISOString(),
        asarHeaderHash: metaHash,
        appName: pkg?.name ?? null,
        appVersion: pkg?.version ?? null,
        codexBuildNumber: pkg?.codexBuildNumber ?? null,
      };
    } finally {
      await fh.close();
    }
  } catch (err) {
    return { error: String(err) };
  }
}

export async function ensureBaselineBackup(rootDir) {
  const backupsDir = path.join(rootDir, 'backups');
  const snapPath = path.join(backupsDir, 'baseline-snapshot.json');
  await fs.mkdir(backupsDir, { recursive: true });
  try {
    await fs.access(snapPath);
    return JSON.parse(await fs.readFile(snapPath, 'utf8'));
  } catch {
    // Missing or unreadable snapshots are rebuilt; Codex install files stay untouched.
    const pkg = await getCodexPackageInfo();
    const asar = await readAsarMetadata(pkg?.InstallLocation);
    const codexHome = path.join(os.homedir(), '.codex');
    const configToml = path.join(codexHome, 'config.toml');
    const backedUpFiles = [];
    try {
      await fs.copyFile(configToml, path.join(backupsDir, 'config.toml.baseline'));
      backedUpFiles.push('config.toml.baseline');
    } catch {}
    const snapshot = {
      createdAt: new Date().toISOString(),
      codexPackage: pkg,
      asar,
      backedUpFiles,
      note: 'Cosmic Odyssey never modifies files inside WindowsApps or app.asar; this snapshot records the verified baseline version and user config.',
    };
    await fs.writeFile(snapPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    return snapshot;
  }
}

export async function verifyStaticCompatibility(manifest, rootDir) {
  const pkg = await getCodexPackageInfo();
  const asar = await readAsarMetadata(pkg?.InstallLocation);
  const warnings = [];
  const errors = [];

  try {
    validateManifestShape(manifest);
  } catch (err) {
    errors.push(err.message);
  }
  errors.push(...await collectStaticAssetErrors(manifest, rootDir));

  if (!pkg) {
    warnings.push('Could not query OpenAI.Codex Appx package via PowerShell; relying on live DOM contract.');
  } else {
    const testedMajorMinor = (manifest.targetApp?.testedVersion || '26.1120').split('.').slice(0, 2).join('.');
    const currentMajorMinor = (pkg.Version || '').split('.').slice(0, 2).join('.');
    if (currentMajorMinor && testedMajorMinor !== currentMajorMinor) {
      warnings.push(
        `Codex Appx version changed from ${manifest.targetApp.testedVersion} to ${pkg.Version}; live DOM contract check is mandatory.`,
      );
    }
  }

  if (asar?.error) {
    warnings.push(`Could not inspect app.asar header: ${asar.error}`);
  } else if (asar?.appVersion && manifest.targetApp?.testedAppVersion && asar.appVersion !== manifest.targetApp.testedAppVersion) {
    warnings.push(
      `Electron bundle version changed (${manifest.targetApp.testedAppVersion} -> ${asar.appVersion}, build ${asar.codexBuildNumber}).`,
    );
  }

  return {
    compatible: errors.length === 0,
    pkg,
    asar,
    warnings,
    errors,
    checkedAt: new Date().toISOString(),
  };
}

export async function verifyLiveDomContract(cdpCall, { waitMs = 0 } = {}) {
  const probe = `(() => {
    const mains = [...document.querySelectorAll('main[data-app-shell-main-surface], main.main-surface, main')];
    const main = mains.find(m => { const r = m.getBoundingClientRect(); return r.width > 80 && r.height > 80; }) || mains[0] || null;
    const aside = document.querySelector('aside.app-shell-left-panel');
    const csRoot = getComputedStyle(document.documentElement);
    const hasSurfaceVar = Boolean(csRoot.getPropertyValue('--color-surface').trim() || csRoot.getPropertyValue('--color-token-bg-primary').trim());
    const mainRect = main ? main.getBoundingClientRect() : null;
    const asideRect = aside ? aside.getBoundingClientRect() : null;
    const rootEl = document.getElementById('root');
    return JSON.stringify({
      ok: Boolean(main && aside && hasSurfaceVar && mainRect && mainRect.width > 120 && mainRect.height > 120),
      readyState: document.readyState,
      hasRootContent: Boolean(rootEl && rootEl.childElementCount > 0),
      hasMain: Boolean(main),
      mainCount: mains.length,
      hasAside: Boolean(aside),
      hasSurfaceVar,
      mainRect: mainRect ? { w: Math.round(mainRect.width), h: Math.round(mainRect.height) } : null,
      asideRect: asideRect ? { w: Math.round(asideRect.width), h: Math.round(asideRect.height) } : null,
      dataTheme: document.documentElement.getAttribute('data-theme')
    });
  })()`;
  const deadline = Date.now() + Math.max(0, waitMs);
  while (true) {
    const res = await cdpCall('Runtime.evaluate', { expression: probe, returnByValue: true });
    let parsed;
    try {
      parsed = JSON.parse(res?.result?.value || '{"ok":false}');
    } catch {
      parsed = { ok: false, error: 'Live DOM probe returned invalid JSON' };
    }
    if (parsed.ok || Date.now() >= deadline) return parsed;
    await new Promise((r) => setTimeout(r, 350));
  }
}

export async function verifyPostInjectHealth(cdpCall) {
  const probe = `(() => {
    const active = document.documentElement.dataset.cosmicOdyssey === 'active';
    const stage = document.getElementById('cosmic-odyssey-stage');
    const canvas = document.getElementById('cosmic-odyssey-canvas');
    const mains = [...document.querySelectorAll('main[data-app-shell-main-surface], main.main-surface, main')];
    const main = mains.find(m => { const r = m.getBoundingClientRect(); return r.width > 80 && r.height > 80; }) || mains[0] || null;
    const aside = document.querySelector('aside.app-shell-left-panel');
    const parseRgb = (s) => {
      const m = String(s || '').match(/rgba?\\(\\s*([\\d.]+),\\s*([\\d.]+),\\s*([\\d.]+)/);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    };
    const lum = ([r, g, b]) => {
      const f = (c) => { const x = c / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const textSamples = [...document.querySelectorAll('main h1, main h2, main p, aside button, aside span')]
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8 && r.top >= 0 && r.bottom <= innerHeight && (el.textContent || '').trim().length > 1;
      })
      .slice(0, 20)
      .map(el => ({
        text: (el.textContent || '').trim().slice(0, 30),
        rgb: parseRgb(getComputedStyle(el).color),
      }))
      .filter(s => s.rgb);
    const darkBgLum = lum([10, 16, 38]);
    const lowContrast = textSamples.filter(s => {
      const l = lum(s.rgb);
      const ratio = (Math.max(l, darkBgLum) + 0.05) / (Math.min(l, darkBgLum) + 0.05);
      return ratio < 3.0;
    });
    const mr = main ? main.getBoundingClientRect() : null;
    const ar = aside ? aside.getBoundingClientRect() : null;
    return JSON.stringify({
      ok: Boolean(active && stage && canvas && mr && mr.width > 120 && ar && ar.width > 40 && lowContrast.length === 0),
      active,
      hasStage: Boolean(stage),
      hasCanvas: Boolean(canvas),
      mainSize: mr ? [Math.round(mr.width), Math.round(mr.height)] : null,
      asideSize: ar ? [Math.round(ar.width), Math.round(ar.height)] : null,
      sampledText: textSamples.length,
      lowContrast,
    });
  })()`;
  const res = await cdpCall('Runtime.evaluate', { expression: probe, returnByValue: true });
  try {
    return JSON.parse(res?.result?.value || '{"ok":false}');
  } catch {
    return { ok: false, error: 'Post-injection health probe returned invalid JSON' };
  }
}

export async function appendCompatLog(rootDir, level, message, detail = null) {
  const logDir = path.join(rootDir, 'logs');
  await fs.mkdir(logDir, { recursive: true });
  const line = `[${new Date().toISOString()}] [${level}] ${message}${detail ? ' ' + JSON.stringify(detail) : ''}\n`;
  await fs.appendFile(path.join(logDir, 'compat.log'), line, 'utf8');
}
