#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CSS_PATH,
  MANIFEST_PATH,
  ROOT_DIR,
  RUNTIME_JS_PATH,
  collectStaticAssetErrors,
  compileRunnerScript,
  readJsonFile,
  readManifest,
} from '../runtime/theme-lib.mjs';

const failures = [];

function fail(message) {
  failures.push(message);
}

function checkSyntax(filePath) {
  const result = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8' });
  if (result.status !== 0) {
    fail(`Syntax check failed for ${path.relative(ROOT_DIR, filePath)}: ${result.stderr || result.stdout}`);
  }
}

function jpegSize(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('not a JPEG');
  let i = 2;
  while (i < buf.length - 8) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
    }
    if (marker === 0xd9) break;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      i += 2;
      continue;
    }
    const seglen = buf.readUInt16BE(i + 2);
    i += 2 + seglen;
  }
  throw new Error('JPEG size marker not found');
}

function webpSize(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error('not a WebP');
  }
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    return {
      width: 1 + buf.readUIntLE(24, 3),
      height: 1 + buf.readUIntLE(27, 3),
    };
  }
  throw new Error(`unsupported WebP chunk ${chunk}`);
}

async function main() {
  checkSyntax(path.join(ROOT_DIR, 'runtime', 'cosmic-manager.mjs'));
  checkSyntax(path.join(ROOT_DIR, 'runtime', 'compat-check.mjs'));
  checkSyntax(path.join(ROOT_DIR, 'runtime', 'theme-lib.mjs'));
  checkSyntax(RUNTIME_JS_PATH);
  checkSyntax(fileURLToPath(import.meta.url));

  const manifest = await readManifest();
  const sources = await readJsonFile(path.join(ROOT_DIR, 'assets', 'sources.json'));
  const assetErrors = await collectStaticAssetErrors(manifest, ROOT_DIR);
  for (const err of assetErrors) fail(err);

  const css = await fs.readFile(CSS_PATH, 'utf8');
  if ((css.match(/{/g) || []).length !== (css.match(/}/g) || []).length) {
    fail('theme CSS has unbalanced braces');
  }
  if ((css.match(/\/\*/g) || []).length !== (css.match(/\*\//g) || []).length) {
    fail('theme CSS has unbalanced comments');
  }

  const runtime = await fs.readFile(RUNTIME_JS_PATH, 'utf8');
  if (!runtime.trim().endsWith('})();')) fail('runtime script is missing the payload IIFE wrapper');
  if (!runtime.includes('__COSMIC_ODYSSEY_RESTORE__')) fail('runtime script is missing the restore hook');
  if (!runtime.includes('dispose:')) fail('runtime script is missing dispose cleanup');

  const sourceBySlug = new Map(sources.map((item) => [item.slug, item]));
  for (const bg of manifest.backgrounds) {
    const source = sourceBySlug.get(bg.slug);
    if (!source) fail(`assets/sources.json is missing slug ${bg.slug}`);
    if (source && source.webp !== bg.file) fail(`manifest file for ${bg.slug} does not match sources.json`);
    for (const rel of [bg.file, source?.jpg].filter(Boolean)) {
      const abs = path.join(ROOT_DIR, rel);
      const buf = await fs.readFile(abs);
      const size = rel.endsWith('.webp') ? webpSize(buf) : jpegSize(buf);
      if (size.width !== 2560 || size.height !== 1440) {
        fail(`${rel} is ${size.width}x${size.height}, expected 2560x1440`);
      }
    }
  }

  const compiled = await compileRunnerScript(manifest, { forceConfig: true });
  if (!compiled.includes('"forceConfig":true')) fail('compiled runner did not embed forceConfig');
  if (!compiled.includes(manifest.backgrounds[0].slug)) fail('compiled runner did not embed backgrounds');

  const pkg = await readJsonFile(path.join(ROOT_DIR, 'package.json'));
  if (pkg.version !== manifest.version) {
    fail(`package.json version ${pkg.version} does not match manifest ${manifest.version}`);
  }

  if (failures.length) {
    for (const message of failures) console.error(`[validate] ${message}`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({
    ok: true,
    version: manifest.version,
    backgrounds: manifest.backgrounds.map((bg) => bg.slug),
    manifest: path.relative(ROOT_DIR, MANIFEST_PATH),
  }, null, 2));
}

main().catch((err) => {
  console.error('[validate]', err.message || err);
  process.exitCode = 1;
});
