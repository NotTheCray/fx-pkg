import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { prepare, previousBuild } from '../src/previous.js';
import { readBuild, readJson, readState, toolPath, writeJson, writeState, type Server } from '../src/server.js';
import { changedFiles, commit, manifestOf, stagingDir, swap } from '../src/swap.js';
import { buildFiles, linked, setup, tempDir, tree, updateTo, write } from './helpers.js';

const { signal } = new AbortController();

/** What the command does, without the questions and without a server that runs. */
async function goBack(s: Server) {
  const previous = previousBuild(s)!;
  const from = readBuild(s.artifacts, s.os);
  const state = readState(s);
  const ready = await prepare(s, previous, signal);
  await swap(s, {
    game: 'redm', from, to: previous.build, before: state?.build === from ? state!.files : null, kind: 'rollback',
    restore: previous.tx, ...ready,
  });
  return { kept: commit(s), ready };
}

for (const os of ['windows', 'linux'] as const) {
  test(`${os}: there and back again`, async (t) => {
    const root = tempDir(t);
    const s = setup(root, os);
    await updateTo(s, 100, 200);
    write(s.artifacts, { 'server.cfg': 'changed on 200' });
    await goBack(s);
    assert.equal(readBuild(s.artifacts, os), 100);
    assert.equal(readState(s)!.build, 100);
    assert.equal(tree(root)['artifacts/server.cfg'], 'changed on 200');
    assert.equal(tree(root)['artifacts/new.json'], undefined);
    write(s.artifacts, { 'server.cfg': 'changed on 100' });
    await goBack(s);
    assert.equal(readBuild(s.artifacts, os), 200);
    assert.equal(tree(root)['artifacts/server.cfg'], 'changed on 100');
    assert.equal(tree(root)['artifacts/new.json'], 'new');
    assert.equal(previousBuild(s)!.build, 100);
  });
}

test('finds the backup of a server updated with 1.0.1', async (t) => {
  const s = setup(tempDir(t), 'linux');
  const start = Date.now();
  await updateTo(s, 100, 200);
  const file = toolPath(s, 'backups.json');
  const [{ tx, ...entry }] = readJson<[{ tx: string }]>(file)!;
  fs.renameSync(toolPath(s, tx), toolPath(s, 'txdata'));
  writeJson(file, [entry]);
  assert.deepEqual(previousBuild(s)!.tx.names, []);
  write(s.artifacts, { 'txData/default/config.json': '{"version":3}' });
  const previous = previousBuild(s)!;
  assert.equal(previous.build, 100);
  assert.equal(previous.files, null);
  assert.equal(previous.hasTxCopy, true);
  assert.deepEqual(previous.tx.names, [path.join('default', 'config.json')]);
  assert.ok(Math.abs(previous.savedAt!.getTime() - start) < 60_000);
});

test('the copy is as old as the update, not as the files in it', async (t) => {
  const s = setup(tempDir(t), 'linux');
  fs.utimesSync(path.join(s.artifacts, 'txData/default/config.json'), 1e9, 1e9);
  const start = Date.now();
  await updateTo(s, 100, 200);
  assert.ok(Math.abs(previousBuild(s)!.savedAt!.getTime() - start) < 60_000);
});

test('a numbered copy still knows its time', async (t) => {
  t.mock.method(Date, 'now', () => 1.7e12);
  const s = setup(tempDir(t), 'linux');
  fs.mkdirSync(toolPath(s, 'txdata-1700000000000'));
  await updateTo(s, 100, 200);
  assert.equal(previousBuild(s)!.savedAt!.getTime(), 1.7e12);
});

test('without a copy of the txAdmin files, that is known', async (t) => {
  const s = setup(tempDir(t), 'linux');
  fs.rmSync(path.join(s.artifacts, 'txData'), { recursive: true });
  await updateTo(s, 100, 200);
  assert.equal(previousBuild(s)!.hasTxCopy, false);
  assert.equal(previousBuild(s)!.savedAt, undefined);
});

test('only the newest backup counts', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  assert.equal(previousBuild(s), null);
  await updateTo(s, 100, 200);
  await updateTo(s, 200, 300);
  assert.equal(previousBuild(s)!.build, 200);
  assert.ok(fs.existsSync(path.join(root, 'artifacts.backup-100')));
  fs.rmSync(path.join(root, 'artifacts.backup-200'), { recursive: true });
  assert.equal(previousBuild(s), null);
});

test('a damaged backup is no previous build', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  await updateTo(s, 100, 200);
  fs.rmSync(path.join(root, 'artifacts.backup-100/alpine'), { recursive: true });
  assert.equal(previousBuild(s), null);
});

test('a backup with missing files is no previous build', async (t) => {
  for (const [os, name] of [['windows', 'citizen'], ['linux', 'run.sh']] as const) {
    for (const known of [true, false]) {
      const root = tempDir(t);
      const s = setup(root, os);
      const files = Object.fromEntries(Object.entries(manifestOf(s.artifacts)).filter(([n]) => n in buildFiles(os, 1)));
      if (known) writeState(s, { version: 1, game: 'redm', build: 100, files });
      await updateTo(s, 100, 200);
      assert.equal(previousBuild(s)!.build, 100);
      fs.rmSync(path.join(root, 'artifacts.backup-100', name), { recursive: true });
      assert.equal(previousBuild(s), null, `${os}, known: ${known}`);
    }
  }
});

test('txData in the backup does not replace the current one', async (t) => {
  for (const known of [true, false]) {
    const root = tempDir(t);
    const s = setup(root, 'linux');
    await updateTo(s, 100, 200);
    // Somebody replaced the build by hand, so fx-pkg knows the files of neither.
    if (!known) writeState(s, { ...readState(s)!, build: 150 });
    write(path.join(root, 'artifacts.backup-100'), { 'txData/default/config.json': '{"version":1}' });
    const { kept } = await goBack(s);
    assert.equal(tree(root)['artifacts/txData/admins.json'], '["me"]', `known: ${known}`);
    assert.match(tree(root)['artifacts/txData/default/config.json']!, /mine/);
    assert.equal(tree(root)['artifacts.backup-100/txData/default/config.json'], '{"version":1}');
    assert.equal(readBuild(s.artifacts, 'linux'), 100);
    assert.deepEqual(kept, ['artifacts.backup-100']);
  }
});

test('with a link, the old folder is used again', async (t) => {
  const root = tempDir(t);
  const s = linked(root, 'linux');
  await updateTo(s, 100, 200);
  const { ready } = await goBack(s);
  assert.equal(ready.reuse, path.join(root, '38435'));
  assert.deepEqual(fs.readdirSync(root).sort(), ['.fx-pkg', '200', '38435', 'current']);
  await goBack(s);
  assert.equal(fs.realpathSync(s.artifacts), fs.realpathSync(path.join(root, '200')));
  assert.equal(tree(root)['200/txData/admins.json'], '["me"]');
  assert.deepEqual(fs.readdirSync(root).sort(), ['.fx-pkg', '200', '38435', 'current']);
});

test('with a link, txData in the old folder does not replace the current one', async (t) => {
  const root = tempDir(t);
  const s = linked(root, 'linux');
  await updateTo(s, 100, 200);
  write(path.join(root, '38435'), { 'txData/default/config.json': '{"version":1}' });
  const { ready } = await goBack(s);
  assert.equal(ready.reuse, undefined);
  assert.equal(fs.realpathSync(s.artifacts), fs.realpathSync(path.join(root, '100')));
  assert.equal(tree(root)['100/txData/admins.json'], '["me"]');
  assert.equal(tree(root)['38435/txData/default/config.json'], '{"version":1}');
});

test('the copy looks unchanged', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  await updateTo(s, 100, 200);
  const backup = path.join(root, 'artifacts.backup-100');
  fs.utimesSync(path.join(backup, 'run.sh'), 1.7e9, 1.7e9 + 0.9999);
  const links = process.platform !== 'win32';
  if (links) {
    fs.symlinkSync('/bin/busybox', path.join(backup, 'alpine/sh'));
    fs.symlinkSync('../run.sh', path.join(backup, 'alpine/run'));
    fs.lutimesSync(path.join(backup, 'alpine/sh'), 1.6e9, 1.6e9);
    fs.chmodSync(path.join(backup, 'run.sh'), 0o755);
  }
  const files = manifestOf(backup);
  await prepare(s, previousBuild(s)!, signal);
  assert.deepEqual(changedFiles(stagingDir(s), files), []);
  assert.deepEqual(Object.keys(manifestOf(stagingDir(s))).sort(), Object.keys(files).sort());
  if (links) {
    assert.equal(fs.readlinkSync(path.join(stagingDir(s), 'alpine/sh')), '/bin/busybox');
    assert.equal(fs.readlinkSync(path.join(stagingDir(s), 'alpine/run')), '../run.sh');
    assert.equal(fs.statSync(path.join(stagingDir(s), 'run.sh')).mode & 0o777, 0o755);
  }
});

test('an aborted copy leaves nothing behind', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  await updateTo(s, 100, 200);
  const before = tree(root);
  const reason = new Error('stop');
  await assert.rejects(prepare(s, previousBuild(s)!, AbortSignal.abort(reason)), reason);
  assert.ok(!fs.existsSync(stagingDir(s)));
  assert.deepEqual(tree(root), before);
});

test('changes to the old build come back and its backup is kept', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  const files = Object.fromEntries(Object.entries(manifestOf(s.artifacts)).filter(([n]) => n in buildFiles('linux', 1)));
  writeState(s, { version: 1, game: 'redm', build: 100, files });
  write(s.artifacts, { 'run.sh': 'my own version' });
  await updateTo(s, 100, 200);
  const { kept } = await goBack(s);
  assert.equal(tree(root)['artifacts/run.sh'], 'my own version');
  assert.deepEqual(kept, ['artifacts.backup-100']);
  assert.deepEqual(changedFiles(s.artifacts, readState(s)!.files!).filter((n) => n === 'run.sh'), ['run.sh']);
});
