import * as p from '@clack/prompts';
import fs from 'node:fs';
import path from 'node:path';
import { GAME_NAMES, type Game } from './cfx.js';
import { startMethods, stopMethod, type StartMethod } from './launch.js';
import { allServerProcesses, belongingTo, type Found, type Proc } from './processes.js';
import { currentOs, detectGame, expandPath, findServer, knownServers, readBuild, readState, serversIn, TOOL_DIR, type Server } from './server.js';
import { recover, startQuestion } from './replace.js';
import { pendingJournal } from './swap.js';
import { ask, BACK, dim, SKIP, task, type Step } from './ui.js';

export interface Candidate {
  server: Server;
  game: Game | null;
  build: number | null;
  procs: Proc[];
  interrupted: boolean;
}

/** Answers to the questions about the server. */
export interface Choice {
  pick?: number | 'other';
  typedPath?: string;
  chosen?: Candidate;
  game?: Game;
  start?: StartMethod;
}

export interface Search {
  candidates: Candidate[];
  found: Found;
  inspect(server: Server): Candidate;
}

export async function findCandidates(): Promise<Search> {
  const system = currentOs();
  let found: Found = { procs: [], hidden: 0 };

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
  return { candidates, found, inspect };
}

/** Ends with a server that has no unfinished update. */
export function chooseSteps(a: Choice, { candidates, inspect }: Search, opts: {
  message: string;
  hint(c: Candidate): string | undefined;
  /** Another server was picked, so later answers do not count anymore. */
  changed(): void;
}): Step[] {
  return [
    async () => {
      if (!candidates.length) {
        a.pick = 'other';
        return SKIP;
      }
      const pick = await ask<number | 'other'>(p.select, {
        message: opts.message,
        initialValue: a.pick,
        options: [
          ...candidates.map((c, i) => ({
            value: i,
            label: `${title(c.server)}  ${dim(`${c.game ? GAME_NAMES[c.game] : 'FXServer'} ${c.build ?? ''}`)}`,
            hint: c.interrupted ? `${pendingJournal(c.server)?.kind ?? 'update'} was interrupted` : opts.hint(c),
          })),
          { value: 'other', label: 'Another folder' },
        ],
      });
      if (pick === BACK) return BACK;
      if (pick !== a.pick) opts.changed();
      a.pick = pick;
      if (pick !== 'other') a.chosen = candidates[pick];
    },
    async () => {
      if (a.pick !== 'other') return SKIP;
      const typed = await ask<string>(p.text, {
        message: 'Path to your server',
        placeholder: currentOs() === 'windows' ? 'C:\\FXServer\\my-server' : '/opt/fxserver/my-server',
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
      if (typed !== a.typedPath) opts.changed();
      a.typedPath = typed;
      a.chosen = inspect(locateOne(typed)!);
    },
    async () => {
      if (!a.chosen!.interrupted) return SKIP;
      if ((await recover(a.chosen!.server)) === BACK) return BACK;
      process.exit();
    },
  ];
}

export function gameStep(a: Choice): Step {
  return async () => {
    if (a.chosen!.game) {
      a.game = a.chosen!.game!;
      return SKIP;
    }
    const pick = await ask<Game>(p.select, {
      message: 'Is this a FiveM or a RedM server?',
      initialValue: a.game,
      options: [{ value: 'fivem', label: 'FiveM' }, { value: 'redm', label: 'RedM' }],
    });
    if (pick === BACK) return BACK;
    a.game = pick;
  };
}

/** How the server runs now, which decides how fx-pkg can stop it. */
export const howItRuns = ({ server, procs }: Candidate) => stopMethod(procs, server.os, readState(server)?.pid);

export function startStep(a: Choice): Step {
  return async () => {
    // Asked now, so the server does not have to wait for an answer while it is offline.
    if (!a.chosen!.procs.length) return SKIP;
    const options = startMethods(a.chosen!.server, howItRuns(a.chosen!), readState(a.chosen!.server));
    if (options.length === 1) {
      a.start = options[0];
      return SKIP;
    }
    const pick = await ask<StartMethod>(p.select, startQuestion(a.chosen!.server, options));
    if (pick === BACK) return BACK;
    a.start = pick;
  };
}

/** What to know before the server gets stopped. */
export function stopWarnings({ procs, ...candidate }: Candidate, found: Found): string[] {
  const how = howItRuns({ procs, ...candidate });
  return [
    ...(procs.length ? ['Your server is running. Players will be disconnected.'] : []),
    ...(how.kind === 'manual' ? [`You have to stop and start it yourself, because ${how.reason}.`] : []),
    ...(!procs.length && found.hidden
      ? ['There is an FXServer in a container or from another user. If it is this one, stop it first.'] : []),
  ];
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
export const title = (server: Server) =>
  serversIn(server.root, server.os).length > 1 || path.basename(server.artifacts).toLowerCase() !== 'artifacts'
    ? server.artifacts : server.root;

const key = (server: Server) => {
  let real = server.artifacts;
  try {
    real = fs.realpathSync.native(real);
  } catch {}
  return server.os === 'windows' ? real.toLowerCase() : real;
};
