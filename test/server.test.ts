import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { Found, Proc } from '../src/processes.js';
import { belongingTo, outermost } from '../src/processes.js';
import { detectGame, findServer, readBuild, txDataPath } from '../src/server.js';
import { startMethods, startScript, stopMethod, waitUntilUp, writeStartScript } from '../src/launch.js';
import { findPin, unitFile, unitName } from '../src/service.js';
import { firewallCommands, GAME_PORTS } from '../src/firewall.js';
import { checkTarget } from '../src/install.js';
import { buildFiles, server, tempDir, write } from './helpers.js';

const here = process.platform === 'win32' ? 'windows' : 'linux';

test('finds the artifacts folder under any name, but not backups', (t) => {
  const root = tempDir(t);
  write(path.join(root, 'arts'), buildFiles(here, 28009));
  write(path.join(root, 'arts.backup-27000'), buildFiles(here, 27000));
  const expected = server(root, here, 'arts');
  assert.deepEqual(findServer(root, here), expected);
  assert.deepEqual(findServer(path.join(root, 'arts'), here), expected);
  assert.deepEqual(findServer(`"${root}"`, here), expected);
  assert.equal(readBuild(expected.artifacts, here), 28009);
  write(path.join(root, 'other'), buildFiles(here, 1));
  assert.throws(() => findServer(root, here), /several servers/);
  assert.equal(findServer(path.join(root, 'nope'), here), null);
});

test('reads UTF-16 build numbers', (t) => {
  const root = tempDir(t);
  write(root, { 'FXServer.exe': [...'v1.0.0.38435x'].join('\0') });
  assert.equal(readBuild(root, 'windows'), 38435);
});

test('tells FiveM and RedM apart', (t) => {
  const cases: [Record<string, string>, string | null][] = [
    [{}, null],
    [{ 'start.bat': 'set TXHOST_GAME_NAME=redm' }, 'redm'],
    [{ 'run.cmd': 'artifacts\\FXServer.exe +set gamename rdr3' }, 'redm'],
    [{ 'start.bat': 'rem set TXHOST_GAME_NAME=redm' }, null],
    [{ 'a.bat': 'set TXHOST_GAME_NAME=redm', 'b.bat': 'set TXHOST_GAME_NAME=fivem' }, null],
    [{ 'server-data/server.cfg': 'set gamename rdr3' }, 'redm'],
    [{ 'server-data/server.cfg': 'sv_hostname x' }, 'fivem'],
    [{ 'server-data/server.cfg': 'exec other.cfg' }, null],
  ];
  for (const [files, game] of cases) {
    const root = tempDir(t);
    write(root, files);
    assert.equal(detectGame(server(root, 'windows')), game, JSON.stringify(files));
  }
  const root = tempDir(t);
  write(root, {
    'data here/my.cfg': 'set gamename "rdr3"',
    'txData/default/config.json': JSON.stringify({ version: 2, server: { dataPath: path.join(root, 'data here'), cfgPath: 'my.cfg' } }),
  });
  assert.equal(detectGame(server(root, 'windows')), 'redm');
});

test('knows where txAdmin keeps its data', (t) => {
  const root = tempDir(t);
  assert.equal(txDataPath(server(root, 'windows')), path.join(root, 'txData'));
  assert.equal(txDataPath(server(root, 'linux')), path.join(root, 'artifacts', 'txData'));
  for (const os of ['windows', 'linux'] as const) {
    writeStartScript(server(root, os), 'redm');
    assert.equal(txDataPath(server(root, os)), path.join(root, 'txData'));
    assert.equal(detectGame(server(root, os)), 'redm');
  }
});

const proc = (x: Partial<Proc>): Proc => ({ pid: 1, ppid: 0, exe: 'C:\\s\\artifacts\\FXServer.exe', args: '', ports: [], ...x });

test('matches processes to the right folder', () => {
  const list = [proc({ pid: 5 }), proc({ pid: 6, ppid: 5, exe: 'c:\\S\\Artifacts\\FXServer.exe' }), proc({ pid: 7, exe: 'C:\\s\\artifacts2\\FXServer.exe' })];
  const mine = belongingTo('C:\\s\\artifacts', list, 'windows');
  assert.deepEqual(mine.map((x) => x.pid), [5, 6]);
  assert.deepEqual(outermost(mine).map((x) => x.pid), [5]);
});

test('only stops servers on its own when that is safe', () => {
  const kind = (list: Proc[], os: 'windows' | 'linux', pid?: number) => stopMethod(list, os, pid).kind;
  assert.equal(kind([], 'windows'), 'none');
  assert.equal(kind([proc({ session: 1, parentName: 'cmd.exe' })], 'windows'), 'console');
  assert.equal(kind([proc({ session: 0 })], 'windows'), 'manual');
  assert.equal(kind([proc({ session: 1, parentName: 'node.exe' })], 'windows'), 'manual');
  assert.equal(kind([proc({ pid: 1 }), proc({ pid: 2 })], 'windows'), 'manual');
  assert.equal(kind([proc({ unit: 'fx.service' }), proc({ pid: 2, ppid: 1, unit: 'fx.service' })], 'linux'), 'service');
  assert.equal(kind([proc({ pid: 9 })], 'linux', 9), 'background');
  assert.equal(kind([proc({ pid: 9, parentName: 'screen' })], 'linux'), 'manual');
});

test('starts a server the way it ran before', (t) => {
  const root = tempDir(t);
  const s = server(root, 'windows');
  const running = { kind: 'console', proc: proc({ args: '"C:\\s\\artifacts\\FXServer.exe" +set txAdminPort 40121' }) } as const;
  assert.deepEqual(startMethods(s, running, null), [{ kind: 'command', exe: path.join(s.artifacts, 'FXServer.exe'), args: '+set txAdminPort 40121' }]);
  write(root, { 'a.bat': 'artifacts\\FXServer.exe', 'backup.bat': 'copy a b' });
  assert.deepEqual(startMethods(s, running, null), [{ kind: 'script', file: path.join(root, 'a.bat') }]);
  write(root, { 'b.bat': 'artifacts\\FXServer.exe +set x 1' });
  assert.equal(startMethods(s, running, null).length, 2);
  assert.deepEqual(startMethods(s, { kind: 'manual', reason: '' }, null), [{ kind: 'manual' }]);
});

test('health check: up, died, silent', async () => {
  const s = { root: 'C:\\s', artifacts: 'C:\\s\\artifacts', os: 'windows' as const };
  const run = (states: Proc[][], ports?: number[]) => {
    let i = 0;
    const list = async (): Promise<Found> => ({ procs: states[Math.min(i++, states.length - 1)]!, hidden: 0 });
    return waitUntilUp(s, { list, ports, pause: 1, seconds: 0.3 });
  };
  const up = proc({ ports: [40120] });
  assert.equal((await run([[], [up]])).result, 'up');
  assert.equal((await run([[up], [up], []])).result, 'died'); // crashes right after opening the port
  assert.equal((await run([[]])).result, 'died');
  assert.equal((await run([[proc({})]])).result, 'silent');
  assert.equal((await run([[proc({ crashed: true, ports: [40120] })]])).result, 'died');
  assert.deepEqual((await run([[up]], [30120, 40120])).missing, [30120]);
  assert.equal((await run([[up, proc({ pid: 2, ppid: 1, ports: [30120] })]], [30120, 40120])).result, 'up');
  // someone else's server on the same port does not count
  assert.equal((await run([[proc({}), proc({ exe: 'C:\\other\\FXServer.exe', ports: [40120] })]])).result, 'silent');
});

test('writes start script, service and firewall rules', () => {
  assert.match(startScript('windows', 'redm'), /set "TXHOST_GAME_NAME=redm"\r\n/);
  assert.match(startScript('linux', 'fivem'), /export TXHOST_GAME_NAME=fivem\n/);
  assert.match(unitFile('/opt/fx/my-server', 'me'), /User=me\nWorkingDirectory=\/opt\/fx\/my-server\nExecStart="\/opt\/fx\/my-server\/start\.sh"/);
  assert.equal(unitName('/opt/my server', () => false), 'fx-pkg-my-server.service');
  assert.equal(unitName('/opt/a', (u) => u === 'fx-pkg-a.service'), 'fx-pkg-a-2.service');
  const [tcp, udp] = firewallCommands('my"&server', GAME_PORTS);
  assert.match(tcp!, /name="fx-pkg my-server 30120 TCP" .*protocol=TCP localport=30120/);
  assert.match(udp!, /protocol=UDP/);
});

test('finds the PIN in the txAdmin box', () => {
  assert.equal(findPin('┃ http://1.2.3.4:40120/ ┃\n┃ Use the PIN below to register: ┃\n┃ \x1b[7m 4821 \x1b[27m ┃'), '4821');
  assert.equal(findPin('All ready!'), undefined);
});

test('checks the install folder before anything happens', (t) => {
  const root = tempDir(t);
  write(root, { 'full/file.txt': 'x', 'srv/artifacts/FXServer.exe': 'v1.0.0.1', 'srv/artifacts/alpine/opt/cfx-server/FXServer': 'x' });
  assert.match(checkTarget(path.join(root, 'full'), 'windows')!, /not empty/);
  assert.match(checkTarget(path.join(root, 'srv'), here)!, here === 'windows' ? /already a server/ : /spaces/);
  assert.match(checkTarget(path.join(root, 'full/file.txt/x'), 'windows')!, /file, not a folder/);
  assert.match(checkTarget(path.join(root, 'sérver'), 'windows')!, /special characters/);
  assert.match(checkTarget(path.join(root, 'new'), 'linux')!, /spaces/);
  assert.equal(checkTarget(path.join(root, 'new', 'deep'), 'windows'), undefined);
});
