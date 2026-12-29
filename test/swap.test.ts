import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Os } from '../src/cfx.js';
import { changedFiles, commit, convertedTxFiles, giveTo, InUse, lock, manifestOf, ownerOf, pendingJournal, readBackups, rollback, setMoveRetries, sortFiles, stagingDir, swap } from '../src/swap.js';
import { readJson, readState, toolPath, writeJson, writeState, type Manifest, type Server } from '../src/server.js';
import { buildFiles, linked, server, setup, tempDir, tree, updateTo, userData, write } from './helpers.js';

setMoveRetries(2);
class Crash extends Error {}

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

const linkOptions = { game: 'redm', from: 38435, to: 38790, before: null } as const;

for (const relative of [false, true]) {
  test(`a ${relative ? 'relative' : 'full'} link moves to a new folder and back`, async (t) => {
    const root = tempDir(t);
    const s = linked(root, 'linux', relative);
    const before = tree(root);
    const target = fs.readlinkSync(s.artifacts);
    await swap(s, linkOptions);
    assert.equal(fs.realpathSync(s.artifacts), fs.realpathSync(path.join(root, '38790')));
    assert.equal(path.isAbsolute(fs.readlinkSync(s.artifacts)), path.isAbsolute(target));
    assert.equal(tree(root)['38790/txData/admins.json'], '["me"]');
    await rollback(s);
    assert.deepEqual(tree(root), before);
    assert.equal(fs.readlinkSync(s.artifacts), target);
    assert.deepEqual(fs.readdirSync(root).sort(), ['.fx-pkg', '38435', 'current']);
  });
}

test('with a link, a crash after any step can be undone completely', async (t) => {
  const names: string[] = [];
  await swap(linked(tempDir(t), 'linux'), { ...linkOptions, onStep: (n) => names.push(n) });
  assert.ok(names.length >= 7);
  for (const crashAt of names) {
    const root = tempDir(t);
    const s = linked(root, 'linux');
    const before = tree(root);
    await assert.rejects(swap(s, { ...linkOptions, onStep: (n) => { if (n === crashAt) throw new Crash(); } }), Crash);
    await rollback(s);
    assert.deepEqual(tree(root), before, `crashed after "${crashAt}"`);
    assert.deepEqual(fs.readdirSync(root).sort(), ['.fx-pkg', '38435', 'current'], `crashed after "${crashAt}"`);
  }
});

test('with a link, only builds that fx-pkg installed are cleaned up', async (t) => {
  const root = tempDir(t);
  const s = linked(root, 'linux');
  write(path.join(root, '30000'), buildFiles('linux', 1)); // an old one the user kept
  await updateTo(s, 38435, 38790);
  assert.deepEqual(fs.readdirSync(root).sort(), ['.fx-pkg', '30000', '38435', '38790', 'current']);
  await updateTo(s, 38790, 38800);
  assert.deepEqual(await updateTo(s, 38800, 38900), ['38435']);
  assert.deepEqual(fs.readdirSync(root).sort(), ['.fx-pkg', '30000', '38435', '38800', '38900', 'current']);
  assert.equal(tree(root)['38900/myserver-data/server.cfg'], 'sv_hostname mine');
});

test('as root, everything ends up with the owner of the server', { skip: process.getuid?.() !== 0 }, async (t) => {
  const root = tempDir(t);
  const s = linked(root, 'linux');
  const owner = { uid: 1000, gid: 1000 };
  giveTo(owner, path.join(root, '38435'));
  giveTo(ownerOf(s), stagingDir(s));
  await swap(s, linkOptions);
  write(path.join(s.artifacts, 'txData/default'), { 'config.json': '{"version":3}' });
  fs.chownSync(path.join(s.artifacts, 'txData/default/config.json'), 1000, 1000);
  await rollback(s);
  write(stagingDir(s), buildFiles('linux', 200));
  giveTo(ownerOf(s), stagingDir(s));
  await updateTo(s, 38435, 38790);
  for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
    assert.equal(fs.lstatSync(path.join(root, entry)).uid, 1000, entry);
  }
});

// ---- going back to the previous build ------------------------------------------------
const txFile = (s: Server, name: string) =>
  path.join(s.os === 'windows' ? s.root : s.artifacts, 'txData/default', name);
const convert = (s: Server) => fs.writeFileSync(txFile(s, 'config.json'), '{"version":3,"name":"newer"}');

/** The copy of the txAdmin files that belongs to the newest backup. */
function txCopy(s: Server) {
  const newest = readJson<{ tx?: string }[]>(toolPath(s, 'backups.json'))!.at(-1)!;
  const dir = toolPath(s, newest.tx ?? 'txdata');
  return { dir, names: convertedTxFiles(s, dir) };
}

function goBackTo(s: Server, from: number, to: number, extra: Partial<Parameters<typeof swap>[1]> = {}) {
  if (!extra.reuse) write(stagingDir(s), buildFiles(s.os, to));
  return swap(s, { game: 'redm', from, to, before: readState(s)!.files, kind: 'rollback', ...extra });
}

/** On build 200, whose txAdmin converted the config. */
async function converted(root: string, os: Os) {
  const s = setup(root, os);
  await updateTo(s, 100, 200);
  convert(s);
  return s;
}

test('a failed update does not replace the txAdmin copy of the previous build', async (t) => {
  const s = await converted(tempDir(t), 'linux');
  write(stagingDir(s), buildFiles('linux', 300));
  await swap(s, { game: 'redm', from: 200, to: 300, before: readState(s)!.files });
  await rollback(s);
  const copy = txCopy(s);
  assert.deepEqual(copy.names, [path.join('default', 'config.json')]);
  assert.equal(readJson<{ version: number }>(path.join(copy.dir, 'default/config.json'))!.version, 2);
  assert.equal(fs.readdirSync(toolPath(s)).filter((n) => n.startsWith('txdata')).length, 1);
});

test('txAdmin files are set back and the newer ones stay next to them', async (t) => {
  const s = await converted(tempDir(t), 'linux');
  fs.writeFileSync(txFile(s, 'data/playersDB.json'), '{"version":5,"players":["a","b"]}');
  await goBackTo(s, 200, 100, { restore: txCopy(s) });
  commit(s);
  assert.equal(readState(s)!.build, 100);
  assert.equal(fs.readFileSync(txFile(s, 'config.json'), 'utf8'), userData['txData/default/config.json']);
  assert.match(fs.readFileSync(txFile(s, 'config.json.from-200'), 'utf8'), /"newer"/);
  assert.match(fs.readFileSync(txFile(s, 'data/playersDB.json'), 'utf8'), /"b"/);
  assert.ok(!fs.existsSync(txFile(s, 'data/playersDB.json.from-200')));
});

test('an earlier .from file is not overwritten', async (t) => {
  const s = await converted(tempDir(t), 'linux');
  fs.writeFileSync(txFile(s, 'config.json.from-200'), 'from last time');
  await goBackTo(s, 200, 100, { restore: txCopy(s) });
  commit(s);
  assert.equal(fs.readFileSync(txFile(s, 'config.json.from-200'), 'utf8'), 'from last time');
  assert.match(fs.readFileSync(txFile(s, 'config.json.from-200-2'), 'utf8'), /"newer"/);
});

for (const os of ['windows', 'linux'] as const) {
  test(`${os}: a crash after any step of a rollback can be undone completely`, async (t) => {
    const names: string[] = [];
    const probe = await converted(tempDir(t), os);
    await goBackTo(probe, 200, 100, { restore: txCopy(probe), onStep: (n) => names.push(n) });
    assert.ok(names.some((n) => n.startsWith('restored ')));
    for (const crashAt of names) {
      const root = tempDir(t);
      const s = await converted(root, os);
      const before = tree(root);
      await assert.rejects(goBackTo(s, 200, 100, {
        restore: txCopy(s), onStep: (n) => { if (n === crashAt) throw new Crash(); },
      }), Crash);
      assert.equal(pendingJournal(s)!.done, undefined);
      await rollback(s);
      assert.deepEqual(tree(root), before, `crashed after "${crashAt}"`);
    }
  });

  test(`${os}: a crash while undoing a rollback can be undone too`, async (t) => {
    const names: string[] = [];
    const probe = await converted(tempDir(t), os);
    await goBackTo(probe, 200, 100, { restore: txCopy(probe) });
    assert.equal(pendingJournal(probe)!.done, true);
    await rollback(probe, { onStep: (n) => names.push(n) });
    for (const crashAt of names) {
      const root = tempDir(t);
      const s = await converted(root, os);
      const before = tree(root);
      await goBackTo(s, 200, 100, { restore: txCopy(s) });
      await assert.rejects(rollback(s, { onStep: (n) => { if (n === crashAt) throw new Crash(); } }), Crash);
      await rollback(s);
      assert.deepEqual(tree(root), before, `crashed after "${crashAt}"`);
    }
  });
}

test('unknown files stay unknown', async (t) => {
  const s = setup(tempDir(t), 'linux');
  await updateTo(s, 100, 200);
  await goBackTo(s, 200, 100, { files: null });
  commit(s);
  assert.equal(readState(s)!.files, null);
  await updateTo(s, 100, 300);
  assert.ok((await updateTo(s, 300, 400)).includes('artifacts.backup-100-2'));
});

/** Updated from 38435 to 38790, both in folders of their own. */
async function linkedAndUpdated(root: string) {
  const s = linked(root, 'linux');
  await swap(s, linkOptions);
  commit(s);
  return s;
}

test('with a link, going back reuses the old folder', async (t) => {
  const root = tempDir(t);
  const s = await linkedAndUpdated(root);
  await goBackTo(s, 38790, 38435, { reuse: path.join(root, '38435'), files: null });
  commit(s);
  assert.equal(fs.realpathSync(s.artifacts), fs.realpathSync(path.join(root, '38435')));
  assert.deepEqual(fs.readdirSync(root).sort(), ['.fx-pkg', '38435', '38790', 'current']);
  assert.equal(tree(root)['38435/txData/admins.json'], '["me"]');
  assert.equal(tree(root)['38790/txData/admins.json'], undefined);
});

test('with a link, undoing a rollback never deletes a build', async (t) => {
  const names: string[] = [];
  const probe = tempDir(t);
  await goBackTo(await linkedAndUpdated(probe), 38790, 38435, { reuse: path.join(probe, '38435'), onStep: (n) => names.push(n) });
  for (const crashAt of names) {
    const root = tempDir(t);
    const s = await linkedAndUpdated(root);
    const before = tree(root);
    await assert.rejects(goBackTo(s, 38790, 38435, {
      reuse: path.join(root, '38435'), onStep: (n) => { if (n === crashAt) throw new Crash(); },
    }), Crash);
    assert.equal((await rollback(s)).kept, undefined);
    assert.deepEqual(tree(root), before, `crashed after "${crashAt}"`);
    assert.equal(fs.realpathSync(s.artifacts), fs.realpathSync(path.join(root, '38790')));
    assert.deepEqual(fs.readdirSync(root).sort(), ['.fx-pkg', '38435', '38790', 'current'], `crashed after "${crashAt}"`);
  }
});

test('a journal of 1.0.x can still be undone', async (t) => {
  const s = setup(tempDir(t), 'linux');
  await swap(s, options);
  const { kind, savedIn, done, ...old } = pendingJournal(s)!;
  assert.deepEqual([kind, done], ['update', true]);
  fs.renameSync(toolPath(s, savedIn!), toolPath(s, 'txdata'));
  writeJson(toolPath(s, 'journal.json'), old);
  convert(s);
  assert.equal((await rollback(s)).restoredTxFiles.length, 1);
  assert.equal(fs.readFileSync(txFile(s, 'config.json'), 'utf8'), userData['txData/default/config.json']);
});

test('undoing a switch does not overwrite an earlier .from file either', async (t) => {
  const s = setup(tempDir(t), 'linux');
  fs.writeFileSync(txFile(s, 'config.json.from-200'), 'weeks of settings');
  await swap(s, options);
  convert(s);
  await rollback(s);
  assert.equal(fs.readFileSync(txFile(s, 'config.json.from-200'), 'utf8'), 'weeks of settings');
  assert.match(fs.readFileSync(txFile(s, 'config.json.from-200-2'), 'utf8'), /"newer"/);
});

test('undoing a rollback keeps what the old build wrote in the meantime', async (t) => {
  const s = await converted(tempDir(t), 'linux');
  await goBackTo(s, 200, 100, { restore: txCopy(s) });
  fs.writeFileSync(txFile(s, 'config.json'), '{"version":2,"name":"days later"}');
  const { keptTxFiles } = await rollback(s);
  assert.match(fs.readFileSync(txFile(s, 'config.json'), 'utf8'), /"newer"/);
  assert.deepEqual(keptTxFiles, [txFile(s, 'config.json.from-100')]);
  assert.match(fs.readFileSync(keptTxFiles[0]!, 'utf8'), /days later/);
});

test('a player database without a config next to it is kept as well', async (t) => {
  const s = await converted(tempDir(t), 'linux');
  fs.writeFileSync(txFile(s, 'data/playersDB.json'), '{"version":6,"players":["a","b"]}');
  fs.rmSync(txFile(s, 'config.json'));
  await goBackTo(s, 200, 100, { restore: txCopy(s) });
  commit(s);
  assert.match(fs.readFileSync(txFile(s, 'data/playersDB.json'), 'utf8'), /"version":5/);
  assert.match(fs.readFileSync(txFile(s, 'data/playersDB.json.from-200'), 'utf8'), /"b"/);
});

/** Runs commit() and stops it like a power cut, right before the file or folder is removed. */
function crashBeforeRemoving(t: TestContext, name: string, run: () => void) {
  const real = fs.rmSync;
  const mocked = t.mock.method(fs, 'rmSync', (file: fs.PathLike, opts?: fs.RmOptions) => {
    if (path.basename(String(file)) === name) throw new Crash();
    real(file, opts);
  });
  assert.throws(run, Crash);
  mocked.mock.restore();
}

test('a crash in commit never costs the only copy of a build', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  writeState(s, { version: 1, game: 'redm', build: 100, files: shippedBy('linux', s) });
  await updateTo(s, 100, 200);
  await goBackTo(s, 200, 100, { files: manifestOf(path.join(root, 'artifacts.backup-100')) });
  crashBeforeRemoving(t, 'journal.json', () => commit(s));
  assert.ok(fs.existsSync(path.join(root, 'artifacts.backup-100/run.sh')));
  await rollback(s);
  assert.match(tree(root)['artifacts/run.sh']!, /200/);
  assert.match(tree(root)['artifacts.backup-100/run.sh']!, /100/);
  assert.deepEqual(readBackups(s).map((b) => b.dir), ['artifacts.backup-100']);
});

test('old backups are still deleted if the first try was interrupted', async (t) => {
  const root = tempDir(t);
  const s = setup(root, 'linux');
  writeState(s, { version: 1, game: 'redm', build: 100, files: shippedBy('linux', s) });
  await updateTo(s, 100, 200);
  write(stagingDir(s), buildFiles('linux', 300));
  await swap(s, { game: 'redm', from: 200, to: 300, before: readState(s)!.files });
  // commit() copes with folders it cannot delete, so this one does not throw.
  const real = fs.rmSync;
  const mocked = t.mock.method(fs, 'rmSync', (file: fs.PathLike, opts?: fs.RmOptions) => {
    if (path.basename(String(file)) === 'artifacts.backup-100') throw new Error('in use');
    real(file, opts);
  });
  commit(s);
  mocked.mock.restore();
  await updateTo(s, 300, 400);
  assert.ok(!fs.existsSync(path.join(root, 'artifacts.backup-100')));
});

test('with a link, a data path inside the real folder moves along', async (t) => {
  const root = tempDir(t);
  const s = linked(root, 'linux');
  await swap(s, linkOptions);
  commit(s);
  convert(s);
  const direct = { ...s, txData: path.join(fs.realpathSync(root), '38790', 'txData') };
  await goBackTo(direct, 38790, 38435, { reuse: path.join(root, '38435'), files: null, restore: txCopy(direct) });
  assert.equal(fs.readFileSync(txFile(s, 'config.json'), 'utf8'), userData['txData/default/config.json']);
  assert.ok(!fs.existsSync(path.join(root, '38790/txData')));
  const { kept } = await rollback(direct);
  assert.equal(kept, undefined);
  assert.match(fs.readFileSync(txFile(s, 'config.json'), 'utf8'), /"newer"/);
  assert.equal(tree(root)['38790/txData/admins.json'], '["me"]');
});

test('two switches at the same moment keep their txAdmin copies apart', async (t) => {
  t.mock.method(Date, 'now', () => 1.7e12);
  const s = await converted(tempDir(t), 'linux');
  write(stagingDir(s), buildFiles('linux', 300));
  await swap(s, { game: 'redm', from: 200, to: 300, before: readState(s)!.files });
  await rollback(s);
  assert.equal(txCopy(s).names.length, 1);
});
