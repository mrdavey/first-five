import assert from 'node:assert/strict';
import test from 'node:test';
import { actionLessons, branchMap, landmarkKey, relevantLessons } from '../../src/campaign/exploration.ts';
import { groundedGoalOptions, planContext } from '../../src/campaign/playthrough.ts';
import { lessons } from '../../src/campaign/progression.ts';
import { PROGRESSION_EXAMPLE, RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import type { AttemptRecord, RunRecord, Scenario } from '../../src/contracts/index.ts';

function journey(id: AttemptRecord['id'], exit: string) {
  const a = structuredClone(PROGRESSION_EXAMPLE);
  a.id = id;
  a.evidence.forEach(e => { e.attemptId = id; });
  const first = a.events[0]!;
  first.action = { type: 'click', x: .241, y: .537 };
  first.playState = 'gameplay';
  first.targetCaption = 'Cross';
  first.beforeScene = 'A fork in the trail';
  first.observedChange = 'A river crossing 00:14';
  const after = { ...a.observations[1]!, id: 'observation_exit' as const, frameId: 'evidence_exit' as const };
  a.observations.push(after);
  a.evidence.push({ id: after.frameId, kind: 'frame', attemptId: id, mimeType: 'image/png' });
  const second = { ...first, id: 'event_exit' as const, beforeObservationId: first.afterObservationId!,
    afterObservationId: after.id, beforeScene: first.observedChange, targetCaption: 'Follow path', observedChange: exit };
  a.events.push(second);
  a.milestones = [first, second].map(e => ({ scene: e.observedChange!, observationId: e.afterObservationId!,
    eventId: e.id, route: [] }));
  a.checkpoint = a.milestones.at(-1);
  a.observedBindings = [];
  return a;
}

test('landmark branches cite the incoming input, merge ticking clocks, and ignore unfinished or unpaired routes', () => {
  const a = journey('attempt_east', 'Walled garden');
  const b = journey('attempt_west', 'Market square');
  b.milestones![0]!.scene = 'A river crossing 01:32';
  const unfinished = journey('attempt_active', 'Unseen route');
  delete unfinished.outcome;
  const missing = journey('attempt_missing', 'Unowned frame');
  missing.evidence = [];
  const nodes = branchMap([a, b, unfinished, missing]);
  const fork = nodes.find(n => n.evidence.scene === 'A river crossing 00:14')!;
  assert.equal(fork.sessions, 2);
  assert.deepEqual([...fork.exits], ['Walled garden', 'Market square']);
  assert.equal(nodes.length, 3);
  assert.equal(fork.evidence.eventId, a.events[0]!.id);
  assert.equal(nodes[0]!.sessions, 1, 'explore rare landmarks first');
});

test('workers reserve semantic questions across both the current batch and previously admitted games', () => {
  const run: RunRecord = structuredClone(RUN_EXAMPLES.completed);
  const a = journey('attempt_route', 'Garden');
  a.observedObjectives = [{ text: 'Reach the tower', observationId: a.observations[0]!.id }];
  a.observedBindings = [{ text: 'Press J to jump', key: 'j', observationId: a.observations[0]!.id }];
  run.scenarios = [{ id: a.scenarioId, kind: 'discovery', description: 'First play', observableOutcome: 'Observe' }];
  run.attempts = [a];
  const options = (count: number) => groundedGoalOptions(run, planContext(run, count).slots);
  const groups = options(3);
  const keys = groups.flatMap(group => group.map(goal => goal.questionKey));
  assert.equal(new Set(keys).size, keys.length, 'even non-default choices are disjoint');
  const first = groups[0]![0]!;
  const active = { ...first, id: 'scenario_reserved', kind: 'scored' } as const;
  run.scenarios.push(active);
  assert.ok(options(2).flat().every(g => g.questionKey !== first.questionKey));
  const openCount = 10;
  const allQuestions = options(openCount).flat();
  assert.ok(allQuestions.some(g => g.independentRepeat), 'a saturated queue uses explicit independent repeats');
  assert.ok(allQuestions.filter(g => g.questionKey.startsWith('branch:')).every(g => g.landmarkEvidence?.attemptId === a.id));
  run.attempts.push({ ...a, id: 'attempt_finished', scenarioId: active.id });
  assert.ok(options(5).flat().some(g => g.questionKey === first.questionKey), 'a finished assignment releases its reservation');
});

test('a changing end-screen counter never becomes a final score target for the next round', () => {
  const attempt = journey('attempt_ending', 'Game ended. The visible result was still changing.');
  const frame = attempt.observations.at(-1)!;
  frame.result = { kind: 'loss', summary: 'Game over. Final score: 813', score: 813 };
  const run = { ...RUN_EXAMPLES.completed, attempts: [attempt], scenarios: [
    { id: attempt.scenarioId, kind: 'discovery' as const, description: 'First play', observableOutcome: 'Observe' },
  ] };
  const endingGoals = () => groundedGoalOptions(run, planContext(run, 1).slots).flat().filter(g => g.questionKey.startsWith('ending:'));
  assert.deepEqual(endingGoals(), []);
  attempt.checkpoint!.score = 0;
  frame.result = { ...frame.result, score: 0, summary: 'Game over. Final score: 0' };
  assert.match(endingGoals()[0]!.description, /previous final score of 0/);
  attempt.evidence = attempt.evidence.filter(e => e.id !== frame.frameId);
  assert.deepEqual(endingGoals(), []);
});

test('a later player receives a conditional, paired action lesson and its setback without replaying old coordinates', () => {
  const a = journey('attempt_route', 'Garden');
  a.observations.at(-1)!.result = { kind: 'loss', summary: 'The bridge collapsed' };
  a.events[0]!.action = { type: 'click', x: .241, y: .537, button: 'right', holdMs: 340 };
  a.actionLessons = actionLessons(a);
  assert.equal(a.actionLessons.length, 2);
  assert.ok(a.actionLessons.some(l => l.input === 'right click Cross (hold 340 ms)'));
  const setback = a.actionLessons.find(l => l.kind === 'setback')!;
  assert.equal(setback.input, 'click Follow path');
  assert.equal(setback.consequence, 'The bridge collapsed');
  assert.equal(setback.afterObservationId, a.observations.at(-1)!.id);
  const scenario: Scenario = { id: 'scenario_recheck', kind: 'scored', description: 'Try another route', observableOutcome: 'Reach the other bank', revisitOf: a.id };
  const run = { ...RUN_EXAMPLES.completed, attempts: [a], scenarios: [scenario] };
  const memory = lessons(run, scenario);
  assert.ok(memory.ids.includes(a.id));
  assert.match(memory.memory, /If you find A river crossing.*click Follow path was followed by The bridge collapsed/);
  assert.doesNotMatch(memory.memory, /0\.24|0\.54/);
  a.evidence = [];
  assert.deepEqual(actionLessons(a), []);
  assert.doesNotMatch(lessons(run, scenario).memory, /click Follow path was followed/);
});

test('reproduction recalls a matching older attempt ahead of unrelated recent strategies', () => {
  const prior = journey('attempt_prior', 'Stuck gate');
  prior.stallEvidence = { kind: 'movement', spanMs: 20000, inputCount: 6, keys: ['j'], eventIds: [prior.events[1]!.id] };
  const recent = journey('attempt_recent', 'Hilltop');
  recent.outcome!.endedAt = new Date(Date.parse(prior.outcome!.endedAt) + 60_000).toISOString();
  for (const a of [prior, recent]) a.actionLessons = actionLessons(a);
  const target: Scenario = { id: 'scenario_prior', kind: 'scored', description: 'Repeat', observableOutcome: 'Observe', revisitOf: prior.id };
  assert.equal(relevantLessons([prior, recent], target)[0]?.attempt.id, prior.id);
  const result = lessons({ ...RUN_EXAMPLES.completed, attempts: [prior, recent] }, target);
  assert.match(result.memory.split('Last inputs')[0]!, /sequence with little visible progress/);
  prior.progressReview = { state: 'scripted', observation: 'A dialogue was playing.', nextExperiment: 'Wait for it to finish.',
    frameIds: [], inference: RUN_EXAMPLES.completed.report!.inference };
  assert.ok(actionLessons(prior).every(l => l.kind !== 'setback'));
});

test('a visual review explains only the matching obstruction when saving action lessons', () => {
  const prior = journey('attempt_detour', 'Crossing');
  const [approach, blocked] = prior.events;
  approach!.videoOffsetMs = 10_000;
  blocked!.videoOffsetMs = 60_000;
  prior.stallEvidence = { kind: 'movement', spanMs: 42_000, inputCount: 8, keys: ['j'], eventIds: [blocked!.id] };
  prior.progressReview = { state: 'progressing', observation: 'Travel was moving at the earlier crossing.',
    nextExperiment: 'Follow the path.', frameIds: [], eventIds: [approach!.id], inference: RUN_EXAMPLES.completed.report!.inference };
  assert.deepEqual(actionLessons(prior).filter(l => l.kind === 'setback').map(l => l.eventId), [blocked!.id]);
  prior.progressReview.eventIds = [blocked!.id];
  assert.ok(actionLessons(prior).every(l => l.kind !== 'setback'));
});

test('resource counters cannot become a branch while an actual landmark next to the HUD remains reachable', () => {
  const hud = "The game is active, and 'Moves left: 11' is displayed.";
  const gate = 'The flooded gate is visible. Moves left: 11';
  assert.equal(landmarkKey(hud), '');
  assert.equal(landmarkKey('The timer shows 01:24.'), '');
  assert.notEqual(landmarkKey('Clock tower'), landmarkKey('Tower'));
  assert.equal(landmarkKey(gate), landmarkKey('Flooded gate · 2 moves remaining'));
  assert.notEqual(landmarkKey('Level 2'), landmarkKey('Level 3'));
  const a = journey('attempt_hud', hud);
  a.milestones![0]!.scene = gate;
  const nodes = branchMap([a]);
  assert.deepEqual(nodes.map(n => n.evidence.scene), [gate]);
  const run = { ...RUN_EXAMPLES.completed, attempts: [a] };
  assert.deepEqual(planContext(run, 1).context.coverage.leastVisited.map(n => n.scene), [gate]);
  assert.ok(groundedGoalOptions(run, [{ intent: 'explore', focus: 'Explore a branch' }]).flat()
    .every(g => !g.description.includes(hud)));
});

test('a missed landmark redirects alternative plays to distinct unassigned controls without displacing the next objective', () => {
  const a = journey('attempt_missed', 'Garden');
  const observationId = a.observations[0]!.id;
  a.observedBindings = ['j', 'k', 'p', 's', 'r'].map(key => ({
    key, observationId, text: key === 'r' ? 'Press R to reset' : 'Press ' + key + ' to jump',
  }));
  a.observedObjectives = [{ observationId, text: 'Reach the garden' }];
  const scenario: Scenario = { id: a.scenarioId, kind: 'scored', description: 'Find the arch', observableOutcome: 'Try the other route',
    questionKey: 'branch:arch', landmarkEvidence: { scene: 'Arch', observationId, eventId: a.events[0]!.id, attemptId: 'attempt_prior' } };
  const run: RunRecord = { ...RUN_EXAMPLES.completed, scenarios: [scenario], attempts: [a] };
  const slots = planContext(run, 3).slots;
  const reserved = new Map([['s', 'scenario_busy' as const]]);
  const choices = groundedGoalOptions(run, slots, reserved);
  assert.deepEqual(choices.slice(0, 2).map(pool => pool[0]!.targetKey), ['j', 'k']);
  assert.deepEqual(choices.slice(0, 2).flat().map(goal => goal.targetKey).sort(), ['j', 'k', 'p']);
  assert.equal(choices[2]![0]!.goalEvidence?.text, 'Reach the garden');
  run.scenarios.push({ ...scenario, id: 'scenario_key', targetKey: 'j', questionKey: 'binding:j' });
  assert.deepEqual(groundedGoalOptions(run, planContext(run, 1).slots, reserved).flat().map(g => g.targetKey), ['k', 'p']);
});
