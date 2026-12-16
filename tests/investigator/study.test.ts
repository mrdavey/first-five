import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createId, exampleRunRequest, normalizeRunInput, resolveRunInput, resolveReplayEvidence, testDigest,
  verifiedStudyTrials, type AttemptRecord, type RunRecord, type TestSpec,
} from '../../src/contracts/index.ts';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { independentSlots } from '../../src/campaign/independent.ts';
import { describePlayCoverage } from '../../src/investigator/play-coverage.ts';
import { briefChoices } from '../../src/investigator/report-brief.ts';
import { studyResults } from '../../src/investigator/study.ts';

const spec: TestSpec = {
  schema: 'TestSpec', version: 1, testId: 'button', revision: 1, question: 'Did pressing A light the relay?',
  milestones: [
    { id: 'start', condition: 'Relay off', evidence: 'observation' },
    { id: 'lit', condition: 'Relay on', evidence: 'input-effect', after: 'start', key: 'A', failureText: 'Relay disconnected' },
  ],
};

async function study(): Promise<RunRecord> {
  const settings = normalizeRunInput(await resolveRunInput(spec, { ...exampleRunRequest,
    testDigest: await testDigest(spec), sharedProgress: true, limits: { ...exampleRunRequest.limits, scoredAttempts: 5 } }));
  const slots = independentSlots(settings);
  const run = { ...RUN_EXAMPLES.setup, ...settings, scenarios: slots, attempts: [] as AttemptRecord[] };
  const time = run.createdAt;
  for (const [index, caption] of ['Relay on', 'Relay disconnected', 'Relay on', 'Moving'].entries()) {
    const id = createId('attempt'), duration = (index + 1) * 600;
    const before = createId('observation'), after = createId('observation');
    const observations = [before, after].map((obs, i) => ({
      id: obs, frameId: createId('evidence'), capturedAt: time, width: 960, height: 640,
      captions: [i ? caption : 'Relay off'], playMs: i * duration,
    }));
    run.attempts.push({
      id, scenarioId: slots[index]!.id, startedAt: time, decisions: 1,
      trial: { startObservationId: before, startupMs: 5000, inputs: 1, elapsedMs: duration, milestones: [] },
      observations, evidence: observations.map(o => ({ id: o.frameId, attemptId: id, kind: 'frame', mimeType: 'image/png' })),
      events: [{ id: createId('event'), actionId: createId('action'), result: 'applied', startedAt: time,
        videoOffsetMs: 5010, observationToInputMs: 10, action: { type: 'key', key: 'A' },
        beforeObservationId: before, afterObservationId: after, expectedChange: 'Light the relay', observedChange: 'Relay on',
        inference: { source: 'device', route: 'device-preferred', durationMs: 10 } }],
      outcome: { stopReason: 'loss', observedOutcome: 'Lost', endedAt: time },
    });
  }
  return run;
}

test('separates assigned and exposed denominators, preserves missing video and computes the even-sample median', async () => {
  const run = await study();
  const row = studyResults(run)[0]!;
  assert.deepEqual([row.requested, row.started, row.reached, row.verified, row.failed, row.unresolved, row.losses], [5, 4, 4, 2, 1, 1, 4]);
  assert.deepEqual([row.interactionRate, row.successRate, row.timed, row.medianMs, row.freshStart], [.5, .4, 2, 1200, false]);
  assert.equal(resolveReplayEvidence(run, run.attempts[0]!.events[0]!.id), null);
  const coverage = describePlayCoverage(run);
  assert.equal(coverage.answers?.filter(a => a.status === 'answered').length, 2);
  const brief = briefChoices(run, { summary: 'All succeeded', findings: [], leads: [], limitations: [] }, coverage);
  assert.match(brief.tested[0]!, /2\/5/);
  assert.doesNotMatch(JSON.stringify(brief), /All succeeded/);
});

test('refuses ambiguous events, borrowed frames, missing after frames and an unsupported claim from the player', async () => {
  const run = await study();
  const [a, b, c, d] = run.attempts as [AttemptRecord, AttemptRecord, AttemptRecord, AttemptRecord];
  b.events[0]!.id = a.events[0]!.id;
  c.evidence[1]!.attemptId = a.id;
  delete d.events[0]!.afterObservationId;
  const verified = verifiedStudyTrials(run);
  assert.ok(run.attempts.every(attempt => verified.get(attempt.id)?.milestones.length === 1));
  assert.equal(studyResults(run)[0]!.failed, 0);
  assert.equal(studyResults(run)[0]!.verified, 0);
});
