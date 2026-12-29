import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isBackupName, isLink, readBuild, readState, toolPath, txDataPath, type Manifest, type Server } from './server.js';
import {
  convertedTxFiles, exists, GENERATED, giveTo, list, manifestOf, ownerOf, readBackups, stagingDir, topLevel, TX_FOLDER, type TxCopy,
} from './swap.js';

/** The build from before the last update. */
export interface Previous {
  /** Full path of its folder. */
  dir: string;
  build: number;
  /** What it shipped, or null when nobody knows. */
  files: Manifest | null;
  /** The txAdmin files that were converted since then, and with it have to be set back. */
  tx: TxCopy;
  /** Without a copy, nobody can tell if the files were converted. */
  hasTxCopy: boolean;
  /** When the copy was made. */
  savedAt?: Date;
}

/** Only the newest backup counts, because the txAdmin files are only kept for that one. */
export function previousBuild(server: Server): Previous | null {
  const newest = readBackups(server).at(-1);
  if (!newest) return null;
  const dir = path.join(server.root, newest.dir);
  const build = readBuild(dir, server.os);
  if (!build || fs.realpathSync(dir) === fs.realpathSync(server.artifacts)) return null;
  // Without its list of files, at least the parts that every build has must be there.
  const needed = newest.files ? Object.keys(newest.files) : [server.os === 'windows' ? 'citizen' : 'run.sh'];
  if (needed.some((name) => !GENERATED.test(name) && !exists(path.join(dir, name)))) return null;

  const copy = toolPath(server, newest.tx ?? TX_FOLDER);
  const hasTxCopy = list(copy).length > 0;
  return {
    dir, build, files: newest.files, hasTxCopy,
    tx: { dir: copy, names: convertedTxFiles(server, copy) },
    savedAt: hasTxCopy ? madeAt(copy) : undefined,
  };
}

/** Windows gives a copied file the time of the original, so the files in it say nothing. */
function madeAt(copy: string) {
  const time = Number(path.basename(copy).split('-')[1]); // txdata-<time>, maybe with a number after it
  return time ? new Date(time) : fs.statSync(copy).mtime;
}

/**
 * Gets the previous build ready while the server still runs. Usually that is a copy in the staging folder,
 * so there is never less than one of it. With a link, the old folder can simply be used again.
 */
export async function prepare(
  server: Server, previous: Previous, signal: AbortSignal,
): Promise<{ files: Manifest | null; reuse?: string }> {
  const { dir, files } = previous;
  const twice = usersFilesInBoth(server, previous);
  if (isLink(server.artifacts) && !twice.size && !isLink(dir) && !isBackupName(path.basename(dir))) return { files, reuse: dir };

  const { bavail, bsize } = fs.statfsSync(server.root);
  const needed = Object.values(manifestOf(dir)).reduce((sum, [size]) => sum + size, 100 * 1024 * 1024);
  if (bavail * bsize < needed) {
    throw new Error(`There is not enough free disk space. fx-pkg needs about ${Math.ceil(needed / 1024 / 1024)} MB.`);
  }
  const staging = stagingDir(server);
  try {
    fs.rmSync(staging, { recursive: true, force: true });
    await copyTree(dir, staging, signal, twice);
    if (readBuild(staging, server.os) !== previous.build) throw new Error('The backup could not be copied. Nothing was changed.');
    giveTo(ownerOf(server), staging);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5 });
    throw error;
  }
  return { files };
}

/**
 * Files of the user normally exist only once, because they move with every update. If the backup has some
 * too, for example because somebody started the server in it, the current ones count.
 */
function usersFilesInBoth(server: Server, previous: Previous): Set<string> {
  const state = readState(server);
  const current = state?.build === readBuild(server.artifacts, server.os) ? state!.files : null;
  const inBackup = new Set(list(previous.dir));
  const both = list(server.artifacts).filter((name) => inBackup.has(name));
  if (current || previous.files) {
    const shipped = new Set([...topLevel(current ?? {}), ...topLevel(previous.files ?? {})]);
    return new Set(both.filter((name) => !shipped.has(name)));
  }
  const txData = path.relative(server.artifacts, txDataPath(server)).split(path.sep)[0];
  return new Set(both.filter((name) => name === txData));
}

/** Like fs.cp, which does not work the same in Node and Bun. The copy counts as unchanged for changedFiles(). */
async function copyTree(from: string, to: string, signal: AbortSignal, skip = new Set<string>()) {
  signal.throwIfAborted();
  await fsp.mkdir(to, { recursive: true });
  for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
    signal.throwIfAborted();
    if (skip.has(entry.name)) continue;
    const [source, target] = [path.join(from, entry.name), path.join(to, entry.name)];
    if (entry.isDirectory()) {
      await copyTree(source, target, signal);
      continue;
    }
    const seconds = Math.floor((await fsp.lstat(source)).mtimeMs / 1000);
    if (entry.isSymbolicLink()) {
      await fsp.symlink(await fsp.readlink(source), target, isFolder(source) ? 'junction' : 'file');
      await fsp.lutimes(target, seconds, seconds);
    } else {
      await fsp.copyFile(source, target);
      await fsp.utimes(target, seconds, seconds);
    }
  }
}

const isFolder = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;
