import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  canonicalJson, capabilities, checkpointProgress, evidenceBundle, exampleEvidenceBundle, exampleRunRequest as request,
  exampleTestSpec as spec, negotiate, normalizeRunInput, parsePortableJson, progressEventSchema, resolveRunInput,
  runRequestSchema, summarizeEvidence, testDigest, testSpecSchema, verifyEvidenceBundle, type ProgressEvent, type RunRecord,
} from '../../src/contracts/index.ts';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';

test('portable examples pin a digest across key ordering and JSON encodings', async () => {
  const example = async (name: string) => parsePortableJson(await readFile('examples/beacon.' + name + '.json', 'utf8'));
  assert.deepEqual(await example('test'), spec);
  assert.deepEqual(await example('request'), request);
  const reordered = Object.fromEntries(Object.entries(spec).reverse());
  assert.equal(await testDigest(testSpecSchema.parse(reordered)), 'e50b1e97e30198024f016acdcbcdcebc2e7d5133bfacbfb3cc5725dd38349e8e');
  assert.equal(canonicalJson({ 5: -0, 11: [1e-7, '🚀'] }), '{"11":[1e-7,"🚀"],"5":0}');
  for (const invalid of ['{"k":{"a":1,"\\u0061":2}}', '[9007199254740992]', '[1e400]']) assert.throws(() => parsePortableJson(invalid));
  assert.deepEqual(parsePortableJson('[{"a":"a\\" :"},{"a":2}]'), [{ a: 'a" :' }, { a: 2 }]);
});

test('invalid portable instructions, cycles, changed test and conflicting settings fail before execution', async () => {
  for (const bad of [{ schema: 'StudyPlan' }, { version: 2 }, { url: 'http://host' }, { script: 'click' },
    { question: '<script>alert(1)</script>' }, { question: 'https://user:password@example.org/' },
    { milestones: [{ ...spec.milestones[0], after: spec.milestones[1]!.id }, spec.milestones[1]] },
    { milestones: [spec.milestones[0], spec.milestones[0]] }, { hint: { ...spec.hint, onMilestone: 'missing' } }]) {
    assert.equal(testSpecSchema.safeParse({ ...spec, ...bad }).success, false);
  }
  for (const bad of [{ gameUrl: 'http://user:pass@example.org' }, { gameUrl: 'file:///tmp/x' }, { requiredInputs: ['eval'] },
    { limits: { ...request.limits, maxFollowUps: 1 } }, { decisionIntervalMs: 500 }, { permissions: { cloudFrames: false } }]) {
    assert.equal(runRequestSchema.safeParse({ ...request, ...bad }).success, false);
  }
  await assert.rejects(resolveRunInput({ ...spec, revision: 2 }, request), /digest/i);
  await assert.rejects(resolveRunInput(spec, { ...request, mode: 'directed' }), /brief/);
  const input = await resolveRunInput(spec, { ...request, alternate: true });
  assert.equal(normalizeRunInput(input).limits.scoredAttempts, 2);
  assert.throws(() => normalizeRunInput({ ...input, allowCloudFrames: true }), /conflict/);
  assert.throws(() => normalizeRunInput({ ...input, limits: { scoredAttempts: 1 } }), /conflict/);
  assert.throws(() => negotiate(request, capabilities(['adapter'])), /player.route/);
  assert.throws(() => negotiate({ ...request, requiredInputs: ['drag'] },
    { ...capabilities(['device-only']), inputs: ['key'] }), /requiredInputs.0/);
});

test('progress suppresses duplicates, detects gaps and continues after a process restart', () => {
  const events: ProgressEvent[] = [];
  const update = checkpointProgress(e => events.push(e));
  const first = RUN_EXAMPLES.setup;
  const next = { ...RUN_EXAMPLES.scored, revision: 1 };
  update(first);
  update(next);
  update(first);
  const tail = { ...next, phase: 'completed' as const, revision: 2 };
  assert.throws(() => update({ ...tail, revision: 3 }), /gap/);
  checkpointProgress(e => events.push(e), next)(tail);
  assert.deepEqual(events.map(e => e.sequence), events.map((_, i) => i + 1));
  assert.equal(events.at(-1)?.kind, 'completion');
  assert.equal(progressEventSchema.safeParse({ ...events[0], latestFrame: {} }).success, false);
});

test('only approved captions and linked effects survive a round trip, including after an ordinary loss', async () => {
  const normalized = normalizeRunInput(await resolveRunInput(spec, { ...request, gameUrl: 'https://example.org/?key=secret' }));
  const source = structuredClone(RUN_EXAMPLES.reporting.attempts.find(a => a.id === 'attempt_help')!);
  source.observations.forEach((frame, index) => {
    frame.playMs = index * 1000;
    frame.captions = [spec.milestones[index]!.condition, 'user@example.org'];
  });
  source.trial = { elapsedMs: 1100, startupMs: 100, inputs: 1, startObservationId: source.observations[0]!.id, milestones: [] };
  source.outcome!.stopReason = 'loss';
  const run: RunRecord = {
    ...RUN_EXAMPLES.setup, ...normalized, id: 'run_trial-beacon-a-01', phase: 'completed', attempts: [source],
    scenarios: [{ id: source.scenarioId, description: 'secret', observableOutcome: 'secret', kind: 'scored', conditionId: 'unaided' }],
  };
  const bundle = await verifyEvidenceBundle(evidenceBundle(run));
  assert.doesNotMatch(JSON.stringify(bundle), /secret|example.org|expectedChange|gameUrl/);
  assert.equal(summarizeEvidence(bundle)[0]?.successes, 1);
  assert.equal(bundle.attempts[0]?.milestones[1]?.eventId, source.events[0]?.id);
  assert.equal(summarizeEvidence(await verifyEvidenceBundle(exampleEvidenceBundle))[0]!.notStarted, 1);
  await assert.rejects(verifyEvidenceBundle({ ...bundle, test: { ...spec, revision: 2 } }), /digest/i);
  const a = bundle.attempts[0]!;
  for (const bad of [{ events: [...a.events, ...a.events] }, { observations: a.observations.slice(0, 1) },
    { events: [{ ...a.events[0], result: 'failed' }] }, { events: [{ ...a.events[0], afterObservationId: 'observation_other' }] },
    { observations: a.observations.map(o => ({ ...o, captions: [] })) }, { milestones: [a.milestones[1]] }]) {
    await assert.rejects(verifyEvidenceBundle({ ...bundle, attempts: [{ ...a, ...bad }] }));
  }
});
