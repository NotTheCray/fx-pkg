import * as p from '@clack/prompts';
import { Cancelled } from './builds.js';
import { brokenReason, GAME_NAMES, loadBroken } from './cfx.js';
import { chooseSteps, findCandidates, gameStep, startStep, stopWarnings, title, type Choice } from './choose.js';
import { prepare, previousBuild, type Previous } from './previous.js';
import { leaveArtifacts, replaceBuild, undisturbed } from './replace.js';
import { lock } from './swap.js';
import { ask, BACK, bold, currentRow, dim, flow, green, onInterrupt, quit, SKIP, task, wipeTo } from './ui.js';

export async function rollbackCommand(): Promise<typeof BACK | void> {
  const firstRow = currentRow();
  // Going back has to work without a connection too, so this is only nice to have.
  const broken = loadBroken().catch(() => []);
  const search = await findCandidates();

  const a: Choice = {};
  const chosen = () => a.chosen!;
  let previous!: Previous;
  const installed = () => chosen().build ?? 'unknown';

  const result = await flow([
    ...chooseSteps(a, search, {
      message: 'Which server do you want to roll back?',
      hint: ({ server }) => {
        const build = previousBuild(server)?.build;
        return build ? `previous build ${build}` : 'no backup';
      },
      changed: () => { a.start = undefined; },
    }),
    gameStep(a),
    async () => {
      const { server, procs } = chosen();
      const found = previousBuild(server);
      p.note(
        [
          `Game       ${GAME_NAMES[a.game!]}`,
          `Installed  ${bold(String(installed()))}`,
          `Previous   ${found ? `${found.build}  ${dim('from your backup')}` : dim('none')}`,
          `Status     ${procs.length ? green('running') : dim('stopped')}`,
        ].join('\n'),
        title(server),
      );
      if (!found) {
        p.log.info(`There is no previous build to go back to.\nTo install an older one, run ${bold('fx-pkg update')} and choose "Pick another build".`);
        p.outro('Nothing to do.');
        process.exit(0);
      }
      previous = found;
      const reason = brokenReason(await broken, previous.build);
      if (reason !== undefined) p.log.warn(`Build ${previous.build} is reported broken: ${reason}`);
      return SKIP;
    },
    async () => {
      const { names } = previous.tx;
      if (!names.length) return SKIP;
      const has = (file: string) => names.some((name) => name.endsWith(file));
      const date = previous.savedAt!.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
      p.log.warn(
        [
          `txAdmin converted its data for build ${installed()}. Build ${previous.build} needs the copy from ${date}.`,
          ...(has('playersDB.json') ? ['Bans, warnings and whitelist entries since then will be missing.'] : []),
          ...(has('config.json') ? ['txAdmin settings since then will be missing.'] : []),
          'The newer files stay next to them.',
        ].join('\n'),
      );
      const use = await ask<boolean>(p.confirm, { message: 'Use the older txAdmin data?', initialValue: false });
      if (use === BACK) return BACK;
      if (!use) quit();
    },
    startStep(a),
    async () => {
      const { build } = chosen();
      p.log.warn(
        [
          `Your ${previous.tx.names.length ? '' : 'txData, '}resources and configs stay as they are now.`,
          ...stopWarnings(chosen(), search.found),
          ...(!previous.hasTxCopy && build && previous.build < build
            ? ['This is an older build. Its txAdmin may not be able to read your current txAdmin data.'] : []),
        ].join('\n'),
      );
      const go = await ask<boolean>(p.confirm, { message: `Go back ${installed()} -> ${previous.build} now?` });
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
  const abort = new AbortController();
  let ready: Awaited<ReturnType<typeof prepare>>;
  try {
    ready = await onInterrupt(() => abort.abort(new Cancelled()), () =>
      task(`Getting build ${previous.build} ready`, () => prepare(server, previous, abort.signal), `Build ${previous.build} is ready`));
  } catch (error) {
    if (error instanceof Cancelled) quit();
    throw error;
  }
  await undisturbed(() => replaceBuild(server, {
    kind: 'rollback', game: a.game!, from: build, to: previous.build, start: a.start, restore: previous.tx, ...ready,
  }));
}
