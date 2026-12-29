import * as p from '@clack/prompts';
import fs from 'node:fs';
import path from 'node:path';
import { GAME_NAMES, type Game } from './cfx.js';
import {
  killServer, logFile, startLabel, startMethods, startServer, stopMethod, stopServer, waitUntilGone, waitUntilUp,
  type Health, type StartMethod, type StopMethod,
} from './launch.js';
import { allServerProcesses, belongingTo, outermost, type Proc } from './processes.js';
import { readBuild, readState, rememberServer, writeState, type Manifest, type Server } from './server.js';
import { isRoot } from './service.js';
import {
  changedFiles, commit, InUse, lock, pendingJournal, rollback, stagingDir, swap, type Journal, type Kind, type TxCopy,
} from './swap.js';
import { ask, BACK, bold, decide, green, onInterrupt, quit, red, task, yellow } from './ui.js';

/** Which build to switch to. */
export interface Target {
  kind: Kind;
  game: Game;
  from: number | null;
  to: number;
  start?: StartMethod;
  files?: Manifest | null;
  reuse?: string;
  restore?: TxCopy;
}

/** What one update or rollback has to remember while it runs. */
interface Run {
  server: Server;
  kind: Kind;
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
/** From here on, stopping halfway would help nobody. Ctrl+C still works inside questions. */
export async function undisturbed(fn: () => Promise<void>) {
  const ignore = () => {};
  process.on('SIGHUP', ignore); // a lost SSH session
  await onInterrupt(ignore, fn);
}

/** Windows cannot rename a folder that a terminal is in. */
export function leaveArtifacts(server: Server) {
  const inside = path.relative(server.artifacts, process.cwd());
  if (server.os !== 'windows' || inside.startsWith('..') || path.isAbsolute(inside)) return;
  throw new Error(`Your terminal is inside the artifacts folder, and Windows cannot replace it like that.\nRun this first: cd /d "${server.root}"`);
}

// ---- the actual switch -----------------------------------------------------------
const failed = (kind: Kind) => (kind === 'update' ? 'Update failed' : 'Rollback failed');

export async function replaceBuild(server: Server, target: Target) {
  const { kind, game, from, to, start, files, reuse, restore } = target;
  const state = readState(server);
  const { how, procs } = await stopOrAsk(server, state?.pid);
  const run: Run = {
    server, kind, game, from, to, how, start, wasRunning: procs.length > 0, ports: [...new Set(procs.flatMap((x) => x.ports ?? []))],
  };
  // If someone replaced the build by hand, the saved file list belongs to a different one.
  const before = state && state.build === from ? state.files : null;

  let journal: Journal;
  while (true) {
    try {
      journal = await task(`Backing up build ${from ?? ''}`, () => swap(server, { kind, game, from, to, before, files, reuse, restore }), `Build ${from ?? ''} backed up`);
      break;
    } catch (error) {
      p.log.error((error as Error).message);
      const untouched = !fs.existsSync(path.join(server.root, pendingJournal(server)?.backup ?? '?'));
      if (error instanceof InUse && untouched) {
        const again = await decide(p.confirm, {
          message: 'Close every window that is open in this folder, for example the old server window. Then try again',
          active: 'Try again', inactive: `Cancel the ${kind}`,
        }, false);
        if (again) continue;
      }
      if (pendingJournal(server)) await task('Going back', () => rollback(server),
        kind === 'update' ? 'Your old build is still in place' : `Build ${from ?? ''} is still in place`);
      if (run.wasRunning) await bringUp(run);
      p.outro(red(`The ${kind} did not work.`));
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
          { value: 'back', label: `${kind === 'update' ? 'Go back' : 'Return'} to build ${from ?? 'before'}` },
          { value: 'keep', label: kind === 'update' ? 'Keep the new build' : `Keep build ${to}`, hint: 'if you know that it works' },
        ],
      }, 'later');
      if (next === 'later') {
        p.outro(`The ${kind} is not finished. Run ${bold(`fx-pkg ${kind}`)} again to keep or undo it.`);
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
  if (kind === 'rollback') p.log.info(`Build ${from ?? 'before'} stays as a backup. Run ${bold('fx-pkg rollback')} again to return to it.`);
  rememberServer(server.artifacts);
  p.outro(`${green('Done.')} ${GAME_NAMES[game]} is now on build ${bold(String(to))}.`);
}

/** Files inside the build's own folders cannot move along, because they may not fit the new one. */
function tellAboutBackup(server: Server, journal: Journal, before: Manifest | null) {
  const backup = journal.link ? path.resolve(server.root, journal.link.old) : path.join(server.root, journal.backup);
  if (!before) {
    const old = journal.kind === 'rollback' ? `build ${journal.from ?? 'before'}` : 'the old build';
    p.log.info(`fx-pkg did not install ${old}, so it cannot tell if you changed files in it.\nIf you did, they are in ${backup}\nThat folder is never deleted for you.`);
    return;
  }
  const changed = changedFiles(backup, before);
  if (!changed.length) return;
  const some = changed.slice(0, 5).join(', ') + (changed.length > 5 ? ` and ${changed.length - 5} more` : '');
  p.log.warn(`You had changed files that belong to the build: ${some}\n${journal.kind === 'rollback' ? `Build ${journal.to}` : 'The new build'} has its own. Yours are in ${backup}`);
}

const tellAboutTxFiles = (kept: string[], build: number) => {
  if (kept.length) p.log.info(`What txAdmin saved while build ${build} was in place is in\n${kept.join('\n')}`);
};

async function goBack(run: Run) {
  const { server, kind, wasRunning } = run;
  const from = run.from ?? 'before';
  process.exitCode = 1;
  // systemd would keep restarting the broken build, even if no process is there right now.
  if (run.start?.kind === 'service') await stopServer(run.start, []).catch(() => {});
  await stopOrAsk(server, run.pid);
  keepLog(server);
  const setBack = !!pendingJournal(server)?.restored?.length;
  const { kept, restoredTxFiles, keptTxFiles } = await task(`${kind === 'update' ? 'Going back' : 'Returning'} to build ${from}`, () => rollback(server), `Build ${from} restored`);
  if (setBack) p.log.info('Your current txAdmin data is back as well.');
  else if (restoredTxFiles.length) p.log.info('txAdmin had converted its data for the new build, so that was restored as well.');
  tellAboutTxFiles(keptTxFiles, run.to);
  if (kept) p.log.warn(`Some files exist twice, so the new ones were kept in\n${kept}`);
  if (!wasRunning) {
    p.outro(`${yellow(`${failed(kind)}.`)} Build ${from} is back in place.`);
    return;
  }
  const { result } = await bringUp(run);
  const state = readState(server);
  if (state && run.pid) writeState(server, { ...state, pid: run.pid });
  p.outro(result === 'up'
    ? `${yellow(`${failed(kind)}, but your server is back`)} on build ${from}.`
    : `${red(`${failed(kind)}.`)} Build ${from} is back, but fx-pkg could not see it running. Please check your server.`);
}

// ---- stop ----------------------------------------------------------------------------
/** Stops the server, or gets the user to do it. Never kills anything without asking. */
async function stopOrAsk(server: Server, ownPid?: number): Promise<{ how: StopMethod; procs: Proc[] }> {
  const look = async () => belongingTo(server.artifacts, (await allServerProcesses(server.os)).procs, server.os);
  const procs = await look();
  const how = stopMethod(procs, server.os, ownPid);
  if (how.kind === 'none') return { how, procs };

  const giveUp = (): never => {
    const journal = pendingJournal(server);
    if (journal) {
      const kind = journal.kind ?? 'update';
      return quit(`Stopped. Run "fx-pkg ${kind}" again to finish or undo the ${kind}.`);
    }
    fs.rmSync(stagingDir(server), { recursive: true, force: true, maxRetries: 5 });
    return quit('Cancelled. Your server is still on the same build.');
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

export const startQuestion = (server: Server, options: StartMethod[]) => ({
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

// ---- unfinished updates and rollbacks ------------------------------------------------------------
export async function recover(server: Server): Promise<typeof BACK | void> {
  const { root } = server;
  const journal = pendingJournal(server)!;
  const from = journal.from ?? 'before';
  const isRollback = journal.kind === 'rollback';
  const inPlace = readBuild(server.artifacts, server.os) === journal.to;
  // fx-pkg 1.0.x did not note when it was done.
  const complete = inPlace
    && (journal.kind ? !!journal.done : journal.own.every((n) => !fs.existsSync(path.join(root, journal.backup, n))));
  p.log.warn(isRollback ? `Going back to build ${journal.to} was interrupted.` : `The update to build ${journal.to} was interrupted.`);
  if (journal.restored?.length) {
    p.log.info(`If you return to build ${from}, its txAdmin data comes back too. Bans, warnings and settings since then\nare then missing, but fx-pkg keeps a copy of them.`);
  }
  const pick = await ask<string>(p.select, {
    message: 'What do you want to do?',
    options: [
      { value: 'back', label: `${isRollback ? 'Return' : 'Go back'} to build ${from}`, hint: 'your files come back too' },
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
    const { kept, keptTxFiles } = await task('Going back', () => rollback(server), `Build ${from} restored`);
    if (kept) p.log.warn(`Some files exist twice, so the new ones were kept in\n${kept}`);
    tellAboutTxFiles(keptTxFiles, journal.to);
    rememberServer(server.artifacts);
    p.outro(`${green('Done.')} You can start your server again.`);
  });
}

/** The next start overwrites the log, but it says why the new build failed. */
function keepLog(server: Server) {
  try {
    fs.renameSync(logFile(server), logFile(server).replace(/\.log$/, '.failed.log'));
  } catch {}
}
