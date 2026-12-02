import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { briefChoices, createReportBrief, recordedBrief } from '../../src/investigator/report-brief.ts';
import type { InferenceReply } from '../../src/contracts/index.ts';
import { describePlayCoverage } from '../../src/investigator/play-coverage.ts';

test('a scored loss without tester errors gives the device an evidence-backed difficulty limitation', () => {
  const run = structuredClone(RUN_EXAMPLES.completed);
  const scored = run.attempts.find(a => a.scenarioId === 'scenario_help')!;
  scored.observations.at(-1)!.result = { kind: 'loss', summary: 'Out of lives' };
  scored.outcome!.stopReason = 'loss';
  const report = run.report!;
  report.limitations = ['Tester failures and incomplete exploration due to repeated loss states.'];
  const choices = briefChoices(run, report, describePlayCoverage(run));
  assert.ok(choices.issues.every(issue => issue.includes('No win was observed in 2 scored rounds.')));
  assert.doesNotMatch(choices.issues.join(' '), /tester failures/i);
});

test('briefs combine verified findings, leads and coverage limits without adopting unverified game descriptions', async () => {
  const run = structuredClone(RUN_EXAMPLES.completed);
  const report = run.report!;
  const attempt = run.attempts.at(-1)!;
  const event = attempt.events[0]!;
  event.observedChange = 'The player drove a car.';
  event.action = { type: 'key', key: 'e', holdMs: 80 };
  attempt.taughtControls = ['Press E to inspect an item.', 'Hold E to inspect another item.'];
  attempt.observations[1]!.result = { kind: 'loss', summary: 'Out of lives' };
  report.leads = [{ title: 'Menu flickered', description: 'Inspect that moment.', eventIds: [event.id] }];
  const coverage = describePlayCoverage(run);
  const choices = briefChoices(run, report, coverage);
  assert.ok(choices.tested.length > 1);
  assert.ok(choices.tested.every(s => s.includes('2 scored sessions and 1 follow-up session') && s.includes('1 reached a visible ending') && s.includes('Out of lives')));
  assert.ok(choices.tested.every(s => s.includes('Scored outcomes: 0 wins, 0 losses, 2 unknown.')));
  assert.match(choices.tested.join(' '), /Press E to inspect an item/);
  assert.doesNotMatch(choices.tested.join(' '), /drove a car/);
  assert.match(choices.issues[0]!, /Help stays open.*Unconfirmed: Menu flickered.*Only keyboard/s);
  assert.match(choices.nextAction[0]!, /cited replay/);
  const trace = { source: 'device', route: 'device-preferred', durationMs: 2 } as const;
  const generate = (reply: InferenceReply) => createReportBrief(choices, {
    prepareDevice: async () => ({ state: 'ready' }), generate: async () => reply,
  }, { signal: new AbortController().signal });
  const summary = await generate({ output: { tested: 1, issues: 0, nextAction: 0 }, trace });
  assert.equal(summary.tested, choices.tested[1]);
  assert.deepEqual(summary.inference, trace);
  for (const output of [{ tested: 'Invented win', issues: 0, nextAction: 0 }, { tested: 99, issues: 0, nextAction: 0 }]) {
    assert.deepEqual(await generate({ output, trace }), recordedBrief(choices));
  }
  assert.deepEqual(await generate({ output: { tested: 0, issues: 0, nextAction: 0 }, trace: { ...trace, source: 'cloud' } }), recordedBrief(choices));
});

test('interrupted key presses stay unverified in coverage and brief choices', () => {
  const run = structuredClone(RUN_EXAMPLES.completed);
  const attempt = run.attempts.at(-1)!;
  const event = attempt.events[0]!;
  event.action = { type: 'key', key: 'e' };
  attempt.taughtControls = ['Press E to inspect an item.'];
  const after = event.afterObservationId;
  for (const playState of [undefined, 'gameplay'] as const) {
    event.playState = playState;
    for (const afterId of [undefined, 'observation_missing', event.beforeObservationId, after] as const) {
      event.afterObservationId = afterId;
      const verified = afterId === after;
      const coverage = describePlayCoverage(run);
      assert.equal(coverage.untriedKeys.includes('e'), !verified);
      const choices = briefChoices(run, run.report!, coverage);
      assert.equal(choices.tested.some(text => text.includes('On-screen instruction')), verified);
    }
  }
});
