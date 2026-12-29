import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Game, Os } from './cfx.js';

export interface Server {
  /** The folder that holds everything. */
  root: string;
  /** The folder with FXServer in it. Usually root/artifacts, but it can have any name. */
  artifacts: string;
  os: Os;
  /** txAdmin's data folder, when the running server told us. */
  txData?: string;
}

/** Every file a build came with, as path: [size, time in seconds]. Anything else belongs to the user. */
export type Manifest = Record<string, [number, number]>;

export interface State {
  version: 1;
  game: Game;
  build: number;
  /** null when nobody knows what the build shipped. */
  files: Manifest | null;
  /** systemd service created by fx-pkg. */
  service?: string;
  /** Process that fx-pkg started in the background on Linux. */
  pid?: number;
}

export const currentOs = (): Os => (process.platform === 'win32' ? 'windows' : 'linux');

const binary = (artifacts: string, os: Os) =>
  os === 'windows' ? path.join(artifacts, 'FXServer.exe') : path.join(artifacts, 'alpine/opt/cfx-server/FXServer');

export const isArtifacts = (dir: string, os: Os) => fs.existsSync(binary(dir, os));

/** Several servers can sit side by side in one folder, so each gets its own place in here. */
export const toolPath = (server: Server, ...rest: string[]) =>
  path.join(server.root, TOOL_DIR, path.basename(server.artifacts), ...rest);
export const TOOL_DIR = '.fx-pkg';
/** A folder named after its build, as in artifacts/38435. */
export const isBuildName = (name: string) => /^\d{4,6}(-\d+)?$/.test(name);
export const isBackupName = (name: string) => /\.backup-(\d+|unknown)(-\d+)?$/.test(name);

export const isLink = (file: string) => {
  try {
    return fs.lstatSync(file).isSymbolicLink(); // also true for Windows junctions
  } catch {
    return false;
  }
};

const realPath = (file: string) => {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return file;
  }
};

/**
 * Accepts a server folder or an artifacts folder. Finds more than one if they sit side by side.
 *
 * Some people keep every build in its own folder and let a link like "current" point at the active
 * one. Then the link is the server, and the builds next to it are not servers of their own.
 */
export function serversIn(input: string, os: Os): Server[] {
  const dir = expandPath(input);
  if (isArtifacts(dir, os)) {
    const root = path.dirname(dir);
    const link = isLink(dir) ? undefined : serversIn(root, os).find((s) => isLink(s.artifacts) && realPath(s.artifacts) === realPath(dir));
    return [link ?? { root, artifacts: dir, os }];
  }
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const found = names.filter((n) => n !== TOOL_DIR && !isBackupName(n) && isArtifacts(path.join(dir, n), os));
  const links = found.filter((n) => isLink(path.join(dir, n)));
  const linked = new Set(links.map((n) => realPath(path.join(dir, n))));
  const servers = found.filter(
    (n) => links.includes(n) || (!linked.has(realPath(path.join(dir, n))) && !(links.length && isBuildName(n))));
  // The builds can also sit one level deeper, as in server/artifacts/38435.
  if (!servers.length && names.includes('artifacts')) return serversIn(path.join(dir, 'artifacts'), os);
  return servers.map((n) => ({ root: dir, artifacts: path.join(dir, n), os }));
}

export function findServer(input: string, os: Os): Server | null {
  const found = serversIn(input, os);
  const server = found.find((s) => path.basename(s.artifacts).toLowerCase() === 'artifacts') ?? found[0];
  if (found.length > 1 && path.basename(server!.artifacts).toLowerCase() !== 'artifacts') {
    const names = found.map((s) => path.basename(s.artifacts)).join(', ');
    throw new Error(`There are several servers in this folder (${names}). Enter the path of one of them.`);
  }
  return server ?? null;
}

export function expandPath(input: string) {
  const trimmed = input.trim().replace(/^(["'])(.*)\1$/, '$2');
  return path.resolve(trimmed === '~' || /^~[\\/]/.test(trimmed) ? os.homedir() + trimmed.slice(1) : trimmed);
}

export function readBuild(artifacts: string, os: Os): number | null {
  let content: string;
  try {
    content = fs.readFileSync(binary(artifacts, os), 'latin1');
  } catch {
    return null;
  }
  const find = (s: string) => s.match(/v1\.0\.0\.(\d{4,6})/)?.[1];
  // The second try covers UTF-16, where every other byte is zero.
  const build = find(content) ?? find(content.replaceAll('\0', ''));
  return build ? Number(build) : null;
}

// ---- state -------------------------------------------------------------------
export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Writes next to the target first, so a crash never leaves half a file behind. */
export function writeJson(file: string, data: unknown) {
  const temp = `${file}.tmp`;
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

export function readState(server: Server): State | null {
  const state = readJson<State>(toolPath(server, 'server.json'));
  return state?.version === 1 ? state : null;
}
export function writeState(server: Server, state: State) {
  fs.mkdirSync(toolPath(server), { recursive: true });
  writeJson(toolPath(server, 'server.json'), state);
}

// ---- what kind of server is it -------------------------------------------------
export function startScripts(server: Server): string[] {
  const wanted = server.os === 'windows' ? /\.(cmd|bat)$/i : /\.sh$/;
  const inside = (dir: string) => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {}
    return names.filter((n) => wanted.test(n)).map((n) => path.join(dir, n));
  };
  let outer = inside(server.root);
  // With several servers side by side, a script only counts if it names this one.
  if (serversIn(server.root, server.os).length > 1) {
    const own = [server.artifacts, realPath(server.artifacts)].map((d) => path.basename(d));
    outer = outer.filter((f) => own.some((name) => readText(f).includes(name)));
  }
  return [...outer, ...inside(server.artifacts)];
}

const readText = (file: string) => {
  try {
    return fs.statSync(file).size < 1_000_000 ? fs.readFileSync(file, 'utf8') : '';
  } catch {
    return '';
  }
};

function gameIn(text: string): Game | undefined {
  const value =
    text.match(/^(?!\s*(?:#|rem\b|::)).*TXHOST_GAME_NAME=["']?(fivem|redm)/im)?.[1] ??
    text.match(/^(?!\s*(?:#|rem\b|::)).*\bgamename\s+["']?(rdr3|gta5)/im)?.[1];
  if (!value) return undefined;
  return /redm|rdr3/i.test(value) ? 'redm' : 'fivem';
}

export function detectGame(server: Server): Game | null {
  const saved = readState(server)?.game;
  if (saved) return saved;

  const fromScripts = new Set(startScripts(server).map((f) => gameIn(readText(f))).filter((g) => g !== undefined));
  if (fromScripts.size === 1) return [...fromScripts][0]!;
  if (fromScripts.size > 1) return null;

  const configs = serverConfigs(server).map(readText).filter(Boolean);
  const games = new Set(configs.map((text) => {
    const game = gameIn(text);
    // RedM only runs with gamename set, so a config without it is FiveM, unless it loads other files.
    return game ?? (/^\s*exec\s/im.test(text) ? null : 'fivem');
  }));
  return games.size === 1 ? [...games][0]! : null;
}

/** The server.cfg files that txAdmin uses, plus the usual manual location. */
function serverConfigs(server: Server): string[] {
  const files = txProfiles(server).flatMap((profile) => {
    const config = readJson<any>(path.join(profile, 'config.json'));
    const data = config?.server?.dataPath ?? config?.fxRunner?.serverDataPath;
    const cfg = config?.server?.cfgPath ?? config?.fxRunner?.cfgPath ?? 'server.cfg';
    return typeof data === 'string' && typeof cfg === 'string' ? [path.resolve(data, cfg)] : [];
  });
  return files.length ? files : [path.join(server.root, 'server-data', 'server.cfg')];
}

export function txDataPath(server: Server): string {
  if (server.txData) return server.txData;
  for (const file of startScripts(server)) {
    const text = readText(file);
    const value = (
      text.match(/^(?!\s*(?:#|rem\b|::)).*TXHOST_DATA_PATH=["']?([^"'\r\n]+)/im)?.[1] ?? txDataConVar(text)
    )?.trim();
    if (!value) continue;
    const here = path.dirname(file);
    const full = value.replace(/%~dp0/gi, `${here}${path.sep}`).replace(/\$PWD|\$\{PWD\}/g, here);
    if (!/[%$]/.test(full)) return path.resolve(here, full);
  }
  // txAdmin's own defaults
  return server.os === 'windows' ? path.join(server.root, 'txData') : path.join(server.artifacts, 'txData');
}

/** The older way to move txAdmin's data folder, given on the command line. */
export const txDataConVar = (text: string) =>
  text.match(/^(?!\s*(?:#|rem\b|::)).*\+set\s+"?txDataPath"?\s+(?:"([^"\r\n]+)"|(\S+))/im)?.slice(1).find(Boolean);

export function txProfiles(server: Server): string[] {
  const dir = txDataPath(server);
  try {
    return fs.readdirSync(dir).map((n) => path.join(dir, n)).filter((d) => fs.existsSync(path.join(d, 'config.json')));
  } catch {
    return [];
  }
}

// ---- servers used before -------------------------------------------------------
function listFile() {
  const base =
    process.env.FX_PKG_HOME ??
    (process.platform === 'win32'
      ? path.join(process.env.APPDATA ?? os.homedir(), 'fx-pkg')
      : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'fx-pkg'));
  return path.join(base, 'servers.json');
}

export function knownServers(): string[] {
  const list = readJson<unknown>(listFile());
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
}

/** Only a convenience, so problems here never stop an install or update. */
export function rememberServer(artifacts: string) {
  try {
    fs.mkdirSync(path.dirname(listFile()), { recursive: true });
    writeJson(listFile(), [artifacts, ...knownServers().filter((s) => s !== artifacts)].slice(0, 30));
  } catch {}
}
