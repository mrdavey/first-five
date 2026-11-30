import assert from 'node:assert/strict';
import test from 'node:test';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import type { ControllerBridge, InferenceAdapter, InferenceRequest, RunMetrics } from '../../src/contracts/index.ts';
import { createMemoryRunStore } from '../../src/controller/bridge.ts';
import { emptyMetrics, sampleCompute, withRunMetrics } from '../../src/controller/metrics.ts';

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
  }, false);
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
  }, true);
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
  }, false);
  assert.deepEqual(result.metrics?.requests.plan, { device: 0, cloud: 0, failed: 0, cancelled: 1, durationMs: 0 });
});
