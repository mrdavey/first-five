import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { playScoredQueue } from '../../src/campaign/queue.ts';
import { priorPlays } from '../../src/campaign/lessons.ts';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import type { AttemptRecord, PlayConcurrency, Scenario } from '../../src/contracts/index.ts';

const example = RUN_EXAMPLES.completed;
const source = example.attempts.find(attempt => attempt.id === 'attempt_help')!;

test('Auto grows beyond five, yields to pressure and slow input, and manual limits ignore probes', async t => {
  t.mock.method(performance, 'now', () => 0); // Equal play durations across simulated widths.
  const scenarios: Scenario[] = Array.from({ length: 90 }, (_, i) => ({
    ...example.scenarios[2]!, id: `scenario_${i}`,
  }));
  for (const mode of ['grow', 'pressure', 'latency', 'manual', 'one'] as const) {
    const widths: number[] = [];
    let active = 0;
    const concurrency: PlayConcurrency = mode === 'manual' ? 8 : mode === 'one' ? 1 : 'auto';
    await playScoredQueue(scenarios, concurrency, new AbortController().signal, async scenario => {
      widths.push(++active);
      const delay = mode === 'latency' && active >= 3 ? 4000 : 20;
      // When a slow worker finishes after a fast sibling, its sample still belongs to this group.
      await setImmediate();
      active--;
      return { ...source, scenarioId: scenario.id, events: [{ ...source.events[0]!, observationToInputMs: delay }] };
    }, async () => {
      assert.equal(concurrency, 'auto');
      return mode !== 'pressure' || widths.length < 22;
    });
    assert.equal(widths.length, scenarios.length);
    assert.equal(active, 0);
    const peak = Math.max(...widths);
    if (mode === 'grow') assert.ok(peak > 5);
    if (mode === 'pressure') {
      assert.ok(peak > 1);
      assert.equal(Math.max(...widths.slice(-12)), 1);
    }
    if (mode === 'latency') assert.ok(peak <= 4 && peak >= 3);
    if (mode === 'manual') assert.equal(peak, 8);
    if (mode === 'one') assert.equal(peak, 1);
  }
});

test('a failed checkpoint stops admissions and drains siblings before returning the error', async () => {
  const started: string[] = [];
  const flushed: string[] = [];
  await assert.rejects(playScoredQueue(example.scenarios, 2, new AbortController().signal, async (scenario, signal) => {
    started.push(scenario.id);
    if (started.length === 1) throw new Error('Cannot write checkpoint');
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    await setImmediate();
    flushed.push(scenario.id);
    return source;
  }, async () => true), /Cannot write checkpoint/);
  assert.equal(started.length, 2);
  assert.deepEqual(flushed, started.slice(1));
});

test('later plays get distinct observations from finished attempts with relevant evidence first', () => {
  const target = example.scenarios.at(-1)!;
  const attempts: AttemptRecord[] = [
    { ...source, outcome: undefined },
    { ...source, outcome: { ...source.outcome!, stopReason: 'model-error', observedOutcome: 'Provider unavailable' } },
    source, source,
  ];
  const hints = priorPlays({ ...example, attempts }, target);
  assert.equal(hints.length, 1);
  assert.deepEqual(hints[0]?.action, source.events[0]?.action);
  assert.equal(hints[0]?.change, source.events[0]?.observedChange);
  assert.equal(hints[0]?.observed, source.outcome?.observedOutcome);
  assert.deepEqual(priorPlays({ ...example, attempts: [] }, target), []);
});

test('Auto admits two plays before the first result only when the initial resource probe permits', async () => {
  for (const headroom of [true, false]) {
    const first = Promise.withResolvers<void>();
    const starts: string[] = [];
    const work = playScoredQueue(example.scenarios.slice(0, 2), 'auto', new AbortController().signal, async scenario => {
      starts.push(scenario.id);
      await first.promise;
      return source;
    }, async () => headroom);
    await setImmediate();
    assert.equal(starts.length, headroom ? 2 : 1);
    first.resolve();
    await work;
  }
});

test('adaptive admissions finish a baseline then plan only the number of available worker slots', async () => {
  let completed = 0, planned = 0;
  const groups: Array<[number, number]> = [];
  await playScoredQueue({
    count: 7,
    async plan(count) {
      groups.push([count, completed]);
      return Array.from({ length: count }, () => ({ ...example.scenarios[2]!, id: `scenario_slot_${++planned}` as const }));
    },
  }, 3, new AbortController().signal, async scenario => {
    await setImmediate();
    completed++;
    return { ...source, scenarioId: scenario.id };
  }, async () => true);
  assert.deepEqual(groups.slice(0, 2), [[1, 0], [3, 1]]);
  assert.equal(completed, 7);
  assert.ok(groups.every(([n]) => n <= 3));
});
