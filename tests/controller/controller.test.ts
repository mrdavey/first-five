import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import type { ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer } from 'vite';
import {
  CONTROLLER_BRIDGE_BINDING,
  CONTROLLER_BRIDGE_VERSION,
} from '../../src/contracts/index.ts';
import type {
  BridgeBinding, BridgeRequest, ControllerBridge, DeviceStatus, InferenceAdapter, RunRecord,
} from '../../src/contracts/index.ts';
import { DEMONSTRATION_EXAMPLE, RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import {
  createBridgeClient,
  createMemoryRunStore,
  getDefaultBridgeClient,
} from '../../src/controller/bridge.ts';
import { createPlaytestService } from '../../src/controller/service.ts';
import type { ControllerAppProps } from '../../src/controller/App.tsx';
import {
  describeCloudFramePolicy,
  describeDeviceStatus,
  deriveAttemptRows,
  deriveInferenceSummary,
  deriveLatestStoredFrame,
  deriveRetryState,
  deriveRunProgress,
  deriveSelectableFindings,
  formatGameAction,
  formatVideoOffset,
} from '../../src/controller/view-model.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function loadControllerBarrel(): Promise<{
  ControllerApp: ComponentType<ControllerAppProps>;
  resolveControllerBootstrap: (
    overrides?: unknown,
    globalScope?: unknown,
  ) => ControllerAppProps;
}> {
  const vite = await createViteServer({
    configFile: path.join(repoRoot, 'vite.config.ts'),
    root: repoRoot,
    logLevel: 'silent',
    server: { middlewareMode: true },
    appType: 'custom',
  });
  try {
    const mod = await vite.ssrLoadModule('/src/controller/index.ts');
    return mod as {
      ControllerApp: ComponentType<ControllerAppProps>;
      resolveControllerBootstrap: (
        overrides?: unknown,
        globalScope?: unknown,
      ) => ControllerAppProps;
    };
  } finally {
    await vite.close();
  }
}

test('explains both settings for cloud gameplay and selected investigation frames', () => {
  const offPolicy = describeCloudFramePolicy(false);
  assert.equal(offPolicy.allowCloudFrames, false);
  assert.match(offPolicy.headline, /Game frames and videos stay on this device/i);
  assert.match(offPolicy.playFramesRule, /requires the on-device model/);
  assert.match(offPolicy.cloudInvestigationRule, /text summaries only/);

  const onPolicy = describeCloudFramePolicy(true);
  assert.equal(onPolicy.allowCloudFrames, true);
  assert.match(onPolicy.playFramesRule, /cloud play may use live screenshots/);
  assert.match(onPolicy.cloudInvestigationRule, /up to 4 selected frames.*one frame from the original attempt/i);
  assert.match(onPolicy.videoRule, /stay local/i);
});

test('wraps __firstFiveBridge with version 1 envelopes and validates record IDs', async () => {
  const calls: BridgeRequest[] = [];
  const fakeBinding: BridgeBinding = (async (request: BridgeRequest) => {
    calls.push(request);
    if (request.method === 'listRuns') return [RUN_EXAMPLES.completed];
    if (request.method === 'loadRun') return RUN_EXAMPLES.completed;
    if (request.method === 'evidenceUrl') {
      return `/evidence/${request.args[0]}/${request.args[1]}`;
    }
    return null;
  }) as BridgeBinding;

  const scope = { [CONTROLLER_BRIDGE_BINDING]: fakeBinding };
  const defaultBridge = getDefaultBridgeClient(scope);
  assert.ok(defaultBridge);
  assert.equal(defaultBridge.version, CONTROLLER_BRIDGE_VERSION);

  const bridge = createBridgeClient(fakeBinding);
  const runs = await bridge.listRuns();
  assert.equal(runs.length, 1);
  const url = await bridge.evidenceUrl('run_example', 'evidence_help_video');
  assert.equal(url, '/evidence/run_example/evidence_help_video');
  assert.equal(calls[0]?.version, 1);
  assert.equal(calls[0]?.method, 'listRuns');
  assert.equal(calls[1]?.method, 'evidenceUrl');
  await bridge.deleteRuns(['run_example']);
  assert.deepEqual(calls[2], { version: 1, method: 'deleteRuns', args: [['run_example']] });

  await assert.rejects(() => bridge.evidenceUrl('run_example', 'event_wrong' as never), /Invalid evidence ID/);
  await assert.rejects(() => bridge.loadRun('attempt_wrong' as never), /Invalid run ID/);
});

test('memory RunStore enforces atomic revision checks and lists newest runs first', async () => {
  const store = createMemoryRunStore();
  await store.saveRun(RUN_EXAMPLES.setup, null);
  await assert.rejects(() => store.saveRun(RUN_EXAMPLES.setup, null), /already exists/);
  await assert.rejects(() => store.saveRun({ ...RUN_EXAMPLES.setup, revision: 1 }, 99), /Revision conflict/);
  await store.saveRun({ ...RUN_EXAMPLES.setup, revision: 1, updatedAt: '2026-11-29T10:05:00.000Z' }, 0);
  const loaded = await store.loadRun(RUN_EXAMPLES.setup.id);
  assert.equal(loaded?.revision, 1);
  await assert.rejects(store.deleteRuns([RUN_EXAMPLES.setup.id, 'bad' as never]));
  assert.equal((await store.listRuns()).length, 1);
  await store.deleteRuns([RUN_EXAMPLES.setup.id]);
  assert.deepEqual(await store.listRuns(), []);
});

test('derives SDK-reported inference source, cloud fallback notice, and local unavailability', () => {
  const deviceView = describeDeviceStatus({ state: 'downloading', progress: 0.42 });
  assert.equal(deviceView.progress, 0.42);
  assert.match(deviceView.label, /42%/);

  const onDeviceSummary = deriveInferenceSummary(RUN_EXAMPLES.completed, null, { state: 'ready' });
  assert.equal(onDeviceSummary.sourceCounts.device, 2);
  assert.equal(onDeviceSummary.sourceCounts.cloud, 2);
  assert.equal(onDeviceSummary.usedCloudFallback, false);

  const fallbackSummary = deriveInferenceSummary(
    RUN_EXAMPLES.scored,
    { route: 'device-preferred', source: 'cloud', durationMs: 620, model: 'gemini-3.5-flash-lite' },
    { state: 'unavailable' },
  );
  assert.equal(fallbackSummary.usedCloudFallback, true);
  assert.equal(fallbackSummary.localUnavailable, true);
  assert.match(fallbackSummary.sourceLabel, /Cloud \(gemini-3\.5-flash-lite\)/);
  assert.match(fallbackSummary.fallbackNotice ?? '', /Local Gemini Nano is unavailable/);

  const strictPrivacyUnavailable = deriveInferenceSummary(
    { ...RUN_EXAMPLES.setup, input: { ...RUN_EXAMPLES.setup.input, allowCloudFrames: false } },
    null,
    { state: 'failed', message: 'Prompt API disabled' },
  );
  assert.equal(strictPrivacyUnavailable.localUnavailable, true);
  assert.match(strictPrivacyUnavailable.fallbackNotice ?? '', /never sent to Cloud Gemini/);
});

test('shows previous follow-ups, their rationales, and the current investigation budget', () => {
  const run = structuredClone(RUN_EXAMPLES.reporting);
  assert.equal(run.followUp.status, 'completed');
  const first = run.followUp.request;
  const second = { ...first, attemptId: 'attempt_menu_return' as const, rationale: 'Escape closed Help only once.',
    scenario: { ...first.scenario, id: 'scenario_menu_return' as const, description: 'Close the overlay with Escape.' } };
  run.phase = 'follow-up';
  run.limits.maxFollowUps = 4;
  run.followUpHistory = [first];
  run.followUp = { status: 'requested', request: second };
  run.scenarios.push(second.scenario);
  run.attempts.push({ id: second.attemptId, scenarioId: second.scenario.id, startedAt: run.updatedAt,
    observations: [], events: [], evidence: [], decisions: 0 });
  const progress = deriveRunProgress(run);
  assert.equal(progress.followUpCompleted, 1);
  assert.equal(progress.followUpBudget, 4);
  assert.equal(progress.activeScenario?.kindIndex, 2);
  assert.equal(progress.activeScenario?.rationale, second.rationale);
  assert.deepEqual(deriveAttemptRows(run).slice(-2).map(row => [row.kindLabel, row.rationale]), [
    ['Follow-up #1', first.rationale], ['Follow-up #2', second.rationale],
  ]);
  assert.equal(deriveInferenceSummary(run, null, null).sourceCounts.cloud, 2);
});

test('resolves citations, attempt rows, retry steps, and renders ControllerApp markup without Chrome', async () => {
  const findings = deriveSelectableFindings(RUN_EXAMPLES.completed);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.citations.length, 2);
  assert.equal(findings[0]?.citations[0]?.replay?.before.id, 'evidence_help_before');
  assert.equal(findings[0]?.citations[0]?.replay?.after.id, 'evidence_help_after');
  assert.equal(findings[0]?.citations[0]?.replay?.video.id, 'evidence_help_video');
  assert.equal(findings[0]?.citations[0]?.replay?.event.videoOffsetMs, 1_000);

  const attempts = deriveAttemptRows(RUN_EXAMPLES.completed);
  assert.equal(attempts.length, 5);
  assert.equal(attempts[2]?.kindLabel, 'Scored #1');
  assert.equal(attempts[2]?.stopReason, 'loss');
  assert.match(attempts[2]?.observedOutcome ?? '', /hazard and the loss screen appeared/);
  assert.equal(attempts[4]?.kindLabel, 'Follow-up #1');
  assert.equal(attempts[4]?.rationale, 'The first Close click left Help open.');

  assert.equal(deriveRetryState(RUN_EXAMPLES.failed, false).canRetry, true);
  assert.equal(deriveRetryState(RUN_EXAMPLES.failed, false).nextStep, 'synthesize');
  assert.equal(deriveRetryState(RUN_EXAMPLES.investigating, false).nextStep, 'request-follow-up');
  assert.equal(deriveRetryState(RUN_EXAMPLES['follow-up'], false).nextStep, 'run-follow-up');
  assert.equal(deriveRetryState(RUN_EXAMPLES.stopped, false).canRetry, false);
  assert.equal(deriveRetryState(RUN_EXAMPLES.failed, true).canRetry, false);

  const progress = deriveRunProgress(RUN_EXAMPLES['follow-up']);
  assert.equal(progress.discoveryCompleted, 2);
  assert.equal(progress.scoredCompleted, 2);
  assert.equal(progress.activeScenario?.scenario.kind, 'follow-up');
  assert.equal(formatGameAction({ type: 'click', x: 0.85, y: 0.2 }), 'Click at (85%, 20%)');
  assert.equal(formatVideoOffset(1_000), '0:01.000 (1,000 ms)');

  const { ControllerApp, resolveControllerBootstrap } = await loadControllerBarrel();
  const bootstrap = resolveControllerBootstrap();
  assert.ok(bootstrap.store);

  const defaultHtml = renderToStaticMarkup(createElement(ControllerApp));
  assert.match(defaultHtml, /live screenshots for fallback play and selected frames for analysis/);
  assert.match(defaultHtml, /type="checkbox" checked=""\/>Share selected game frames/);
  assert.match(defaultHtml, /checked=""\/>Play game sound/);

  // Reopened reports lead with findings and defer attempts and media until requested.
  const completedHtml = renderToStaticMarkup(
    createElement(ControllerApp, { initialRun: RUN_EXAMPLES.completed }),
  );
  const reportIndex = completedHtml.indexOf('Playtest report');
  const attemptsIndex = completedHtml.indexOf('Recorded attempts');
  assert.ok(reportIndex > 0 && attemptsIndex > reportIndex);
  assert.match(completedHtml, /Arrow keys move the player tile/);
  assert.match(completedHtml, /Help stays open after Close/);
  assert.doesNotMatch(completedHtml, /attempt-row-|<video|playtest-button/);

  // Verify empty findings rendering on a clean completed run.
  const cleanRun: RunRecord = {
    ...RUN_EXAMPLES.completed,
    report: {
      ...RUN_EXAMPLES.completed.report!,
      summary: 'All scenarios behaved as expected.',
      findings: [],
    },
  };
  const cleanHtml = renderToStaticMarkup(createElement(ControllerApp, { initialRun: cleanRun }));
  assert.match(cleanHtml, /No reproducible defects found/);
  const withLead = { ...cleanRun, report: { ...cleanRun.report!, leads: [{
    title: 'Possible movement obstruction', description: 'Steering left the playfield unchanged.', eventIds: ['event_help_close' as const],
  }] } };
  const leadHtml = renderToStaticMarkup(createElement(ControllerApp, { initialRun: withLead }));
  assert.match(leadHtml, /One observation to investigate/);
  assert.doesNotMatch(leadHtml, /No reproducible defects found/);

  // Verify failed run renders Retry Report button.
  const failedHtml = renderToStaticMarkup(
    createElement(ControllerApp, { initialRun: RUN_EXAMPLES.failed }),
  );
  assert.match(failedHtml, /Retry report/);
});

// A reopened report can fail preparation or reuse saved results without touching the game.
function reportOnlyBridge(run: RunRecord): ControllerBridge {
  const unexpected = async () => { throw new Error('Unexpected game or evidence access'); };
  return {
    ...createMemoryRunStore([run]),
    version: CONTROLLER_BRIDGE_VERSION,
    async setGameMuted() {},
    listRunSummaries: unexpected,
    openAttempt: unexpected, capture: unexpected, execute: unexpected,
    openDemo: unexpected, demoFrame: unexpected, demoInput: unexpected, finishDemo: unexpected, closeDemo: unexpected,
    loadGameLessons: unexpected, readHostCounters: unexpected, hasComputeHeadroom: unexpected, closeAttempt: unexpected, evidenceUrl: unexpected,
    decideMove: unexpected, cancelDecision: unexpected,
  };
}

test('reopening a failed private start distinguishes low space from unknown or sufficient space', async () => {
  const bridge = reportOnlyBridge(RUN_EXAMPLES.setup);
  bridge.readHostCounters = async () => ({
    idle: 0, total: 1, totalMemory: 1, freeMemory: 1, runnerRss: 1, availableBytes: 1_250_000_000,
  });
  const service = createPlaytestService(bridge, {
    async prepareDevice() { return { state: 'unavailable' }; },
    async generate() { throw Error('Unexpected model call'); },
  });
  const result = await service.start({ gameUrl: 'https://game.example/', allowCloudFrames: false },
    { signal: new AbortController().signal });
  const run = (await bridge.loadRun(result.id))!;
  assert.equal(run.failure?.stage, 'setup');
  assert.equal(run.attempts.length, 0);
  const advice = () => deriveInferenceSummary(run, null, null).setupAdvice;
  assert.match(advice() ?? '', /1.2 GB.*22 GB/);
  run.metrics!.availableBytes = 22_000_000_000;
  assert.doesNotMatch(advice() ?? '', /GB/);
  delete run.metrics!.availableBytes;
  assert.match(advice() ?? '', /on-device-internals/);
  run.failure!.message = 'The browser could not launch.';
  assert.equal(advice(), null);
});

test('review picks the newest recorded frame when a later session finishes first', () => {
  const run = structuredClone(RUN_EXAMPLES.completed);
  const earlier = run.attempts.find(attempt => attempt.id === 'attempt_help')!;
  earlier.observations.at(-1)!.capturedAt = '2030-01-01T00:00:00.000Z';
  const latest = deriveLatestStoredFrame(run);
  assert.equal(latest?.attemptId, earlier.id);
  assert.equal(latest?.latestEvent?.afterObservationId, latest?.observation.id);
});

test('a private follow-up retains its reservation and displays the device preparation error', async () => {
  const original = RUN_EXAMPLES['follow-up'];
  const saved = { ...original, input: { ...original.input, allowCloudFrames: false } };
  for (const failure of [
    { result: { state: 'unavailable' } as const, expected: /unavailable/i },
    { result: { state: 'failed', message: 'Model files are inaccessible' } as const, expected: /Model files are inaccessible/ },
    { result: new Error('Download permission was denied'), expected: /Download permission was denied/ },
  ]) {
    const bridge = reportOnlyBridge(saved);
    const device: DeviceStatus[] = [];
    const calls: string[] = [];
    const service = createPlaytestService(bridge, {
      async prepareDevice() {
        calls.push('prepare');
        if (failure.result instanceof Error) throw failure.result;
        return failure.result;
      },
      async generate(request) {
        calls.push(request.purpose);
        throw new Error('Unexpected model call');
      },
    });
    const retry = service.retryReport(saved.id, {
      signal: new AbortController().signal,
      onProgress(progress) { if (progress.device) device.push(progress.device); },
    }, saved);
    assert.deepEqual(calls, ['prepare'], 'start preparation in the click stack');
    const failed = await retry;
    assert.deepEqual(calls, ['prepare']);
    assert.equal(failed.phase, 'failed');
    assert.match(failed.failure?.message ?? '', failure.expected);
    assert.equal(failed.failure?.retryable, true);
    assert.deepEqual(failed.followUp, saved.followUp);
    assert.deepEqual(failed.attempts, saved.attempts);
    assert.deepEqual(await bridge.loadRun(saved.id), failed);
    const retryState = deriveRetryState(failed, false);
    assert.equal(retryState.nextStep, 'run-follow-up');
    assert.match(retryState.reason ?? '', failure.expected);
    assert.ok(device.some(({ state }) => state === 'unavailable' || state === 'failed'));
  }
});

test('synthesis retries use the saved follow-up even when its completion flag still needs saving', async () => {
  const failure = RUN_EXAMPLES.failed;
  for (const followUp of [failure.followUp, RUN_EXAMPLES['follow-up'].followUp]) {
    const saved = { ...failure, followUp, input: { ...failure.input, allowCloudFrames: false } };
    const bridge = reportOnlyBridge(saved);
    const calls: string[] = [];
    const inference: InferenceAdapter = {
      async prepareDevice() {
        calls.push('prepare');
        throw new Error('Device unavailable');
      },
      async generate(request) {
        calls.push(request.purpose);
        assert.equal(request.purpose, 'report');
        assert.equal(request.route, 'cloud-only');
        assert.deepEqual(request.input.frames, []);
        const expectedIds = ['attempt_move', 'attempt_help', 'attempt_help_repeat'];
        assert.deepEqual(request.input.attempts.map(({ attemptId }) => attemptId), expectedIds);
        return {
          trace: { route: 'cloud-only', source: 'cloud', durationMs: 1 },
          output: { summary: 'Checks completed.', findings: [], leads: [], limitations: [] },
        };
      },
    };
    const service = createPlaytestService(bridge, inference);
    const complete = await service.retryReport(saved.id, { signal: new AbortController().signal }, saved);
    assert.equal(complete.phase, 'completed', complete.failure?.message);
    assert.deepEqual(calls, ['prepare', 'report']);
    assert.equal(complete.report?.brief?.source, 'evidence');
    assert.equal(complete.followUp.status, 'completed');
    assert.deepEqual(complete.attempts, saved.attempts);
    assert.deepEqual(await bridge.loadRun(saved.id), complete);
  }
});

test('a fresh report retry runs cloud synthesis during device preparation and bounds the wait for its local summary', async t => {
  const saved = structuredClone(RUN_EXAMPLES.failed);
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  let briefDeadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 20_000 ? briefDeadline.signal : originalTimeout(ms));
  for (const ready of [true, false]) {
    briefDeadline = new AbortController();
    const preparing = Promise.withResolvers<DeviceStatus>();
    const reported = Promise.withResolvers<void>();
    const calls: string[] = [];
    let preparationSignal: AbortSignal | undefined;
    const service = createPlaytestService(reportOnlyBridge(saved), {
      async prepareDevice(_publish, signal) {
        preparationSignal = signal;
        calls.push('prepare');
        return preparing.promise;
      },
      async generate(request) {
        calls.push(request.purpose);
        if (request.purpose === 'report') {
          assert.equal(request.route, 'cloud-only');
          reported.resolve();
          return { trace: { route: request.route, source: 'cloud', durationMs: 1 },
            output: { summary: 'Checks completed.', findings: [], leads: [], limitations: [] } };
        }
        assert.equal(request.purpose, 'report-brief');
        assert.equal(request.allowCloudFrames, false);
        return { trace: { route: request.route, source: 'device', durationMs: 1 },
          output: { tested: 0, issues: 0, nextAction: 0 } };
      },
    });
    const retry = service.retryReport(saved.id, { signal: new AbortController().signal }, saved);
    assert.deepEqual(calls, ['prepare'], 'starts within the retry gesture');
    await reported.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['prepare', 'report']);
    if (ready) preparing.resolve({ state: 'ready' });
    else briefDeadline.abort();
    const result = await retry;
    assert.equal(result.phase, 'completed', result.failure?.message);
    assert.deepEqual(result.attempts, saved.attempts);
    assert.equal(result.report?.inference.source, 'cloud');
    assert.equal(result.report?.brief?.source, ready ? 'device' : 'evidence');
    assert.equal(preparationSignal?.aborted, true, 'release any outstanding optional preparation');
    preparing.resolve({ state: 'ready' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ready ? ['prepare', 'report', 'report-brief'] : ['prepare', 'report']);
  }
});

test('private report retry plays one reserved follow-up and reuses its result after a cloud error', async () => {
  for (const original of [RUN_EXAMPLES['follow-up'], RUN_EXAMPLES.investigating]) {
    const saved = { ...original, input: { ...original.input, allowCloudFrames: false, sound: false } };
    const calls: string[] = [];
    const audio: boolean[] = [];
    let moved = false;
    let reportCalls = 0;
    const bridge: ControllerBridge = {
      ...reportOnlyBridge(saved),
      async setGameMuted(runId, muted) {
        assert.equal(runId, saved.id);
        audio.push(muted);
      },
      async openAttempt({ attemptId }) {
        assert.equal(audio.at(-1), true, 'apply the saved sound preference before opening a follow-up');
        calls.push(`open:${attemptId}`);
      },
      async capture(attemptId) {
        const suffix = moved ? 'after' : 'before';
        const frameId = `evidence_${suffix}` as const;
        return {
          observation: { id: `observation_${suffix}`, frameId, capturedAt: saved.updatedAt, width: 1, height: 1 },
          evidence: { id: frameId, attemptId, kind: 'frame', mimeType: 'image/png' },
          image: { mimeType: 'image/png', base64: moved ? 'Ag==' : 'AQ==' },
        };
      },
      async execute({ actionId, action }) {
        assert.deepEqual(action, { type: 'key', key: 'ArrowRight' });
        moved = true;
        return { actionId, result: 'applied', startedAt: saved.updatedAt, videoOffsetMs: 5, observationToInputMs: 2 };
      },
      async closeAttempt(attemptId) {
        calls.push(`close:${attemptId}`);
        return { id: 'evidence_retry_video', attemptId, kind: 'video', mimeType: 'video/webm' };
      },
    };
    const service = createPlaytestService(bridge, {
      async prepareDevice() { calls.push('prepare'); return { state: 'ready' }; },
      async generate(request) {
        calls.push(request.purpose);
        assert.equal(request.allowCloudFrames, false);
        if (request.purpose === 'play') {
          const output = request.input.image.base64 === 'AQ=='
            ? { type: 'act', action: { type: 'key', key: 'ArrowRight' }, expectedChange: 'Tile moves right.' }
            : { type: 'finish', outcome: 'completed', detail: 'Tile moved right.', previousObservedChange: 'Tile moved right.' };
          return { output, trace: { route: request.route, source: 'device', durationMs: 1 } };
        }
        if (request.purpose === 'review-controls') {
          return { output: { bindings: [], objectives: [], questions: [] }, trace: { route: request.route, source: 'device', durationMs: 1 } };
        }
        assert.equal(request.route, 'cloud-only');
        assert.deepEqual(request.input.frames, []);
        const trace = { route: request.route, source: 'cloud', durationMs: 1 } as const;
        if (request.purpose === 'follow-up') {
          return { trace, output: { description: 'Move right.', observableOutcome: 'Tile moves right.', rationale: 'Repeat the movement.' } };
        }
        assert.equal(request.purpose, 'report');
        if (++reportCalls === 1) throw new Error('Cloud interrupted');
        return { trace, output: { summary: 'Movement succeeded.', findings: [], leads: [], limitations: [] } };
      },
    });
    const options = { signal: new AbortController().signal };
    await service.setGameMuted!(saved.id, false);
    const retry = service.retryReport(saved.id, options, saved);
    assert.deepEqual(calls, ['prepare']);
    const failed = await retry;
    assert.deepEqual(audio, [false, true]);
    assert.equal(failed.failure?.message, 'Cloud interrupted');
    assert.equal(failed.followUp.status, 'completed');
    const reserved = failed.followUp.request.attemptId;
    if (original.followUp.status === 'requested') assert.equal(reserved, original.followUp.request.attemptId);
    const attempt = failed.attempts.at(-1)!;
    assert.equal(attempt.outcome?.observedOutcome, 'Tile moved right.');
    assert.equal(attempt.events[0]?.result, 'applied');
    assert.equal(attempt.events[0]?.inference.source, 'device');
    const completed = await service.retryReport(saved.id, options, failed);
    assert.equal(completed.phase, 'completed', completed.failure?.message);
    assert.deepEqual(completed.attempts.map(({ id }) => id), [...saved.attempts.map(({ id }) => id), reserved]);
    const investigationCalls = original.followUp.status === 'pending' ? ['follow-up'] : [];
    assert.deepEqual(calls, ['prepare', ...investigationCalls, `open:${reserved}`, 'play', 'play', `close:${reserved}`, 'review-controls', 'report', 'prepare', 'report', 'report-brief']);
  }
});

test('finishing during the next cloud investigation reports on the completed follow-up', async () => {
  const saved = structuredClone(RUN_EXAMPLES.reporting);
  saved.phase = 'investigating';
  saved.limits.maxFollowUps = 3;
  saved.input.allowCloudFrames = false;
  assert.equal(saved.followUp.status, 'completed');
  const previous = saved.followUp.request;
  const bridge = reportOnlyBridge(saved);
  const finish = new AbortController();
  const calls: string[] = [];
  const service = createPlaytestService(bridge, {
    async prepareDevice() { return { state: 'ready' }; },
    async generate(request) {
      calls.push(request.purpose);
      if (request.purpose === 'follow-up') {
        finish.abort();
        return { output: null, trace: { source: 'cloud', route: 'cloud-only', durationMs: 1 } };
      }
      if (request.purpose === 'report-brief') return {
        output: { tested: 0, issues: 0, nextAction: 0 }, trace: { source: 'device', route: request.route, durationMs: 1 },
      };
      assert.equal(request.purpose, 'report');
      assert.equal(request.route, 'cloud-only');
      assert.ok(request.input.attempts.some(a => a.attemptId === previous.attemptId));
      return { output: { summary: 'The Help check was repeated.', findings: [], leads: [], limitations: [] },
        trace: { source: 'cloud', route: 'cloud-only', durationMs: 1 } };
    },
  });
  const stop = new AbortController();
  const result = await service.retryReport(saved.id, { signal: stop.signal, finishEarly: finish.signal }, saved);
  assert.equal(result.phase, 'completed', result.failure?.message);
  assert.equal(result.endedEarly, true);
  assert.deepEqual(calls, ['follow-up', 'report', 'report-brief']);
  assert.deepEqual(result.followUpHistory, [previous]);
  assert.deepEqual(result.attempts, saved.attempts);
  assert.equal(result.report?.coverage.followUpAttempts, 1);
  assert.equal(result.report?.inference.source, 'cloud');
  assert.equal(result.report?.brief?.source, 'device');
  assert.deepEqual(await bridge.loadRun(saved.id), result);
});

test('an optional demonstration must contain an input from the same game', async () => {
  const service = createPlaytestService(reportOnlyBridge(RUN_EXAMPLES.setup), {
    async prepareDevice() { throw new Error('Should not prepare'); },
    async generate() { throw new Error('Should not generate'); },
  });
  const input = { gameUrl: 'https://game.test/' };
  const options = { signal: new AbortController().signal };
  await assert.rejects(service.start(input, { ...options, demonstration: DEMONSTRATION_EXAMPLE }), /input from this game/);
  await assert.rejects(service.start(input, { ...options, demonstration: { ...DEMONSTRATION_EXAMPLE, gameUrl: input.gameUrl, actions: [] } }), /input from this game/);
});

test('rebuilds a legacy brief from the saved report without replaying or sending evidence to the cloud', async () => {
  const original = structuredClone(RUN_EXAMPLES.completed);
  delete original.report!.brief;
  const attempt = original.attempts.at(-1)!;
  attempt.taughtControls = ['Press E to inspect an item.'];
  attempt.events[0]!.action = { type: 'key', key: 'e' };
  delete attempt.events[0]!.afterObservationId;
  original.report!.playCoverage!.untriedKeys = [];
  const bridge = reportOnlyBridge(original);
  const calls: string[] = [];
  const service = createPlaytestService(bridge, {
    async prepareDevice() { calls.push('prepare'); return { state: 'ready' }; },
    async generate(request) {
      calls.push(request.purpose);
      assert.equal(request.purpose, 'report-brief');
      assert.equal(request.allowCloudFrames, false);
      return { output: { tested: 0, issues: 0, nextAction: 0 }, trace: { source: 'device', route: 'device-preferred', durationMs: 300 } };
    },
  });
  const result = await service.regenerateBrief!(original.id, { signal: new AbortController().signal });
  assert.deepEqual(calls, ['prepare', 'report-brief']);
  assert.equal(result.report?.brief?.source, 'device');
  assert.equal(result.metrics?.requests['report-brief']?.device, 1);
  assert.deepEqual(result.attempts, original.attempts);
  assert.equal(result.report?.completedAt, original.report!.completedAt);
  assert.deepEqual(result.report?.findings, original.report!.findings);
  assert.deepEqual(result.report?.playCoverage?.untriedKeys, ['e']);
  assert.deepEqual(await bridge.loadRun(original.id), result);
});

test('report retry respects saved text opt-out even when the displayed checkpoint is stale', async () => {
  const stale = RUN_EXAMPLES.failed;
  const saved = { ...stale, input: { ...stale.input, allowCloudText: false, allowCloudFrames: false } };
  const bridge = reportOnlyBridge(saved);
  let generations = 0;
  const service = createPlaytestService(bridge, {
    async prepareDevice() { return { state: 'unavailable' }; },
    async generate() { generations++; throw Error('Unexpected generation'); },
  });
  const result = await service.retryReport(saved.id, { signal: new AbortController().signal }, stale);
  assert.equal(generations, 0);
  assert.equal(result.phase, 'completed');
  assert.equal(result.report, undefined);
  assert.deepEqual(result.attempts, saved.attempts);
  assert.deepEqual(result, await bridge.loadRun(saved.id));
});
