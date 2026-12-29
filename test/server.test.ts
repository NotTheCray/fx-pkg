import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Found, Proc } from '../src/processes.js';
import { belongingTo, outermost } from '../src/processes.js';
import { detectGame, findServer, readBuild, serversIn, txDataPath, writeState } from '../src/server.js';
import { startMethods, startScript, startServer, stopMethod, waitUntilUp, writeStartScript } from '../src/launch.js';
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
  assert.equal(serversIn(root, here).length, 2);
  assert.equal(findServer(path.join(root, 'nope'), here), null);
});

test('a link to the active build is one server, however you get there', (t) => {
  const root = tempDir(t);
  const builds = path.join(root, 'artifacts');
  for (const n of ['30000', '38435']) write(path.join(builds, n), buildFiles(here, Number(n)));
  fs.symlinkSync(path.join(builds, '38435'), path.join(builds, 'current'), 'junction');
  const expected = server(builds, here, 'current');
  for (const input of [root, builds, path.join(builds, 'current'), path.join(builds, '38435')]) {
    assert.deepEqual(findServer(input, here), expected, input);
  }
  assert.equal(readBuild(expected.artifacts, here), 38435);
  assert.deepEqual(findServer(path.join(builds, '30000'), here), server(builds, here, '30000'));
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

test('a start script next to several servers only counts for the one it names', (t) => {
  const root = tempDir(t);
  for (const name of ['s1', 's2']) write(path.join(root, name), buildFiles('windows', 1));
  write(root, { 's1.bat': 'set TXHOST_GAME_NAME=redm\r\ns1\\FXServer.exe' });
  assert.equal(detectGame(server(root, 'windows', 's1')), 'redm');
  assert.equal(detectGame(server(root, 'windows', 's2')), null);
});

test('knows where txAdmin keeps its data', (t) => {
  const root = tempDir(t);
  assert.equal(txDataPath(server(root, 'windows')), path.join(root, 'txData'));
  assert.equal(txDataPath(server(root, 'linux')), path.join(root, 'artifacts', 'txData'));
  write(root, { 'old.bat': 'artifacts\\FXServer.exe +set txDataPath "D:\\my data"' });
  assert.equal(txDataPath(server(root, 'windows')), path.resolve(root, 'D:\\my data'));
  fs.rmSync(path.join(root, 'old.bat'));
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
  assert.equal(kind([proc({ unit: 'fx.service', unitMain: true }), proc({ pid: 2, ppid: 1, unit: 'fx.service' })], 'linux'), 'service');
  // Stopping pm2-root.service would take down everything else that pm2 runs.
  assert.equal(kind([proc({ unit: 'pm2-root.service', unitMain: false })], 'linux'), 'manual');
  assert.equal(kind([proc({ container: true, unitMain: true, unit: 'docker.service' })], 'linux', 1), 'manual');
  assert.equal(kind([proc({ pid: 9 })], 'linux', 9), 'background');
  assert.equal(kind([proc({ pid: 9, parentName: 'screen' })], 'linux'), 'manual');
});

test('only starts its own script without asking', (t) => {
  const root = tempDir(t);
  const s = server(root, 'windows');
  const running = (args = '') => ({ kind: 'console', proc: proc({ args: `"C:\\s\\artifacts\\FXServer.exe" ${args}` }) }) as const;
  const direct = (args: string) => ({ kind: 'command', exe: path.join(s.artifacts, 'FXServer.exe'), args });
  const manual = { kind: 'manual' };
  assert.deepEqual(startMethods(s, running('+set txAdminPort 40121'), null), [direct('+set txAdminPort 40121'), manual]);
  // The config is relative to a folder nobody knows.
  assert.deepEqual(startMethods(s, running('+exec server.cfg'), null), [manual]);
  write(root, { 'a.bat': 'artifacts\\FXServer.exe', 'copy.bat': 'copy a b', 'kill.bat': 'taskkill /F /IM FXServer.exe' });
  assert.deepEqual(startMethods(s, running(), null), [{ kind: 'script', file: path.join(root, 'a.bat') }, direct(''), manual]);
  assert.deepEqual(startMethods(s, { kind: 'manual', reason: '' }, null), [manual]);

  const state = { version: 1, game: 'redm', build: 1, files: {} } as const;
  write(root, { 'start.cmd': 'artifacts\\FXServer.exe' }); // same name, but not from fx-pkg
  assert.ok(startMethods(s, running(), state).length > 1);
  const own = writeStartScript(s, 'redm');
  assert.deepEqual(startMethods(s, running(), state), [{ kind: 'script', file: own }]);
  writeState(s, state);
});

test('starts scripts in folders with special characters', { skip: process.platform !== 'win32' }, async (t) => {
  for (const name of ['R&D (x) ^ ok', 'plain', "it's 100% [ok]"]) {
    const root = path.join(tempDir(t), name);
    const s = server(root, 'windows');
    write(root, { 'my start.cmd': '@echo off\r\necho started> "%~dp0done.txt"\r\nexit\r\n' });
    await startServer(s, { kind: 'script', file: path.join(root, 'my start.cmd') });
    for (let i = 0; i < 50 && !fs.existsSync(path.join(root, 'done.txt')); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.existsSync(path.join(root, 'done.txt')), name);
    await new Promise((r) => setTimeout(r, 300));
  }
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
