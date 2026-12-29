import { runPowerShell } from './processes.js';

export interface Port { port: number; protocol: 'TCP' | 'UDP' }
export const GAME_PORTS: Port[] = [{ port: 30120, protocol: 'TCP' }, { port: 30120, protocol: 'UDP' }];
export const TXADMIN_PORTS: Port[] = [{ port: 40120, protocol: 'TCP' }];

const ruleName = (server: string, { port, protocol }: Port) =>
  `fx-pkg ${server.replace(/[^\p{L}\p{N} _.-]+/gu, '-')} ${port} ${protocol}`;

export const firewallCommands = (server: string, ports: Port[]) =>
  ports.map(
    (p) =>
      `netsh advfirewall firewall add rule name="${ruleName(server, p)}" dir=in action=allow protocol=${p.protocol} localport=${p.port}`,
  );

/** Windows asks for permission just for this step. Returns false if that was declined or failed. */
export async function openPorts(server: string, ports: Port[]): Promise<boolean> {
  const script = ports
    .map((p, i) => {
      // Deleting our own rule first keeps repeated runs from piling up copies.
      const remove = `netsh advfirewall firewall delete rule name="${ruleName(server, p)}" | Out-Null`;
      return `${remove};${firewallCommands(server, ports)[i]} | Out-Null; if($LASTEXITCODE -ne 0){exit 1}`;
    })
    .join('\n');
  const inner = Buffer.from(`${script}\nexit 0`, 'utf16le').toString('base64');
  const { code } = await runPowerShell(`
try{$p=Start-Process "$PSHOME\\powershell.exe" -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ErrorAction Stop -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${inner}'}catch{exit 2}
exit $p.ExitCode`);
  return code === 0;
}
