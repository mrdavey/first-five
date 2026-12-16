import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCampaign } from '../../src/campaign/index.ts';
import { independentSlots, playIndependent } from '../../src/campaign/independent.ts';
import {
  createId, exampleRunRequest, getReportNextStep, normalizeRunInput, resolveRunInput, testDigest, verifiedStudyTrials,
  type AttemptId, type BrowserRunner, type InferenceAdapter, type InferenceRequest, type RunRecord,
  type RunRequest, type TestSpec,
} from '../../src/contracts/index.ts';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { createMemoryRunStore } from '../../src/controller/bridge.ts';
import { studyResults } from '../../src/investigator/study.ts';
import { LocalRunStore } from '../../src/runner/storage.ts';

const testSpec: TestSpec = {
  schema: 'TestSpec', version: 1, testId: 'lamp', revision: 1, question: 'EVALUATOR_QUESTION',
  milestones: [
    { id: 'lamp', condition: 'EVALUATOR_REACH', visibleText: 'Panel', evidence: 'observation' },
    { id: 'lit', condition: 'EVALUATOR_EFFECT', visibleText: 'Lamp lit', key: 'Shift',
      evidence: 'input-effect', after: 'lamp', beforeText: 'Panel', failureText: 'Switch failed' },
  ],
  hint: { conditionId: 'GROUP_ID', onMilestone: 'lamp', afterMs: 0, text: 'PRIVATE_HINT' },
};

async function input(overrides: Partial<RunRequest> = {}, spec = testSpec) {
  return resolveRunInput(spec, { ...exampleRunRequest, testDigest: await testDigest(spec), ...overrides });
}

const finish = { type: 'finish', outcome: 'loss', detail: 'Ran out of time.' };
const act = { type: 'act', expectedChange: 'Try an input', action: { type: 'key', key: 'Shift' } };

function fixture(decide: (request: Extract<InferenceRequest, { purpose: 'play' }>) => unknown = request =>
  request.input.history.length ? finish : act, captions: string[][] = [['Panel'], ['Lamp lit']]) {
  const requests: InferenceRequest[] = [];
  const counts = new Map<AttemptId, number>();
  const store = createMemoryRunStore();
  const runner: BrowserRunner = {
    async openAttempt({ attemptId }) {
      assert.ok(!counts.has(attemptId));
      counts.set(attemptId, 0);
    },
    async capture(attemptId) {
      const count = counts.get(attemptId)!;
      counts.set(attemptId, count + 1);
      const frameId = createId('evidence');
      return { visibleText: captions[Math.min(count, captions.length - 1)],
        image: { mimeType: 'image/png', base64: 'abc' },
        evidence: { id: frameId, kind: 'frame', mimeType: 'image/png', attemptId },
        observation: { id: createId('observation'), frameId, capturedAt: new Date().toISOString(), width: 960, height: 640 } };
    },
    async execute({ actionId }) {
      return { actionId, result: 'applied', videoOffsetMs: 7800, startedAt: new Date().toISOString(), observationToInputMs: 10 };
    },
    async closeAttempt() { return null; },
  };
  const inference: InferenceAdapter = {
    async prepareDevice() { return { state: 'ready' }; },
    async generate(request) {
      requests.push(structuredClone(request));
      assert.equal(request.purpose, 'play');
      return { trace: { route: request.route, source: 'device', durationMs: 10 }, output: await decide(request) };
    },
  };
  return { runner, inference, store, requests, counts };
}
const options = () => ({ signal: new AbortController().signal });

for (const concurrency of [1, 3]) test('isolates hints and history at concurrency ' + concurrency, async () => {
  const f = fixture(request => request.input.history.length ? finish : { ...act, acknowledgedHint: true });
  f.store.loadGameLessons = async () => { throw Error('SHARED_LESSON'); };
  const campaign = createCampaign(f);
  const draft = await input({ alternate: true, limits: { ...exampleRunRequest.limits, scoredAttempts: 2, concurrency } });
  const run = await campaign.start(draft, options());
  assert.equal(run.phase, 'completed', run.failure?.message);
  assert.equal(getReportNextStep(run), 'done');
  assert.deepEqual(run.scenarios.map(s => s.conditionId), ['unaided', 'GROUP_ID', 'unaided', 'GROUP_ID']);
  assert.equal(f.counts.size, 4);
  assert.equal(run.knowledge, undefined);
  assert.equal(f.requests.length, 8);
  assert.doesNotMatch(JSON.stringify(f.requests), /EVALUATOR|GROUP_ID|SHARED_LESSON|priorPlays|knowledge/);
  assert.equal(f.requests.filter(r => r.purpose === 'play' && r.input.instructions === 'PRIVATE_HINT').length, 2);
  const events = f.requests.flatMap(r => r.purpose === 'play' ? r.input.history.map(e => e.id) : []);
  assert.equal(new Set(events).size, 4);
  assert.equal(events.length, 4);
  const opening = f.requests.filter(r => r.purpose === 'play' && !r.input.history.length);
  assert.equal(opening.length, 4);
  assert.doesNotMatch(JSON.stringify(opening), /Lamp lit/);
  assert.deepEqual(studyResults(run).map(r => [r.requested, r.verified, r.delivered, r.acknowledged, r.losses]),
    [[2, 2, 0, 0, 2], [2, 2, 2, 2, 2]]);
  assert.deepEqual(await campaign.start(draft, options()), run);
  assert.equal(f.counts.size, 4);
  await assert.rejects(campaign.start(await input(), options()), /[Cc]onflict/);
});

test('repairs an invalid decision without repeating a hint or leaking evaluator fields', async () => {
  let first = true;
  const f = fixture(() => { if (first) { first = false; return { invalid: true }; } return finish; }, [['Panel']]);
  const run = await createCampaign(f).start(await input({ conditionId: 'GROUP_ID' }), options());
  assert.equal(run.attempts[0]?.invalidReplies, 1);
  assert.equal(f.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(f.requests[1]), /PRIVATE_HINT|EVALUATOR|GROUP_ID/);
  assert.equal(studyResults(run)[0]!.delivered, 1);
  assert.equal(studyResults(run)[0]!.verified, 0);
});

test('keeps unreached, early success and ambiguous automatic changes separate from interaction proof', async () => {
  for (const [captions, reached, attempted] of [
    [[['No cue'], ['Lamp lit']], 0, 0],
    [[['Panel'], ['Panel']], 1, 1],
    [[['Panel', 'Lamp lit'], ['Lamp lit']], 1, 1],
  ] as const) {
    const f = fixture(undefined, captions.map(c => [...c]));
    const run = await createCampaign(f).start(await input(), options());
    const row = studyResults(run)[0]!;
    assert.deepEqual([row.reached, row.attempted, row.verified, row.medianMs, row.unresolved], [reached, attempted, 0, null, 1]);
  }
  const f = fixture();
  const run = await createCampaign(f).start(await input({ conditionId: 'GROUP_ID' },
    { ...testSpec, milestones: testSpec.milestones.slice(0, 1) }), options());
  assert.doesNotMatch(JSON.stringify(f.requests), /PRIVATE_HINT/);
  const row = studyResults(run)[0]!;
  assert.deepEqual([row.eligible, row.delivered, row.beforeHint, row.verified], [1, 0, 1, 1]);
});

test('counts spent slots once on Stop and resume and rejects stale citations after reopening', async () => {
  const stop = new AbortController();
  const f = fixture(() => { stop.abort(); return act; });
  const draft = await input({ limits: { ...exampleRunRequest.limits, scoredAttempts: 3, concurrency: 1 } });
  const stopped = await createCampaign(f).start(draft, { signal: stop.signal });
  assert.equal(stopped.phase, 'stopped');
  assert.equal(studyResults(stopped)[0]!.notStarted, 2);
  const resumed = await createCampaign({ ...fixture(), store: f.store }).resume(stopped, options());
  assert.equal(resumed.attempts[0]?.id, stopped.attempts[0]?.id);
  const row = studyResults(resumed)[0]!;
  assert.deepEqual([row.requested, row.started, row.stopped, row.verified], [3, 3, 1, 2]);
  assert.equal(row.successRate, 2 / 3);
  const [, a, b] = resumed.attempts;
  a!.events[0]!.afterObservationId = b!.observations[1]!.id;
  assert.equal(verifiedStudyTrials(resumed).get(a!.id)!.milestones.length, 1);
  assert.equal(studyResults(resumed)[0]!.verified, 1);
  b!.observations[1]!.playMs = resumed.limits.maxAttemptMs;
  assert.equal(studyResults(resumed)[0]!.verified, 0);
});

test('starts the play clock at the gate and times the first effect independently from video offsets', async () => {
  let ms = 0;
  const f = fixture(request => { ms += 22; return request.input.history.length ? finish : act; }, [['Loading'], ['Panel'], ['Lamp lit']]);
  const capture = f.runner.capture;
  f.runner.capture = async id => { ms += 550; return capture(id); };
  const normalized = normalizeRunInput(await input({}, { ...testSpec, startGate: 'Panel' }));
  const run: RunRecord = { ...RUN_EXAMPLES.setup, ...normalized, scenarios: independentSlots(normalized) };
  const slot = run.scenarios[0]!;
  const attempt = await playIndependent(f.runner, f.inference, run, slot, { id: createId('attempt'), scenarioId: slot.id,
    startedAt: new Date().toISOString(), decisions: 0, events: [], observations: [], evidence: [] }, options(), async () => {}, () => ms);
  assert.equal(attempt.trial?.startupMs, 1100);
  assert.equal(attempt.trial?.elapsedMs, 594);
  assert.equal(attempt.trial?.startObservationId, attempt.observations[1]?.id);
  assert.equal(studyResults({ ...run, attempts: [attempt] })[0]!.medianMs, 572);
});

test('enforces independent startup, inference, decision and input limits before late dispatch', async () => {
  for (const [reason, limits, sent] of [
    ['startup-limit', { maxStartupMs: 10 }, 0],
    ['time-limit', { maxAttemptMs: 10 }, 0],
    ['decision-limit', { maxDecisionsPerAttempt: 2 }, 2],
    ['input-limit', { maxInputsPerAttempt: 1 }, 1],
  ] as const) {
    const f = fixture(async () => {
      if (reason === 'time-limit') await new Promise(resolve => setTimeout(resolve, 45));
      return act;
    });
    const draft = await input({ limits: { ...exampleRunRequest.limits, ...limits } },
      reason === 'startup-limit' ? { ...testSpec, startGate: 'Absent' } : testSpec);
    const result = await createCampaign(f).start(draft, options());
    const attempt = result.attempts[0]!;
    assert.equal(attempt.outcome?.stopReason, reason);
    assert.equal(attempt.events.length, sent);
  }
});

test('isolates lessons even for a legacy independent snapshot and rejects changed criteria before preparation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'trial-lessons-'));
  const store = new LocalRunStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const sample = RUN_EXAMPLES.setup;
  await store.saveRun({ ...sample, input: { ...sample.input, mode: 'independent' },
    knowledge: { controls: ['Hidden'], objectives: [], limitations: [], triedPaths: [] } }, null);
  assert.equal(await store.loadGameLessons(sample.input.gameUrl), null);
  await store.deleteRuns([sample.id]);
  assert.equal(await store.loadGameLessons(sample.input.gameUrl), null);
  const f = fixture();
  let prepared = 0;
  f.inference.prepareDevice = async () => { prepared++; return { state: 'ready' }; };
  const draft = await input();
  draft.portable!.test.question = 'Different question';
  await assert.rejects(createCampaign({ ...f, store }).start(draft, options()), /testDigest/);
  assert.equal(prepared, 0);
  assert.equal(f.counts.size, 0);
});

test('records the scene before each input without counting a menu as gameplay', async () => {
  const f = fixture(() => act, [['Paused'], ['Panel'], ['Lamp lit']]);
  const run = await createCampaign(f).start(await input({ limits: { ...exampleRunRequest.limits, maxInputsPerAttempt: 2 } }), options());
  assert.deepEqual(run.attempts[0]!.events.map(e => e.playState), ['other', 'gameplay']);
});
