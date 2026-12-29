import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { Os } from '../src/cfx.js';
import { readState, type Server } from '../src/server.js';
import { commit, stagingDir, swap } from '../src/swap.js';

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

/** Real build numbers have at least four digits. */
const padded = (build: number) => String(build).padStart(4, '0');

export const buildFiles = (os: Os, build: number, extra: Record<string, string> = {}): Record<string, string> =>
  os === 'windows'
    ? { 'FXServer.exe': `MZ..SERVER v1.0.0.${padded(build)}..`, 'core.dll': `core ${build}`, 'citizen/a.lua': `a ${build}`, ...extra }
    : { 'run.sh': `#!/bin/bash\n# ${build}`, 'alpine/opt/cfx-server/FXServer': `ELF v1.0.0.${padded(build)} `, ...extra };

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

export const userData = {
  'txData/admins.json': '["me"]',
  'txData/default/config.json': '{"version":2,"name":"mine"}',
  'txData/default/data/playersDB.json': '{"version":5,"players":["a"]}',
  'myserver-data/server.cfg': 'sv_hostname mine',
  'server.cfg': 'cfg',
};

/** txData sits inside the artifacts folder, which is what txAdmin does on Linux. */
export function setup(root: string, os: Os) {
  write(path.join(root, 'artifacts'), { ...buildFiles(os, 100), ...userData });
  if (os === 'windows') {
    fs.renameSync(path.join(root, 'artifacts/txData'), path.join(root, 'txData'));
  }
  const s = server(root, os);
  write(stagingDir(s), buildFiles(os, 200, { 'new.json': 'new' }));
  return s;
}

/** Builds in folders of their own, and a link that points at the active one. */
export function linked(root: string, os: Os, relative = false) {
  const files = { ...buildFiles(os, 100), ...userData };
  write(path.join(root, '38435'), files);
  const target = relative && process.platform !== 'win32' ? '38435' : path.join(root, '38435');
  fs.symlinkSync(target, path.join(root, 'current'), 'junction');
  const s = server(root, os, 'current');
  write(stagingDir(s), buildFiles(os, 200, { 'new.json': 'new' }));
  return s;
}

/** Runs a complete update and returns what commit() kept for the user. */
export async function updateTo(s: Server, from: number, to: number) {
  if (!fs.existsSync(stagingDir(s))) write(stagingDir(s), buildFiles(s.os, to));
  const state = readState(s);
  await swap(s, { game: 'redm', from, to, before: state?.build === from ? state.files : null });
  return commit(s);
}
