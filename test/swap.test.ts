import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Os } from '../src/cfx.js';
import { changedFiles, commit, InUse, lock, manifestOf, pendingJournal, rollback, setMoveRetries, sortFiles, stagingDir, swap } from '../src/swap.js';
import { readState, toolPath, writeState, type Manifest, type Server } from '../src/server.js';
import { buildFiles, server, tempDir, tree, write } from './helpers.js';

setMoveRetries(2);
class Crash extends Error {}

const userData = {
  'txData/admins.json': '["me"]',
  'txData/default/config.json': '{"version":2,"name":"mine"}',
  'txData/default/data/playersDB.json': '{"version":5,"players":["a"]}',
  'myserver-data/server.cfg': 'sv_hostname mine',
  'server.cfg': 'cfg',
};

/** txData sits inside the artifacts folder, which is what txAdmin does on Linux. */
function setup(root: string, os: Os) {
  write(path.join(root, 'artifacts'), { ...buildFiles(os, 100), ...userData });
  if (os === 'windows') {
    fs.renameSync(path.join(root, 'artifacts/txData'), path.join(root, 'txData'));
  }
  const s = server(root, os);
  write(stagingDir(s), buildFiles(os, 200, { 'new.json': 'new' }));
  return s;
}
/** The file list fx-pkg would have saved when it installed the old build. */
const shippedBy = (os: Os, s: Server): Manifest =>
  Object.fromEntries(Object.entries(manifestOf(s.artifacts)).filter(([name]) => name in buildFiles(os, 1)));
const options = { game: 'redm', from: 100, to: 200, before: null } as const;

for (const os of ['windows', 'linux'] as const) {
  test(`${os}: swap moves user files and keeps the old build`, async (t) => {
    const root = tempDir(t);
    const s = setup(root, os);
    await swap(s, { ...options, before: shippedBy(os, s) });
    commit(s);
    const now = tree(root);
    assert.equal(now['artifacts/myserver-data/server.cfg'], 'sv_hostname mine');
    assert.equal(now['artifacts/new.json'], 'new');
    assert.equal(now[os === 'windows' ? 'txData/admins.json' : 'artifacts/txData/admins.json'], '["me"]');
    const backup = Object.keys(now).filter((f) => f.startsWith('artifacts.backup-100/'));
    assert.equal(backup.length, Object.keys(buildFiles(os, 1)).length);
    assert.equal(pendingJournal(s), null);
  });

  test(`${os}: a crash after any step can be undone completely`, async (t) => {
    const names: string[] = [];
    const probe = tempDir(t);
    await swap(setup(probe, os), { ...options, onStep: (n) => names.push(n) });
    assert.ok(names.length >= 6);
    for (const crashAt of names) {
      const root = tempDir(t);
      const s = setup(root, os);
      const before = tree(root);
      await assert.rejects(
        swap(s, { ...options, onStep: (n) => { if (n === crashAt) throw new Crash(); } }), Crash);
      const result = await rollback(s);
      assert.deepEqual(tree(root), before, `crashed after "${crashAt}"`);
      assert.equal(result.kept, undefined);
      assert.equal(pendingJournal(s), null);
    }
  });

  test(`${os}: a crash during the rollback can be undone too`, async (t) => {
    const names: string[] = [];
    const probe = setup(tempDir(t), os);
    await swap(probe, options);
    await rollback(probe, { onStep: (n) => names.push(n) });
    for (const crashAt of names) {
      const root = tempDir(t);
      const s = setup(root, os);
      const before = tree(root);
      await swap(s, options);
      await assert.rejects(rollback(s, { onStep: (n) => { if (n === crashAt) throw new Crash(); } }), Crash);
      await rollback(s);
      assert.deepEqual(tree(root), before, `crashed after "${crashAt}"`);
    }
  });
}

test('files the new server created survive the rollback', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  await swap(s, options);
  write(s.artifacts, { 'crash.log': 'boom', 'txData/default/new.txt': 'n' });
  await rollback(s);
  assert.equal(tree(root)['artifacts/crash.log'], 'boom');
  assert.equal(tree(root)['artifacts/txData/default/new.txt'], 'n');
});

test('txAdmin files come back only when the new txAdmin converted them', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  await swap(s, options);
  const profile = path.join(s.artifacts, 'txData/default');
  write(profile, { 'config.json': '{"version":3}', 'data/playersDB.json': '{"version":5,"players":["a","b"]}' });
  const { restoredTxFiles } = await rollback(s);
  assert.deepEqual(restoredTxFiles.map((f) => path.basename(f)), ['config.json']);
  assert.equal(fs.readFileSync(path.join(profile, 'config.json'), 'utf8'), userData['txData/default/config.json']);
  assert.match(fs.readFileSync(path.join(profile, 'data/playersDB.json'), 'utf8'), /"b"/); // the newer player stays
});

/** Runs a complete update and returns what commit() kept for the user. */
async function updateTo(s: Server, from: number, to: number) {
  if (!fs.existsSync(stagingDir(s))) write(stagingDir(s), buildFiles(s.os, to));
  const state = readState(s);
  await swap(s, { game: 'redm', from, to, before: state?.build === from ? state.files : null });
  return commit(s);
}

test('two updates in a row keep user files and only the newest backup', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  writeState(s, { version: 1, game: 'redm', build: 100, files: shippedBy('linux', s), service: 'x.service' });
  write(s.artifacts, { 'alpine/opt/cfx-server/server-monitor-token.key': 'written by the server' });
  await updateTo(s, 100, 200);
  assert.deepEqual(await updateTo(s, 200, 300), []);
  const names = fs.readdirSync(root);
  assert.ok(!names.includes('artifacts.backup-100') && names.includes('artifacts.backup-200'));
  assert.equal(tree(root)['artifacts/myserver-data/server.cfg'], 'sv_hostname mine');
  assert.equal(tree(root)['artifacts/new.json'], undefined); // shipped by 200, dropped by 300
  assert.equal(readState(s)!.build, 300);
  assert.equal(readState(s)!.service, 'x.service');
});

test('a backup with a changed or added file inside the build is never deleted', async (t) => {
  for (const name of ['run.sh', 'alpine/opt/cfx-server/citizen/mine.lua', 'notes.txt']) {
    const root = tempDir(t);
    const s = setup(root, 'linux');
    writeState(s, { version: 1, game: 'redm', build: 100, files: shippedBy('linux', s) });
    if (name !== 'notes.txt') write(s.artifacts, { [name]: 'my own version' });
    await updateTo(s, 100, 200);
    if (name === 'notes.txt') write(path.join(root, 'artifacts.backup-100'), { [name]: 'my own version' });
    assert.deepEqual(await updateTo(s, 200, 300), ['artifacts.backup-100']);
    await updateTo(s, 300, 400);
    assert.equal(tree(root)[`artifacts.backup-100/${name}`], 'my own version');
  }
});

test('the first backup of a server set up by hand is never deleted', async (t) => {
  const s = setup(tempDir(t), 'windows');
  await updateTo(s, 100, 200);
  assert.deepEqual(await updateTo(s, 200, 300), ['artifacts.backup-100']);
});

test('servers side by side do not touch each other', async (t) => {
  const root = tempDir(t);
  const make = (name: string) => {
    const s = server(root, 'linux', name);
    write(s.artifacts, { ...buildFiles('linux', 100), 'mine.txt': name });
    write(stagingDir(s), buildFiles('linux', 200));
    return s;
  };
  const [s1, s2] = [make('s1'), make('s2')];
  await swap(s1, options);
  assert.equal(pendingJournal(s2), null);
  await updateTo(s2, 100, 200);
  await updateTo(s2, 200, 300);
  await rollback(s1);
  assert.equal(tree(root)['s1/mine.txt'], 's1');
  assert.match(tree(root)['s1/run.sh']!, /100/);
  assert.equal(tree(root)['s2/mine.txt'], 's2');
  assert.match(tree(root)['s2/run.sh']!, /300/);
});

test('txAdmin data outside of the server folder is restored too', async (t) => {
  const root = tempDir(t);
  const elsewhere = tempDir(t);
  const s = { ...setup(root, 'windows'), txData: elsewhere };
  write(elsewhere, { 'default/config.json': '{"version":2}' });
  await swap(s, options);
  // Another drive has no relative path, and is stored as it is.
  const journal = pendingJournal(s)!;
  assert.equal(path.resolve(root, journal.txData), elsewhere);
  write(elsewhere, { 'default/config.json': '{"version":3}' });
  assert.equal((await rollback(s)).restoredTxFiles.length, 1);
  assert.equal(tree(elsewhere)['default/config.json'], '{"version":2}');
});

test('libraries nobody knows stay in the backup, known user libraries move', () => {
  assert.deepEqual(sortFiles(['a.dll', 'x', 'Citizen'], [], ['citizen']), { own: ['x'], left: ['a.dll'] });
  assert.deepEqual(sortFiles(['a.dll', 'old.dll'], ['old.dll'], ['b']), { own: ['a.dll'], left: [] });
});

test('an existing backup folder is not overwritten', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  write(root, { 'artifacts.backup-100/mine': 'x' });
  const journal = await swap(s, options);
  assert.equal(journal.backup, 'artifacts.backup-100-2');
  assert.equal(tree(root)['artifacts.backup-100/mine'], 'x');
});

test('a file that is in use stops the swap and nothing is lost', { skip: process.platform !== 'win32' }, async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'windows');
  const before = tree(root);
  const { spawn } = await import('node:child_process');
  // A program whose working directory is inside the folder blocks the rename on Windows.
  const child = spawn(process.execPath, ['-e', 'console.log(1);setTimeout(()=>{},20000)'], { cwd: s.artifacts });
  await new Promise((r) => child.stdout.once('data', r));
  await assert.rejects(swap(s, options), (error) => error instanceof InUse && /open in another program/.test(error.message));
  assert.ok(fs.existsSync(stagingDir(s))); // so it can simply be tried again
  child.kill();
  await new Promise((r) => child.once('close', r));
  await swap(s, options);
  await rollback(s);
  assert.deepEqual(tree(root), before);
});

test('notices changed files, but not the ones a server writes itself', (t) => {
  const root = tempDir(t);
  write(root, { 'run.sh': 'a', 'citizen/a.lua': 'b' });
  const files = manifestOf(root);
  write(root, { 'server-tls.key': 'x', 'cache/files/x': 'x' });
  assert.deepEqual(changedFiles(root, files), []);
  write(root, { 'run.sh': 'longer' });
  assert.deepEqual(changedFiles(root, files), ['run.sh']);
});

test('only one run works on a server, and an old lock does not block it', (t) => {
  const s = server(tempDir(t), 'linux');
  const unlock = lock(s);
  assert.throws(() => lock(s), /already working/);
  unlock();
  // After a power cut, the old number can belong to any other program. This one certainly runs.
  write(toolPath(s), { lock: JSON.stringify({ pid: process.pid, boot: 1000 }) });
  lock(s)();
  write(toolPath(s), { lock: '' });
  lock(s)();
});
