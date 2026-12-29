import * as p from '@clack/prompts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildSteps, Cancelled, fetchBuild, type BuildAnswer } from './builds.js';
import { GAME_NAMES, loadCatalog, type Catalog, type Game, type Os } from './cfx.js';
import { canUnpack7z } from './download.js';
import { firewallCommands, GAME_PORTS, openPorts, TXADMIN_PORTS } from './firewall.js';
import { logFile, startScriptName, startServer, waitUntilUp, writeStartScript, type StartMethod } from './launch.js';
import { allServerProcesses, outermost } from './processes.js';
import {
  currentOs, expandPath, findServer, readState, rememberServer, TOOL_DIR, writeState, type Server,
} from './server.js';
import { findPin, hasSystemd, installService, isRoot, serviceLog } from './service.js';
import { hashTopLevel, move, stagingDir } from './swap.js';
import { ask, BACK, bold, cyan, decide, dim, flow, green, onInterrupt, quit, SKIP, task } from './ui.js';

export async function install(preset?: Game): Promise<typeof BACK | void> {
  const system = currentOs();
  const a: BuildAnswer & {
    game?: Game; path?: string; typedPath?: string; ports: string[]; autostart: boolean;
  } = { game: preset, ports: ['game'], autostart: true };
  let catalog: Catalog | undefined;
  const base = defaultBase(system);
  const suggested = () => path.join(base, `my-${a.game}-server`);

  const result = await flow([
    async () => {
      if (preset) return SKIP;
      const pick = await ask<Game>(p.select, {
        message: 'What do you want to install?',
        initialValue: a.game,
        options: [
          { value: 'fivem', label: 'FiveM', hint: 'GTA V' },
          { value: 'redm', label: 'RedM', hint: 'Red Dead Redemption 2' },
        ],
      });
      if (pick === BACK) return BACK;
      a.game = pick;
    },
    async () => {
      const typed = await ask<string>(p.text, {
        message: 'Where should the server go?',
        placeholder: suggested(),
        defaultValue: suggested(),
        initialValue: a.typedPath,
        validate: (value?: string) => checkTarget(value || suggested(), system),
      });
      if (typed === BACK) return BACK;
      a.path = expandPath(typed);
      a.typedPath = typed === suggested() ? undefined : typed;
      catalog ??= await loadBuilds(system);
    },
    ...buildSteps(a, () => catalog!, () => null),
    async () => {
      if (system === 'linux') {
        if (!hasSystemd()) return SKIP;
        const on = await ask<boolean>(p.confirm, {
          message: 'Start the server automatically when this machine boots?',
          initialValue: a.autostart,
        });
        if (on === BACK) return BACK;
        a.autostart = on;
        return;
      }
      const ports = await ask<string[]>(p.multiselect, {
        message: 'Open ports in the Windows Firewall?',
        required: false,
        initialValues: a.ports,
        options: [
          { value: 'game', label: 'Game server  30120', hint: 'needed so players can join' },
          { value: 'txadmin', label: 'txAdmin      40120', hint: 'only to open the panel from another PC' },
        ],
      });
      if (ports === BACK) return BACK;
      a.ports = ports;
    },
    async () => {
      const lines = [`Game       ${GAME_NAMES[a.game!]}`, `Folder     ${a.path}`, `Build      ${a.build!.id}`];
      if (system === 'windows') {
        const names = a.ports.map((x) => (x === 'game' ? '30120' : '40120'));
        lines.push(`Firewall   ${names.join(', ') || 'unchanged'}`);
      } else if (hasSystemd()) {
        lines.push(`Autostart  ${a.autostart ? 'yes (systemd)' : 'no'}`);
      }
      p.note(lines.join('\n'), 'Ready to install');
      if (system === 'linux' && isRoot()) p.log.warn('You are root, so the server will run as root too. A separate user is safer.');
      const go = await ask<boolean>(p.confirm, { message: 'Install now?' });
      if (go === BACK) return BACK;
      if (!go) quit();
    },
  ]);
  if (result === BACK) return BACK;

  const game = a.game!;
  const root = a.path!;
  const server: Server = { root, artifacts: path.join(root, 'artifacts'), os: system };
  const undo = createFolder(root);
  try {
    await fetchBuild(root, a.build!, system);
    await move(stagingDir(root), server.artifacts);
    writeStartScript(server, game);
    writeState(root, {
      version: 1, game, build: a.build!.id, files: fs.readdirSync(server.artifacts), hashes: hashTopLevel(server.artifacts),
    });
  } catch (error) {
    undo();
    if (error instanceof Cancelled) quit();
    throw explain(error);
  }
  p.log.success(`Created ${startScriptName(system)} ${dim(`(${GAME_NAMES[game]})`)}`);
  rememberServer(server.artifacts);

  if (system === 'windows' && a.ports.length) await firewallStep(root, a.ports);
  if (system === 'linux' && hasSystemd() && a.autostart) await autostartStep(root);

  if (await decide(p.confirm, { message: 'Do you want to start it now?' }, false)) await firstStart(server, game);
  else p.log.info(`Start it later with ${cyan(startHint(server))}`);
  p.outro(`${green('Done.')} Update any time with ${cyan('npx fx-pkg update')}`);
}

export async function loadBuilds(system: Os): Promise<Catalog> {
  const catalog = await task('Checking builds', () => loadCatalog(system, { sevenZip: canUnpack7z(system) }),
    (c) => `Recommended build is ${c.recommended.id}`);
  for (const note of catalog.notes) p.log.warn(note);
  return catalog;
}

// ---- folder --------------------------------------------------------------------
const existingParent = (dir: string): string => (fs.existsSync(dir) ? dir : existingParent(path.dirname(dir)));

/** Windows only tells the truth about permissions when you try, so this makes a folder and removes it. */
function canWrite(dir: string) {
  try {
    fs.rmdirSync(fs.mkdtempSync(path.join(existingParent(dir), '.fx-pkg-test-')));
    return true;
  } catch {
    return false;
  }
}

function defaultBase(system: Os) {
  if (system === 'windows') return path.join(`${process.env.SystemDrive ?? 'C:'}\\`, 'FXServer');
  return canWrite('/opt/fxserver') ? '/opt/fxserver' : path.join(os.homedir(), 'fxserver');
}

export function checkTarget(input: string, system: Os): string | undefined {
  const dir = expandPath(input);
  if (/[^\x20-\x7e]/.test(dir)) return 'txAdmin does not work in folders with special characters like ä or é.';
  if (system === 'linux' && /[\s*?[\]"'\\$`%]/.test(dir)) return "The server's own start script does not work with spaces or special characters in the path.";
  if (system === 'windows' && /[%"&^!]/.test(dir)) return 'Please pick a folder without % " & ^ or ! in its path.';
  if (path.dirname(dir) === dir) return 'Please pick a folder, not a whole drive.';
  try {
    if (fs.existsSync(dir)) {
      if (!fs.statSync(dir).isDirectory()) return 'This is a file, not a folder.';
      if (fs.readdirSync(dir).length) {
        return isServer(dir, system)
          ? 'There is already a server in this folder. Use "fx-pkg update" instead.'
          : 'This folder is not empty. Pick a new or an empty one.';
      }
    }
    if (!fs.statSync(existingParent(dir)).isDirectory()) return 'Part of this path is a file, not a folder.';
  } catch {
    return 'This folder cannot be opened.';
  }
  if (!canWrite(dir)) return 'You are not allowed to write here. Pick another folder.';
}

function isServer(dir: string, system: Os) {
  try {
    return !!findServer(dir, system);
  } catch {
    return true; // several of them
  }
}

/** Returns a function that removes exactly what the install created. */
function createFolder(root: string) {
  const first = fs.mkdirSync(root, { recursive: true });
  return () => {
    for (const name of [TOOL_DIR, 'artifacts', 'start.cmd', 'start.sh', 'fx-pkg.json']) {
      fs.rmSync(path.join(root, name), { recursive: true, force: true, maxRetries: 5 });
    }
    if (!first) return;
    try {
      for (let dir = root; ; dir = path.dirname(dir)) {
        fs.rmdirSync(dir); // only works on empty folders, so nothing else can get lost
        if (path.relative(first, dir) === '') break;
      }
    } catch {}
  };
}

function explain(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOSPC') return new Error('The disk is full.');
  return error;
}

// ---- after unpacking -------------------------------------------------------------
async function firewallStep(root: string, picked: string[]) {
  const ports = [...(picked.includes('game') ? GAME_PORTS : []), ...(picked.includes('txadmin') ? TXADMIN_PORTS : [])];
  const name = path.basename(root);
  const ok = await task('Updating Windows Firewall, please confirm the Windows prompt', () => openPorts(name, ports),
    (done) => (done ? 'Firewall updated' : 'Firewall not changed'));
  if (!ok) p.log.warn(`You can open the ports later in a terminal that runs as administrator:\n${firewallCommands(name, ports).join('\n')}`);
}

async function autostartStep(root: string) {
  try {
    p.log.step(isRoot() ? 'Creating the systemd service' : 'Creating the systemd service, sudo may ask for your password');
    const service = await installService(root);
    writeState(root, { ...readState(root)!, service });
    p.log.success(`Autostart is on ${dim(`(${service})`)}`);
  } catch (error) {
    p.log.warn(`Autostart is off. ${(error as Error).message}`);
  }
}

const startHint = (server: Server) => {
  const service = readState(server.root)?.service;
  return service ? `sudo systemctl start ${service}` : path.join(server.root, startScriptName(server.os));
};

async function firstStart(server: Server, game: Game) {
  const { procs } = await allServerProcesses(server.os);
  if (procs.some((x) => x.ports?.includes(40120))) {
    p.log.warn('Another server already uses port 40120, so this one cannot open txAdmin.\n'
      + `Stop the other one first, or set TXHOST_TXA_PORT to another port in ${startScriptName(server.os)}.`);
    p.log.info(`Start it later with ${cyan(startHint(server))}`);
    return;
  }
  const service = readState(server.root)?.service;
  const method: StartMethod = service
    ? { kind: 'service', unit: service }
    : { kind: 'script', file: path.join(server.root, startScriptName(server.os)) };

  const health = await onInterrupt(() => {}, async () => {
    const start = async () => {
      const pid = await startServer(server, method);
      if (pid) writeState(server.root, { ...readState(server.root)!, pid });
    };
    if (service) await start(); // sudo may need the terminal
    return task(`Starting ${GAME_NAMES[game]} server`, async () => {
      if (!service) await start();
      return waitUntilUp(server, { seconds: 60 });
    }, ({ result }) => (result === 'up' ? `${GAME_NAMES[game]} server is running` : `${GAME_NAMES[game]} server was started`));
  });

  if (health.result === 'died') {
    p.log.error('The server stopped again right away.');
    if (server.os === 'linux') p.log.info(`See ${service ? `journalctl -u ${service}` : logFile(server)} for the reason.`);
    return;
  }
  const port = outermost(health.procs)[0]?.ports?.[0] ?? 40120;
  if (server.os === 'windows') {
    p.note(`Open   ${cyan(`http://localhost:${port}`)}\n\ntxAdmin also opens in your browser on its own\nand walks you through the rest.`, 'Finish the setup in txAdmin');
    return;
  }
  const pin = await readPin(server, service);
  const lines = [`Open   ${cyan(`http://${ownAddress()}:${port}`)}`];
  if (pin) lines.push(`PIN    ${bold(pin)}`);
  else lines.push(`PIN    see ${service ? `journalctl -u ${service}` : logFile(server)}`);
  p.note([...lines, '', 'txAdmin walks you through the rest.'].join('\n'), 'Finish the setup in txAdmin');
}

async function readPin(server: Server, service?: string) {
  for (let i = 0; i < 20; i++) {
    let log = '';
    try {
      log = service ? serviceLog(service) : fs.readFileSync(logFile(server), 'utf8');
    } catch {}
    const pin = findPin(log);
    if (pin) return pin;
    await sleep(500);
  }
}

const ownAddress = () =>
  Object.values(os.networkInterfaces()).flat().find((i) => i && !i.internal && i.family === 'IPv4')?.address ?? 'localhost';
