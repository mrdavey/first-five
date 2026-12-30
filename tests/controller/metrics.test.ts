import assert from 'node:assert/strict';
import test from 'node:test';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import type { ControllerBridge, InferenceAdapter, InferenceRequest, RunMetrics } from '../../src/contracts/index.ts';
import { createMemoryRunStore } from '../../src/controller/bridge.ts';
import { emptyMetrics, formatRunTime, sampleCompute, savedElapsedMs, withRunMetrics } from '../../src/controller/metrics.ts';

const host = { total: 100, idle: 80, totalMemory: 2048, freeMemory: 1000, runnerRss: 120 };

test('CPU uses host counter deltas and retains peaks across a bounded sample window', () => {
  const metrics = emptyMetrics();
  sampleCompute(metrics, host);
  assert.equal(metrics.recentCompute[0]?.cpuPercent, undefined);
  for (let i = 0; i < 124; i++) sampleCompute(metrics, { ...host, total: 200, idle: 155 }, host);
  assert.equal(metrics.computeSamples, 125);
  assert.equal(metrics.recentCompute.length, 120);
  assert.equal(metrics.peakCpuPercent, 25);
  assert.equal(metrics.peakRunnerRss, 120);
  assert.equal(metrics.peakHostMemory, 1048);
  assert.equal(metrics.recentCompute[0]?.usedMemory, 1048);
});

test('run metrics count adapter requests once, use reported sources, isolate errors and accumulate on retry', async () => {
  const store = createMemoryRunStore();
  const bridge = { ...store, readHostCounters: async () => host } as ControllerBridge;
  let fail = false;
  let recovery: 'visual' | 'text' | undefined;
  const model: InferenceAdapter = { async prepareDevice() { return { state: 'ready' }; },
    async generate() {
      if (fail) throw Error('Interrupted');
      return { output: [], trace: { source: 'device', route: 'device-preferred', durationMs: 17, contextRecovery: recovery } };
    } };
  const request: InferenceRequest = { purpose: 'plan', route: 'device-preferred', allowCloudFrames: false,
    input: { knowledge: RUN_EXAMPLES.completed.knowledge!, instructions: '', count: 1, existing: [] } };
  const live: RunMetrics[] = [];
  const options = { signal: new AbortController().signal, onProgress: (p: { metrics?: RunMetrics }) => {
    if (p.metrics) live.push(p.metrics);
  } };
  const saved = await withRunMetrics(bridge, model, options, async (ports, inference) => {
    const run = { ...RUN_EXAMPLES.setup, revision: 0 };
    await Promise.all([inference.generate(request), inference.generate(request)]);
    fail = true;
    await assert.rejects(inference.generate(request));
    await assert.rejects(inference.generate(request, AbortSignal.abort()));
    await ports.saveRun(run, null);
    return run;
  }, 'start');
  assert.deepEqual(saved.metrics?.requests.plan, { device: 2, cloud: 0, failed: 1, cancelled: 1, durationMs: 34 });
  assert.equal(live.at(-1)?.requests.plan?.cancelled, 1);
  assert.deepEqual(saved.metrics?.contextRecoveries, { visual: 0, text: 0 });
  assert.equal((await store.loadRun(saved.id))?.metrics?.computeSamples, 1);
  fail = false;
  recovery = 'visual';
  const retried = await withRunMetrics(bridge, model, options, async (ports, inference) => {
    const prior = (await ports.loadRun(saved.id))!;
    const next = { ...prior, revision: prior.revision + 1 };
    await inference.generate(request);
    await ports.saveRun(next, prior.revision);
    return next;
  }, 'retry');
  assert.equal(retried.metrics!.requests.plan?.device, 3);
  assert.deepEqual(retried.metrics?.contextRecoveries, { visual: 1, text: 0 });
  assert.equal(retried.metrics?.partial, false);
});

test('abandoned inference is counted immediately and a late reply cannot overwrite it', async () => {
  const bridge = { ...createMemoryRunStore(), readHostCounters: async () => host } as ControllerBridge;
  const late = Promise.withResolvers<Awaited<ReturnType<InferenceAdapter['generate']>>>();
  const model: InferenceAdapter = { async prepareDevice() { return { state: 'ready' }; }, generate: () => late.promise };
  const stop = new AbortController();
  const result = await withRunMetrics(bridge, model, { signal: new AbortController().signal }, async (ports, inference) => {
    const pending = inference.generate({ purpose: 'plan', route: 'device-preferred', allowCloudFrames: false,
      input: { knowledge: RUN_EXAMPLES.completed.knowledge!, count: 1, existing: [] } }, stop.signal);
    stop.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    late.resolve({ output: [], trace: { source: 'device', route: 'device-preferred', durationMs: 600 } });
    await Promise.resolve();
    await ports.saveRun(RUN_EXAMPLES.setup, null);
    return RUN_EXAMPLES.setup;
  }, 'start');
  assert.deepEqual(result.metrics?.requests.plan, { device: 0, cloud: 0, failed: 0, cancelled: 1, durationMs: 0 });
});

test('elapsed time covers concurrent play and report synthesis, freezes on stop or failure and skips idle time on retries', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const bridge = { ...createMemoryRunStore(), readHostCounters: async () => host } as ControllerBridge;
  const model: InferenceAdapter = { prepareDevice: async () => ({ state: 'ready' }), generate: async () => {
    throw Error('Unexpected inference');
  } };
  const options = { signal: new AbortController().signal };
  const failed = await withRunMetrics(bridge, model, options, async ports => {
    const playing = { ...RUN_EXAMPLES.scored, revision: 0 };
    now += 35_000;
    await ports.saveRun(playing, null);
    const failed = { ...playing, phase: 'failed' as const, revision: 1 };
    now += 8000;
    await ports.saveRun(failed, 0);
    return failed;
  }, 'start');
  assert.equal(savedElapsedMs(failed), 43_000);
  now += 8 * 86_400_000;
  assert.equal(savedElapsedMs((await bridge.loadRun(failed.id))!), 43_000);
  const retried = await withRunMetrics(bridge, model, options, async ports => {
    const prior = (await ports.loadRun(failed.id))!;
    now += 1300;
    const finish = { ...prior, phase: 'stopped' as const, revision: 2 };
    await ports.saveRun(finish, 1);
    return finish;
  }, 'retry');
  assert.equal(savedElapsedMs(retried), 44_300);
  const completed = await withRunMetrics(bridge, model, options, async ports => {
    const prior = (await ports.loadRun(failed.id))!;
    now += 700;
    const finish = { ...RUN_EXAMPLES.completed, id: prior.id, revision: 3 };
    await ports.saveRun(finish, 2);
    return finish;
  }, 'retry');
  assert.equal(savedElapsedMs(completed), 45_000);
  now += 2 * 86_400_000;
  const edited = await withRunMetrics(bridge, model, options, async ports => {
    const prior = (await ports.loadRun(failed.id))!;
    now += 6000;
    const edit = { ...prior, updatedAt: new Date().toISOString(), revision: 4 };
    await ports.saveRun(edit, 3);
    return edit;
  }, 'brief');
  assert.equal(savedElapsedMs(edited), 45_000);
});

test('historical duration requires corroborated timestamps and survives a later report edit', () => {
  const start = '2026-11-30T17:24:47.688Z', end = '2026-11-30T18:08:01.318Z';
  const run = { ...RUN_EXAMPLES.completed, createdAt: start, updatedAt: '2026-12-05T10:00:00.000Z',
    report: { ...RUN_EXAMPLES.completed.report!, completedAt: end }, metrics: emptyMetrics() };
  run.metrics.computeSamples = 1297;
  run.metrics.recentCompute.push({ at: end, totalMemory: 2000, usedMemory: 1000, runnerRss: 150 });
  assert.equal(savedElapsedMs(run), 2_593_630);
  assert.equal(formatRunTime(savedElapsedMs(run)), '43m 13s');
  assert.equal(formatRunTime(3_661_512), '1h 1m 1s');
  assert.equal(savedElapsedMs({ ...run, report: { ...run.report, completedAt: run.updatedAt } }), null);
  assert.equal(savedElapsedMs({ ...run, metrics: undefined }), null);
  assert.equal(savedElapsedMs({ ...run, createdAt: 'invalid' }), null);
  assert.equal(savedElapsedMs({ ...run, metrics: { ...run.metrics, partial: true } }), null);
  assert.equal(savedElapsedMs({ ...run, metrics: { ...run.metrics, elapsedMs: null } }), null);
  assert.equal(formatRunTime(null), 'Unavailable');
});

test('stage samples are bounded and disk warnings require observed recording sizes', async () => {
  const { recordTiming, recordingEstimate } = await import('../../src/controller/metrics.ts');
  const metrics = emptyMetrics();
  for (let i = 0; i < 130; i++) recordTiming(metrics, 'capture', i);
  recordTiming(metrics, 'capture', NaN);
  assert.equal(metrics.timings!.capture!.length, 120);
  assert.equal(metrics.timings!.capture![0], 10);
  const run = structuredClone(RUN_EXAMPLES.completed);
  run.limits.scoredAttempts = 20;
  assert.equal(recordingEstimate(run, 1), undefined);
  for (const a of run.attempts) for (const file of a.evidence) file.bytes = 100;
  assert.ok(recordingEstimate(run, 500)?.low);
  assert.equal(recordingEstimate(run, 100_000)?.low, false);
});

test('optional reviews wait for live input and can be cancelled independently', async () => {
  const bridge = { ...createMemoryRunStore(), readHostCounters: async () => host } as ControllerBridge;
  const active = Promise.withResolvers<void>();
  const calls: string[] = [];
  const adapter: InferenceAdapter = {
    async prepareDevice() { return { state: 'ready' }; },
    async generate(request) {
      calls.push(request.purpose);
      if (request.purpose === 'play') await active.promise;
      return { output: {}, trace: { source: 'device', route: 'device-preferred', durationMs: 1 } };
    },
  };
  const options = { signal: new AbortController().signal };
  const result = await withRunMetrics(bridge, adapter, options, async (ports, model) => {
    const playing = model.generate({ purpose: 'play', route: 'device-preferred', allowCloudFrames: false, input: {
      scenario: RUN_EXAMPLES.completed.scenarios[0]!, history: [], image: { base64: 'AA==', mimeType: 'image/png' },
    } });
    const review = { purpose: 'review-controls', route: 'device-preferred', allowCloudFrames: false,
      input: { observations: [], uncertainties: [] } } satisfies InferenceRequest;
    const stop = new AbortController();
    const dropped = model.generate(review, stop.signal);
    const pending = model.generate(review);
    stop.abort();
    await assert.rejects(dropped);
    assert.deepEqual(calls, ['play']);
    active.resolve();
    await Promise.all([playing, pending]);
    await ports.saveRun(RUN_EXAMPLES.setup, null);
    return RUN_EXAMPLES.setup;
  }, 'start');
  assert.deepEqual(calls, ['play', 'review-controls']);
  assert.equal(result.metrics!.timings?.generation?.length, 1);
  assert.equal(result.metrics!.requests['review-controls']?.device, 1);
});

test('verified throughput deduplicates questions and samples only the first scored input per decision', async () => {
  const { measurePlay, p95 } = await import('../../src/investigator/performance.ts');
  const run = structuredClone(RUN_EXAMPLES.reporting);
  const scored = run.attempts.at(-2)!;
  for (const attempt of [scored, run.attempts.at(-1)!]) {
    const scenario = run.scenarios.find(s => s.id === attempt.scenarioId)!;
    scenario.targetKey = 'Shift';
    const event = attempt.events[0]!;
    event.action = { type: 'key', key: 'Shift' };
    event.playState = 'gameplay';
    event.decisionNumber = 1;
  }
  const first = scored.events[0]!;
  scored.events.push({ ...first, id: 'event_batch', observationToInputMs: 9000 },
    { ...first, id: 'event_stale', result: 'stale', decisionNumber: 2 },
    { ...first, id: 'event_wait', action: { type: 'wait', durationMs: 100 }, decisionNumber: 3 },
    { ...first, id: 'event_local', decisionNumber: 3, observationToInputMs: 41,
      inference: { source: 'rule', route: 'local', rule: 'travel', durationMs: 0 } });
  const metrics = measurePlay(run, 120000);
  assert.equal(metrics.questions, 1);
  assert.equal(metrics.perMinute, 0.5);
  assert.equal(metrics.stale, 1);
  assert.deepEqual(metrics.model, [first.observationToInputMs]);
  assert.deepEqual(metrics.rule, [41]);
  assert.deepEqual(metrics.inferenceMs, [first.inference.durationMs]);
  assert.equal(p95([]), null);
  assert.equal(measurePlay(run, null).perMinute, null);
});
