import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Os } from '../src/cfx.js';
import { commit, hashTopLevel, lock, pendingJournal, rollback, setMoveRetries, sortFiles, stagingDir, swap } from '../src/swap.js';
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
  write(stagingDir(root), buildFiles(os, 200, { 'new.json': 'new' }));
  return server(root, os);
}
const shipped = (os: Os) => [...new Set(Object.keys(buildFiles(os, 1)).map((f) => f.split('/')[0]!))];

for (const os of ['windows', 'linux'] as const) {
  test(`${os}: swap moves user files and keeps the old build`, async (t) => {
    const root = tempDir(t);
    const s = setup(root, os);
    await swap(s, { from: 100, to: 200, shippedBefore: shipped(os) });
    commit(s);
    const now = tree(root);
    assert.equal(now['artifacts/myserver-data/server.cfg'], 'sv_hostname mine');
    assert.equal(now['artifacts/new.json'], 'new');
    assert.equal(now[os === 'windows' ? 'txData/admins.json' : 'artifacts/txData/admins.json'], '["me"]');
    const backup = Object.keys(now).filter((f) => f.startsWith('artifacts.backup-100/'));
    assert.equal(backup.length, Object.keys(buildFiles(os, 1)).length);
    assert.equal(pendingJournal(root), null);
  });

  test(`${os}: a crash after any step can be undone completely`, async (t) => {
    const names: string[] = [];
    const probe = tempDir(t);
    await swap(setup(probe, os), { from: 100, to: 200, shippedBefore: [], onStep: (n) => names.push(n) });
    assert.ok(names.length >= 6);
    for (const crashAt of names) {
      const root = tempDir(t);
      const s = setup(root, os);
      const before = tree(root);
      await assert.rejects(
        swap(s, { from: 100, to: 200, shippedBefore: [], onStep: (n) => { if (n === crashAt) throw new Crash(); } }), Crash);
      const result = await rollback(s);
      assert.deepEqual(tree(root), before, `crashed after "${crashAt}"`);
      assert.equal(result.kept, undefined);
      assert.equal(pendingJournal(root), null);
    }
  });

  test(`${os}: a crash during the rollback can be undone too`, async (t) => {
    const names: string[] = [];
    const probe = setup(tempDir(t), os);
    await swap(probe, { from: 100, to: 200, shippedBefore: [] });
    await rollback(probe, { onStep: (n) => names.push(n) });
    for (const crashAt of names) {
      const root = tempDir(t);
      const s = setup(root, os);
      const before = tree(root);
      await swap(s, { from: 100, to: 200, shippedBefore: [] });
      await assert.rejects(rollback(s, { onStep: (n) => { if (n === crashAt) throw new Crash(); } }), Crash);
      await rollback(s);
      assert.deepEqual(tree(root), before, `crashed after "${crashAt}"`);
    }
  });
}

test('files the new server created survive the rollback', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  await swap(s, { from: 100, to: 200, shippedBefore: [] });
  write(s.artifacts, { 'crash.log': 'boom', 'txData/default/new.txt': 'n' });
  await rollback(s);
  assert.equal(tree(root)['artifacts/crash.log'], 'boom');
  assert.equal(tree(root)['artifacts/txData/default/new.txt'], 'n');
});

test('txAdmin files come back only when the new txAdmin converted them', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  await swap(s, { from: 100, to: 200, shippedBefore: [] });
  const profile = path.join(s.artifacts, 'txData/default');
  write(profile, { 'config.json': '{"version":3}', 'data/playersDB.json': '{"version":5,"players":["a","b"]}' });
  const { restoredTxFiles } = await rollback(s);
  assert.deepEqual(restoredTxFiles.map((f) => path.basename(f)), ['config.json']);
  assert.equal(fs.readFileSync(path.join(profile, 'config.json'), 'utf8'), userData['txData/default/config.json']);
  assert.match(fs.readFileSync(path.join(profile, 'data/playersDB.json'), 'utf8'), /"b"/); // the newer player stays
});

test('two updates in a row keep user files and only the newest backup', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  await swap(s, { from: 100, to: 200, shippedBefore: [] });
  commit(s);
  write(stagingDir(root), buildFiles('linux', 300));
  await swap(s, { from: 200, to: 300, shippedBefore: ['run.sh', 'alpine', 'new.json'] });
  commit(s);
  const names = fs.readdirSync(root);
  assert.ok(!names.includes('artifacts.backup-100'));
  assert.ok(names.includes('artifacts.backup-200'));
  assert.equal(tree(root)['artifacts/myserver-data/server.cfg'], 'sv_hostname mine');
  assert.equal(tree(root)['artifacts/new.json'], undefined); // shipped by 200, dropped by 300
});

test('a backup with something the user put there is never deleted', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'windows');
  await swap(s, { from: 100, to: 200, shippedBefore: [] });
  commit(s);
  write(path.join(root, 'artifacts.backup-100'), { 'notes.txt': 'keep me' });
  write(stagingDir(root), buildFiles('windows', 300));
  await swap(s, { from: 200, to: 300, shippedBefore: shipped('windows') });
  commit(s);
  assert.equal(tree(root)['artifacts.backup-100/notes.txt'], 'keep me');
});

test('libraries nobody knows stay in the backup, known user libraries move', () => {
  assert.deepEqual(sortFiles(['a.dll', 'x', 'Citizen'], [], ['citizen']), { own: ['x'], unknown: ['a.dll'] });
  assert.deepEqual(sortFiles(['a.dll', 'old.dll'], ['old.dll'], ['b']), { own: ['a.dll'], unknown: [] });
});

test('an existing backup folder is not overwritten', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  write(root, { 'artifacts.backup-100/mine': 'x' });
  const journal = await swap(s, { from: 100, to: 200, shippedBefore: [] });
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
  await assert.rejects(swap(s, { from: 100, to: 200, shippedBefore: [] }), /still open in another program/);
  await rollback(s);
  child.kill();
  await new Promise((r) => child.once('close', r));
  assert.deepEqual(tree(root), before);
});

test('changed shipped files are noticed, and only one run works on a server', (t) => {
  const root = tempDir(t);
  write(root, { 'run.sh': 'a', 'big.dll': 'b' });
  assert.deepEqual(Object.keys(hashTopLevel(root)), ['run.sh']);
  const unlock = lock(root);
  assert.throws(() => lock(root), /already working/);
  unlock();
  write(root, { '.fx-pkg/lock': '99999999' }); // left behind by a crash
  lock(root)();
});
