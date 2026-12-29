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
}

/** Saved as fx-pkg.json next to the artifacts folder. */
export interface State {
  version: 1;
  game: Game;
  build: number;
  /** What the build itself put into the artifacts folder. Everything else belongs to the user. */
  files: string[];
  /** Hashes of small top level files, to notice when the user changed one. */
  hashes: Record<string, string>;
  /** systemd service created by fx-pkg. */
  service?: string;
  /** Process that fx-pkg started in the background on Linux. */
  pid?: number;
}

export const currentOs = (): Os => (process.platform === 'win32' ? 'windows' : 'linux');

const binary = (artifacts: string, os: Os) =>
  os === 'windows' ? path.join(artifacts, 'FXServer.exe') : path.join(artifacts, 'alpine/opt/cfx-server/FXServer');

export const isArtifacts = (dir: string, os: Os) => fs.existsSync(binary(dir, os));

export const TOOL_DIR = '.fx-pkg';
export const isBackupName = (name: string) => /\.backup-(\d+|unknown)(-\d+)?$/.test(name);

/** Accepts the server folder or the artifacts folder itself. */
export function findServer(input: string, os: Os): Server | null {
  const dir = expandPath(input);
  if (isArtifacts(dir, os)) return { root: path.dirname(dir), artifacts: dir, os };
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const found = names.filter((n) => n !== TOOL_DIR && !isBackupName(n) && isArtifacts(path.join(dir, n), os));
  const name = found.find((n) => n.toLowerCase() === 'artifacts') ?? (found.length === 1 ? found[0] : undefined);
  if (name) return { root: dir, artifacts: path.join(dir, name), os };
  if (found.length > 1) throw new Error(`There are several servers in this folder (${found.join(', ')}). Pick one of them.`);
  return null;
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
const statePath = (root: string) => path.join(root, 'fx-pkg.json');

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

export function readState(root: string): State | null {
  const state = readJson<State>(statePath(root));
  return state?.version === 1 ? state : null;
}
export const writeState = (root: string, state: State) => writeJson(statePath(root), state);

// ---- what kind of server is it -------------------------------------------------
export function startScripts(server: Server): string[] {
  const wanted = server.os === 'windows' ? /\.(cmd|bat)$/i : /\.sh$/;
  return [server.root, server.artifacts].flatMap((dir) => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {}
    return names.filter((n) => wanted.test(n)).map((n) => path.join(dir, n));
  });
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
  const saved = readState(server.root)?.game;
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
  for (const file of startScripts(server)) {
    const value = readText(file).match(/^(?!\s*(?:#|rem\b|::)).*TXHOST_DATA_PATH=["']?([^"'\r\n]+)/im)?.[1]?.trim();
    if (!value) continue;
    const here = path.dirname(file);
    const full = value.replace(/%~dp0/gi, `${here}${path.sep}`).replace(/\$PWD|\$\{PWD\}/g, here);
    if (!/[%$]/.test(full)) return path.resolve(here, full);
  }
  // txAdmin's own defaults
  return server.os === 'windows' ? path.join(server.root, 'txData') : path.join(server.artifacts, 'txData');
}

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
