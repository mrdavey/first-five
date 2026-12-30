import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlStudy, learnedCue } from '../../src/campaign/control-study.ts';
import { controlList, parseProgression } from '../../src/campaign/progression.ts';
import { readBindings } from '../../src/campaign/playthrough.ts';
import type { ActionEvent, AttemptRecord, CapturedObservation, RunRecord } from '../../src/contracts/index.ts';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { safeTimedAction, timedKeyPrompt, visibleGameKeys, warnedKeys } from '../../src/game-controls.ts';

test('steering does not invent vertical keys on new or older runs and passive controls cannot enter chords', () => {
  const controls = ['Use the arrow keys to steer. You move forward automatically.'];
  assert.deepEqual(visibleGameKeys(controls), ['ArrowLeft', 'ArrowRight']);
  const run = structuredClone(RUN_EXAMPLES.setup);
  delete run.input.instructions;
  run.knowledge = { controls, keys: ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'],
    objectives: [], triedPaths: [], limitations: [] };
  assert.deepEqual(controlList(run), ['ArrowLeft', 'ArrowRight']);
  run.knowledge.controls.push('Press ArrowUp to jump.');
  assert.deepEqual(controlList(run), ['ArrowLeft', 'ArrowRight', 'ArrowUp']);
  run.knowledge.effects = [{ key: 'ArrowUp', effect: 'automatic', eventId: 'event_move', baselineId: 'event_idle' }];
  const available = controlList(run);
  for (const override of [{ move: 'ArrowUp' }, { withKey: 'ArrowUp' }, { then: 'ArrowUp' }]) {
    assert.throws(() => parseProgression({ state: 'playing', move: 'ArrowLeft', then: 'observe', advance: false,
      seen: '', ...override }, available), /listed/);
  }
});

function createStudy(configure?: (frame: CapturedObservation, index: number) => void) {
  const study = new ControlStudy();
  const run: RunRecord = { ...RUN_EXAMPLES.setup, attempts: [], input: { mode: 'progression',
    gameUrl: 'http://localhost/', allowCloudFrames: false } };
  const attempt: AttemptRecord = { id: 'attempt_study', scenarioId: 'scenario_study', startedAt: new Date().toISOString(),
    events: [], observations: [], evidence: [], decisions: 0 };
  const controls = ['j', 'k', 'l', 'Shift'];
  function frame(x: number, y: number, elapsed: number): CapturedObservation {
    const i = attempt.observations.length;
    const result: CapturedObservation = {
      image: { mimeType: 'image/png', base64: 'AA==' },
      observation: { id: `observation_${i}`, frameId: `evidence_${i}`, width: 280, height: 150, capturedAt: new Date(elapsed).toISOString() },
      evidence: { id: `evidence_${i}`, kind: 'frame', attemptId: attempt.id, mimeType: 'image/png' },
      visibleText: ['J/K Steer · L Jump · Shift Sprint'],
      sceneSample: Buffer.alloc(768).toString('base64'),
      markers: { x, y, goalX: 220, goalY: 90, color: 'yellow', goal: 'red', tolerance: 2 },
    };
    configure?.(result, i);
    attempt.observations.push(result.observation);
    attempt.evidence.push(result.evidence);
    readBindings(attempt, result);
    return result;
  }
  let current = frame(50, 0, 0);
  function step(x: number, y: number, elapsed: number, result: ActionEvent['result'] = 'applied') {
    const trial = study.next(run, attempt, current, controls, 8);
    if (!trial) return;
    const i = attempt.decisions++;
    const event: ActionEvent = {
      id: `event_${i}`, actionId: `action_${i}`, result, action: trial.action,
      beforeObservationId: current.observation.id, videoOffsetMs: Date.parse(current.observation.capturedAt),
      startedAt: current.observation.capturedAt, observationToInputMs: 0, expectedChange: trial.expectedChange,
      inference: { source: 'rule', route: 'local', rule: 'probe', durationMs: 0 },
      playState: 'gameplay', controlProbe: trial.action.type === 'key',
    };
    attempt.events.push(event);
    const next = frame(x, y, elapsed);
    event.afterObservationId = next.observation.id;
    study.observe(attempt, event, current, next, trial);
    current = next;
    return event;
  }
  return { run, attempt, controls, step, frame, study };
}

test('subtracts passive motion at the observed rate and chooses remapped steering on the new layout', () => {
  const { step, attempt, run, frame, controls } = createStudy();
  step(50, 10, 400);
  step(75, 20, 800);
  step(50, 40, 1600);
  step(50, 30, 2000);
  step(50, 55, 2400);
  assert.deepEqual(attempt.controlEffects?.map(e => [e.key, e.effect]),
    [['j', 'right'], ['k', 'left'], ['l', 'jump'], ['Shift', 'sprint']]);
  run.knowledge = { keys: controls, effects: attempt.controlEffects, controls: [], objectives: [], triedPaths: [], limitations: [] };
  attempt.outcome = { stopReason: 'decision-limit', endedAt: new Date().toISOString(), observedOutcome: 'Course' };
  run.attempts.push(attempt);
  const scored = { ...attempt, events: [] };
  const before = frame(140, 90, 2700), after = frame(140, 90, 3000);
  assert.equal(learnedCue(run, scored, before, controls)?.key, 'j');
  assert.equal(learnedCue(run, scored, after, controls, before.markers), undefined, 'no repetition if stationary');
  after.markers!.goalX = 20;
  assert.equal(learnedCue(run, scored, after, controls)?.key, 'k');
  assert.equal(learnedCue(run, scored, after, controls, before.markers), undefined, 'changed target requires review');
  attempt.events[0]!.result = 'stale';
  assert.equal(learnedCue(run, scored, before, controls), undefined, 'the baseline must be applied');
});

test('idle and passive movement differ, and a failed input ends the comparison window', () => {
  for (const dy of [0, 10]) {
    const { step, attempt } = createStudy();
    step(50, dy, 400);
    step(50, 3 * dy, 1200);
    assert.equal(attempt.controlEffects?.[0]?.effect, dy ? 'automatic' : 'unclear');
    step(20, dy, 1600, 'stale');
    assert.equal(step(100, dy, 2000), undefined);
    assert.equal(attempt.controlEffects?.length, 1);
  }
});

test('a rendered distance meter uses the DOM sample interval despite unequal screenshot delays', () => {
  // The two screenshots start 700 and 400 ms apart. The actual DOM reads are
  // 450 and 500 ms apart, so 45 and 50 metres represent the same speed.
  for (const [mode, expected] of [
    ['steady', 'automatic'], ['accelerated', 'forward'], ['late', 'unclear'],
    ['mixed', 'unclear'], ['missing', 'unclear'], ['canvas', 'automatic'],
  ] as const) {
    const { step, attempt } = createStudy((frame, i) => {
      delete frame.markers;
      const value = mode === 'canvas' ? [0, 70, 110][i] : [30, 75, mode === 'accelerated' ? 160 : 125][i];
      frame.visibleText = ['J Move forward · K Steer', 'Distance: ' + value + ' m'];
      frame.renderedText = mode === 'canvas' || (mode === 'mixed' && i === 2) ? ['HUD'] : frame.visibleText;
      frame.timing = { captureMs: [260, 30, 90][i]!,
        renderedAtMs: [300, 750, mode === 'late' ? 3500 : mode === 'missing' ? undefined : 1250][i] };
    });
    step(0, 0, 700);
    step(0, 0, 1100);
    assert.equal(attempt.controlEffects?.[0]?.effect, expected, mode);
  }
});

test('a timer cannot turn a price, exit warning or arbitrary prose into an automatic input', () => {
  for (const line of ['4s · E ends run', '4s · E to leave (+14)', '4s · E to request help', 'E to buy | 2s']) {
    const prompt = timedKeyPrompt([line]);
    assert.equal(prompt?.key, 'e');
    assert.equal(safeTimedAction(prompt!.label), false);
  }
  assert.deepEqual(warnedKeys(['E ends run', 'J to buy']), ['e', 'j']);
  assert.equal(timedKeyPrompt(['Hold K for 2 seconds.', '3s', 'E Street', 'J Move · E Interact']), undefined);
  assert.equal(timedKeyPrompt(['Tap X to jump • 0.7s'])?.durationMs, 700);
});

test('a verified video instruction can be probed after entry without extracting keys from reviewer prose', () => {
  const { run, attempt, study, frame } = createStudy();
  const active = frame(50, 15, 400);
  active.visibleText = ['Press Y to withdraw'];
  const last = active.observation.id;
  attempt.events.push({ id: 'event_entry', actionId: 'action_entry', result: 'applied', targetCaption: 'Play',
    action: { type: 'click', x: .5, y: .5 }, playState: 'other', videoOffsetMs: 0,
    expectedChange: 'Enter play.', beforeObservationId: 'observation_0', afterObservationId: last,
    startedAt: attempt.startedAt, observationToInputMs: 2, inference: { source: 'device', route: 'device-preferred', durationMs: 2 } });
  run.knowledge = { keys: ['u', 'y'], controls: ['Press Y to steer.'], objectives: [], triedPaths: [], limitations: [] };
  assert.equal(study.next(run, attempt, active, ['y', 'u'], 4), undefined);
  run.knowledge.videoLessons = [{ attemptId: 'attempt_prior', objective: 'survive', perspective: 'auto-run', atMs: 50,
    instructions: [{ key: 'u', effect: 'jump', atMs: 20 }], effects: [] }];
  assert.equal(study.next(run, attempt, { ...active, visibleControls: [{ label: 'Skip tutorial', x: .3, y: .6 }] },
    ['y', 'u'], 4), undefined);
  assert.equal(study.next(run, attempt, active, ['y', 'u'], 4)?.action.type, 'wait');
});
