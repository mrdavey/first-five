import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import type { Observation } from '../../src/contracts/index.ts';
import { scoreDistribution, scoredRoundResults } from '../../src/investigator/round-results.ts';

function withEnding(result: NonNullable<Observation['result']>) {
  const run = structuredClone(RUN_EXAMPLES.completed);
  const scored = run.attempts.find(a => a.id === 'attempt_help')!;
  scored.observations[1]!.result = result;
  const followUp = run.attempts.at(-1)!;
  for (const frame of followUp.observations) frame.result = { kind: 'completed', score: 1000, summary: 'Victory' };
  return { run, scored };
}

test('scores each finished scored round once, with an owned ending and a settled or independently corroborated score', () => {
  const { run, scored } = withEnding({ kind: 'loss', summary: 'Out of lives. 0 points / New best attempt 0 pts', score: 0 });
  scored.observations[0]!.result = { kind: 'loss', summary: 'Out of lives. 375 points', score: 375 };
  run.attempts.push({ ...structuredClone(scored), id: 'attempt_older_copy',
    outcome: { ...scored.outcome!, endedAt: '2020-01-01T00:00:00.000Z' } });
  assert.equal(scoredRoundResults(run).rows.length, 2);
  run.attempts.pop();
  let result = scoredRoundResults(run);
  assert.deepEqual([result.wins, result.losses, result.unknown, result.scores, result.high, result.median], [0, 1, 1, [0], 0, 0]);
  assert.equal(result.rows[1]!.frameId, scored.observations[1]!.frameId);
  scored.observations[1]!.result!.summary = 'Out of lives. 0 points. Previous high score: 0.';
  assert.deepEqual(scoredRoundResults(run).scores, []);
  scored.observations[1]!.result!.summary = 'Out of lives. 0 points. New record: 0 seconds.';
  assert.deepEqual(scoredRoundResults(run).scores, []);
  scored.observations[1]!.result!.summary = 'Out of lives. 0 points. Personal best: 0.';
  assert.deepEqual(scoredRoundResults(run).scores, []);
  scored.observations[1]!.result!.summary = 'Out of lives. 0 points. New high score: 400.';
  assert.deepEqual(scoredRoundResults(run).scores, []);
  scored.observations[0]!.result!.score = 0;
  assert.deepEqual(scoredRoundResults(run).scores, [0]);
  scored.evidence = scored.evidence.filter(f => f.id !== scored.observations[1]!.frameId);
  result = scoredRoundResults(run);
  assert.deepEqual([result.wins, result.losses, result.unknown, result.scores], [0, 0, 2, []]);
});

test('separates verified wins from unclassified endings, incomplete rounds and test completion', () => {
  const { run, scored } = withEnding({ kind: 'completed', summary: 'Victory! Final score: -20', score: -20 });
  const final = scored.observations[1]!;
  scored.outcome!.stopReason = 'time-limit';
  scored.checkpoint = { scene: final.result!.summary, observationId: final.id, route: [], score: -20 };
  const initial = scoredRoundResults(run);
  assert.deepEqual([initial.wins, initial.losses, initial.unknown, initial.high], [1, 0, 1, -20]);
  for (const kind of ['game-ended', 'completed'] as const) {
    final.result = { kind, summary: 'Game complete. Final score: -20.', score: -20 };
    assert.equal(scoredRoundResults(run).unknown, 2);
    final.result.summary = 'Game complete. Winner: Opponent. View the victory requirements and play again.';
    assert.equal(scoredRoundResults(run).unknown, 2);
  }
  final.result = { kind: 'completed', summary: 'Game complete. Winner: You.' };
  assert.equal(scoredRoundResults(run).wins, 1);
  final.result = { kind: 'completed', summary: 'Goal reached!', roundWon: true };
  assert.equal(scoredRoundResults(run).wins, 1);
  delete scored.outcome;
  assert.equal(scoredRoundResults(run).rows.length, 1);
});

test('score distribution conserves rounds and separates real zeros and negative values', () => {
  assert.deepEqual(scoreDistribution([]), []);
  assert.deepEqual(scoreDistribution([-2, 0, 0, 1.5]), [
    { label: '-2', count: 1 }, { label: '0', count: 2 }, { label: '1.5', count: 1 },
  ]);
  assert.deepEqual(scoreDistribution([0, 0.0001, 0.0002]).map(bin => bin.label), ['0', '0.0001', '0.0002']);
  const many = scoreDistribution([-10, -7, -3, 0, 0, 2, 6, 12, 15, 20]);
  assert.ok(many.length <= 6);
  assert.equal(many.reduce((n, b) => n + b.count, 0), 10);
});

test('difficulty comparisons retain the scored denominator, independent tester stops and recorded player style', async () => {
  const { priorRunResults, outcomesByStyle, scoredOutcomes } = await import('../../src/investigator/round-results.ts');
  const { run, scored } = withEnding({ kind: 'loss', score: 0, summary: 'You lost. New high score: 0.' });
  scored.outcome!.stopReason = 'model-error';
  scored.playerStyle = 'novice';
  scored.observations[0]!.gameVersion = '1.0';
  const results = scoredRoundResults(run);
  assert.deepEqual(outcomesByStyle(results.rows), [{ style: 'novice', rounds: 1, wins: 0, losses: 1, unknown: 0, testerStops: 1 }]);
  const stats = scoredOutcomes(results);
  assert.equal(stats.gameVersion, undefined, 'an unversioned round prevents attribution to a build');
  assert.equal(stats.testerStops, 1);
  assert.equal(stats.rounds, 2);
  assert.equal(stats.high, 0);
  const later = { ...run, id: 'run_later' as const, createdAt: '2099-01-01T00:00:00.000Z' };
  assert.equal(priorRunResults(later, run)?.unknown, 1);
  const shared = { ...later, input: { ...later.input, decisionIntervalMs: 500 as const } };
  assert.equal(priorRunResults(shared, run), null);
  assert.equal(priorRunResults(shared, { ...run, input: { ...run.input, decisionIntervalMs: 1000 } }), null);
  for (const mismatch of [{ ...run, endedEarly: true }, { ...run, input: { ...run.input, instructions: 'Hint' } },
    { ...run, input: { ...run.input, gameUrl: run.input.gameUrl + '?seed=3' } },
    { ...run, limits: { ...run.limits, maxAttemptMs: 1 } }]) assert.equal(priorRunResults(later, mismatch), null);
  assert.equal(priorRunResults(run, later), null);
  const demo = { gameUrl: run.input.gameUrl, rounds: 1, knowledge: run.knowledge!, inference: run.report!.inference,
    actions: [{ type: 'key' as const, key: 'a', holdMs: 125 }] };
  const withDemo = { ...later, demonstration: demo };
  assert.ok(priorRunResults(withDemo, { ...run, demonstration: structuredClone(demo) }));
  assert.equal(priorRunResults(withDemo, { ...run, demonstration: { ...demo, actions: [{ type: 'key', key: 'a', holdMs: 1000 }] } }), null);
  assert.equal(priorRunResults(withDemo, { ...run, demonstration: { ...demo, knowledge: { ...demo.knowledge, controls: ['Different route'] } } }), null);
});

test('two matching old frames cannot turn a points adjustment into a final score', () => {
  const result = { kind: 'loss' as const, summary: 'Game over. 2,800 −120 Points', score: -120 };
  const { run, scored } = withEnding(result);
  scored.observations[0]!.result = { ...result };
  assert.equal(scoredRoundResults(run).losses, 1);
  assert.deepEqual(scoredRoundResults(run).scores, []);
  scored.observations[1]!.result!.summary = 'Game over. Final score: −120. 2,800 −120 points';
  assert.deepEqual(scoredRoundResults(run).scores, [-120]);
});
