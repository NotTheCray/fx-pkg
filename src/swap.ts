import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { isBackupName, readJson, TOOL_DIR, txProfiles, writeJson, type Server } from './server.js';

/** Written before anything moves, so an interrupted update can always be undone. */
export interface Journal {
  artifacts: string; // folder names inside root
  backup: string;
  from: number | null;
  to: number;
  /** Things in the old artifacts folder that belong to the user. They move to the new one. */
  own: string[];
  /** Libraries that neither build is known to ship. They stay in the backup, which is then never deleted. */
  unknown: string[];
  /** What the new build brought along. */
  shipped: string[];
  /** Saved txAdmin files, relative to the txAdmin data folder. */
  saved: string[];
  txData: string;
}

const TX_FILES = ['config.json', 'data/playersDB.json'];
const tool = (root: string, ...rest: string[]) => path.join(root, TOOL_DIR, ...rest);
const journalFile = (root: string) => tool(root, 'journal.json');
export const stagingDir = (root: string) => tool(root, 'staging');
export const pendingJournal = (root: string) => readJson<Journal>(journalFile(root));

const list = (dir: string) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/** Windows refuses to rename while a virus scanner or a closing process still holds a file. */
export async function move(from: string, to: string) {
  for (let tries = 0; ; tries++) {
    try {
      return fs.renameSync(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(code) || tries >= moveRetries) {
        throw new Error(`Could not move ${from}. A file in there is probably still open in another program.`, { cause: error });
      }
      await sleep(500);
    }
  }
}
let moveRetries = process.platform === 'win32' ? 20 : 0;
export const setMoveRetries = (n: number) => { moveRetries = n; };

const isLibrary = (name: string) => /\.(dll|exe|pdb|so)$/i.test(name);

/**
 * Finds what belongs to the user. For servers that fx-pkg did not install, nobody knows what the old
 * build shipped. Its leftover libraries must not end up in the new build, so those are set aside.
 */
export function sortFiles(oldNames: string[], shippedBefore: string[], shippedNow: string[]) {
  const shipped = new Set([...shippedBefore, ...shippedNow].map((n) => n.toLowerCase()));
  const rest = oldNames.filter((n) => !shipped.has(n.toLowerCase()));
  const unsure = (n: string) => !shippedBefore.length && isLibrary(n);
  return { own: rest.filter((n) => !unsure(n)), unknown: rest.filter(unsure) };
}

export function hashTopLevel(dir: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const name of list(dir)) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1_000_000 || isLibrary(name)) continue;
    hashes[name] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
  return hashes;
}

/** Puts the unpacked build in place. onStep exists for the tests, which crash it at every step. */
export async function swap(
  server: Server,
  opts: { from: number | null; to: number; shippedBefore: string[]; onStep?: (step: string) => void },
): Promise<Journal> {
  const { root } = server;
  const step = opts.onStep ?? (() => {});
  const artifacts = path.basename(server.artifacts);
  const staging = stagingDir(root);
  const shipped = list(staging);
  const base = `${artifacts}.backup-${opts.from ?? 'unknown'}`;
  let backup = base;
  for (let n = 2; fs.existsSync(path.join(root, backup)); n++) backup = `${base}-${n}`;

  const journal: Journal = {
    artifacts, backup, from: opts.from, to: opts.to, shipped, saved: [], txData: txLocation(server),
    ...sortFiles(list(server.artifacts), opts.shippedBefore, shipped),
  };
  writeJson(journalFile(root), journal);
  step('journal');

  journal.saved = saveTxFiles(server);
  writeJson(journalFile(root), journal);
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

/** txData can sit inside the artifacts folder, so its place is stored relative to root. */
const txLocation = (server: Server) => {
  const profile = txProfiles(server)[0];
  return profile ? path.relative(server.root, path.dirname(profile)) : '';
};

/** A newer txAdmin may convert these files, and then an older one refuses to start. */
function saveTxFiles(server: Server): string[] {
  const target = tool(server.root, 'txdata');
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
  const { root } = server;
  const step = opts.onStep ?? (() => {});
  const journal = pendingJournal(root);
  if (!journal) throw new Error('There is no update to undo.');
  const artifacts = path.join(root, journal.artifacts);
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
      const failed = tool(root, `failed-${journal.to}-${Date.now()}`);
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
    const current = path.join(root, journal.txData, name);
    const saved = tool(root, 'txdata', name);
    if (!fs.existsSync(saved) || versionOf(current) <= versionOf(saved)) continue;
    // Copy next to it first, so there is never half a file. The converted one stays for safety.
    fs.copyFileSync(saved, `${current}.tmp`);
    fs.copyFileSync(current, `${current}.from-${journal.to}`);
    fs.renameSync(`${current}.tmp`, current);
    restoredTxFiles.push(name);
  }
  step('txAdmin files checked');
  finish(root);
  return { kept, restoredTxFiles };
}

const versionOf = (file: string) => {
  const version = readJson<{ version?: unknown }>(file)?.version;
  return typeof version === 'number' ? version : 0;
};

interface KnownBackup { dir: string; files: string[] }

/** The update worked. Keeps the newest backup and removes older ones that hold nothing of the user. */
export function commit(server: Server) {
  const { root } = server;
  const journal = pendingJournal(root);
  if (!journal) return;
  const file = tool(root, 'backups.json');
  const known = readJson<KnownBackup[]>(file) ?? [];
  const current: KnownBackup = { dir: journal.backup, files: list(path.join(root, journal.backup)).filter((n) => !journal.unknown.includes(n)) };
  const keep = [current];
  for (const old of known) {
    if (old.dir === current.dir || !isBackupName(old.dir) || path.basename(old.dir) !== old.dir) continue;
    const dir = path.join(root, old.dir);
    if (!fs.existsSync(dir)) continue;
    const files = new Set(old.files);
    if (list(dir).every((n) => files.has(n))) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        continue;
      } catch {}
    }
    keep.push(old);
  }
  writeJson(file, keep);
  finish(root);
}

function finish(root: string) {
  fs.rmSync(journalFile(root), { force: true });
  fs.rmSync(stagingDir(root), { recursive: true, force: true, maxRetries: 5 });
}

/** Keeps two runs of fx-pkg from working on the same server. */
export function lock(root: string): () => void {
  fs.mkdirSync(tool(root), { recursive: true });
  const file = tool(root, 'lock');
  for (let tries = 0; tries < 2; tries++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => fs.rmSync(file, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      let alive = false;
      try {
        alive = pid > 0 && process.kill(pid, 0);
      } catch (e) {
        alive = (e as NodeJS.ErrnoException).code === 'EPERM';
      }
      if (alive) throw new Error('fx-pkg is already working on this server.');
      fs.rmSync(file, { force: true });
    }
  }
  throw new Error('fx-pkg is already working on this server.');
}
