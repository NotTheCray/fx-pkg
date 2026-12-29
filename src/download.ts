import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { assertCfxUrl, type Fetch, type Os } from './cfx.js';

const STALL_MS = 30_000;

export async function download(
  url: string,
  file: string,
  opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void; fetcher?: Fetch } = {},
) {
  assertCfxUrl(url);
  const stalled = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, stalled.signal]) : stalled.signal;
  const stall = () => stalled.abort(new Error('The download stopped responding. Check your connection and try again.'));
  let timer = setTimeout(stall, STALL_MS);
  try {
    const response = await (opts.fetcher ?? fetch)(url, {
      signal,
      // Otherwise the server compresses the archive again and leaves out its size.
      headers: { 'accept-encoding': 'identity' },
    });
    if (response.url) assertCfxUrl(response.url); // after redirects
    if (!response.ok || !response.body) throw new Error(`The download failed, the server answered with ${response.status}.`);
    const total = response.headers.has('content-encoding') ? 0 : Number(response.headers.get('content-length')) || 0;
    let done = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _, next) {
        clearTimeout(timer);
        timer = setTimeout(stall, STALL_MS);
        done += chunk.length;
        opts.onProgress?.(done, total);
        next(null, chunk);
      },
    });
    await pipeline(response.body as ReadableStream, counter, createWriteStream(file), { signal });
    if (total && done !== total) throw new Error('The download is incomplete. Try again.');
  } catch (error) {
    await rm(file, { force: true });
    throw signal.aborted && signal.reason instanceof Error ? signal.reason : error;
  } finally {
    clearTimeout(timer);
  }
}

// Git and other tools put their own tar first in PATH, and those cannot read zip files.
const tar = (os: Os) =>
  os === 'windows' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

/** Whether this machine can unpack .7z builds. Only matters on Windows. */
export function canUnpack7z(os: Os) {
  if (os !== 'windows') return false;
  return /liblzma/.test(spawnSync(tar(os), ['--version'], { encoding: 'utf8', windowsHide: true }).stdout ?? '');
}

export async function unpack(archive: string, dir: string, os: Os, signal?: AbortSignal) {
  await mkdir(dir, { recursive: true });
  const args = os === 'windows' ? ['-xf', archive, '-C', dir] : ['--no-same-owner', '-xJf', archive, '-C', dir];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(tar(os), args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, signal });
    let errors = '';
    child.stderr!.on('data', (d) => { errors = (errors + d).slice(-2000); });
    child.on('error', (e: NodeJS.ErrnoException) =>
      reject(e.code === 'ENOENT' ? new Error('Could not find "tar". Install it and try again.') : e));
    child.on('close', (code) => {
      if (code === 0) return resolve();
      const hint = /xz/.test(errors) ? ' You may need to install "xz-utils".' : '';
      reject(new Error(`Could not unpack the build.${hint}\n${errors.trim()}`));
    });
  });
}
