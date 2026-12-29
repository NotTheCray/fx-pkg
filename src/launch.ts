import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Game, Os } from './cfx.js';
import { allServerProcesses, belongingTo, isAlive, outermost, runPowerShell, type Found, type Proc } from './processes.js';
import { startScripts, toolPath, type Server, type State } from './server.js';
import { serviceCommand } from './service.js';
import { ownerOf } from './swap.js';

// ---- start script --------------------------------------------------------------
export const startScriptName = (os: Os) => (os === 'windows' ? 'start.cmd' : 'start.sh');

export function startScript(os: Os, game: Game) {
  if (os === 'windows') {
    return [
      '@echo off',
      'rem Created by fx-pkg. Starts the server in its own window.',
      `set "TXHOST_GAME_NAME=${game}"`,
      'set "TXHOST_DATA_PATH=%~dp0txData"',
      `start "${game} server" /D "%~dp0." "%~dp0artifacts\\FXServer.exe" %*`,
      '',
    ].join('\r\n');
  }
  return [
    '#!/bin/sh',
    '# Created by fx-pkg.',
    'cd "$(dirname "$0")" || exit 1',
    `export TXHOST_GAME_NAME=${game}`,
    'export TXHOST_DATA_PATH="$PWD/txData"',
    'exec ./artifacts/run.sh "$@"',
    '',
  ].join('\n');
}

export function writeStartScript(server: Server, game: Game) {
  const file = path.join(server.root, startScriptName(server.os));
  fs.writeFileSync(file, startScript(server.os, game), { mode: 0o755 });
  return file;
}

// ---- stop ----------------------------------------------------------------------
export type StopMethod =
  | { kind: 'none' }
  | { kind: 'service'; unit: string }
  | { kind: 'console'; proc: Proc }
  | { kind: 'background'; proc: Proc }
  | { kind: 'manual'; reason: string };

const MANAGERS = /^(services|nssm|node|pm2|winsw|servy|shawl)(\.exe)?$/i;

/** ownPid is the process that fx-pkg started itself in the background. */
export function stopMethod(procs: Proc[], os: Os, ownPid?: number): StopMethod {
  const outer = outermost(procs);
  const first = outer[0];
  if (!first) return { kind: 'none' };
  if (outer.length > 1) return { kind: 'manual', reason: `${outer.length} servers are running from this folder` };
  if (os === 'windows') {
    if (first.session === 0) return { kind: 'manual', reason: 'it runs as a Windows service' };
    if (MANAGERS.test(first.parentName ?? '')) return { kind: 'manual', reason: `it is managed by ${first.parentName}` };
    return { kind: 'console', proc: first };
  }
  if (first.container) return { kind: 'manual', reason: 'it runs in a container' };
  // Many things run inside some service, for example everything pm2 or cron starts. Stopping that
  // service would take the others down too, so it has to be the server's very own.
  if (first.unit && first.unitMain) return { kind: 'service', unit: first.unit };
  if (ownPid === first.pid) return { kind: 'background', proc: first };
  if (first.unit) return { kind: 'manual', reason: `it is managed by ${first.unit}` };
  return { kind: 'manual', reason: `it was started from ${first.parentName ?? 'another program'}` };
}

/**
 * Sends Ctrl+C to the server window, so txAdmin shuts the game server down and saves. After that
 * FXServer waits at "Press any key to continue", so Enter follows until the process is gone.
 */
const pressCtrlC = (pid: number, seconds: number) => `
Add-Type -TypeDefinition @'
using System;using System.Runtime.InteropServices;
public static class FxConsole{
[DllImport("kernel32.dll")]public static extern bool FreeConsole();
[DllImport("kernel32.dll")]public static extern bool AttachConsole(uint p);
[DllImport("kernel32.dll")]public static extern bool SetConsoleCtrlHandler(IntPtr h,bool a);
[DllImport("kernel32.dll")]public static extern bool GenerateConsoleCtrlEvent(uint e,uint g);
[DllImport("kernel32.dll",CharSet=CharSet.Unicode)]static extern IntPtr CreateFile(string n,uint a,uint s,IntPtr x,uint c,uint f,IntPtr t);
[StructLayout(LayoutKind.Explicit,CharSet=CharSet.Unicode)]struct Input{[FieldOffset(0)]public ushort type;[FieldOffset(4)]public int down;[FieldOffset(8)]public ushort repeat;[FieldOffset(10)]public ushort key;[FieldOffset(12)]public ushort scan;[FieldOffset(14)]public char ch;[FieldOffset(16)]public uint state;}
[DllImport("kernel32.dll",EntryPoint="WriteConsoleInputW")]static extern bool WriteConsoleInput(IntPtr h,Input[] b,uint n,out uint w);
public static void Enter(){IntPtr h=CreateFile("CONIN$",0xC0000000,3,IntPtr.Zero,3,0,IntPtr.Zero);uint w;Input[] a=new Input[2];for(int i=0;i<2;i++){a[i].type=1;a[i].down=1-i;a[i].repeat=1;a[i].key=13;a[i].scan=28;a[i].ch=(char)13;}WriteConsoleInput(h,a,2,out w);}
}
'@
[void][FxConsole]::FreeConsole()
if(-not [FxConsole]::AttachConsole(${pid})){exit 3}
[void][FxConsole]::SetConsoleCtrlHandler([IntPtr]::Zero,$true)
if(-not [FxConsole]::GenerateConsoleCtrlEvent(0,0)){exit 4}
$end=(Get-Date).AddSeconds(${seconds})
while((Get-Date) -lt $end){
  Start-Sleep -Milliseconds 700
  if(-not (Get-Process -Id ${pid} -ErrorAction SilentlyContinue)){exit 0}
  [FxConsole]::Enter()
}
exit 5`;

/** Asks the server to stop. Returns false if it is still running afterwards. */
export async function stopServer(method: StopMethod, procs: Proc[], seconds = 30): Promise<boolean> {
  if (method.kind === 'service') await serviceCommand('stop', method.unit);
  if (method.kind === 'console') await runPowerShell(pressCtrlC(method.proc.pid, seconds));
  if (method.kind === 'background') process.kill(method.proc.pid, 'SIGTERM');
  return waitUntilGone(procs, method.kind === 'background' ? seconds : 3);
}

export async function waitUntilGone(procs: Proc[], seconds: number) {
  const end = Date.now() + seconds * 1000;
  while (procs.some((p) => isAlive(p.pid))) {
    if (Date.now() > end) return false;
    await sleep(250);
  }
  return true;
}

/** Only ever called after the user agreed to it. */
export async function killServer(procs: Proc[]) {
  for (const p of outermost(procs).concat(procs)) {
    try {
      process.kill(p.pid, 'SIGKILL');
    } catch {}
  }
  return waitUntilGone(procs, 10);
}

// ---- start ---------------------------------------------------------------------
export type StartMethod =
  | { kind: 'service'; unit: string }
  | { kind: 'script'; file: string }
  | { kind: 'command'; exe: string; args: string }
  | { kind: 'manual' };

const OWN_SCRIPT = 'Created by fx-pkg';

/**
 * How to start this server again. Only one way comes back when it is certain: a service or the script
 * that fx-pkg wrote. Other scripts just look like start scripts, so the user has to pick.
 */
export function startMethods(server: Server, stopped: StopMethod, state: State | null): StartMethod[] {
  if (stopped.kind === 'service') return [stopped];
  if (stopped.kind === 'manual') return [{ kind: 'manual' }];
  if (stopped.kind === 'none' && state?.service) return [{ kind: 'service', unit: state.service }];

  const windows = server.os === 'windows';
  const read = (file: string) => fs.readFileSync(file, 'utf8');
  const own = path.join(server.root, startScriptName(server.os));
  if (state && fs.existsSync(own) && read(own).includes(OWN_SCRIPT)) return [{ kind: 'script', file: own }];

  const starts = windows ? /FXServer\.exe/i : /run\.sh|cfx-server\/FXServer/;
  const stops = /taskkill|Stop-Process|\bp?kill(all)?\b/i;
  const run = path.join(server.artifacts, 'run.sh');
  const options: StartMethod[] = startScripts(server)
    .filter((f) => f !== run && starts.test(read(f)) && !stops.test(read(f)) && !/[&^()<>|%!"]/.test(path.basename(f)))
    .map((file) => ({ kind: 'script', file }));

  if (windows) {
    const args = stopped.kind === 'console' ? stopped.proc.args.replace(/^\s*("[^"]*"|\S+)\s*/, '') : '';
    // +exec takes a path relative to a folder we do not know, and the others mean something to cmd.
    if (!/\+exec|[&|<>^%]/.test(args)) {
      options.push({ kind: 'command', exe: path.join(server.artifacts, 'FXServer.exe'), args });
    }
  } else {
    options.push({ kind: 'script', file: run });
  }
  return [...options, { kind: 'manual' }];
}

export function startLabel(server: Server, method: StartMethod) {
  if (method.kind === 'script') return path.relative(server.root, method.file);
  if (method.kind === 'command') return `${path.relative(server.root, method.exe)} ${method.args}`.trim();
  return method.kind === 'service' ? method.unit : 'I start it myself';
}

export const logFile = (server: Server) => toolPath(server, 'server.log');

/** Returns the process id when fx-pkg started the server itself in the background. */
export async function startServer(server: Server, method: StartMethod): Promise<number | undefined> {
  if (method.kind === 'service') await serviceCommand('start', method.unit);
  if (method.kind !== 'script' && method.kind !== 'command') return;

  if (server.os === 'windows') {
    // Only the file name goes to the second cmd, because characters like & in the path would break it.
    const what = method.kind === 'script' ? `cmd.exe /d /c ".\\${path.basename(method.file)}"` : `"${method.exe}" ${method.args}`;
    const cwd = method.kind === 'script' ? path.dirname(method.file) : server.root;
    // "start" gives the server its own window, so it keeps running when this one closes.
    const child = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"start "FXServer" /D "${cwd}" ${what}"`], {
      windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore',
    });
    await new Promise<void>((resolve, reject) => child.once('error', reject).once('close', () => resolve()));
    return;
  }
  if (method.kind !== 'script') return;
  fs.mkdirSync(toolPath(server), { recursive: true });
  const log = fs.openSync(logFile(server), 'w');
  // Through bash, because scripts that people start with "bash start.sh" may not be executable.
  // Never as root when the server belongs to somebody else.
  const owner = ownerOf(server);
  const child = spawn('bash', [method.file], {
    cwd: path.dirname(method.file), detached: true, stdio: ['ignore', log, log],
    ...(owner && { ...owner, env: { ...process.env, HOME: server.root } }),
  });
  await new Promise<void>((resolve, reject) => child.once('error', reject).once('spawn', resolve));
  child.unref();
  fs.closeSync(log);
  return child.pid;
}

// ---- did it come up ------------------------------------------------------------
export type Health = { result: 'up' | 'died' | 'silent'; procs: Proc[]; missing: number[] };

/** Only looks at ports that the server's own processes opened, whatever their numbers are. */
export async function waitUntilUp(
  server: Server,
  opts: { ports?: number[]; seconds?: number; list?: () => Promise<Found>; pause?: number } = {},
): Promise<Health> {
  const list = opts.list ?? (() => allServerProcesses(server.os));
  const pause = opts.pause ?? 1000;
  const end = Date.now() + (opts.seconds ?? 120) * 1000;
  const appearBy = Date.now() + Math.min(30, opts.seconds ?? 120) * 1000;
  const wanted = opts.ports ?? [];
  let seen = false;
  let gone = 0;
  let good = 0;
  let procs: Proc[] = [];
  let missing = wanted;
  while (true) {
    procs = belongingTo(server.artifacts, (await list()).procs, server.os);
    const open = new Set(procs.flatMap((p) => p.ports ?? []));
    missing = wanted.filter((port) => !open.has(port));
    if (procs.some((p) => p.crashed)) return { result: 'died', procs, missing };
    if (procs.length) {
      seen = true;
      gone = 0;
      // Several times in a row, so a server that crashes right after opening its port does not count.
      good = open.size && !missing.length ? good + 1 : 0;
      if (good >= 3) return { result: 'up', procs, missing };
    } else {
      good = 0;
      gone++;
      if (seen ? gone >= 3 : Date.now() > appearBy) return { result: 'died', procs, missing };
    }
    if (Date.now() > end) return { result: 'silent', procs, missing };
    await sleep(pause);
  }
}
