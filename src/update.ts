import * as p from '@clack/prompts';
import fs from 'node:fs';
import path from 'node:path';
import { behindText, buildSteps, Cancelled, fetchBuild, type BuildAnswer } from './builds.js';
import { GAME_NAMES, type Catalog, type Game } from './cfx.js';
import { loadBuilds } from './install.js';
import {
  killServer, logFile, startLabel, startMethods, startServer, stopMethod, stopServer, waitUntilGone, waitUntilUp,
  type Health, type StartMethod, type StopMethod,
} from './launch.js';
import { allServerProcesses, belongingTo, outermost, type Found, type Proc } from './processes.js';
import {
  currentOs, detectGame, expandPath, findServer, knownServers, readBuild, readState, rememberServer, serversIn,
  TOOL_DIR, txProfiles, writeState, type Server,
} from './server.js';
import { isRoot } from './service.js';
import { changedFiles, commit, InUse, lock, pendingJournal, rollback, stagingDir, swap, type Journal } from './swap.js';
import { ask, BACK, bold, currentRow, decide, dim, flow, green, onInterrupt, quit, red, SKIP, task, wipeTo, yellow } from './ui.js';

interface Candidate {
  server: Server;
  game: Game | null;
  build: number | null;
  procs: Proc[];
  interrupted: boolean;
}

/** What one update has to remember while it runs. */
interface Run {
  server: Server;
  game: Game;
  from: number | null;
  to: number;
  /** How it was running before, and how to start it again. */
  how: StopMethod;
  start?: StartMethod;
  wasRunning: boolean;
  ports: number[];
  /** Linux: the server that fx-pkg started in the background. */
  pid?: number;
}

export async function update(): Promise<typeof BACK | void> {
  const firstRow = currentRow();
  const system = currentOs();
  let found: Found = { procs: [], hidden: 0 };
  let catalog!: Catalog;

  const inspect = (server: Server): Candidate => {
    const procs = belongingTo(server.artifacts, found.procs, system);
    const full = { ...server, txData: procs.map((x) => x.txData).find(Boolean) };
    return {
      server: full, game: detectGame(full), build: readBuild(server.artifacts, system), procs, interrupted: !!pendingJournal(server),
    };
  };

  const candidates = await task('Looking for servers', async () => {
    found = await allServerProcesses(system);
    const servers = new Map<string, Server>();
    const dirs = [...found.procs.filter((x) => !x.container).map((x) => artifactsOf(x.exe)), ...knownServers(), process.cwd()];
    for (const dir of dirs) for (const server of locate(dir)) servers.set(key(server), server);
    return [...servers.values()].map(inspect);
  }, (list) => (list.length ? `Found ${list.length} server${list.length === 1 ? '' : 's'}` : 'Found no servers on its own'));
  catalog = await loadBuilds(system);

  const a: BuildAnswer & { pick?: number | 'other'; typedPath?: string; chosen?: Candidate; game?: Game; start?: StartMethod } = {};
  const chosen = () => a.chosen!;
  const how = () => stopMethod(chosen().procs, system, readState(chosen().server)?.pid);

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
            label: `${title(c.server)}  ${dim(`${c.game ? GAME_NAMES[c.game] : 'FXServer'} ${c.build ?? ''}`)}`,
            hint: c.interrupted ? 'update was interrupted' : c.build ? behindText(catalog, c.build, catalog.recommended.id) : undefined,
          })),
          { value: 'other', label: 'Another folder' },
        ],
      });
      if (pick === BACK) return BACK;
      if (pick !== a.pick) a.channel = a.build = a.start = undefined;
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
            return locateOne(value) ? undefined : 'There is no FXServer in this folder.';
          } catch (error) {
            return (error as Error).message;
          }
        },
      });
      if (typed === BACK) return BACK;
      if (typed !== a.typedPath) a.channel = a.build = a.start = undefined;
      a.typedPath = typed;
      a.chosen = inspect(locateOne(typed)!);
    },
    async () => {
      if (!chosen().interrupted) return SKIP;
      if ((await recover(chosen().server)) === BACK) return BACK;
      process.exit();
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
      const { build, procs, server } = chosen();
      const { recommended, latest } = catalog;
      const behind = (id: number) => (build ? dim(behindText(catalog, build, id)) : '');
      p.note(
        [
          `Game         ${GAME_NAMES[a.game!]}`,
          `Installed    ${bold(String(build ?? 'unknown'))}`,
          `Recommended  ${recommended.id}  ${behind(recommended.id)}`,
          `Latest       ${latest.id}  ${behind(latest.id)}`,
          `Status       ${procs.length ? green('running') : dim('stopped')}`,
        ].join('\n'),
        title(server),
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
      // Asked now, so the server does not have to wait for an answer while it is offline.
      if (!chosen().procs.length) return SKIP;
      const options = startMethods(chosen().server, how(), readState(chosen().server));
      if (options.length === 1) {
        a.start = options[0];
        return SKIP;
      }
      const pick = await ask<StartMethod>(p.select, startQuestion(chosen().server, options));
      if (pick === BACK) return BACK;
      a.start = pick;
    },
    async () => {
      const { build, server, procs } = chosen();
      const target = a.build!.id;
      const method = how();
      const state = readState(server);
      p.log.warn(
        [
          'Updates can always go wrong.',
          'fx-pkg keeps your old build and switches back if the new one does not start.',
          ...(procs.length ? ['Your server is running. Players will be disconnected.'] : []),
          ...(method.kind === 'manual' ? [`You have to stop and start it yourself, because ${method.reason}.`] : []),
          ...(!procs.length && found.hidden
            ? ['There is an FXServer in a container or from another user. If it is this one, stop it first.'] : []),
          ...(!state && !txProfiles(server).length
            ? ['The txAdmin data of this server was not found, so fx-pkg cannot save a copy of it.'] : []),
          ...(build && target < build ? ['This is an older build. Its txAdmin may not be able to read your current txAdmin data.'] : []),
        ].join('\n'),
      );
      const go = await ask<boolean>(p.confirm, { message: `Update ${build ?? 'unknown'} -> ${target} now?` });
      if (go === BACK) return BACK;
      if (!go) quit();
    },
  ]);
  if (result === BACK) {
    wipeTo(firstRow);
    return BACK;
  }

  const { server, build } = chosen();
  leaveArtifacts(server);
  process.once('exit', lock(server));
  try {
    await fetchBuild(server, a.build!);
  } catch (error) {
    if (error instanceof Cancelled) quit();
    throw error;
  }
  await undisturbed(() => replaceBuild(server, a.game!, build, a.build!.id, a.start));
}

/** From here on, stopping halfway would help nobody. Ctrl+C still works inside questions. */
async function undisturbed(fn: () => Promise<void>) {
  const ignore = () => {};
  process.on('SIGHUP', ignore); // a lost SSH session
  await onInterrupt(ignore, fn);
}

/** Windows cannot rename a folder that a terminal is in. */
function leaveArtifacts(server: Server) {
  const inside = path.relative(server.artifacts, process.cwd());
  if (server.os !== 'windows' || inside.startsWith('..') || path.isAbsolute(inside)) return;
  throw new Error(`Your terminal is inside the artifacts folder, and Windows cannot replace it like that.\nRun this first: cd /d "${server.root}"`);
}

// ---- the actual update -----------------------------------------------------------
async function replaceBuild(server: Server, game: Game, from: number | null, to: number, start?: StartMethod) {
  const state = readState(server);
  const { how, procs } = await stopOrAsk(server, state?.pid);
  const run: Run = {
    server, game, from, to, how, start, wasRunning: procs.length > 0, ports: [...new Set(procs.flatMap((x) => x.ports ?? []))],
  };
  // If someone replaced the build by hand, the saved file list belongs to a different one.
  const before = state && state.build === from ? state.files : null;

  let journal: Journal;
  while (true) {
    try {
      journal = await task(`Backing up build ${from ?? ''}`, () => swap(server, { game, from, to, before }), `Build ${from ?? ''} backed up`);
      break;
    } catch (error) {
      p.log.error((error as Error).message);
      const untouched = !fs.existsSync(path.join(server.root, pendingJournal(server)?.backup ?? '?'));
      if (error instanceof InUse && untouched) {
        const again = await decide(p.confirm, {
          message: 'Close every window that is open in this folder, for example the old server window. Then try again',
          active: 'Try again', inactive: 'Cancel the update',
        }, false);
        if (again) continue;
      }
      if (pendingJournal(server)) await task('Going back', () => rollback(server), 'Your old build is still in place');
      if (run.wasRunning) await bringUp(run);
      p.outro(red('The update did not work.'));
      process.exitCode = 1;
      return;
    }
  }
  p.log.success(`Switched to build ${to}`);
  tellAboutBackup(server, journal, before);

  let check: Checked = { result: 'skipped' };
  if (run.wasRunning || (await decide(p.confirm, { message: 'Do you want to start it now?' }, false))) {
    check = await bringUp(run);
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
      if (next === 'keep') check = { result: 'up' };
      if (next === 'back') check = { result: 'died' };
      if (next === 'wait') {
        check = await task('Waiting for the server', () => waitUntilUp(server, { ports: run.ports }),
          (h) => (h.result === 'up' ? 'Server is running' : h.result === 'died' ? 'Server stopped' : 'Still waiting'));
      }
    }
  }

  if (check.result === 'died') {
    p.log.error(`Build ${to} did not start`);
    await goBack(run);
    return;
  }
  const kept = commit(server, { pid: run.pid });
  if (kept.length) p.log.info(`These older backups contain files of yours, so they were not deleted:\n${kept.join('\n')}`);
  rememberServer(server.artifacts);
  p.outro(`${green('Done.')} ${GAME_NAMES[game]} is now on build ${bold(String(to))}.`);
}

/** Files inside the build's own folders cannot move along, because they may not fit the new one. */
function tellAboutBackup(server: Server, journal: Journal, before: Record<string, [number, number]> | null) {
  const backup = journal.link ? path.resolve(server.root, journal.link.old) : path.join(server.root, journal.backup);
  if (!before) {
    p.log.info(`fx-pkg did not install the old build, so it cannot tell if you changed files in it.\nIf you did, they are in ${backup}\nThat folder is never deleted for you.`);
    return;
  }
  const changed = changedFiles(backup, before);
  if (!changed.length) return;
  const some = changed.slice(0, 5).join(', ') + (changed.length > 5 ? ` and ${changed.length - 5} more` : '');
  p.log.warn(`You had changed files that belong to the build: ${some}\nThe new build has its own. Yours are in ${backup}`);
}

async function goBack(run: Run) {
  const { server, wasRunning } = run;
  const from = run.from ?? 'before';
  process.exitCode = 1;
  // systemd would keep restarting the broken build, even if no process is there right now.
  if (run.start?.kind === 'service') await stopServer(run.start, []).catch(() => {});
  await stopOrAsk(server, run.pid);
  keepLog(server);
  const { kept, restoredTxFiles } = await task(`Going back to build ${from}`, () => rollback(server), `Build ${from} restored`);
  if (restoredTxFiles.length) p.log.info('txAdmin had converted its data for the new build, so that was restored as well.');
  if (kept) p.log.warn(`Some files exist twice, so the new ones were kept in\n${kept}`);
  if (!wasRunning) {
    p.outro(`${yellow('Update failed.')} Build ${from} is back in place.`);
    return;
  }
  const { result } = await bringUp(run);
  const state = readState(server);
  if (state && run.pid) writeState(server, { ...state, pid: run.pid });
  p.outro(result === 'up'
    ? `${yellow('Update failed, but your server is back')} on build ${from}.`
    : `${red('Update failed.')} Build ${from} is back, but fx-pkg could not see it running. Please check your server.`);
}

// ---- stop ----------------------------------------------------------------------------
/** Stops the server, or gets the user to do it. Never kills anything without asking. */
async function stopOrAsk(server: Server, ownPid?: number): Promise<{ how: StopMethod; procs: Proc[] }> {
  const look = async () => belongingTo(server.artifacts, (await allServerProcesses(server.os)).procs, server.os);
  const procs = await look();
  const how = stopMethod(procs, server.os, ownPid);
  if (how.kind === 'none') return { how, procs };

  const giveUp = (): never => {
    if (pendingJournal(server)) return quit('Stopped. Run "fx-pkg update" again to finish or undo the update.');
    fs.rmSync(stagingDir(server), { recursive: true, force: true, maxRetries: 5 });
    return quit('Cancelled. Your old build is still in place.');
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

  const stop = async () => {
    if (how.kind !== 'service') {
      return task('Stopping server', () => stopServer(how, procs), (ok) => (ok ? 'Server stopped' : 'The server did not stop yet'));
    }
    p.log.step(`Stopping ${how.unit}${isRoot() ? '' : ', sudo may ask for your password'}`);
    try {
      return await stopServer(how, procs);
    } catch (error) {
      p.log.error((error as Error).message);
      return false;
    }
  };
  let gone = await stop();
  while (!gone) {
    const next = await decide<string>(p.select, {
      message: 'The server is still running. What now?',
      options: [
        { value: 'wait', label: how.kind === 'service' ? 'Try again' : 'Keep waiting' },
        // systemd would simply start it again
        ...(how.kind === 'service' ? [] : [{ value: 'kill', label: 'Force it to stop', hint: 'unsaved player data can get lost' }]),
        { value: 'cancel', label: 'Cancel' },
      ],
    }, 'cancel');
    if (next === 'cancel') giveUp();
    const left = await look();
    if (next === 'kill') gone = await task('Stopping server', () => killServer(left), (ok) => (ok ? 'Server stopped' : 'The server could not be stopped'));
    else if (how.kind === 'service') gone = await stop();
    else gone = await task('Waiting', () => waitUntilGone(left, 30), (ok) => (ok ? 'Server stopped' : 'Still running'));
  }
  return { how, procs };
}

// ---- start -----------------------------------------------------------------------------
type Checked = { result: Health['result'] | 'skipped'; missing?: number[] };

const startQuestion = (server: Server, options: StartMethod[]) => ({
  message: 'How do you start this server?',
  options: options.map((o) => ({ value: o, label: startLabel(server, o) })),
});

/** Starts the server the way it was running before and waits until it answers. */
async function bringUp(run: Run): Promise<Checked> {
  const { server } = run;
  const name = GAME_NAMES[run.game];
  if (!run.start) {
    const options = startMethods(server, run.how, readState(server));
    run.start = options.length === 1 ? options[0]!
      : await decide<StartMethod>(p.select, startQuestion(server, options), { kind: 'manual' });
  }

  if (run.start.kind === 'service') {
    p.log.step(`Starting ${run.start.unit}`);
    try {
      await startServer(server, run.start); // outside of task(), because sudo may need the terminal
    } catch (error) {
      p.log.error((error as Error).message);
      run.start = { kind: 'manual' }; // says nothing about the build, so it is no reason to go back
    }
  }
  const start = run.start;
  if (start.kind === 'manual') {
    const ready = await decide<boolean>(p.confirm, {
      message: 'Please start your server the way you usually do. fx-pkg then checks if it works',
      active: 'I started it', inactive: 'Skip the check',
    }, false);
    if (!ready) return { result: 'skipped' };
  }
  try {
    const health = await task(`Starting ${name} server`, async () => {
      if (start.kind === 'script' || start.kind === 'command') await startServer(server, start);
      return waitUntilUp(server, { ports: run.ports });
    }, ({ result }) =>
      result === 'up' ? `${name} server is running` : result === 'died' ? `${name} server stopped again` : `${name} server was started`);
    if (server.os === 'linux' && start.kind === 'script') run.pid = outermost(health.procs)[0]?.pid;
    return health;
  } catch (error) {
    p.log.error((error as Error).message);
    return { result: 'died' };
  }
}

// ---- unfinished updates ------------------------------------------------------------
async function recover(server: Server): Promise<typeof BACK | void> {
  const { root } = server;
  const journal = pendingJournal(server)!;
  const from = journal.from ?? 'before';
  const inPlace = readBuild(server.artifacts, server.os) === journal.to;
  const complete = inPlace && journal.own.every((n) => !fs.existsSync(path.join(root, journal.backup, n)));
  p.log.warn(`The update to build ${journal.to} was interrupted.`);
  const pick = await ask<string>(p.select, {
    message: 'What do you want to do?',
    options: [
      { value: 'back', label: `Go back to build ${from}`, hint: 'your files come back too' },
      ...(complete ? [{ value: 'keep', label: `Keep build ${journal.to}` }] : []),
    ],
  });
  if (pick === BACK) return BACK;

  leaveArtifacts(server);
  process.once('exit', lock(server));
  await undisturbed(async () => {
    if (pick === 'keep') {
      commit(server);
      rememberServer(server.artifacts);
      p.outro(`${green('Done.')} The server stays on build ${journal.to}.`);
      return;
    }
    await stopOrAsk(server, readState(server)?.pid);
    const { kept } = await task('Going back', () => rollback(server), `Build ${from} restored`);
    if (kept) p.log.warn(`Some files exist twice, so the new ones were kept in\n${kept}`);
    rememberServer(server.artifacts);
    p.outro(`${green('Done.')} You can start your server again.`);
  });
}

// ---- helpers -------------------------------------------------------------------------
/** Servers whose artifacts folder is missing, because an update was interrupted at that moment. */
function lostServers(root: string): Server[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(root, TOOL_DIR));
  } catch {}
  return names
    .map((name) => ({ root, artifacts: path.join(root, name), os: currentOs() }))
    .filter((s) => pendingJournal(s) && !fs.existsSync(s.artifacts));
}

/** Accepts a server folder or an artifacts folder, like findServer, and also finds lost servers. */
function locate(input: string): Server[] {
  const dir = expandPath(input);
  const lost = [...lostServers(dir), ...lostServers(path.dirname(dir)).filter((s) => s.artifacts === dir)];
  return [...serversIn(dir, currentOs()), ...lost];
}

function locateOne(input: string): Server | null {
  const all = locate(input);
  return all.length === 1 ? all[0]! : findServer(input, currentOs());
}

const artifactsOf = (exe: string) =>
  currentOs() === 'windows' ? path.dirname(exe) : exe.replace(/\/alpine\/opt\/cfx-server\/.*$/, '');

/** The server folder, or the artifacts folder when several servers share one. */
const title = (server: Server) =>
  serversIn(server.root, server.os).length > 1 || path.basename(server.artifacts).toLowerCase() !== 'artifacts'
    ? server.artifacts : server.root;

const key = (server: Server) => {
  let real = server.artifacts;
  try {
    real = fs.realpathSync.native(real);
  } catch {}
  return server.os === 'windows' ? real.toLowerCase() : real;
};

/** The next start overwrites the log, but it says why the new build failed. */
function keepLog(server: Server) {
  try {
    fs.renameSync(logFile(server), logFile(server).replace(/\.log$/, '.failed.log'));
  } catch {}
}
