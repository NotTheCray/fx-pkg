#!/usr/bin/env node
import * as p from '@clack/prompts';
import fs from 'node:fs';
import { styleText } from 'node:util';
import type { Game } from './cfx.js';
import { install } from './install.js';
import { rollbackCommand } from './rollback.js';
import { update } from './update.js';
import { ask, BACK, bold, dim, flow, openTerminal, quit } from './ui.js';

const HELP = `
  ${bold('fx-pkg')}  install and update FiveM and RedM servers

  fx-pkg                       show the menu
  fx-pkg install [fivem|redm]  install a new server
  fx-pkg update                update a server
  fx-pkg rollback              go back to the previous build

  -h, --help                   show this help
  -v, --version                show the version

  Esc goes back one step, Ctrl+C quits.
`;

const args = process.argv.slice(2);
const [command, game, ...rest] = args;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (args.includes('-h') || args.includes('--help') || command === 'help') {
  console.log(HELP);
  process.exit(0);
}
if (args.includes('-v') || args.includes('--version')) {
  console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  process.exit(0);
}
const valid =
  !rest.length &&
  (command === undefined ||
    (command === 'install' && (game === undefined || game === 'fivem' || game === 'redm')) ||
    ((command === 'update' || command === 'rollback') && game === undefined));
if (!valid) fail(`Unknown command: ${args.join(' ')}\n${HELP}`);
if (process.platform !== 'win32' && process.platform !== 'linux') fail('FXServer only runs on Windows and Linux.');
if (process.platform === 'linux' && process.arch !== 'x64') fail('FXServer needs a 64-bit Intel or AMD machine.');
if (!process.stdin.isTTY || !process.stdout.isTTY) fail('fx-pkg asks questions, so it needs an interactive terminal.');

const commands = { install: () => install(game as Game | undefined), update, rollback: rollbackCommand };

openTerminal();
console.log();
p.intro(`${styleText(['bgCyan', 'black'], ' fx-pkg ')} ${dim(process.platform === 'win32' ? 'Windows' : 'Linux')}`);
try {
  if (command) {
    // Started directly, so there is no menu to go back to.
    if ((await commands[command as keyof typeof commands]()) === BACK) quit();
  } else {
    let choice: keyof typeof commands | undefined;
    await flow([
      async () => {
        const pick = await ask<keyof typeof commands>(p.select, {
          message: 'What do you want to do?',
          initialValue: choice,
          options: [
            { value: 'install', label: 'Install a new server' },
            { value: 'update', label: 'Update a server' },
            { value: 'rollback', label: 'Go back to the previous build' },
          ],
        });
        if (pick === BACK) quit();
        choice = pick;
      },
      () => commands[choice!](),
    ]);
  }
} catch (error) {
  p.log.error((error as Error).message);
  p.outro('Something went wrong.');
  process.exit(1);
}
process.exit(); // stdin stays open otherwise
