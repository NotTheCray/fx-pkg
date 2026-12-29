import assert from 'node:assert/strict';
import test from 'node:test';
import { BACK, flow, SKIP } from '../src/ui.js';

test('going back skips questions that were not shown', async () => {
  const log: string[] = [];
  let backs = 1;
  await flow([
    async () => { log.push('a'); },
    async () => { log.push('skipped'); return SKIP; },
    async () => { log.push('b'); if (backs-- > 0) return BACK; },
  ]);
  assert.deepEqual(log, ['a', 'skipped', 'b', 'a', 'skipped', 'b']);
});

test('going back from the first question leaves the flow', async () => {
  assert.equal(await flow([async () => SKIP, async () => BACK]), BACK);
});
