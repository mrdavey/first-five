import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewProgress } from '../../src/campaign/review-progress.ts';
import { lessons } from '../../src/campaign/progression.ts';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { assertCloudFramePolicy, createId } from '../../src/contracts/index.ts';
import type { InferenceAdapter, InferenceRequest } from '../../src/contracts/index.ts';
import { buildInferencePrompt } from '../../src/inference/adapter.ts';

function setup() {
  const run = structuredClone(RUN_EXAMPLES.investigating);
  const a = run.attempts.at(-1)!;
  const [before, after] = a.observations;
  const event = a.events[0]!;
  for (const [i, obs] of [before!, after!].entries()) {
    const id = createId('observation'), frameId = createId('evidence');
    a.observations.push({ ...obs, id, frameId, capturedAt: new Date(Date.parse(after!.capturedAt) + 5_000 * (i + 1)).toISOString() });
    a.evidence.push({ id: frameId, kind: 'frame', mimeType: 'image/png', attemptId: a.id });
  }
  const lastEvent = { ...event, id: createId('event'), videoOffsetMs: event.videoOffsetMs + 8_000,
    beforeObservationId: a.observations[2]!.id, afterObservationId: a.observations[3]!.id };
  a.events.push(lastEvent);
  a.stallEvidence = { kind: 'control', eventIds: [event.id, lastEvent.id], keys: [], inputCount: 2, spanMs: 10_000 };
  return { run, a };
}

const options = { signal: new AbortController().signal };
const image = { mimeType: 'image/png' as const, base64: 'AAAA' };
const output = { state: 'stalled', observation: 'The same panel stayed open after both clicks.', nextExperiment: 'Look for another labeled exit.' };
const model: InferenceAdapter = {
  async prepareDevice() { throw Error('Unexpected device setup'); },
  async generate(request) {
    assert.equal(request.purpose, 'review-progress');
    assert.equal(request.route, 'cloud-only');
    assert.equal(request.allowCloudFrames, true);
    const frames = request.input.frames;
    assert.equal(frames.length, 4);
    assert.ok(frames.every((f, i) => !i || frames[i - 1]!.elapsedMs < f.elapsedMs));
    assert.match(frames.at(-1)!.inputs, /Click/);
    assert.equal(buildInferencePrompt(request).filter(part => 'inlineData' in part).length, 4);
    return { output, trace: { source: 'cloud', route: 'cloud-only', durationMs: 1 } };
  },
};

test('reviews four ordered original frames with the actions between them and carries the suggestion into later play', async () => {
  const { run, a } = setup();
  a.progressReview = await reviewProgress(run, a, async () => image, model, options);
  assert.deepEqual(a.progressReview?.frameIds, a.observations.map(o => o.frameId));
  assert.ok(lessons(run).memory.includes(output.nextExperiment));
});

test('private, missing and unowned evidence cannot issue a cloud review', async () => {
  const { run, a } = setup();
  let reads = 0, calls = 0;
  const missing = async () => { reads++; return null; };
  const unused: InferenceAdapter = { ...model, async generate() { calls++; throw Error('unexpected cloud call'); } };
  run.input.allowCloudFrames = false;
  assert.equal(await reviewProgress(run, a, missing, unused, options), undefined);
  assert.equal(reads, 0);
  const denied: InferenceRequest = { purpose: 'review-progress', route: 'cloud-only', allowCloudFrames: false,
    input: { frames: [{ image, elapsedMs: 10, inputs: 'Right' }] } };
  assert.throws(() => assertCloudFramePolicy(denied));
  assert.throws(() => buildInferencePrompt(denied));
  run.input.allowCloudFrames = true;
  assert.equal(await reviewProgress(run, a, missing, unused, options), undefined);
  assert.equal(reads, 4);
  a.stallEvidence!.eventIds = [createId('event')];
  assert.equal(await reviewProgress(run, a, missing, unused, options), undefined);
  assert.equal(reads, 4);
  assert.equal(calls, 0);
});

test('a live review needs owned action frames but can run before the video closes; reference sharing also obeys consent', async () => {
  const { run, a } = setup();
  delete a.outcome;
  a.evidence = a.evidence.filter(f => f.kind !== 'video');
  const review = await reviewProgress(run, a, async () => image, model, options);
  assert.equal(review?.state, 'stalled');
  const unowned = a.evidence.find(f => f.id === a.observations[0]!.frameId)!;
  unowned.attemptId = 'attempt_foreign';
  let reads = 0;
  assert.equal(await reviewProgress(run, a, async () => { reads++; return image; }, model, options), undefined);
  assert.equal(reads, 0);
  const denied: InferenceRequest = { purpose: 'review-progress', route: 'cloud-only', allowCloudFrames: false,
    input: { frames: [], reference: { image, role: 'reapproach', inputs: 'Walk' } } };
  assert.throws(() => buildInferencePrompt(denied), /sharing/);
});
