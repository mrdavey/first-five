import assert from 'node:assert/strict';
import test from 'node:test';
// @ts-expect-error The standalone Node benchmark is plain JavaScript.
import { schedule, summarize } from '../../tools/hybrid-probe/live-decisions.mjs';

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


test('paired summaries retain failed trials and missing outcomes in their scheduled denominators', () => {
  const protocol = { rows: schedule(2), rounds: 1, games: ['relay-b'] };
  const base = { trial: 10000, game: 'relay-b', reached: 1, detected: false, missedReachedDefect: true,
    falseFindings: 0, phase: 'investigating', seeds: [1, 2, 3], fixtures: 'hash', machine: ['host'], chrome: '158',
    stops: ['completed'], modelSamples: [100, 200], ruleSamples: [] };
  const rows = [{ ...base, arm: 'full' }, { ...base, arm: '500' }, { ...base, arm: '1000' },
    { arm: 'full', game: 'relay-b', trial: 10001, phase: 'failed' }, { ...base, arm: '500', warmup: true }];
  const [full, short] = summarize(protocol, rows);
  assert.deepEqual([full.scheduled, full.recorded, full.paired, full.failed, full.unaudited], [2, 2, 1, 1, 1]);
  assert.deepEqual([short.scheduled, short.recorded, short.missing, short.missedReachedDefects], [2, 1, 1, 1]);
  assert.deepEqual(full.modelLatencyMs, { count: 2, median: 150, p95: 200 });
  assert.deepEqual(full.ruleLatencyMs, { count: 0, median: null, p95: null });
});
