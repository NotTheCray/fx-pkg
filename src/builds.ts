import * as p from '@clack/prompts';
import fs from 'node:fs';
import path from 'node:path';
import { brokenReason, buildsBehind, type Build, type Catalog } from './cfx.js';
import { download, unpack } from './download.js';
import { readBuild, toolPath, type Server } from './server.js';
import { giveTo, ownerOf, stagingDir } from './swap.js';
import { ask, BACK, bar, dim, onInterrupt, SKIP, task, yellow, type Step } from './ui.js';

export function behindText(catalog: Catalog, from: number, to: number) {
  const n = buildsBehind(catalog.ids, from, to);
  if (n === null) return 'too far behind to count';
  return n === 0 ? 'up to date' : `${n} build${n === 1 ? '' : 's'} behind`;
}

export interface BuildAnswer {
  channel?: number | 'other';
  build?: Build;
}

/** Three questions that end with the chosen build in a.build. */
export function buildSteps(a: BuildAnswer, catalog: () => Catalog, current: () => number | null): Step[] {
  return [
    async () => {
      const { recommended, latest, builds } = catalog();
      const now = current() ?? 0;
      const options: { value: number | 'other'; label: string; hint?: string }[] = [];
      if (recommended.id > now) options.push({ value: recommended.id, label: `Recommended  ${recommended.id}`, hint: 'the safe choice' });
      if (latest.id > now && latest.id !== recommended.id) {
        options.push({ value: latest.id, label: `Latest       ${latest.id}`, hint: 'newest, less tested' });
      }
      if (builds.some((b) => b.id !== now)) options.push({ value: 'other', label: 'Pick another build' });
      const pick = await ask<number | 'other'>(p.select, { message: 'Which build?', options, initialValue: a.channel });
      if (pick === BACK) return BACK;
      a.channel = pick;
      if (pick !== 'other') a.build = builds.find((b) => b.id === pick);
    },
    async () => {
      if (a.channel !== 'other') return SKIP;
      const { builds, broken } = catalog();
      const now = current();
      const pick = await ask<number>(p.select, {
        message: 'Pick a build',
        maxItems: 8,
        initialValue: a.build?.id,
        options: builds.filter((b) => b.id !== now).map(({ id }) => {
          const reason = brokenReason(broken, id);
          return {
            value: id,
            label: reason === undefined ? String(id) : `${id}  ${yellow('reported broken')}`,
            hint: reason ?? (now && id < now ? 'downgrade' : undefined),
          };
        }),
      });
      if (pick === BACK) return BACK;
      a.build = builds.find((b) => b.id === pick);
    },
    async () => {
      const id = a.build!.id;
      const reason = brokenReason(catalog().broken, id);
      if (reason === undefined) return SKIP;
      p.log.warn(`Build ${id} is reported broken: ${reason}`);
      const use = await ask<boolean>(p.confirm, { message: 'Use it anyway?', initialValue: false });
      if (use !== true) return BACK;
    },
  ];
}

export class Cancelled extends Error {}

const NEEDED_BYTES = 800 * 1024 * 1024;

/** Downloads and unpacks into the staging folder. The server itself is not touched yet. */
export async function fetchBuild(server: Server, build: Build) {
  const { bavail, bsize } = fs.statfsSync(server.root);
  if (bavail * bsize < NEEDED_BYTES) throw new Error('There is not enough free disk space. fx-pkg needs about 800 MB.');

  const staging = stagingDir(server);
  const archive = toolPath(server, path.basename(new URL(build.url).pathname));
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(archive), { recursive: true });

  const abort = new AbortController();
  try {
    await onInterrupt(() => abort.abort(new Cancelled()), async () => {
      const mb = (n: number) => Math.round(n / 1024 / 1024);
      let size = 0;
      await task(
        `Downloading build ${build.id}`,
        (update) =>
          download(build.url, archive, {
            signal: abort.signal,
            onProgress: (done, total) => {
              size = done;
              update(total
                ? `${bar(done / total)}  Downloading build ${build.id}  ${mb(done)}/${mb(total)} MB`
                : `Downloading build ${build.id}  ${mb(done)} MB`);
            },
          }),
        () => `Downloaded build ${build.id} ${dim(`(${mb(size)} MB)`)}`,
      );
      await task('Unpacking', async () => {
        await unpack(archive, staging, server.os, abort.signal);
        const found = readBuild(staging, server.os);
        if (found !== build.id) throw new Error(`The download is not build ${build.id}${found ? ` but ${found}` : ''}. Nothing was changed.`);
        if (fs.existsSync(server.artifacts)) giveTo(ownerOf(server), staging);
      }, 'Unpacked');
    });
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5 });
    throw abort.signal.aborted ? new Cancelled() : error;
  } finally {
    fs.rmSync(archive, { force: true });
  }
}
