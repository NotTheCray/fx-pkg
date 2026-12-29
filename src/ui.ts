import * as p from '@clack/prompts';
import { PassThrough } from 'node:stream';
import { styleText } from 'node:util';

export const dim = (s: string) => styleText('dim', s);
export const bold = (s: string) => styleText('bold', s);
export const cyan = (s: string) => styleText('cyan', s);
export const green = (s: string) => styleText('green', s);
export const yellow = (s: string) => styleText('yellow', s);
export const red = (s: string) => styleText('red', s);

export const BACK = Symbol('back');
export const SKIP = Symbol('skip');
export type Step = () => Promise<typeof BACK | typeof SKIP | void>;

// ---- keyboard ----------------------------------------------------------------
// On Windows, clack loses a keystroke after Esc because it stops and restarts stdin
// between prompts. So stdin is read once here and the prompts get their own stream.
const keys: PassThrough & { isTTY: boolean; setRawMode: () => unknown } = Object.assign(new PassThrough(), {
  isTTY: true,
  setRawMode: () => keys,
});
let asking = false;
let interrupt: () => void = () => quit();

let lastKey: string | undefined;
let answered = false;
keys.on('keypress', (_: unknown, key?: { name?: string; ctrl?: boolean }) => {
  lastKey = key?.name;
  answered = lastKey === 'return' || lastKey === 'escape' || (!!key?.ctrl && lastKey === 'c');
});

function onData(chunk: Buffer) {
  if (asking) keys.write(chunk);
  else if (chunk.includes(3)) interrupt();
}

// Track the cursor row, so going back can wipe the questions it returns past.
let row = 0;
export const currentRow = () => row;
export function wipeTo(target: number) {
  if (row > target) process.stdout.write(`\x1b[${row - target}A`);
  process.stdout.write('\r\x1b[J');
}

export function openTerminal() {
  const write = process.stdout.write.bind(process.stdout) as (...a: unknown[]) => boolean;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    for (const [m, n, dir] of String(chunk).matchAll(/\n|\x1b\[(\d*)([AB])/g)) {
      row += m === '\n' ? 1 : (Number(n) || 1) * (dir === 'A' ? -1 : 1);
    }
    return write(chunk, ...rest);
  }) as typeof process.stdout.write;
  // A closed window or lost SSH session. Work that is underway finishes, but nobody can answer questions.
  process.stdout.on('error', () => {});
  process.stdin.on('error', closed).on('end', closed);
  listen();
}

let terminalClosed = false;
function closed() {
  terminalClosed = true;
  if (asking) process.exit(1);
}

function listen() {
  if (terminalClosed) return;
  process.stdin.setRawMode(true);
  process.stdin.on('data', onData);
  process.stdin.resume();
}

/** Hands the real terminal to another program, for example so sudo can ask for a password. */
export async function withTerminal<T>(fn: () => Promise<T>): Promise<T> {
  process.stdin.off('data', onData);
  process.stdin.setRawMode(false);
  process.stdin.pause();
  // Ctrl+C is a real signal now. It is meant for the other program and must not end this one.
  const ignore = () => {};
  process.on('SIGINT', ignore);
  try {
    return await fn();
  } finally {
    process.off('SIGINT', ignore);
    listen();
  }
}

/** While fn runs, Ctrl+C calls the handler instead of quitting. */
export async function onInterrupt<T>(handler: () => void, fn: () => Promise<T>): Promise<T> {
  const previous = interrupt;
  interrupt = handler;
  try {
    return await fn();
  } finally {
    interrupt = previous;
  }
}

export function quit(message = 'Cancelled. Nothing was changed.'): never {
  p.cancel(message);
  process.exit(0);
}

// ---- questions ---------------------------------------------------------------
type Prompt<O, T> = (opts: O) => Promise<T | symbol>;

async function prompt<O extends object, T>(kind: Prompt<O, T>, opts: O): Promise<T | symbol> {
  if (terminalClosed) process.exit(1);
  asking = true;
  try {
    // Assigning instead of spreading keeps the live message getter from ask().
    return await kind(Object.assign(opts, { input: keys }));
  } finally {
    asking = false;
  }
}

let canGoBack = false;

/** Asks one question. Returns BACK on Esc. The key hint disappears once it is answered. */
export async function ask<T>(
  kind: (opts: any) => Promise<T | symbol>,
  { message, ...opts }: { message: string; [key: string]: unknown },
): Promise<T | typeof BACK> {
  lastKey = undefined;
  answered = false;
  const hint = dim(canGoBack ? 'Esc = back' : 'Esc = quit');
  const answer = await prompt(kind, {
    ...opts,
    get message() {
      const done = answered || ((kind as unknown) === p.confirm && (lastKey === 'y' || lastKey === 'n'));
      return done ? message : `${message}  ${hint}`;
    },
  });
  if (!p.isCancel(answer)) return answer as T;
  return lastKey === 'escape' ? BACK : quit();
}

/** Runs questions in order. A step that returns BACK reopens the last question that was shown. */
export async function flow(steps: Step[]): Promise<typeof BACK | void> {
  const shown: { i: number; start: number }[] = [];
  const nested = canGoBack; // opened from the menu, which Esc can return to
  try {
    for (let i = 0; i < steps.length; ) {
      const start = row;
      canGoBack = nested || shown.length > 0;
      const result = await steps[i]!();
      if (result === BACK) {
        const previous = shown.pop();
        wipeTo(previous?.start ?? start);
        if (!previous) return BACK;
        i = previous.i;
        continue;
      }
      if (result !== SKIP) shown.push({ i, start });
      i++;
    }
  } finally {
    canGoBack = nested;
  }
}

/** A question after work has started. There is no way back, so Esc and Ctrl+C pick the fallback. */
export async function decide<T>(
  kind: (opts: any) => Promise<T | symbol>,
  opts: { message: string; [key: string]: unknown },
  fallback: T,
): Promise<T> {
  const answer = await prompt(kind, opts);
  return p.isCancel(answer) ? fallback : (answer as T);
}

// ---- work in progress --------------------------------------------------------
// clack's own spinner exits the process on Ctrl+C and takes over stdin, so this is a small one.
const FRAMES = p.unicode ? ['◒', '◐', '◓', '◑'] : ['-', '\\', '|', '/'];

export async function task<T>(
  label: string,
  fn: (update: (label: string) => void) => Promise<T>,
  done: string | ((result: T) => string),
): Promise<T> {
  let text = label;
  let frame = 0;
  const line = (symbol: string, s: string) => process.stdout.write(`\r\x1b[2K${symbol}  ${s}`);
  const draw = () => line(styleText('magenta', FRAMES[frame++ % FRAMES.length]!), fit(text));
  process.stdout.write(`${styleText('gray', p.S_BAR)}\n\x1b[?25l`);
  draw();
  const timer = setInterval(draw, 90);
  try {
    const result = await fn((s) => { text = s; });
    line(green(p.S_STEP_SUBMIT), `${typeof done === 'string' ? done : done(result)}\n`);
    return result;
  } catch (error) {
    line(red(p.S_STEP_ERROR), `${label}\n`);
    throw error;
  } finally {
    clearInterval(timer);
    process.stdout.write('\x1b[?25h');
  }
}

/** Keeps the line shorter than the window, otherwise redrawing it would leave copies behind. */
function fit(s: string) {
  const max = (process.stdout.columns || 80) - 5;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function bar(part: number, width = 24) {
  const full = Math.round(Math.min(1, Math.max(0, part)) * width);
  return p.unicode ? '━'.repeat(full) + '─'.repeat(width - full) : '#'.repeat(full) + '-'.repeat(width - full);
}
