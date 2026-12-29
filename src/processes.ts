import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Os } from './cfx.js';

export interface Proc {
  pid: number;
  ppid: number;
  exe: string;
  args: string;
  /** TCP ports it listens on. null when they cannot be read, for example for another user's process. */
  ports: number[] | null;
  /** systemd service it runs in. */
  unit?: string;
  parentName?: string;
  /** Windows: 0 means it has no desktop, so it runs as a service. */
  session?: number;
  /** Windows: it shows its "Fatal Error" window and only waits for someone to close it. */
  crashed?: boolean;
}

export interface Found {
  procs: Proc[];
  /** FXServer processes whose folder is not readable. They could belong to any server. */
  hidden: number;
}

const powershell = () =>
  path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');

export function runPowerShell(script: string): Promise<{ code: number; out: string }> {
  // No progress output, otherwise it ends up as XML on stderr. UTF-8 for paths with umlauts.
  const full = `$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;${script}`;
  const encoded = Buffer.from(full, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      powershell(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, maxBuffer: 1 << 24 },
      (error, out) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out }),
    );
  });
}

export const allServerProcesses = (os: Os): Promise<Found> => (os === 'windows' ? onWindows() : onLinux());

async function onWindows(): Promise<Found> {
  const { code, out } = await runPowerShell(`
$ErrorActionPreference='Stop'
$list=@(Get-CimInstance Win32_Process -Filter "Name='FXServer.exe'")
$result=@(foreach($p in $list){
  $parent=Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)"
  $ports=@(Get-NetTCPConnection -State Listen -OwningProcess $p.ProcessId -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.LocalPort } | Sort-Object -Unique)
  [pscustomobject]@{pid=[int]$p.ProcessId;ppid=[int]$p.ParentProcessId;exe=$p.ExecutablePath;args=$p.CommandLine;ports=$ports;parentName=$parent.Name;session=[int]$p.SessionId;crashed=((Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue).MainWindowTitle -match 'Fatal Error')}
})
ConvertTo-Json -InputObject $result -Compress -Depth 4`);
  if (code !== 0) throw new Error('Could not check which servers are running.');
  const list = JSON.parse(out.trim() || '[]') as (Proc & { exe: string | null })[];
  return { procs: list.filter((p) => p.exe), hidden: list.filter((p) => !p.exe).length };
}

async function onLinux(): Promise<Found> {
  const procs: Proc[] = [];
  const listening = listeningSockets();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const dir = `/proc/${name}`;
    try {
      const args = fs.readFileSync(`${dir}/cmdline`, 'utf8').split('\0').filter(Boolean);
      // run.sh starts the loader that ships with the build, which then loads FXServer.
      if (!/\/alpine\/opt\/cfx-server\/(ld-musl-x86_64\.so\.1|FXServer)$/.test(args[0] ?? '')) continue;
      const ppid = Number(fs.readFileSync(`${dir}/stat`, 'utf8').replace(/^.*\)/s, '').trim().split(' ')[1]);
      let parentName: string | undefined;
      try {
        parentName = fs.readFileSync(`/proc/${ppid}/comm`, 'utf8').trim();
      } catch {}
      const unit = fs.readFileSync(`${dir}/cgroup`, 'utf8').match(/\/system\.slice\/(?:.*\/)?([^/\n]+\.service)/)?.[1];
      procs.push({ pid: Number(name), ppid, exe: args[0]!, args: args.join(' '), ports: portsOf(dir, listening), unit, parentName });
    } catch {
      // The process ended while we were looking.
    }
  }
  return { procs, hidden: 0 };
}

function listeningSockets() {
  const sockets = new Map<string, number>();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n').slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f[3] === '0A') sockets.set(f[9]!, parseInt(f[1]!.split(':')[1]!, 16));
      }
    } catch {}
  }
  return sockets;
}

function portsOf(dir: string, listening: Map<string, number>): number[] | null {
  let fds: string[];
  try {
    fds = fs.readdirSync(`${dir}/fd`);
  } catch {
    return null;
  }
  const ports = new Set<number>();
  for (const fd of fds) {
    try {
      const port = listening.get(fs.readlinkSync(`${dir}/fd/${fd}`).match(/^socket:\[(\d+)\]$/)?.[1] ?? '');
      if (port) ports.add(port);
    } catch {}
  }
  return [...ports].sort((a, b) => a - b);
}

/** The processes that run from this artifacts folder. */
export function belongingTo(artifacts: string, procs: Proc[], os: Os): Proc[] {
  const same = (s: string) => (os === 'windows' ? s.toLowerCase().replaceAll('/', '\\') : s);
  const sep = os === 'windows' ? '\\' : '/';
  let real = artifacts;
  try {
    real = fs.realpathSync.native(artifacts);
  } catch {}
  const prefixes = [artifacts, real].map((d) => same(d) + sep);
  return procs.filter((p) => prefixes.some((prefix) => same(p.exe).startsWith(prefix)));
}

/** txAdmin starts the game server as its child. Only the outer ones have to be stopped and started. */
export const outermost = (procs: Proc[]) => procs.filter((p) => !procs.some((other) => other.pid === p.ppid));

export const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};
