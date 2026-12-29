import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withTerminal } from './ui.js';

const UNIT_DIR = '/etc/systemd/system';
export const hasSystemd = () => process.platform === 'linux' && fs.existsSync('/run/systemd/system');
export const isRoot = () => process.getuid?.() === 0;

export function unitName(root: string, taken = (unit: string) => fs.existsSync(path.join(UNIT_DIR, unit))) {
  const base = `fx-pkg-${path.basename(root).replace(/[^A-Za-z0-9_.-]+/g, '-')}`;
  let name = `${base}.service`;
  for (let n = 2; taken(name); n++) name = `${base}-${n}.service`;
  return name;
}

export function unitFile(root: string, user: string) {
  const safe = root.replaceAll('%', '%%');
  return `# Created by fx-pkg.
[Unit]
Description=FXServer (${path.basename(safe)})
Wants=network-online.target
After=network-online.target

[Service]
User=${user}
WorkingDirectory=${safe}
ExecStart="${safe}/start.sh"
Restart=on-failure
RestartSec=5
# Only txAdmin gets the stop signal. It then shuts the game server down cleanly.
KillMode=mixed
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
`;
}

/** Runs a command as root and lets sudo ask for the password if it has to. */
async function asRoot(command: string, args: string[]) {
  const [cmd, all] = isRoot() ? [command, args] : ['sudo', [command, ...args]];
  const code = await withTerminal(
    () =>
      new Promise<number>((resolve) => {
        const child = spawn(cmd, all, { stdio: 'inherit' });
        child.on('error', () => resolve(127));
        child.on('close', (c) => resolve(c ?? 1));
      }),
  );
  if (code !== 0) throw new Error(`"${[cmd, ...all].join(' ')}" did not work.`);
}

export const serviceCommand = (action: 'start' | 'stop', unit: string) => asRoot('systemctl', [action, unit]);

export async function installService(root: string): Promise<string> {
  const unit = unitName(root);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-pkg-'));
  const temp = path.join(dir, unit);
  try {
    fs.writeFileSync(temp, unitFile(root, os.userInfo().username));
    await asRoot('install', ['-m', '644', temp, path.join(UNIT_DIR, unit)]);
    await asRoot('systemctl', ['daemon-reload']);
    await asRoot('systemctl', ['--quiet', 'enable', unit]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return unit;
}

export const serviceLog = (unit: string) =>
  spawnSync('journalctl', ['-u', unit, '-n', '200', '-o', 'cat', '--no-pager'], { encoding: 'utf8' }).stdout ?? '';

/** txAdmin prints a PIN in a box on the first start. */
export function findPin(log: string): string | undefined {
  const text = log.replace(/\x1b\[[\d;?]*[A-Za-z]/g, '');
  const at = text.lastIndexOf('Use the PIN below');
  return at < 0 ? undefined : text.slice(at).match(/\b(\d{4,8})\b/)?.[1];
}
