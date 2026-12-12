import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { classifyVisibleFailure, resolveReplayEvidence } from '../../src/contracts/index.ts';
import { auditReport, describePlayCoverage, recoveryTarget } from '../../src/investigator/play-coverage.ts';
import { selectInvestigationFrames } from '../../src/investigator/summaries.ts';
import { investigateRun } from '../../src/investigator/investigator.ts';
import type { RunRecord } from '../../src/contracts/index.ts';

const failure = 'The next level could not load.';
const blankDraft = { summary: 'All clear.', findings: [], leads: [], limitations: [] };

function makeRun() {
  const run = structuredClone(RUN_EXAMPLES.investigating);
  const a = run.attempts.at(-1)!;
  a.observations[0]!.visibleFailure = failure;
  a.events[0]!.recovery = 'visible-retry-control';
  a.outcome!.stopReason = 'decision-limit';
  a.events[0]!.observedChange = 'The captured image differed from the previous frame.';
  return { run, a };
}

test('matches visible system errors and leaves normal losses, controls and hypothetical instructions alone', () => {
  for (const text of [failure, 'The game couldn’t load.', 'Failed to load assets.', 'Connection lost', 'Server error']) {
    assert.equal(classifyVisibleFailure([text]), text);
  }
  for (const text of ['Game over', 'Mission failed', 'Loading…', 'Try again', 'If the game failed to load, press R.', 'No connection error']) {
    assert.equal(classifyVisibleFailure([text]), undefined);
  }
});

test('separates reported errors from failed recovery and requires owned evidence', () => {
  const { run, a } = makeRun();
  assert.equal(auditReport(run).leads.length, 1);
  assert.match(recoveryTarget(run)!.observableOutcome, /next level/);
  const after = a.observations[1]!;
  after.visibleFailure = failure;
  assert.match(auditReport(run, blankDraft).findings[0]!.description, /after 1 recovery attempt/);
  a.events[0]!.result = 'stale';
  const stale = auditReport(run);
  assert.equal(stale.findings.length, 0);
  assert.match(stale.limitations.join(' '), /Replay evidence is incomplete/);
  a.events[0]!.result = 'applied';
  after.visibleFailure = undefined;
  const final = { ...after, id: 'observation_final', frameId: 'evidence_final', visibleFailure: failure } as const;
  a.observations.push(final);
  assert.equal(auditReport(run).findings.length, 0, 'Orphan confirmation frame cannot confirm the retry');
  a.evidence.push({ id: final.frameId, attemptId: a.id, kind: 'frame', mimeType: 'image/png' });
  assert.equal(auditReport(run).findings.length, 1, 'Owned final confirmation frame counts after the retry pair');
  a.evidence.length = 0;
  assert.equal(recoveryTarget(run), undefined);
});

test('uses fresh sessions for independent reproduction, and preserves the one-session lead when the other lacks a replay', () => {
  const run = structuredClone(RUN_EXAMPLES.reporting);
  const first = run.attempts.at(-2)!, second = run.attempts.at(-1)!;
  first.observations[1]!.visibleFailure = failure;
  second.observations[1]!.visibleFailure = failure;
  const finding = auditReport(run).findings[0]!;
  assert.match(finding.description, /2 sessions/);
  assert.ok(finding.eventIds.every(id => resolveReplayEvidence(run, id)));
  assert.equal(new Set(finding.eventIds.map(id => resolveReplayEvidence(run, id)!.attemptId)).size, 2);
  second.evidence = second.evidence.filter(file => file.kind !== 'video');
  assert.equal(auditReport(run).findings.length, 0);
  assert.equal(auditReport(run).leads.length, 1);
});

test('links milestones to applied inputs and counts only observable coverage', () => {
  const { run, a } = makeRun();
  const after = a.observations[1]!;
  const event = a.events[0]!;
  event.expectedChange = 'Activate the visible “00:33” option and inspect the next screen.';
  a.taughtControls = ['Press E to inspect.'];
  a.checkpoint = { scene: 'Mountain gate', route: ['click'], observationId: after.id, eventId: event.id };
  const coverage = describePlayCoverage(run);
  assert.deepEqual(coverage.longestRoute, ['Mountain gate']);
  assert.deepEqual(coverage.untriedKeys, ['e']);
  assert.deepEqual(coverage.inputs, ['click']);
  assert.equal(coverage.hudClicks, 1);
  assert.equal(coverage.observedOutcomes, 0);
  assert.equal(coverage.visibleEndings, 0);
  assert.ok(coverage.unverifiedObjectives.length > 0);
  a.checkpoint.eventId = 'event_unrelated';
  assert.deepEqual(describePlayCoverage(run).checkpoints, []);
  const modelClaim = { ...blankDraft, findings: [{ title: 'Gate reached', description: 'All paths worked', eventIds: [event.id] }] };
  assert.match(auditReport(run, modelClaim).summary, /Limited gameplay coverage/);
  assert.equal(auditReport(run, modelClaim).findings.length, 0);
});

test('a rule taking effect and a suggestion to explore are not defects, even with a reviewed replay', () => {
  const run = structuredClone(RUN_EXAMPLES.reporting);
  const event = run.attempts.at(-1)!.events[0]!;
  event.expectedChange = 'The player will move quickly through the hazard.';
  event.observedChange = 'Touching the hazard depleted the shield and ended the round.';
  const eventIds = [event.id];
  const findings = [{ title: 'Shield depletion ends round', description: 'A hazard depletes the shield and ends the round.', eventIds },
    { title: 'Hazards end play', description: 'Expected: ' + event.expectedChange + ' Observed: ' + event.observedChange, eventIds }];
  const leads = [{ title: 'Explore the dash ability', description: 'Try dashing around the obstacle.', eventIds }];
  const actual = auditReport(run, { summary: 'Hazards are a verified defect.', findings, leads, limitations: [] }, new Set(eventIds));
  assert.deepEqual(actual.findings, []);
  assert.deepEqual(actual.leads, []);
  assert.doesNotMatch(actual.summary, /verified defect/);
});

test('supports a stated mismatch only from the cited interaction or its reviewed frames', () => {
  const run = structuredClone(RUN_EXAMPLES.reporting);
  const event = run.attempts.at(-1)!.events[0]!;
  event.expectedChange = 'Moves remaining: 4.';
  event.observedChange = 'Moves remaining: 2.';
  const claim = { title: 'Move counter drops twice', description: 'Expected: Moves remaining: 4. Observed: Moves remaining: 2.', eventIds: [event.id] };
  const draft = { ...blankDraft, findings: [claim] };
  assert.deepEqual(auditReport(run, draft).findings, [claim]);
  event.observedChange = 'The captured image differed from the previous frame.';
  assert.deepEqual(auditReport(run, draft).findings, []);
  const visual = auditReport(run, draft, new Set([event.id]));
  assert.deepEqual(visual.findings, []);
  assert.deepEqual(visual.leads, [claim]);
  const other = run.attempts.at(-2)!.events[0]!;
  const mixed = { ...claim, eventIds: [event.id, other.id] };
  const shop = { ...claim, title: 'Shop stays open', description: 'Expected: Shop closes. Observed: Shop stays open.' };
  for (const reviewed of [new Set<typeof event.id>(), new Set(mixed.eventIds)]) {
    const audited = auditReport(run, { ...draft, findings: [mixed, shop] }, reviewed);
    assert.deepEqual([...audited.findings, ...audited.leads], []);
  }
});

test('reserves the outstanding failure for a fresh follow-up and persists its report even if cloud synthesis misses it', async () => {
  const { run, a } = makeRun();
  a.observations[1]!.visibleFailure = failure;
  let snapshot: RunRecord = run;
  let calls = 0;
  const completed = await investigateRun(run, {
    store: {
      async saveRun(value) { snapshot = value; }, async loadRun() { return snapshot; }, async listRuns() { return [snapshot]; },
    },
    inference: {
      async prepareDevice() { return { state: 'ready' }; },
      async generate(request) {
        assert.equal(request.purpose, 'report');
        calls++;
        return { output: blankDraft, trace: { source: 'cloud', route: 'cloud-only', durationMs: 1 } };
      },
    },
    async player({ attemptId, scenario }) {
      assert.match(scenario.description, /fresh session/);
      return { id: attemptId, scenarioId: scenario.id, startedAt: a.startedAt, decisions: 0, observations: [], events: [], evidence: [],
        outcome: { stopReason: 'time-limit', observedOutcome: 'Time expired', endedAt: a.outcome!.endedAt } };
    },
  }, { signal: new AbortController().signal });
  assert.equal(calls, 1);
  assert.equal(completed.phase, 'completed');
  assert.equal(completed.followUp.status, 'completed');
  assert.equal(completed.followUp.request.selectedBy, 'visible-failure');
  assert.equal(completed.followUp.request.inference, undefined);
  assert.equal(completed.report!.findings[0]!.title, failure);
  assert.equal(completed.report!.playCoverage!.observedOutcomes, 0);
});

test('prioritizes the replay pair showing an explicit error when the frame sharing budget is small', async () => {
  const run = structuredClone(RUN_EXAMPLES.reporting);
  const scored = run.attempts.at(-2)!;
  scored.observations[1]!.visibleFailure = failure;
  const frames = await selectInvestigationFrames({
    run, kinds: ['scored', 'follow-up'], maxEventPairs: 1,
    loadFrame: async () => ({ mimeType: 'image/png', base64: 'eA==' }),
  });
  assert.deepEqual(frames.map(f => f.eventId), [scored.events[0]!.id, scored.events[0]!.id]);
});

test('ordinary losses count as visible outcomes and answer only assignments that requested an ending', () => {
  const run = structuredClone(RUN_EXAMPLES.reporting);
  const scored = run.attempts.at(-2)!, follow = run.attempts.at(-1)!;
  const scoreGoal = run.scenarios.find(s => s.id === scored.scenarioId)!;
  scoreGoal.observableOutcome = 'Record the new ending and compare it with the original.';
  for (const a of [scored, follow]) {
    a.observations.at(-1)!.result = { kind: 'loss', summary: 'Game over' };
    a.outcome!.stopReason = 'loss';
  }
  const coverage = describePlayCoverage(run);
  assert.equal(coverage.observedOutcomes, 2);
  assert.equal(coverage.visibleEndings, 2);
  assert.ok(!coverage.unverifiedObjectives.includes(scoreGoal.observableOutcome));
  scoreGoal.observableOutcome = 'Record progress toward “Reach the purple tile before your moves run out.” or a visible ending.';
  assert.ok(describePlayCoverage(run).unverifiedObjectives.includes(scoreGoal.observableOutcome));
  assert.ok(coverage.unverifiedObjectives.includes(run.scenarios.find(s => s.id === follow.scenarioId)!.observableOutcome));
  const claim = 'Tester failures and incomplete exploration due to repeated loss states.';
  const report = auditReport(run, { ...blankDraft, summary: claim, limitations: [claim, 'Only the first area was reached.'] });
  assert.match(report.summary, /0 wins, 1 loss and 1 unknown outcome/);
  assert.match(report.summary, /2 of 3 scored and follow-up attempts had a visible ending/);
  assert.deepEqual(report.limitations, ['Only the first area was reached.']);
  assert.doesNotMatch(report.summary, /0 reached a time or decision limit/);
  const event = scored.events[0]!;
  event.observedChange = 'The access panel closed and the gate opened.';
  scoreGoal.observableOutcome = 'Open the gate using the access panel.';
  scored.outcome!.stopReason = 'completed';
  const after = scored.observations.find(o => o.id === event.afterObservationId)!;
  after.result = { kind: 'completed', summary: 'You won!', score: 120 };
  scored.checkpoint = { scene: 'Open gate', observationId: after.id, route: ['click'], score: 120 };
  assert.ok(describePlayCoverage(run).unverifiedObjectives.includes(scoreGoal.observableOutcome), 'legacy goal has no cited milestone');
  assert.match(auditReport(run).summary, /highest verified score was 120 and the median was 120/);
  assert.match(auditReport(run).summary, /0 of 3 stopped on a model or browser error/);
  scored.outcome!.stopReason = 'browser-error';
  assert.equal(describePlayCoverage(run).observedOutcomes, 2);
  const realError = 'Browser errors interrupted play.';
  assert.ok(auditReport(run, { ...blankDraft, limitations: [realError] }).limitations.includes(realError));
});

test('a fictional comparison gets one correction and cannot replace verified round totals', async () => {
  const run = structuredClone(RUN_EXAMPLES.reporting);
  const first = run.attempts.at(-2)!;
  const repeat = run.attempts.at(-1)!;
  const loss = run.attempts.at(-3)!;
  for (const a of [first, repeat]) a.observations[1]!.result = { kind: 'completed', summary: 'You win!' };
  const third = { ...run.scenarios.find(s => s.id === repeat.scenarioId)!, kind: 'scored' as const, id: 'scenario_third' as const };
  run.scenarios.push(third);
  run.attempts.push({ ...repeat, scenarioId: third.id, id: 'attempt_third', events: [],
    observations: [{ ...repeat.observations[1]!, id: 'observation_win', frameId: 'evidence_win' }],
    evidence: [{ id: 'evidence_win', attemptId: 'attempt_third', kind: 'frame', mimeType: 'image/png' }] });
  loss.observations = [{ ...first.observations[1]!, id: 'observation_loss', frameId: 'evidence_loss', result: { kind: 'loss', summary: 'Game over' } }];
  loss.evidence = [{ id: 'evidence_loss', attemptId: loss.id, kind: 'frame', mimeType: 'image/png' }];
  run.limits.scoredAttempts = 3;
  let calls = 0;
  const result = await investigateRun(run, {
    store: { async saveRun() {}, async loadRun() { return run; }, async listRuns() { return [run]; } },
    inference: {
      async prepareDevice() { return { state: 'ready' }; },
      async generate(request) {
        if (request.purpose !== 'report') throw Error('No device brief');
        calls++;
        if (calls === 2) assert.match(request.input.correction!.error, /does not match/);
        return { output: { ...blankDraft, summary: 'Three wins.', findings: [{ title: 'Shop stays open',
          description: 'Expected: Shop closes. Observed: Shop stays open.', eventIds: [first.events[0]!.id] }] },
          trace: { source: 'cloud', route: 'cloud-only', durationMs: 2 } };
      },
    }, maxReportCorrections: 1,
  }, { signal: new AbortController().signal });
  assert.equal(calls, 2);
  assert.match(result.report!.summary, /2 wins, 1 loss/);
  assert.deepEqual(result.report!.findings, []);
});
