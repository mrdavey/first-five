import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RUN_EXAMPLES, VIDEO_DISCOVERY_EXAMPLE } from '../../src/contracts/examples.ts';
import { mergeKnowledge, readDiscoveryVideo } from '../../src/contracts/index.ts';
import type { AttemptRecord, ActionEvent, RunRecord } from '../../src/contracts/index.ts';
import { discoveryKnowledge, discoveryLimits, firstSampleReady } from '../../src/campaign/discovery-review.ts';
import { ControlStudy } from '../../src/campaign/control-study.ts';
import { readBindings } from '../../src/campaign/playthrough.ts';
import type { CapturedObservation } from '../../src/contracts/index.ts';
import { controlList, lessons } from '../../src/campaign/progression.ts';

function campaign() {
  const id = 'attempt_controls';
  const inputs = ['event_idle', 'event_right'] as const;
  const events = inputs.map((eventId, i): ActionEvent => ({
    id: eventId, actionId: `action_${i}`, action: i ? { type: 'key', key: 'ArrowRight' } : { type: 'wait', durationMs: 400 },
    result: 'applied', controlProbe: true, playState: 'gameplay', videoOffsetMs: 200 + i * 520,
    observationToInputMs: 14, expectedChange: 'Check lateral movement.', startedAt: new Date().toISOString(),
    beforeObservationId: `observation_${i}`, afterObservationId: `observation_${i + 1}`,
    inference: { route: 'local', source: 'rule', rule: 'probe', durationMs: 0 },
  }));
  const attempt: AttemptRecord = {
    id, scenarioId: 'scenario_controls', startedAt: events[0]!.startedAt, decisions: 2, events,
    outcome: { stopReason: 'decision-limit', endedAt: new Date().toISOString(), observedOutcome: 'Checked a control.' },
    evidence: [{ id: 'evidence_movie', attemptId: id, kind: 'video', mimeType: 'video/webm' }],
    observations: [0, 1, 2].map(i => ({ id: `observation_${i}`, frameId: `evidence_${i}`, width: 200, height: 100,
      capturedAt: new Date().toISOString() })),
  };
  const run: RunRecord = { ...RUN_EXAMPLES.setup, attempts: [attempt], phase: 'discovery',
    input: { gameUrl: 'https://game.example/', mode: 'progression', allowCloudFrames: true, allowCloudText: true } };
  return { run, attempt };
}

test('the first recording can outlast a menu, then closes once a new gameplay sample is available', () => {
  const { run, attempt } = campaign();
  const opts = { signal: new AbortController().signal, reviewDiscovery: async () => undefined };
  run.attempts = [];
  run.limits = { ...run.limits, maxDecisionsPerAttempt: 100, maxAttemptMs: 300_000 };
  assert.equal(discoveryLimits(run, opts).maxDecisionsPerAttempt, 50);
  const click = { ...attempt.events[0]!, action: { type: 'click' as const, x: .34, y: .42 } };
  attempt.events = [{ ...click, playState: 'other' }, { ...click, result: 'stale' }, click];
  attempt.decisions = 10;
  assert.equal(firstSampleReady(attempt), false);
  attempt.events.push(click);
  assert.equal(firstSampleReady(attempt), true);
  assert.equal(discoveryLimits(run, { signal: opts.signal }).maxDecisionsPerAttempt, 10);
});

test('only a menu-bound second video discovery can borrow time inside the saved limits', () => {
  const { run, attempt } = campaign();
  const opts = { signal: new AbortController().signal, reviewDiscovery: async () => undefined };
  run.limits = { ...run.limits, maxDecisionsPerAttempt: 16, maxAttemptMs: 120_000 };
  const menu = { ...attempt.events[0]!, playState: 'other' as const, action: { type: 'click' as const, x: .4, y: .6 } };
  attempt.events.unshift(menu);
  assert.equal(discoveryLimits(run, opts).maxDecisionsPerAttempt, 10);
  attempt.events = [menu];
  assert.equal(discoveryLimits(run, opts).maxDecisionsPerAttempt, 16);
  assert.equal(discoveryLimits(run, opts).maxAttemptMs, 120_000);
  run.limits = { ...run.limits, maxDecisionsPerAttempt: 100, maxAttemptMs: 300_000 };
  assert.equal(discoveryLimits(run, opts).maxAttemptMs, 210_000);
  // Every button on an animated title can expire before it receives a click.
  attempt.events = [{ ...menu, result: 'stale' }];
  assert.equal(discoveryLimits(run, opts).maxDecisionsPerAttempt, 50);
  attempt.events = [menu];
  run.knowledge = { keys: ['k'], controls: [], objectives: [], limitations: [], triedPaths: [] };
  assert.equal(discoveryLimits(run, opts).maxAttemptMs, 105_000);
  assert.equal(discoveryLimits(run, { signal: opts.signal }).maxAttemptMs, 60_000);
  run.input.allowCloudText = false;
  assert.equal(discoveryLimits(run, opts).maxDecisionsPerAttempt, 10);
});

test('a blocked loading screen leaves the second recording a full discovery window', () => {
  const { run, attempt } = campaign();
  const opts = { signal: new AbortController().signal, reviewDiscovery: async () => undefined };
  run.limits = { ...run.limits, maxDecisionsPerAttempt: 100, maxAttemptMs: 300_000 };
  attempt.outcome!.stopReason = 'blocked';
  attempt.outcome!.observedOutcome = 'Tester limitation: game startup did not reach playable gameplay.';
  assert.equal(discoveryLimits(run, opts).maxDecisionsPerAttempt, 10);
  attempt.events = [attempt.events[0]!];
  assert.equal(discoveryLimits(run, opts).maxAttemptMs, 210_000);
  assert.equal(discoveryLimits(run, opts).maxDecisionsPerAttempt, 50);
  run.input.allowCloudFrames = false;
  assert.equal(discoveryLimits(run, opts).maxAttemptMs, 60_000);
});

test('visual lessons cannot invent action IDs, keys, effects or passive controls', () => {
  const { attempt } = campaign();
  const lesson = VIDEO_DISCOVERY_EXAMPLE;
  assert.ok(readDiscoveryVideo(lesson, attempt));
  for (const corrupt of [
    { attemptId: 'attempt_other' }, { instructions: [{ key: 'Escape', effect: 'left', atMs: 1 }] },
    { effects: [{ ...lesson.effects[0], key: 'a' }] }, { effects: [{ ...lesson.effects[0], baselineId: 'event_right' }] },
    { effects: [{ ...lesson.effects[0], effect: 'fetch data' }] }, { script: 'invoke' },
  ]) assert.equal(readDiscoveryVideo({ ...lesson, ...corrupt }, attempt), undefined);
  attempt.events[0]!.result = 'stale';
  assert.equal(readDiscoveryVideo(lesson, attempt), undefined);
});

test('video hypotheses inform scoring but never upgrade automatic motion or a conflicting trial', async () => {
  const { run, attempt } = campaign();
  const options = { signal: new AbortController().signal, reviewDiscovery: async () => ({
    ...VIDEO_DISCOVERY_EXAMPLE, instructions: [{ key: 'j', effect: 'jump', atMs: 250 }],
    effects: [{ ...VIDEO_DISCOVERY_EXAMPLE.effects[0], effect: 'automatic' }],
  }) };
  const knowledge = await discoveryKnowledge(run, [attempt], undefined, options);
  assert.deepEqual(controlList({ ...run, knowledge }), ['j']);
  assert.ok(mergeKnowledge(knowledge, { controls: [], keys: [], objectives: [], limitations: [], triedPaths: [] }).effects?.length);
  attempt.controlEffects = [{ ...VIDEO_DISCOVERY_EXAMPLE.effects[0]!, source: 'local' }];
  const conflicting = await discoveryKnowledge(run, [attempt], undefined, options);
  assert.equal(conflicting.effects?.[0]?.effect, 'unclear');
});

test('no review without both permissions, never loses local evidence and Stop cancels a hung interpreter', async () => {
  const { run, attempt } = campaign();
  let calls = 0;
  const controller = new AbortController();
  const options = { signal: controller.signal, reviewDiscovery: async () => { calls++; throw Error('offline'); } };
  for (const [frames, text] of [[true, undefined], [false, true], [true, false], [true, true]] as const) {
    const local = await discoveryKnowledge({ ...run, input: { ...run.input, allowCloudFrames: frames, allowCloudText: text } },
      [attempt], undefined, options);
    assert.ok(local.keys?.includes('ArrowRight'));
  }
  assert.equal(calls, 1);
  const job = discoveryKnowledge(run, [attempt], undefined, {
    ...options, reviewDiscovery: async () => new Promise(() => {}),
  });
  controller.abort();
  await assert.rejects(job, { name: 'AbortError' });
});

test('movement experiments stay outside available keys until paired evidence supports them', async () => {
  const { run, attempt } = campaign();
  const lesson = { ...VIDEO_DISCOVERY_EXAMPLE, instructions: [], effects: [], experiments: ['steering', 'sprint'] };
  const options = { signal: new AbortController().signal, reviewDiscovery: async () => lesson };
  attempt.events[1]!.experimentalKey = true;
  run.knowledge = await discoveryKnowledge(run, [attempt], undefined, options);
  assert.deepEqual(controlList(run), []);
  assert.match(lessons(run).memory, /reach target/);
  assert.equal(readDiscoveryVideo({ ...lesson, experiments: ['Enter'] }, attempt), undefined);
  assert.equal(readDiscoveryVideo({ ...lesson, perspective: 'pointer' }, attempt), undefined);
  const next: AttemptRecord = { ...attempt, id: 'attempt_second', events: [attempt.events[0]!], outcome: undefined };
  const frame: CapturedObservation = {
    image: { mimeType: 'image/png', base64: 'AA==' }, observation: attempt.observations[1]!,
    visibleText: ['L— Bakery. How hard can it be?'], sceneSample: 'sample',
    evidence: { id: 'evidence_1', kind: 'frame', attemptId: next.id, mimeType: 'image/png' },
  };
  assert.deepEqual(readBindings(next, frame), []);
  const study = new ControlStudy();
  for (const label of ['Skip Esc', 'Skip Enter / Esc', 'Next Enter / A', 'Skip to start Enter / A']) {
    assert.equal(study.next(run, next, { ...frame, visibleControls: [{ label, x: .8, y: .9 }] }, [], 5), undefined);
  }
  const baseline = study.next(run, next, frame, [], 5)!;
  assert.equal(baseline.action.type, 'wait');
  study.observe(next, next.events[0]!, frame, frame, baseline);
  frame.controlsChanged = true;
  frame.visibleControls = [{ label: '00:02', x: 0.5, y: 0.1 }];
  const candidate = study.next(run, next, frame, [], 4, new Set(['ArrowLeft']));
  assert.equal(candidate?.binding?.key, 'ArrowRight');
  assert.equal(candidate?.binding?.experiment, true);
  frame.visibleControls.push({ label: 'Open map', x: 0.5, y: 0.2 });
  assert.equal(study.next(run, next, frame, [], 4), undefined);
  frame.controlsChanged = false;
  assert.equal(study.next({ ...run, input: { ...run.input, allowCloudText: false } }, next, frame, [], 4), undefined);
});
