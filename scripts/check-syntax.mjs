/**
 * scripts/check-syntax.mjs — parse every hand-written JS file and validate that
 * manifest.json only points at files that exist.
 *
 * Uses `node --check` in a child process because the extension mixes classic
 * scripts (content/*) with ES modules (everything else) and both must parse.
 */

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.e2e', 'icons', 'docs']);

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, files);
    else if (entry.endsWith('.js') || entry.endsWith('.mjs')) files.push(full);
  }
  return files;
}

let failures = 0;

const jsFiles = walk(ROOT).sort();
for (const file of jsFiles) {
  // stdio "ignore" keeps the child off pipes; piped stdio is unavailable under
  // some sandboxes and the exit status is all this check needs.
  const result = spawnSync(process.execPath, ['--check', file], { cwd: ROOT, stdio: 'ignore' });
  if (result.status !== 0) {
    failures += 1;
    console.error(`✗ syntax: ${relative(ROOT, file)}${result.error ? ` (${result.error.code})` : ''}`);
  }
}
console.log(`${jsFiles.length - failures}/${jsFiles.length} JS files parse cleanly.`);

// Manifest integrity
let manifest;
try {
  manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
} catch (err) {
  failures += 1;
  console.error(`✗ manifest.json is not valid JSON: ${err.message}`);
}

if (manifest) {
  const references = new Set();
  const add = (value) => {
    if (typeof value === 'string' && /\.(js|html|css|png|svg)$/i.test(value)) references.add(value);
  };

  add(manifest.background?.service_worker);
  add(manifest.side_panel?.default_path);
  add(manifest.options_ui?.page);
  Object.values(manifest.icons || {}).forEach(add);
  Object.values(manifest.action?.default_icon || {}).forEach(add);
  (manifest.content_scripts || []).forEach((entry) => (entry.js || []).forEach(add));
  (manifest.web_accessible_resources || []).forEach((entry) => (entry.resources || []).forEach(add));

  for (const reference of references) {
    if (reference.includes('*')) continue; // glob patterns in web_accessible_resources
    const absolute = join(ROOT, reference);
    try {
      statSync(absolute);
    } catch {
      failures += 1;
      console.error(`✗ manifest references a missing file: ${reference}`);
    }
  }

  const requiredPermissions = ['sidePanel', 'storage', 'scripting', 'activeTab'];
  for (const permission of requiredPermissions) {
    if (!(manifest.permissions || []).includes(permission)) {
      failures += 1;
      console.error(`✗ manifest.json is missing permission: ${permission}`);
    }
  }
  if (manifest.manifest_version !== 3) {
    failures += 1;
    console.error('✗ manifest_version must be 3');
  }
}

console.log(failures === 0 ? '✓ manifest + syntax OK' : `✗ ${failures} problem(s) found`);
process.exit(failures === 0 ? 0 : 1);
