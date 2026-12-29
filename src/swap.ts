import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Game } from './cfx.js';
import {
  isBackupName, readJson, readState, toolPath, txDataPath, txProfiles, writeJson, writeState, type Manifest, type Server,
} from './server.js';

/** Written before anything moves, so an interrupted update can always be undone. */
export interface Journal {
  game: Game;
  backup: string; // folder name inside root
  from: number | null;
  to: number;
  /** Things in the old artifacts folder that belong to the user. They move to the new one. */
  own: string[];
  /** Top level names of the new build. */
  shipped: string[];
  /** Everything in the new build. */
  files: Manifest;
  /** Saved txAdmin files, relative to the txAdmin data folder. */
  saved: string[];
  /** Relative to root when it lies inside, because it can move together with the artifacts. */
  txData: string;
}

const TX_FILES = ['config.json', 'data/playersDB.json'];
const journalFile = (server: Server) => toolPath(server, 'journal.json');
export const stagingDir = (server: Server) => toolPath(server, 'staging');
export const pendingJournal = (server: Server) => readJson<Journal>(journalFile(server));

const list = (dir: string) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

export class InUse extends Error {}

/** Windows refuses to rename while a virus scanner or a closing process still holds a file. */
export async function move(from: string, to: string) {
  for (let tries = 0; ; tries++) {
    try {
      return fs.renameSync(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(code)) {
        throw new Error(`Could not move ${from} (${code || error}).`, { cause: error });
      }
      if (tries >= moveRetries) {
        const reason = process.platform === 'win32' ? 'It is still open in another program.' : 'You are not allowed to.';
        throw new InUse(`Could not move ${from}. ${reason}`, { cause: error });
      }
      await sleep(500);
    }
  }
}
let moveRetries = process.platform === 'win32' ? 10 : 0;
export const setMoveRetries = (n: number) => { moveRetries = n; };

// ---- what belongs to whom ------------------------------------------------------
/** A running server writes these into its own build. */
const GENERATED = /(^|\/)(server-monitor-token\.key|server-tls\.(crt|key)|(cache|crashes)\/.*)$/;

export function manifestOf(dir: string): Manifest {
  const files: Manifest = {};
  const walk = (sub: string) => {
    for (const entry of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
      const name = sub ? `${sub}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(name);
      else {
        const { size, mtimeMs } = fs.lstatSync(path.join(dir, name));
        files[name] = [size, Math.floor(mtimeMs / 1000)];
      }
    }
  };
  walk('');
  return files;
}

/** Files in a build that the user added or changed. Whole folders of the user are not looked into. */
export function changedFiles(dir: string, files: Manifest): string[] {
  const now = manifestOf(dir);
  return Object.keys(now).filter((name) => {
    const before = files[name];
    return !GENERATED.test(name) && (!before || before[0] !== now[name]![0] || before[1] !== now[name]![1]);
  });
}

export const topLevel = (files: Manifest) => [...new Set(Object.keys(files).map((name) => name.split('/')[0]!))];

const isLibrary = (name: string) => /\.(dll|exe|pdb|so)$/i.test(name);

/**
 * Finds what belongs to the user. For servers that fx-pkg did not install, nobody knows what the old
 * build shipped. Its leftover libraries must not end up in the new build, so those stay behind.
 */
export function sortFiles(oldNames: string[], shippedBefore: string[], shippedNow: string[]) {
  const shipped = new Set([...shippedBefore, ...shippedNow].map((n) => n.toLowerCase()));
  const rest = oldNames.filter((n) => !shipped.has(n.toLowerCase()));
  const unsure = (n: string) => !shippedBefore.length && isLibrary(n);
  return { own: rest.filter((n) => !unsure(n)), left: rest.filter(unsure) };
}

// ---- swap ------------------------------------------------------------------------
/** Puts the unpacked build in place. onStep exists for the tests, which crash it at every step. */
export async function swap(
  server: Server,
  opts: { game: Game; from: number | null; to: number; before: Manifest | null; onStep?: (step: string) => void },
): Promise<Journal> {
  const { root } = server;
  const step = opts.onStep ?? (() => {});
  const staging = stagingDir(server);
  const shipped = list(staging);
  const base = `${path.basename(server.artifacts)}.backup-${opts.from ?? 'unknown'}`;
  let backup = base;
  for (let n = 2; fs.existsSync(path.join(root, backup)); n++) backup = `${base}-${n}`;

  const inside = path.relative(root, txDataPath(server));
  const journal: Journal = {
    game: opts.game, backup, from: opts.from, to: opts.to, shipped, files: manifestOf(staging), saved: [],
    txData: inside.startsWith('..') ? txDataPath(server) : inside,
    own: sortFiles(list(server.artifacts), topLevel(opts.before ?? {}), shipped).own,
  };
  writeJson(journalFile(server), journal);
  step('journal');

  journal.saved = saveTxFiles(server);
  writeJson(journalFile(server), journal);
  step('saved txAdmin files');

  await move(server.artifacts, path.join(root, backup));
  step('old build moved');
  await move(staging, server.artifacts);
  step('new build moved');
  for (const name of journal.own) {
    await move(path.join(root, backup, name), path.join(server.artifacts, name));
    step(`moved ${name}`);
  }
  return journal;
}

/** A newer txAdmin may convert these files, and then an older one refuses to start. */
function saveTxFiles(server: Server): string[] {
  const target = toolPath(server, 'txdata');
  fs.rmSync(target, { recursive: true, force: true });
  return txProfiles(server).flatMap((profile) =>
    TX_FILES.flatMap((file) => {
      const from = path.join(profile, file);
      if (!fs.existsSync(from)) return [];
      const name = path.join(path.basename(profile), file);
      fs.mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
      fs.copyFileSync(from, path.join(target, name));
      return [name];
    }),
  );
}

export interface RollbackResult {
  /** Folder with files that were left alone because they exist twice. */
  kept?: string;
  restoredTxFiles: string[];
}

/** Brings the old build back. Works from any point an update can stop at, and can be repeated. */
export async function rollback(server: Server, opts: { onStep?: (step: string) => void } = {}): Promise<RollbackResult> {
  const { root, artifacts } = server;
  const step = opts.onStep ?? (() => {});
  const journal = pendingJournal(server);
  if (!journal) throw new Error('There is no update to undo.');
  const backup = path.join(root, journal.backup);
  let kept: string | undefined;

  if (fs.existsSync(backup)) {
    if (fs.existsSync(artifacts)) {
      const shipped = new Set(journal.shipped);
      // Not only journal.own: the new server may have created files too, for example txData.
      for (const name of list(artifacts).filter((n) => !shipped.has(n))) {
        if (fs.existsSync(path.join(backup, name))) continue;
        await move(path.join(artifacts, name), path.join(backup, name));
        step(`moved back ${name}`);
      }
      const failed = toolPath(server, `failed-${journal.to}-${Date.now()}`);
      await move(artifacts, failed);
      step('new build moved away');
      if (list(failed).some((n) => !shipped.has(n))) kept = failed;
      else fs.rmSync(failed, { recursive: true, force: true, maxRetries: 5 });
    }
    await move(backup, artifacts);
    step('old build restored');
  }

  const restoredTxFiles: string[] = [];
  for (const name of journal.saved) {
    const current = path.join(path.resolve(root, journal.txData), name);
    const saved = toolPath(server, 'txdata', name);
    if (!fs.existsSync(saved) || versionOf(current) <= versionOf(saved)) continue;
    // Copy next to it first, so there is never half a file. The converted one stays for safety.
    fs.copyFileSync(saved, `${current}.tmp`);
    fs.copyFileSync(current, `${current}.from-${journal.to}`);
    fs.renameSync(`${current}.tmp`, current);
    restoredTxFiles.push(name);
  }
  step('txAdmin files checked');
  finish(server);
  return { kept, restoredTxFiles };
}

const versionOf = (file: string) => {
  const version = readJson<{ version?: unknown }>(file)?.version;
  return typeof version === 'number' ? version : 0;
};

// ---- after a good update -----------------------------------------------------------
/** files is null when fx-pkg does not know what the build shipped. Such a backup is never deleted. */
interface KnownBackup { dir: string; files: Manifest | null }

/**
 * The update worked. Saves the new state, keeps the newest backup and deletes older ones, as long as
 * they hold nothing but the original build. Returns the backups that stay because of the user's files.
 */
export function commit(server: Server, started: { pid?: number } = {}): string[] {
  const { root } = server;
  const journal = pendingJournal(server);
  if (!journal) return [];
  const before = readState(server);
  const file = toolPath(server, 'backups.json');
  const known = readJson<KnownBackup[]>(file) ?? [];
  if (!known.some((b) => b.dir === journal.backup)) {
    known.push({ dir: journal.backup, files: before && before.build === journal.from ? before.files : null });
    writeJson(file, known);
  }

  const keep: KnownBackup[] = [];
  const keptForUser: string[] = [];
  for (const old of known) {
    const dir = path.join(root, old.dir);
    if (!isBackupName(old.dir) || path.basename(old.dir) !== old.dir || !fs.existsSync(dir)) continue;
    if (old.dir !== journal.backup) {
      if (old.files && !changedFiles(dir, old.files).length) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
          continue;
        } catch {}
      }
      keptForUser.push(old.dir);
    }
    keep.push(old);
  }
  writeState(server, {
    version: 1, game: journal.game, build: journal.to, files: journal.files, service: before?.service, pid: started.pid,
  });
  writeJson(file, keep);
  finish(server);
  return keptForUser;
}

function finish(server: Server) {
  fs.rmSync(journalFile(server), { force: true });
  fs.rmSync(stagingDir(server), { recursive: true, force: true, maxRetries: 5 });
}

// ---- lock --------------------------------------------------------------------------
const bootTime = () => Date.now() / 1000 - os.uptime();

/** Keeps two runs of fx-pkg from working on the same server. */
export function lock(server: Server): () => void {
  fs.mkdirSync(toolPath(server), { recursive: true });
  const file = toolPath(server, 'lock');
  const held = readJson<{ pid: number; boot: number }>(file);
  if (held && Math.abs(held.boot - bootTime()) < 60 && processExists(held.pid)) {
    throw new Error(`fx-pkg is already working on this server. If that is wrong, delete ${file}`);
  }
  // After a restart the number may belong to any other program, so an older lock means nothing.
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, boot: bootTime() }), { flag: 'wx' });
  return () => fs.rmSync(file, { force: true });
}

const processExists = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};
