import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { Os } from '../src/cfx.js';
import type { Server } from '../src/server.js';

/** The name has spaces and brackets on purpose. */
export function tempDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx pkg [test] '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

export function write(root: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
}

export const buildFiles = (os: Os, build: number, extra: Record<string, string> = {}): Record<string, string> =>
  os === 'windows'
    ? { 'FXServer.exe': `MZ..SERVER v1.0.0.${build}..`, 'core.dll': `core ${build}`, 'citizen/a.lua': `a ${build}`, ...extra }
    : { 'run.sh': `#!/bin/bash\n# ${build}`, 'alpine/opt/cfx-server/FXServer': `ELF v1.0.0.${build} `, ...extra };

export function tree(root: string, skip: RegExp = /^\.fx-pkg/): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const name = path.relative(root, full).replaceAll('\\', '/');
    if (entry.isFile() && !skip.test(name)) result[name] = fs.readFileSync(full, 'utf8');
  }
  return result;
}

export const server = (root: string, os: Os, artifacts = 'artifacts'): Server =>
  ({ root, artifacts: path.join(root, artifacts), os });
