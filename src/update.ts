import * as p from '@clack/prompts';
import fs from 'node:fs';
import path from 'node:path';
import { behindText, buildSteps, Cancelled, fetchBuild, type BuildAnswer } from './builds.js';
import { GAME_NAMES, type Catalog, type Game } from './cfx.js';
import { loadBuilds } from './install.js';
import {
  killServer, logFile, startMethods, startServer, stopMethod, stopServer, waitUntilUp, waitUntilGone,
  type Health, type StartMethod, type StopMethod,
} from './launch.js';
import { allServerProcesses, belongingTo, type Found, type Proc } from './processes.js';
import {
  currentOs, detectGame, expandPath, findServer, knownServers, readBuild, readState, rememberServer, writeState,
  type Server, type State,
} from './server.js';
import { commit, hashTopLevel, lock, pendingJournal, rollback, stagingDir, swap, type Journal } from './swap.js';
import { ask, BACK, bold, currentRow, decide, dim, flow, green, onInterrupt, quit, red, SKIP, task, wipeTo, yellow } from './ui.js';

interface Candidate {
  server: Server;
  game: Game | null;
  build: number | null;
  running: boolean;
  interrupted: boolean;
}

export async function update(): Promise<typeof BACK | void> {
  const start = currentRow();
  const system = currentOs();
  let found: Found = { procs: [], hidden: 0 };
  let catalog!: Catalog;

  const inspect = (server: Server): Candidate => ({
    server,
    game: detectGame(server),
    build: readBuild(server.artifacts, server.os),
    running: belongingTo(server.artifacts, found.procs, system).length > 0,
    interrupted: !!pendingJournal(server.root),
  });

  const candidates = await task('Looking for servers', async () => {
    found = await allServerProcesses(system);
    const servers = new Map<string, Server>();
    const add = (dir: string) => {
      const server = locate(dir);
      if (server) servers.set(key(server), server);
    };
    for (const proc of found.procs) add(artifactsOf(proc.exe));
    for (const dir of knownServers()) add(dir);
    add(process.cwd());
    return [...servers.values()].map(inspect);
  }, (list) => (list.length ? `Found ${list.length} server${list.length === 1 ? '' : 's'}` : 'Found no servers on its own'));
  catalog = await loadBuilds(system);

  const a: BuildAnswer & { pick?: number | 'other'; typedPath?: string; chosen?: Candidate; game?: Game } = {};
  const chosen = () => a.chosen!;

  const result = await flow([
    async () => {
      if (!candidates.length) {
        a.pick = 'other';
        return SKIP;
      }
      const pick = await ask<number | 'other'>(p.select, {
        message: 'Which server do you want to update?',
        initialValue: a.pick,
        options: [
          ...candidates.map((c, i) => ({
            value: i,
            label: `${c.server.root}  ${dim(`${c.game ? GAME_NAMES[c.game] : 'FXServer'} ${c.build ?? ''}`)}`,
            hint: c.interrupted ? 'update was interrupted' : c.build ? behindText(catalog, c.build, catalog.recommended.id) : undefined,
          })),
          { value: 'other', label: 'Another folder' },
        ],
      });
      if (pick === BACK) return BACK;
      if (pick !== a.pick) a.channel = a.build = undefined;
      a.pick = pick;
      if (pick !== 'other') a.chosen = candidates[pick];
    },
    async () => {
      if (a.pick !== 'other') return SKIP;
      const typed = await ask<string>(p.text, {
        message: 'Path to your server',
        placeholder: system === 'windows' ? 'C:\\FXServer\\my-server' : '/opt/fxserver/my-server',
        initialValue: a.typedPath,
        validate: (value?: string) => {
          if (!value?.trim()) return 'Please enter the folder of your server.';
          try {
            return locate(value) ? undefined : 'There is no FXServer in this folder.';
          } catch (error) {
            return (error as Error).message;
          }
        },
      });
      if (typed === BACK) return BACK;
      if (typed !== a.typedPath) a.channel = a.build = undefined;
      a.typedPath = typed;
      a.chosen = inspect(locate(typed)!);
    },
    async () => {
      if (!chosen().interrupted) return SKIP;
      if ((await recover(chosen().server)) === BACK) return BACK;
      process.exit(0);
    },
    async () => {
      if (chosen().game) {
        a.game = chosen().game!;
        return SKIP;
      }
      const pick = await ask<Game>(p.select, {
        message: 'Is this a FiveM or a RedM server?',
        initialValue: a.game,
        options: [{ value: 'fivem', label: 'FiveM' }, { value: 'redm', label: 'RedM' }],
      });
      if (pick === BACK) return BACK;
      a.game = pick;
    },
    async () => {
      const { build, running, server } = chosen();
      const { recommended, latest } = catalog;
      const behind = (id: number) => (build ? dim(behindText(catalog, build, id)) : '');
      p.note(
        [
          `Game         ${GAME_NAMES[a.game!]}`,
          `Installed    ${bold(String(build ?? 'unknown'))}`,
          `Recommended  ${recommended.id}  ${behind(recommended.id)}`,
          `Latest       ${latest.id}  ${behind(latest.id)}`,
          `Status       ${running ? green('running') : dim('stopped')}`,
        ].join('\n'),
        server.root,
      );
      if (!build || build < recommended.id) return SKIP;
      const newest = build >= latest.id;
      p.log.success(newest ? 'You are on the newest build.'
        : build > recommended.id ? 'You are ahead of the recommended build.' : 'You are on the recommended build.');
      const more = await ask<boolean>(p.confirm, {
        message: newest ? 'Switch to another build anyway?' : 'Switch to a newer build anyway?', initialValue: false,
      });
      if (more === BACK) return BACK;
      if (!more) {
        p.outro('Nothing to do.');
        process.exit(0);
      }
    },
    ...buildSteps(a, () => catalog, () => chosen().build),
    async () => {
      const { build, server } = chosen();
      const target = a.build!.id;
      const procs = belongingTo(server.artifacts, found.procs, system);
      const how = stopMethod(procs, system, readState(server.root)?.pid);
      p.log.warn(
        [
          'Updates can always go wrong.',
          'fx-pkg keeps your old build and switches back if the new one does not start.',
          ...(procs.length ? ['Your server is running. Players will be disconnected.'] : []),
          ...(how.kind === 'manual' ? [`You have to stop and start it yourself, because ${how.reason}.`] : []),
          ...(!procs.length && found.hidden ? ['Another user runs an FXServer. If it is this one, stop it first.'] : []),
          ...(build && target < build ? ['This is an older build. Its txAdmin may not be able to read your current txAdmin data.'] : []),
        ].join('\n'),
      );
      const go = await ask<boolean>(p.confirm, { message: `Update ${build ?? 'unknown'} -> ${target} now?` });
      if (go === BACK) return BACK;
      if (!go) quit();
    },
  ]);
  if (result === BACK) {
    wipeTo(start);
    return BACK;
  }

  const { server, build } = chosen();
  const unlock = lock(server.root);
  process.once('exit', unlock);
  try {
    await fetchBuild(server.root, a.build!, system);
  } catch (error) {
    if (error instanceof Cancelled) quit();
    throw error;
  }
  // From here on Ctrl+C is ignored, except inside questions. Stopping halfway would help nobody.
  await onInterrupt(() => {}, () => replaceBuild(server, a.game!, build, a.build!.id));
}

// ---- the actual update -----------------------------------------------------------
async function replaceBuild(server: Server, game: Game, from: number | null, to: number) {
  const before = readState(server.root);
  const state = before && before.build === from ? before : null; // otherwise someone changed the build by hand
  const { how, procs } = await stopOrAsk(server, before);
  const wasRunning = procs.length > 0;
  const ports = [...new Set(procs.flatMap((x) => x.ports ?? []))];
  const changed = state ? changedFiles(server, state) : [];

  let journal: Journal;
  try {
    journal = await task(`Backing up build ${from ?? ''}`, () => swap(server, { from, to, shippedBefore: state?.files ?? [] }),
      `Build ${from ?? ''} backed up`);
  } catch (error) {
    p.log.error((error as Error).message);
    if (pendingJournal(server.root)) await task('Going back', () => rollback(server), 'Nothing was changed');
    if (wasRunning) await bringUp(server, game, how, before, ports);
    p.outro(red('The update did not work.'));
    process.exitCode = 1;
    return;
  }
  p.log.success(`Switched to build ${to}`);
  if (changed.length) {
    p.log.warn(`You had changed ${changed.join(', ')}. The new build has its own version, yours is in\n${path.join(server.root, journal.backup)}`);
  }

  let check: Checked = { result: 'skipped' };
  if (wasRunning || (await decide(p.confirm, { message: 'Do you want to start it now?' }, false))) {
    check = await bringUp(server, game, how, before, ports, to);
    while (check.result === 'silent') {
      const missing = check.missing?.length ? `, but port ${check.missing.join(' and ')} is not open` : ', but does not answer';
      const next = await decide<string>(p.select, {
        message: `The server is running${missing}. What now?`,
        options: [
          { value: 'wait', label: 'Wait two more minutes' },
          { value: 'back', label: `Go back to build ${from ?? 'before'}` },
          { value: 'keep', label: 'Keep the new build', hint: 'if you know that it works' },
        ],
      }, 'later');
      if (next === 'later') {
        p.outro(`The update is not finished. Run ${bold('fx-pkg update')} again to keep or undo it.`);
        return;
      }
      if (next === 'keep') check = { result: 'up', pid: check.pid };
      if (next === 'back') check = { result: 'died' };
      if (next === 'wait') {
        const again = await task('Waiting for the server', () => waitUntilUp(server, { ports }), (h) => (h.result === 'up' ? 'Server is running' : 'Still waiting'));
        check = { ...again, pid: check.pid };
      }
    }
  }

  if (check.result === 'died') {
    p.log.error(`Build ${to} did not start`);
    await goBack(server, game, how, before, ports, wasRunning);
    return;
  }

  commit(server);
  writeState(server.root, {
    version: 1, game, build: to, files: journal.shipped, hashes: pickKeys(hashTopLevel(server.artifacts), journal.shipped),
    service: before?.service, pid: check.pid,
  });
  rememberServer(server.artifacts);
  p.outro(`${green('Done.')} ${GAME_NAMES[game]} is now on build ${bold(String(to))}.`);
}

async function goBack(
  server: Server, game: Game, how: StopMethod, before: State | null, ports: number[], startAgain: boolean,
) {
  const from = pendingJournal(server.root)?.from ?? 'before';
  process.exitCode = 1;
  // systemd would keep restarting the broken build, even if no process is there right now.
  if (startChoice?.kind === 'service') await stopServer(startChoice, []);
  await stopOrAsk(server, before);
  keepLog(server);
  const { kept, restoredTxFiles } = await task(`Going back to build ${from}`, () => rollback(server), `Build ${from} restored`);
  if (restoredTxFiles.length) p.log.info('txAdmin had converted its data for the new build, so that was restored as well.');
  if (kept) p.log.warn(`Some files exist twice, so the new ones were kept in\n${kept}`);
  if (startAgain) {
    const { result } = await bringUp(server, game, how, before, ports);
    if (result !== 'up') {
      p.outro(`${red('Update failed.')} Build ${from} is back, but your server is not running yet. Please check it.`);
      return;
    }
    p.outro(`${yellow('Update failed, but your server is back')} on build ${from}.`);
  } else {
    p.outro(`${yellow('Update failed.')} Build ${from} is back in place.`);
  }
}

/** Stops the server, or gets the user to do it. Never kills anything without asking. */
async function stopOrAsk(server: Server, state: State | null): Promise<{ how: StopMethod; procs: Proc[] }> {
  const look = async () => belongingTo(server.artifacts, (await allServerProcesses(server.os)).procs, server.os);
  const procs = await look();
  const how = stopMethod(procs, server.os, startedPid ?? state?.pid);
  if (how.kind === 'none') return { how, procs };
  const giveUp = (): never => {
    if (!pendingJournal(server.root)) fs.rmSync(stagingDir(server.root), { recursive: true, force: true, maxRetries: 5 });
    return quit(pendingJournal(server.root)
      ? 'Stopped. Run "fx-pkg update" again to finish or undo the update.'
      : 'Cancelled. Your old build is still in place.');
  };

  if (how.kind === 'manual') {
    p.log.step(`Please stop the server yourself, because ${how.reason}.`);
    while ((await look()).length) {
      const next = await decide<string>(p.select, {
        message: 'The server is still running',
        options: [{ value: 'done', label: 'I stopped it' }, { value: 'cancel', label: 'Cancel' }],
      }, 'cancel');
      if (next === 'cancel') giveUp();
      await waitUntilGone(await look(), 5);
    }
    p.log.success('Server stopped');
    return { how, procs };
  }

  const method = how;
  if (method.kind === 'service') p.log.step(`Stopping ${method.unit}, sudo may ask for your password`);
  let gone = method.kind === 'service'
    ? await stopServer(method, procs)
    : await task('Stopping server', () => stopServer(method, procs), (ok) => (ok ? 'Server stopped' : 'The server did not stop yet'));
  while (!gone) {
    const next = await decide<string>(p.select, {
      message: 'The server did not stop within 30 seconds. What now?',
      options: [
        { value: 'wait', label: 'Keep waiting' },
        { value: 'kill', label: 'Force it to stop', hint: 'unsaved player data can get lost' },
        { value: 'cancel', label: 'Cancel' },
      ],
    }, 'cancel');
    if (next === 'cancel') giveUp();
    const left = await look();
    gone = next === 'kill'
      ? await task('Stopping server', () => killServer(left), 'Server stopped')
      : await task('Waiting', () => waitUntilGone(left, 30), (ok) => (ok ? 'Server stopped' : 'Still running'));
  }
  return { how, procs };
}

type Checked = { result: Health['result'] | 'skipped'; missing?: number[]; pid?: number };
let startedPid: number | undefined;
let startChoice: StartMethod | undefined;

/** Starts the server the way it was running before and waits until it answers. */
async function bringUp(
  server: Server, game: Game, stopped: StopMethod, state: State | null, ports: number[], build?: number,
): Promise<Checked> {
  const name = GAME_NAMES[game];
  let method = startChoice;
  if (!method) {
    const options = startMethods(server, stopped, state);
    method = options.length === 1 ? options[0]! : await decide<StartMethod>(p.select, {
      message: 'How do you start this server?',
      options: [
        ...options.map((o) => ({ value: o, label: o.kind === 'script' ? path.relative(server.root, o.file) : o.kind })),
        { value: { kind: 'manual' }, label: 'I start it myself' },
      ],
    }, { kind: 'manual' });
    startChoice = method;
  }

  if (method.kind === 'manual') {
    const ready = await decide<boolean>(p.confirm, {
      message: 'Please start your server the way you usually do. fx-pkg then checks if it works',
      active: 'I started it', inactive: 'Skip the check',
    }, false);
    if (!ready) return { result: 'skipped' };
  }
  if (method.kind === 'service') {
    p.log.step(`Starting ${method.unit}`);
    try {
      await startServer(server, method); // outside of task(), because sudo may need the terminal
    } catch (error) {
      p.log.error((error as Error).message);
      return { result: 'died' };
    }
  }
  const run = method;
  try {
    const health = await task(`Starting ${name} server`, async () => {
      if (run.kind === 'script' || run.kind === 'command') startedPid = await startServer(server, run);
      if (startedPid && state && !build) writeState(server.root, { ...state, pid: startedPid });
      return waitUntilUp(server, { ports });
    }, ({ result }) =>
      result === 'up' ? `${name} server is running` : result === 'died' ? `${name} server stopped again` : `${name} server was started`);
    return { result: health.result, missing: health.missing, pid: startedPid };
  } catch (error) {
    p.log.error((error as Error).message);
    return { result: 'died' };
  }
}

// ---- unfinished updates ------------------------------------------------------------
async function recover(server: Server): Promise<typeof BACK | void> {
  const { root } = server;
  const journal = pendingJournal(root)!;
  const inPlace = readBuild(path.join(root, journal.artifacts), server.os) === journal.to;
  const complete = inPlace && journal.own.every((n) => !fs.existsSync(path.join(root, journal.backup, n)));
  p.log.warn(`The update to build ${journal.to} was interrupted.`);
  const pick = await ask<string>(p.select, {
    message: 'What do you want to do?',
    options: [
      { value: 'back', label: `Go back to build ${journal.from ?? 'before'}`, hint: 'your files come back too' },
      ...(complete ? [{ value: 'keep', label: `Keep build ${journal.to}` }] : []),
    ],
  });
  if (pick === BACK) return BACK;

  process.once('exit', lock(root));
  const state = readState(root);
  await onInterrupt(() => {}, async () => {
    if (pick === 'keep') {
      commit(server);
      p.outro(`${green('Done.')} The server stays on build ${journal.to}.`);
      return;
    }
    await stopOrAsk(server, state);
    const { kept } = await task('Going back', () => rollback(server), `Build ${journal.from ?? 'before'} restored`);
    if (kept) p.log.warn(`Some files exist twice, so the new ones were kept in\n${kept}`);
    rememberServer(server.artifacts);
    p.outro(`${green('Done.')} You can start your server again.`);
  });
}

// ---- helpers -------------------------------------------------------------------------
/** Finds the server even when an interrupted update left no artifacts folder behind. */
function locate(input: string): Server | null {
  const system = currentOs();
  const dir = expandPath(input);
  for (const root of [dir, path.dirname(dir)]) {
    const journal = pendingJournal(root);
    if (journal && (root === dir || path.basename(dir) === journal.artifacts)) {
      return { root, artifacts: path.join(root, journal.artifacts), os: system };
    }
  }
  return findServer(dir, system);
}

const artifactsOf = (exe: string) =>
  currentOs() === 'windows' ? path.dirname(exe) : exe.replace(/\/alpine\/opt\/cfx-server\/.*$/, '');

const key = (server: Server) => {
  let real = server.artifacts;
  try {
    real = fs.realpathSync.native(real);
  } catch {}
  return server.os === 'windows' ? real.toLowerCase() : real;
};

const changedFiles = (server: Server, state: State) => {
  const now = hashTopLevel(server.artifacts);
  return Object.keys(state.hashes).filter((name) => now[name] && now[name] !== state.hashes[name]);
};

const pickKeys = (all: Record<string, string>, names: string[]) =>
  Object.fromEntries(Object.entries(all).filter(([name]) => names.includes(name)));

/** The next start overwrites the log, but it says why the new build failed. */
function keepLog(server: Server) {
  try {
    fs.renameSync(logFile(server), logFile(server).replace(/\.log$/, '.failed.log'));
  } catch {}
}
