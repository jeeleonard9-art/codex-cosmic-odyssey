import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST_PATH = path.join(ROOT_DIR, 'manifest.json');
export const CSS_PATH = path.join(ROOT_DIR, 'theme', 'cosmic-odyssey.css');
export const RUNTIME_JS_PATH = path.join(ROOT_DIR, 'theme', 'cosmic-odyssey-runtime.js');
export const STATE_PATH = path.join(ROOT_DIR, 'logs', 'runtime-state.json');
export const WATCHER_PID_PATH = path.join(ROOT_DIR, 'logs', 'watcher.pid');

export const DEFAULT_PORTS = [9335, 9229, 9222];
export const VALID_SCOPES = ['home', 'workspace'];
export const VALID_INTENSITIES = ['quiet', 'balanced', 'vivid'];
export const MIN_NODE_MAJOR = 20;

const MAX_PORT = 65535;

export function isDirectRun(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return path.resolve(argv1) === path.resolve(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

export function assertSupportedNode(version = process.versions.node) {
  const major = Number(String(version).split('.')[0]);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    throw new Error(`Cosmic Odyssey requires Node.js ${MIN_NODE_MAJOR}+ (found ${version}).`);
  }
}

export function parsePort(value, fallback = 9335) {
  if (value === undefined || value === null || value === '') return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
    throw new Error(`Invalid CDP port "${value}". Use an integer between 1 and ${MAX_PORT}.`);
  }
  return port;
}

export function uniquePorts(ports) {
  const out = [];
  for (const raw of ports || []) {
    const port = Number(raw);
    if (Number.isInteger(port) && port >= 1 && port <= MAX_PORT && !out.includes(port)) {
      out.push(port);
    }
  }
  return out;
}

export function resolveInsideRoot(rootDir, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw new Error('Asset path is missing.');
  }
  if (path.isAbsolute(relativePath)) {
    throw new Error(`Refusing absolute asset path: ${relativePath}`);
  }
  const root = path.resolve(rootDir);
  const resolved = path.resolve(root, relativePath);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing path outside theme root: ${relativePath}`);
  }
  return resolved;
}

export function mimeForAsset(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.webp') return 'image/webp';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  throw new Error(`Unsupported background image type: ${ext || '(none)'}`);
}

export async function readJsonFile(filePath) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

export async function readManifest(manifestPath = MANIFEST_PATH) {
  const manifest = await readJsonFile(manifestPath);
  validateManifestShape(manifest);
  return manifest;
}

export async function writeManifest(manifest, manifestPath = MANIFEST_PATH) {
  validateManifestShape(manifest);
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

export function validateManifestShape(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('manifest.json must be an object.');
  }
  if (!manifest.config || typeof manifest.config !== 'object') {
    throw new Error('manifest.json is missing config.');
  }
  if (!Array.isArray(manifest.backgrounds) || manifest.backgrounds.length === 0) {
    throw new Error('manifest.json must list at least one background.');
  }
  const slugs = new Set();
  for (const bg of manifest.backgrounds) {
    if (!bg?.slug || !bg?.file) {
      throw new Error('Each background needs a slug and file.');
    }
    if (slugs.has(bg.slug)) {
      throw new Error(`Duplicate background slug: ${bg.slug}`);
    }
    slugs.add(bg.slug);
  }
  if (manifest.config.activeBackground && !slugs.has(manifest.config.activeBackground)) {
    throw new Error(`config.activeBackground "${manifest.config.activeBackground}" is not in backgrounds.`);
  }
  if (manifest.config.backgroundScope && !VALID_SCOPES.includes(manifest.config.backgroundScope)) {
    throw new Error(`config.backgroundScope must be one of: ${VALID_SCOPES.join(', ')}`);
  }
  if (manifest.config.intensity && !VALID_INTENSITIES.includes(manifest.config.intensity)) {
    throw new Error(`config.intensity must be one of: ${VALID_INTENSITIES.join(', ')}`);
  }
  return true;
}

export async function collectStaticAssetErrors(manifest, rootDir = ROOT_DIR) {
  const errors = [];
  const required = [
    ['theme CSS', 'theme/cosmic-odyssey.css'],
    ['theme runtime', 'theme/cosmic-odyssey-runtime.js'],
    ['manifest', 'manifest.json'],
  ];
  for (const [label, rel] of required) {
    try {
      await fs.access(resolveInsideRoot(rootDir, rel));
    } catch {
      errors.push(`Missing ${label}: ${rel}`);
    }
  }
  for (const bg of manifest.backgrounds || []) {
    try {
      const resolved = resolveInsideRoot(rootDir, bg.file);
      await fs.access(resolved);
    } catch (err) {
      errors.push(`Background "${bg.slug}" is unreadable (${bg.file}): ${err.message}`);
    }
  }
  return errors;
}

export function isSecondaryCodexTarget(target) {
  const url = String(target?.url || '');
  const title = String(target?.title || '');
  if (/avatar-overlay|initialRoute=%2Favatar-overlay/i.test(url)) return true;
  if (/[?&]initialRoute=[^&]*overlay/i.test(url)) return true;
  if (/\boverlay\b/i.test(title) && !/\b(codex|chatgpt)\b/i.test(title)) return true;
  return false;
}

export function selectCodexPageTargets(list) {
  const pages = (Array.isArray(list) ? list : []).filter(
    (t) => t && t.type === 'page' && String(t.url || '').startsWith('app://') && t.webSocketDebuggerUrl,
  );
  const primary = pages.filter((t) => !isSecondaryCodexTarget(t));
  return primary.length > 0 ? primary : pages;
}

export function compileRunnerSource(runtimeRaw, payloadObj) {
  const trimmed = String(runtimeRaw || '').trim();
  if (!/\}\)\(\);\s*$/.test(trimmed)) {
    throw new Error('Invalid runtime script wrapper');
  }
  return `${trimmed.replace(/\}\)\(\);\s*$/, '')}})(${JSON.stringify(payloadObj)});`;
}

export async function compileRunnerScript(manifest, { forceConfig = false, rootDir = ROOT_DIR } = {}) {
  const css = await fs.readFile(path.join(rootDir, 'theme', 'cosmic-odyssey.css'), 'utf8');
  const runtimeRaw = await fs.readFile(path.join(rootDir, 'theme', 'cosmic-odyssey-runtime.js'), 'utf8');
  const backgrounds = [];
  for (const bg of manifest.backgrounds) {
    const filePath = resolveInsideRoot(rootDir, bg.file);
    const bytes = await fs.readFile(filePath);
    backgrounds.push({
      slug: bg.slug,
      name: bg.name,
      focalPoint: bg.focalPoint || '50% 48%',
      dataUrl: `data:${mimeForAsset(filePath)};base64,${bytes.toString('base64')}`,
    });
  }
  return compileRunnerSource(runtimeRaw, {
    version: manifest.version,
    css,
    config: manifest.config,
    backgrounds,
    forceConfig,
  });
}

export function preferredPorts(manifest, extra = []) {
  const fromManifest = Array.isArray(manifest?.targetApp?.cdpPorts) ? manifest.targetApp.cdpPorts : [];
  return uniquePorts([...extra, ...fromManifest, ...DEFAULT_PORTS]);
}

export function cliHelpText() {
  return `Cosmic Odyssey · 星际漫游

Usage:
  node runtime/cosmic-manager.mjs <command> [options]

Commands:
  launch [--relaunch] [--port 9335]   Start or wake Codex and inject the theme
  enable | apply [--launch]           Inject into a running debuggable Codex
  restore | disable                   Remove the theme and restore the native UI
  bg <slug>                           Switch NASA background
  scope <home|workspace>              Switch background scope
  intensity <quiet|balanced|vivid>    Switch starfield intensity
  status                              Print config, compat, and live page state
  compat                              Run static and live compatibility checks
  backup                              Write a baseline snapshot under backups/
  watch                               Keep injecting while Codex stays open
  uninstall                           Restore native UI (shortcuts: Uninstall.ps1)
  help                                Show this help

The theme never modifies Codex files under WindowsApps or app.asar.
`;
}
