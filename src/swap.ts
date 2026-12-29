import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Game } from './cfx.js';
import {
  isBackupName, isBuildName, isLink, readJson, readState, toolPath, txDataPath, txProfiles, writeJson, writeState, type Manifest, type Server,
} from './server.js';

export type Kind = 'update' | 'rollback';

/** Written before anything moves, so an interrupted update can always be undone. */
export interface Journal {
  /** Missing in journals of 1.0.x, which only knew updates. */
  kind?: Kind;
  game: Game;
  backup: string; // folder name inside root
  from: number | null;
  to: number;
  /** Things in the old artifacts folder that belong to the user. They move to the new one. */
  own: string[];
  /** Top level names of the new build. */
  shipped: string[];
  /** Everything the new build came with, or null when nobody knows. */
  files: Manifest | null;
  /** Saved txAdmin files, relative to the txAdmin data folder. */
  saved: string[];
  /** The folder they are saved in. Missing in journals of 1.0.x, which always used "txdata". */
  savedIn?: string;
  /** txAdmin files that were set back to an older copy, because the build needs them like that. */
  restored?: string[];
  /** Set once everything is in place. */
  done?: true;
  /** Set when the artifacts folder is a link to a folder per build. Then only the link changes. */
  link?: { old: string; new: string; reused?: true };
  /** Relative to root when it lies inside, because it can move together with the artifacts. */
  txData: string;
}

const TX_FILES = ['config.json', 'data/playersDB.json'];
/** Copies are in folders that start like this. 1.0.x only had the one with exactly this name. */
export const TX_FOLDER = 'txdata';
const journalFile = (server: Server) => toolPath(server, 'journal.json');
export const stagingDir = (server: Server) => toolPath(server, 'staging');
export const pendingJournal = (server: Server) => readJson<Journal>(journalFile(server));
/** Oldest first. */
export const readBackups = (server: Server) => readJson<KnownBackup[]>(toolPath(server, 'backups.json')) ?? [];

/** The names in a folder, or none if it is not there. */
export const list = (dir: string) => {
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
export interface SwapOptions {
  game: Game;
  from: number | null;
  to: number;
  /** What the current build shipped, when that is known. */
  before: Manifest | null;
  kind?: Kind;
  /** What the new build shipped. Left out, everything in the staging folder counts. */
  files?: Manifest | null;
  /** Only with a link: the folder of a build that is already there. The staging folder is not used then. */
  reuse?: string;
  /** Older txAdmin files that the build needs. */
  restore?: TxCopy;
  /** For the tests, which crash it at every step. */
  onStep?: (step: string) => void;
}

/** Puts the unpacked build in place. */
export async function swap(server: Server, opts: SwapOptions): Promise<Journal> {
  const { root } = server;
  const step = opts.onStep ?? (() => {});
  const staging = stagingDir(server);
  const shipped = list(opts.reuse ?? staging);
  const link = isLink(server.artifacts) ? newLink(server, opts.to, opts.reuse) : undefined;
  const base = `${path.basename(server.artifacts)}.backup-${opts.from ?? 'unknown'}`;
  let backup = base;
  for (let n = 2; exists(path.join(root, backup)); n++) backup = `${base}-${n}`;

  const inside = path.relative(root, txDataPath(server));
  const journal: Journal = {
    kind: opts.kind ?? 'update', game: opts.game, backup, link, from: opts.from, to: opts.to, shipped,
    files: opts.files === undefined ? manifestOf(opts.reuse ?? staging) : opts.files,
    saved: [], savedIn: `${TX_FOLDER}-${Date.now()}`,
    txData: inside.startsWith('..') ? txDataPath(server) : inside,
    own: sortFiles(list(server.artifacts), topLevel(opts.before ?? {}), shipped).own,
  };
  writeJson(journalFile(server), journal);
  step('journal');

  journal.saved = saveTxFiles(server, toolPath(server, journal.savedIn!));
  writeJson(journalFile(server), journal);
  step('saved txAdmin files');

  await move(server.artifacts, path.join(root, backup));
  step('old build moved');
  if (link) {
    if (!link.reused) {
      await move(staging, path.resolve(root, link.new));
      step('new build moved next to the old one');
    }
    makeLink(link.new, server.artifacts);
  } else {
    await move(staging, server.artifacts);
  }
  step('new build moved');
  for (const name of journal.own) {
    await move(path.join(root, backup, name), path.join(server.artifacts, name));
    step(`moved ${name}`);
  }
  if (opts.restore?.names.length) {
    journal.restored = opts.restore.names;
    writeJson(journalFile(server), journal);
    for (const name of journal.restored) {
      replaceFile(path.join(opts.restore.dir, name), path.join(path.resolve(root, journal.txData), name));
      step(`restored ${name}`);
    }
  }
  journal.done = true;
  writeJson(journalFile(server), journal);
  return journal;
}

/** Copies next to it first, so there is never half a file. */
function replaceFile(from: string, to: string) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, `${to}.tmp`);
  sameOwner(fs.existsSync(to) ? to : path.dirname(to), `${to}.tmp`);
  fs.renameSync(`${to}.tmp`, to);
}

/** Like existsSync, but a link counts even when its target is gone. */
const exists = (file: string) => {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
};

/** Puts the new build next to the old one, named by its number, and writes the link the same way as before. */
function newLink(server: Server, to: number, reuse?: string): NonNullable<Journal['link']> {
  const old = fs.readlinkSync(server.artifacts);
  const parent = path.dirname(fs.realpathSync(server.artifacts));
  let dir = reuse ? fs.realpathSync(reuse) : path.join(parent, String(to));
  for (let n = 2; !reuse && exists(dir); n++) dir = path.join(parent, `${to}-${n}`);
  const target = path.isAbsolute(old) ? dir : path.relative(fs.realpathSync(server.root), dir);
  return { old, new: target, ...(reuse ? { reused: true } : {}) };
}

function makeLink(target: string, file: string) {
  // Windows allows junctions without administrator rights, but only with a full path.
  if (process.platform === 'win32') fs.symlinkSync(path.resolve(path.dirname(file), target), file, 'junction');
  else fs.symlinkSync(target, file);
}

/** A newer txAdmin may convert these files, and then an older one refuses to start. */
function saveTxFiles(server: Server, target: string): string[] {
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

/** Copies of txAdmin files, with names like default/config.json. */
export interface TxCopy { dir: string; names: string[] }

/** The files in dir that a newer txAdmin has converted since then. */
export function convertedTxFiles(server: Server, dir: string): string[] {
  const now = txDataPath(server);
  return list(dir).flatMap((profile) => TX_FILES.map((file) => path.join(profile, file))).filter((name) =>
    fs.existsSync(path.join(dir, name)) && fs.existsSync(path.join(now, name))
    && versionOf(path.join(now, name)) > versionOf(path.join(dir, name)));
}

export interface RollbackResult {
  /** Folder with files that were left alone because they exist twice. */
  kept?: string;
  /** txAdmin files that are back to how they were before. */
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

  if (exists(backup)) {
    const built = journal.link ? path.resolve(root, journal.link.new) : artifacts;
    if (exists(built)) {
      const shipped = new Set(journal.shipped);
      // Not only journal.own: the new server may have created files too, for example txData.
      for (const name of list(built).filter((n) => !shipped.has(n))) {
        if (fs.existsSync(path.join(backup, name))) continue;
        await move(path.join(built, name), path.join(backup, name));
        step(`moved back ${name}`);
      }
      if (journal.link) fs.rmSync(artifacts, { force: true }); // only the link
      if (journal.link?.reused) {
        // This folder was there before, so it stays.
        if (list(built).some((n) => !shipped.has(n))) kept = built;
        step('link removed');
      } else {
        const failed = toolPath(server, `failed-${journal.to}-${Date.now()}`);
        await move(built, failed);
        step('new build moved away');
        if (list(failed).some((n) => !shipped.has(n))) kept = failed;
        else fs.rmSync(failed, { recursive: true, force: true, maxRetries: 5 });
      }
    }
    await move(backup, artifacts);
    step('old build restored');
  }

  const restoredTxFiles: string[] = [];
  for (const name of journal.saved) {
    const current = path.join(path.resolve(root, journal.txData), name);
    const saved = toolPath(server, journal.savedIn ?? TX_FOLDER, name);
    if (!fs.existsSync(saved)) continue;
    if (!journal.restored?.includes(name)) {
      if (versionOf(current) <= versionOf(saved)) continue;
      // The converted one stays for safety.
      const converted = `${current}.from-${journal.to}`;
      fs.copyFileSync(current, converted);
      sameOwner(current, converted);
    }
    replaceFile(saved, current);
    restoredTxFiles.push(name);
  }
  step('txAdmin files checked');
  finish(server);
  if (journal.savedIn) fs.rmSync(toolPath(server, journal.savedIn), { recursive: true, force: true, maxRetries: 5 });
  adopt(server);
  return { kept, restoredTxFiles };
}

const versionOf = (file: string) => {
  const version = readJson<{ version?: unknown }>(file)?.version;
  return typeof version === 'number' ? version : 0;
};

// ---- after a good update -----------------------------------------------------------
/** files is null when fx-pkg does not know what the build shipped. Such a backup is never deleted. */
export interface KnownBackup {
  dir: string;
  files: Manifest | null;
  /** Folder with the txAdmin files from when this build was replaced. Missing in entries of 1.0.x, see TX_FOLDER. */
  tx?: string;
}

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
  let known = readBackups(server);
  // With a link, the old build is still in its own folder, so the renamed link is not needed.
  const oldDir = journal.link ? path.relative(root, path.resolve(root, journal.link.old)) : journal.backup;
  const listed = known.find((b) => b.dir === oldDir);
  // An entry with other txAdmin files is from an earlier backup with the same name.
  if (!listed || (journal.savedIn && listed.tx !== journal.savedIn)) {
    const files = before && before.build === journal.from ? before.files : null;
    known = [...known.filter((b) => b !== listed), { dir: oldDir, files, tx: journal.savedIn }];
    writeJson(file, known);
  }

  const keep: KnownBackup[] = [];
  const keptForUser: string[] = [];
  for (const old of known) {
    const dir = path.join(root, old.dir);
    if (!fs.existsSync(dir)) continue;
    if (old.dir !== oldDir) {
      const name = path.basename(old.dir);
      const plain = name === old.dir && !isLink(dir) && (isBackupName(name) || (!!journal.link && isBuildName(name)));
      const active = fs.realpathSync(dir) === fs.realpathSync(server.artifacts);
      if (active) continue;
      if (plain && old.files && !changedFiles(dir, old.files).length) {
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
  for (const name of journal.restored ?? []) keepNewer(server, journal, name);
  finish(server);
  const tx = known.at(-1)!.tx ?? TX_FOLDER;
  for (const name of list(toolPath(server)).filter((n) => n.startsWith(TX_FOLDER) && n !== tx)) {
    fs.rmSync(toolPath(server, name), { recursive: true, force: true, maxRetries: 5 });
  }
  // Last, because the journal needs it to undo the update.
  if (journal.link) fs.rmSync(path.join(root, journal.backup), { force: true });
  adopt(server);
  return keptForUser;
}

/** Leaves the newer version of a txAdmin file next to the older one that is used again. */
function keepNewer(server: Server, journal: Journal, name: string) {
  const current = path.join(path.resolve(server.root, journal.txData), name);
  const saved = toolPath(server, journal.savedIn!, name);
  if (!fs.existsSync(saved)) return;
  const base = `${current}.from-${journal.from ?? 'unknown'}`;
  let newer = base;
  for (let n = 2; exists(newer); n++) newer = `${base}-${n}`;
  replaceFile(saved, newer);
}

function finish(server: Server) {
  fs.rmSync(journalFile(server), { force: true });
  fs.rmSync(stagingDir(server), { recursive: true, force: true, maxRetries: 5 });
}

// ---- owner ---------------------------------------------------------------------------
const isRoot = () => process.getuid?.() === 0;

/** Who the server belongs to. Only matters when root updates a server that runs as somebody else. */
export function ownerOf(server: Server): { uid: number; gid: number } | undefined {
  if (!isRoot()) return undefined;
  const { uid, gid } = fs.statSync(server.artifacts);
  return uid === 0 ? undefined : { uid, gid };
}

function sameOwner(like: string, file: string) {
  if (!isRoot()) return;
  const { uid, gid } = fs.statSync(like);
  fs.chownSync(file, uid, gid);
}

/** Without this, a server that runs as its own user could not write into a build that root unpacked. */
export function giveTo(owner: { uid: number; gid: number } | undefined, dir: string) {
  if (!owner) return;
  fs.lchownSync(dir, owner.uid, owner.gid);
  if (!fs.lstatSync(dir).isDirectory()) return;
  for (const name of fs.readdirSync(dir)) giveTo(owner, path.join(dir, name));
}

/** The link and the files of fx-pkg itself, so the user can also run fx-pkg without root. */
function adopt(server: Server) {
  const owner = ownerOf(server);
  if (!owner) return;
  if (isLink(server.artifacts)) fs.lchownSync(server.artifacts, owner.uid, owner.gid);
  fs.lchownSync(path.dirname(toolPath(server)), owner.uid, owner.gid);
  giveTo(owner, toolPath(server));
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
