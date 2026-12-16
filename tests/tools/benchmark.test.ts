import assert from 'node:assert/strict';
import test from 'node:test';
// @ts-expect-error The standalone Node benchmark is plain JavaScript.
import { schedule } from '../../tools/hybrid-probe/live-decisions.mjs';

test('live benchmark pairs each held-out seed across all routes and rotates execution order', () => {
  const rows = schedule();
  assert.equal(rows.length, 63);
  const warmup = rows.slice(0, 3);
  assert.ok(warmup.every((row: { warmup: boolean }) => row.warmup));
  const scored = rows.slice(3);
  for (let i = 0; i < scored.length; i += 3) {
    const block = scored.slice(i, i + 3);
    assert.equal(new Set(block.map((r: { trial: number }) => r.trial)).size, 1);
    assert.ok(block[0].trial > warmup[0].trial);
    assert.deepEqual(new Set(block.map((r: { arm: string }) => r.arm)), new Set(['full', '500', '1000']));
    if (i) assert.notEqual(block[0].arm, scored[i - 3].arm);
  }
});
