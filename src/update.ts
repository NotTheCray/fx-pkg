import * as p from '@clack/prompts';
import { behindText, buildSteps, Cancelled, fetchBuild, type BuildAnswer } from './builds.js';
import { GAME_NAMES } from './cfx.js';
import { chooseSteps, findCandidates, gameStep, startStep, stopWarnings, title, type Choice } from './choose.js';
import { loadBuilds } from './install.js';
import { leaveArtifacts, replaceBuild, undisturbed } from './replace.js';
import { currentOs, readState, txProfiles } from './server.js';
import { lock } from './swap.js';
import { ask, BACK, bold, currentRow, dim, flow, green, quit, SKIP, wipeTo } from './ui.js';

export async function update(): Promise<typeof BACK | void> {
  const firstRow = currentRow();
  const search = await findCandidates();
  const catalog = await loadBuilds(currentOs());

  const a: BuildAnswer & Choice = {};
  const chosen = () => a.chosen!;

  const result = await flow([
    ...chooseSteps(a, search, {
      message: 'Which server do you want to update?',
      hint: (c) => (c.build ? behindText(catalog, c.build, catalog.recommended.id) : undefined),
      changed: () => { a.channel = a.build = a.start = undefined; },
    }),
    gameStep(a),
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
    startStep(a),
    async () => {
      const { build, server } = chosen();
      const target = a.build!.id;
      const state = readState(server);
      p.log.warn(
        [
          'Updates can always go wrong.',
          'fx-pkg keeps your old build and switches back if the new one does not start.',
          ...stopWarnings(chosen(), search.found),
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
  await undisturbed(() => replaceBuild(server, {
    kind: 'update', game: a.game!, from: build, to: a.build!.id, start: a.start,
  }));
}
