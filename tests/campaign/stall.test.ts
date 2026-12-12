import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActionEvent, AttemptRecord, GameAction } from '../../src/contracts/index.ts';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { alternateMovement, directionToGoal, stationaryTravel, StallWatch } from '../../src/campaign/stall.ts';
import { groundedGoalOptions, planContext } from '../../src/campaign/playthrough.ts';
import { auditReport, recoveryTarget } from '../../src/investigator/play-coverage.ts';

const bindings: AttemptRecord['observedBindings'] = [
  { key: 'j', text: 'Steer with J / K.', observationId: 'observation_opening' },
  { key: 'k', text: 'Steer with J / K.', observationId: 'observation_opening' },
];
const screen = (value: number, line?: string) => ({
  observation: {}, visibleText: line ? [line] : [], sceneSample: Buffer.alloc(768, value).toString('base64'),
});
function event(i: number, action: GameAction = { type: 'key', key: i % 2 ? 'j' : 'k', holdMs: 300 }): ActionEvent {
  return { id: `event_${i}`, actionId: `action_${i}`, action, beforeObservationId: `observation_${i}`,
    afterObservationId: `observation_${i + 1}`, startedAt: '2026-11-30T12:00:00Z', videoOffsetMs: i * 6_000,
    playState: 'gameplay', result: 'applied', expectedChange: 'Move through the scene.', observationToInputMs: 80,
    inference: { source: 'device', route: 'device-preferred', durationMs: 80 } };
}

test('requires a moving approach, sustained grounded inputs and time-separated frames before reporting a stall', () => {
  const watch = new StallWatch();
  const fixed = screen(80);
  watch.observe(event(0), screen(20), fixed, bindings);
  for (let i = 1; i < 8; i++) assert.equal(watch.observe(event(i), fixed, fixed, bindings), undefined);
  const evidence = watch.observe(event(8), fixed, fixed, bindings)!;
  assert.deepEqual(evidence, { kind: 'movement', spanMs: 42_000, inputCount: 8,
    keys: ['j', 'k'], eventIds: ['event_1', 'event_3', 'event_6', 'event_8'] });
  assert.equal(watch.observe(event(9), fixed, screen(190), bindings), undefined);
});

test('fixed-camera play, ordinary camera movement, waits, scripted interactions and unadvertised controls give no movement lead', () => {
  for (const mode of ['stationary', 'moving', 'scripted', 'unbound', 'waiting', 'menu', 'stale']) {
    const watch = new StallWatch();
    if (mode !== 'stationary') watch.observe(event(0), screen(20), screen(80), bindings);
    for (let i = 1; i < 18; i++) {
      const action = event(i);
      if (mode === 'waiting') action.action = { type: 'wait', durationMs: 400 };
      if (mode === 'menu') action.playState = 'other';
      if (mode === 'stale') action.result = 'stale';
      const before = screen(mode === 'moving' && i % 2 ? 195 : 80);
      const after = screen(mode === 'moving' && !(i % 2) ? 195 : 80, mode === 'scripted' ? 'One moment' : '');
      assert.equal(watch.observe(action, before, after, mode === 'unbound' ? [] : bindings), undefined, mode);
    }
  }
});

test('tracks a specific unresponsive navigation control and ignores clicker actions and successful transitions', () => {
  const run = (label: string, change: boolean) => {
    const watch = new StallWatch();
    const tap = { type: 'click', x: 0.4, y: 0.3 } as const;
    const before = { ...screen(40), visibleControls: [{ x: tap.x, y: tap.y, label }] };
    const after = change ? { ...screen(160), visibleControls: [] } : before;
    let evidence;
    for (let i = 1; i <= 4; i++) evidence = watch.observe(event(i, tap), before, after, []);
    return evidence;
  };
  assert.equal(run('Close', false)?.kind, 'control');
  assert.equal(run('Buy', false), undefined);
  assert.equal(run('Close', true), undefined);
});

test('requires owned replay evidence for qualified leads and suppresses a stall independently explained by a review', () => {
  const run = structuredClone(RUN_EXAMPLES.reporting);
  const a = run.attempts.find(attempt => attempt.id === 'attempt_help')!;
  const original = a.events[0]!;
  a.events.push({ ...original, id: 'event_last' });
  const ids = [original.id, a.events[1]!.id];
  a.stallEvidence = { kind: 'movement', eventIds: ids, inputCount: 8, spanMs: 42_000, keys: ['j', 'k'] };
  a.outcome!.stopReason = 'time-limit';
  const report = auditReport(run);
  assert.equal(report.findings.length, 0);
  assert.deepEqual(report.leads[0]?.eventIds, ids);
  const draft = { summary: 'The tester opened Help and observed a possible movement obstruction.',
    findings: [], leads: [{ title: 'Possible movement obstruction', description: 'Movement may be blocked.', eventIds: ids }], limitations: [] };
  assert.match(auditReport(run, draft).summary, /possible input stall/);
  assert.doesNotMatch(auditReport(run, { ...draft, summary: 'The highest observed score was 5,330.' }).summary, /5,330/);
  assert.doesNotMatch(auditReport(run, { ...draft, summary: 'All clear. No stalls were observed.' }).summary, /all clear|no stalls/i);
  assert.equal(recoveryTarget(run)?.selectedBy, 'local-stall');
  let plan = planContext(run, 1);
  assert.equal(plan.slots[0]?.revisitOf, a.id);
  assert.match(groundedGoalOptions(run, plan.slots)[0]![0]!.description, /fresh start/);
  a.progressReview = { state: 'scripted', observation: 'Conversation', nextExperiment: 'Wait until it ends.',
    frameIds: [], inference: { source: 'cloud', route: 'cloud-only', durationMs: 10 } };
  assert.equal(auditReport(run).leads.length, 0);
  assert.equal(recoveryTarget(run), undefined);
  plan = planContext(run, 1);
  assert.notEqual(plan.slots[0]?.revisitOf, a.id);
  delete a.progressReview;
  a.evidence = a.evidence.filter(f => f.kind !== 'video');
  assert.equal(auditReport(run).leads.length, 0);
});


test('tries a different displayed travel key when a recovery repeats recent movement', () => {
  const recent = [event(1, { type: 'key', key: 'j' }), event(2, { type: 'key', key: 'j' })];
  assert.equal(alternateMovement('j', recent, bindings), 'k');
  assert.equal(alternateMovement('k', recent, bindings), undefined, 'keep the new direction chosen by the player');
  assert.equal(alternateMovement('Space', recent, bindings), undefined);
});

test('relative travel guidance requires observed motion, a stable target and a grounded direction', () => {
  const keys = ['ArrowRight', 'ArrowUp'].map(key => ({ key, text: 'Move with the arrow keys.', observationId: 'observation_start' as const }));
  const marker = (x: number, goalX = 60) => ({ ...screen(30), markers: { x, y: 100, goalX, goalY: 20, color: 'pink', goal: 'red', tolerance: 4 } });
  const action = event(1, { type: 'key', key: 'ArrowRight' });
  assert.equal(directionToGoal(marker(20), marker(60), action, keys), 'ArrowUp');
  assert.equal(directionToGoal(marker(20), marker(60, 100), action, keys), undefined);
  assert.equal(directionToGoal(marker(20), marker(20), action, keys), undefined);
  assert.equal(directionToGoal(marker(20), marker(60), action, keys.slice(0, 1)), undefined);
  assert.equal(stationaryTravel(action, screen(10), screen(120), keys), undefined);
  assert.equal(stationaryTravel(action, screen(10), screen(10, 'Please wait'), keys), undefined);
});
