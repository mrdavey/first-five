import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCampaign } from '../../src/campaign/index.ts';
import { isCanvasMenuCaption } from '../../src/game-controls.ts';
import { createCloudInvestigator } from '../../src/investigator/index.ts';
import { scoredRoundResults } from '../../src/investigator/round-results.ts';
import { getReportCoverage, getReportNextStep, resolveReplayEvidence } from '../../src/contracts/index.ts';
import type {
  ActionExecution, AttemptId, BrowserRunner, DeviceStatus, EvidenceFile, ExecuteAction, FollowUpRequest,
  InferenceAdapter, InferenceReply, InferenceRequest, OpenAttempt, RunRecord, RunStore, StartupDiagnostics,
} from '../../src/contracts/index.ts';

type PlayRequest = Extract<InferenceRequest, { purpose: 'play' }>;
type Video = Extract<EvidenceFile, { kind: 'video' }>;

const at = '2026-11-29T10:00:00.000Z';
const scenario = {
  description: 'Open Help, then return to the board.',
  observableOutcome: 'The Help overlay disappears and the board reappears.',
};
const game = {
  gameUrl: 'http://localhost:4173/game', mode: 'scenarios' as const,
  limits: { scoredAttempts: 1 },
};

function reply(output: unknown, source: 'device' | 'cloud' = 'device'): InferenceReply {
  return { output, trace: { route: 'device-preferred', source, durationMs: 25 } };
}

function createHarness(
  play: (request: PlayRequest, signal?: AbortSignal) => InferenceReply | Promise<InferenceReply>,
  hooks: {
    prepareDevice?: InferenceAdapter['prepareDevice'];
    reviewProgress?: (request: Extract<InferenceRequest, { purpose: 'review-progress' }>) => Promise<InferenceReply>;
    failureScreen?: () => string | undefined;
    sample?: () => string;
    controlsChanged?: boolean;
    markers?: () => import('../../src/contracts/index.ts').CapturedObservation['markers'];
    visibleText?: string[] | (() => string[]);
    controls?: import('../../src/contracts/index.ts').VisibleControl[] | (() => import('../../src/contracts/index.ts').VisibleControl[]);
    onPlan?: (request: Extract<InferenceRequest, { purpose: 'plan' }>, signal?: AbortSignal) => unknown;
    reviewControls?: (request: Extract<InferenceRequest, { purpose: 'review-controls' }>, signal?: AbortSignal) => Promise<InferenceReply> | undefined;
    startControl?: { x: number; y: number };
    resultScreen?: () => import('../../src/contracts/index.ts').Observation['result'];
    onOpen?: (input: OpenAttempt) => void | Promise<void>;
    onCapture?: () => Promise<void>;
    onExecute?: (input: ExecuteAction, defaultExecution: ActionExecution) => ActionExecution | Promise<ActionExecution>;
    onClose?: (attemptId: AttemptId, video: Video) => Video | null | Promise<Video | null>;
  } = {},
) {
  const opens: OpenAttempt[] = [];
  const actions: ExecuteAction[] = [];
  const closes: AttemptId[] = [];
  const snapshots: RunRecord[] = [];
  let active: AttemptId | undefined;
  let frameSequence = 0;
  let boardState = 'board';

  const runner: BrowserRunner = {
    async openAttempt(input) {
      assert.equal(active, undefined, 'each context must close before the next context opens');
      active = input.attemptId;
      opens.push(input);
      boardState = 'board';
      await hooks.onOpen?.(input);
    },
    async capture(attemptId) {
      assert.equal(active, attemptId);
      const suffix = ++frameSequence;
      await hooks.onCapture?.();
      const evidence = { id: `evidence_${suffix}`, attemptId, kind: 'frame', mimeType: 'image/png' } as const;
      return {
        observation: {
          ...(hooks.failureScreen ? { visibleFailure: hooks.failureScreen() } : {}),
          ...(hooks.resultScreen ? { result: hooks.resultScreen() } : {}),
          id: `observation_${suffix}`, frameId: evidence.id, capturedAt: at, width: 640, height: 480,
        },
        evidence,
        ...(hooks.sample ? { sceneSample: hooks.sample() } : {}),
        ...(hooks.markers ? { markers: hooks.markers() } : {}),
        controlsChanged: hooks.controlsChanged,
        startControl: hooks.startControl, visibleControls: typeof hooks.controls === 'function' ? hooks.controls() : hooks.controls,
        visibleText: (typeof hooks.visibleText === 'function' ? hooks.visibleText() : hooks.visibleText) ?? ['Press ArrowLeft to move left. Press ArrowRight to move right. Press Space to jump.'],
        image: { mimeType: 'image/png', base64: Buffer.from(boardState).toString('base64') },
      };
    },
    async execute(input) {
      assert.equal(active, input.attemptId);
      actions.push(input);
      const defaultExecution: ActionExecution = {
        actionId: input.actionId, startedAt: at, videoOffsetMs: 225, observationToInputMs: 30, result: 'applied',
      };
      const execution = hooks.onExecute ? await hooks.onExecute(input, defaultExecution) : defaultExecution;
      if (execution.result === 'applied' && input.action.type === 'click') {
        boardState = boardState === 'board' ? 'help' : 'board';
      }
      return execution;
    },
    async closeAttempt(attemptId) {
      assert.equal(active, attemptId);
      closes.push(attemptId);
      const video = { id: `evidence_video_${opens.length}`, kind: 'video', mimeType: 'video/webm', attemptId } as const;
      const evidence = hooks.onClose ? await hooks.onClose(attemptId, video) : video;
      active = undefined;
      return evidence;
    },
  };

  const inference: InferenceAdapter = {
    prepareDevice: hooks.prepareDevice ?? (async (onStatus) => {
      const status = { state: 'ready' } as const;
      onStatus(status);
      return status;
    }),
    async generate(request, signal) {
      if (request.purpose === 'plan') {
        assert.equal(request.input.count, 1);
        if (hooks.onPlan) return reply(await hooks.onPlan(request, signal));
        const context = request.input.playthrough;
        return reply(context?.goalOptions?.map(choices => choices[0]) ?? [scenario]);
      }
      if (request.purpose === 'review-progress' && hooks.reviewProgress) return hooks.reviewProgress(request);
      if (request.purpose === 'review-controls') {
        const review = hooks.reviewControls?.(request, signal);
        if (review) return review;
        return reply({ bindings: request.input.observations.map((effect, observation) => ({ observation, supported: true, effect })), objectives: [], questions: [] });
      }
      if (request.purpose === 'discovery') {
        return reply({ controls: ['Click Help or Close.'], objectives: [], triedPaths: [], limitations: [] });
      }
      assert.equal(request.purpose, 'play', 'the campaign leaves cloud investigation to its caller');
      if (request.input.progression || request.input.scenario.description === scenario.description ||
          request.input.scenario.description === 'Retry closing Help.') return play(request, signal);
      return reply({ type: 'finish', outcome: 'completed', detail: 'The board and Help button are visible.' });
    },
  };

  const store: RunStore = {
    async listRuns() {
      const latest = snapshots.at(-1);
      return latest ? [structuredClone(latest)] : [];
    },
    async loadRun(runId) {
      return structuredClone(snapshots.findLast(({ id }) => id === runId) ?? null);
    },
    async saveRun(run, previousRevision) {
      assert.equal(previousRevision, snapshots.at(-1)?.revision ?? null);
      assert.equal(run.revision, previousRevision === null ? 0 : previousRevision + 1);
      snapshots.push(structuredClone(run));
    },
  };

  return { campaign: createCampaign({ runner, inference, store, hasComputeHeadroom: async () => false,
    ...(hooks.reviewProgress ? { loadFrame: async () => ({ mimeType: 'image/png' as const, base64: 'AAAA' }) } : {}),
  }), opens, actions, closes, snapshots, store };
}

function scoredAttempt(run: RunRecord) {
  const scored = run.scenarios.find(({ kind }) => kind === 'scored');
  assert.ok(scored);
  const attempt = run.attempts.find(({ scenarioId }) => scenarioId === scored.id);
  assert.ok(attempt);
  return attempt;
}

test('uses the captured result to recover from a failed action and saves actual provenance', async () => {
  const seen: Array<{ image: string; results: string[] }> = [];
  const { campaign, actions, opens, closes } = createHarness(
    ({ input }) => {
      seen.push({
        image: Buffer.from(input.image.base64, 'base64').toString(),
        results: input.history.map(({ result }) => result),
      });
      switch (input.history.length) {
        case 0:
          return reply({ type: 'act', action: { type: 'key', key: 'Enter' }, expectedChange: 'Help opens.' }, 'cloud');
        case 1:
          return reply({
            type: 'act', action: { type: 'click', x: 0.9, y: 0.1 }, expectedChange: 'Help opens.',
            previousObservedChange: 'Enter failed and the board stayed visible.',
          });
        case 2:
          return reply({
            type: 'act', action: { type: 'click', x: 0.8, y: 0.2 }, expectedChange: 'Help closes.',
            previousObservedChange: 'Clicking Help opened the overlay.',
          });
        default:
          return reply({
            type: 'finish', outcome: 'completed', detail: 'The board appeared after Close.',
            previousObservedChange: 'The overlay disappeared.',
          });
      }
    },
    {
      onExecute({ action }, execution) {
        return action.type === 'key' ? { ...execution, result: 'failed', detail: 'The window lost focus.' } : execution;
      },
    },
  );
  const run = await campaign.start({ ...game, allowCloudFrames: true }, { signal: new AbortController().signal });
  const attempt = scoredAttempt(run);
  assert.equal(run.phase, 'investigating');
  assert.deepEqual(seen, [
    { image: 'board', results: [] },
    { image: 'board', results: ['failed'] },
    { image: 'help', results: ['failed', 'applied'] },
    { image: 'board', results: ['failed', 'applied', 'applied'] },
  ]);
  assert.deepEqual(actions.map(({ action }) => action.type), ['key', 'click', 'click']);
  assert.deepEqual(closes, opens.map(({ attemptId }) => attemptId));
  assert.equal(attempt.decisions, 4);
  assert.equal(attempt.outcome?.stopReason, 'completed');
  assert.equal(attempt.outcome?.observedOutcome, 'The board appeared after Close.');
  assert.deepEqual(attempt.events.map(({ result, inference, observedChange }) => ({
    result, source: inference.source, observedChange,
  })), [
    { result: 'failed', source: 'cloud', observedChange: 'Enter failed and the board stayed visible.' },
    { result: 'applied', source: 'device', observedChange: 'Clicking Help opened the overlay.' },
    { result: 'applied', source: 'device', observedChange: 'The overlay disappeared.' },
  ]);
  assert.equal(attempt.lastInference?.source, 'device');
  const lastAction = attempt.events.at(-1);
  assert.ok(lastAction);
  const replay = resolveReplayEvidence(run, lastAction.id);
  assert.equal(replay?.event.expectedChange, 'Help closes.');
  assert.equal(replay?.event.videoOffsetMs, 225);
  assert.equal(replay?.event.observationToInputMs, 30);
  assert.equal(replay?.video.attemptId, attempt.id);
  assert.ok(replay?.before.id);
  assert.ok(replay?.after.id);
});

test('a failed model connection retries a fresh frame once without repeating an input or exposing the endpoint', async () => {
  const error = new Error('AI: Error fetching from https://provider.example/test: Failed to fetch (AI/error)');
  for (const fails of [1, 2]) {
    let calls = 0, captures = 0;
    const frames: number[] = [];
    const { campaign, actions } = createHarness(() => {
      frames.push(captures);
      if (++calls <= fails) throw error;
      return reply({ type: 'finish', outcome: 'completed', detail: 'The board appeared.' });
    }, { onCapture: async () => { captures++; } });
    const run = await campaign.start(game, { signal: new AbortController().signal });
    const attempt = scoredAttempt(run);
    assert.equal(calls, 2);
    assert.equal(frames[1], frames[0]! + 1);
    assert.equal(attempt.outcome?.stopReason, fails === 1 ? 'completed' : 'model-error');
    assert.doesNotMatch(attempt.outcome?.observedOutcome ?? '', /provider\.example/);
    assert.equal(actions.length, 0);
  }
});

test('rejects invalid actions and bounds retries, even if the model keeps proposing them', async () => {
  let calls = 0;
  const { campaign, actions } = createHarness(() => {
    calls++;
    return reply({ type: 'act', action: { type: 'key', key: 'Control+L' }, expectedChange: 'Focus address bar.' });
  });
  const run = await campaign.start(game, { signal: new AbortController().signal });
  const attempt = scoredAttempt(run);
  assert.equal(run.phase, 'investigating');
  assert.equal(calls, 2);
  assert.equal(attempt.decisions, 2);
  assert.equal(attempt.outcome?.stopReason, 'model-error');
  assert.equal(actions.length, 0);
  assert.deepEqual(attempt.events, []);
});

test('checkpoints a transport failure as a model error without inventing an action', async () => {
  let calls = 0;
  const { campaign, actions, snapshots } = createHarness(() => {
    calls++;
    throw new Error('The player connection was interrupted.');
  });
  const run = await campaign.start(game, { signal: new AbortController().signal });
  const attempt = scoredAttempt(run);
  assert.equal(calls, 1);
  assert.equal(actions.length, 0);
  assert.equal(attempt.outcome?.stopReason, 'model-error');
  assert.ok(attempt.evidence.some(({ kind }) => kind === 'video'));
  assert.deepEqual(snapshots.at(-1), run);
});

test('never applies a cloud decision based on a restricted frame', async () => {
  const sources: string[] = [];
  const permissions: boolean[] = [];
  const { campaign, actions } = createHarness((request) => {
    permissions.push(request.allowCloudFrames);
    return reply({ type: 'act', action: { type: 'click', x: 0.9, y: 0.1 }, expectedChange: 'Help opens.' }, 'cloud');
  });
  const run = await campaign.start({ ...game, allowCloudFrames: false }, {
    signal: new AbortController().signal,
    onProgress: ({ inference }) => { if (inference) sources.push(inference.source); },
  });
  const attempt = scoredAttempt(run);
  assert.equal(run.input.allowCloudFrames, false);
  assert.deepEqual(permissions, [false]);
  assert.equal(attempt.outcome?.stopReason, 'model-error');
  assert.equal(actions.length, 0);
  assert.notEqual(attempt.lastInference?.source, 'cloud');
  assert.ok(sources.length > 0 && sources.every((source) => source === 'device'));
});

test('surfaces device unavailability and records authorized cloud fallback within the attempt budget', async () => {
  const statuses: DeviceStatus[] = [];
  let calls = 0;
  const { campaign, actions } = createHarness((request) => {
    assert.equal(request.allowCloudFrames, true);
    calls++;
    return reply({ type: 'act', action: { type: 'wait', durationMs: 1 }, expectedChange: 'The title stays visible.' }, 'cloud');
  }, {
    async prepareDevice(onStatus) {
      onStatus({ state: 'checking' });
      return { state: 'unavailable' };
    },
  });
  const run = await campaign.start({
    ...game, allowCloudFrames: true, limits: { ...game.limits, maxDecisionsPerAttempt: 1 },
  }, {
    signal: new AbortController().signal,
    onProgress: ({ device }) => { if (device) statuses.push(device); },
  });
  const attempt = scoredAttempt(run);
  assert.deepEqual(statuses, [{ state: 'checking' }, { state: 'unavailable' }]);
  assert.equal(calls, 1);
  assert.equal(actions.length, 1);
  assert.equal(attempt.outcome?.stopReason, 'decision-limit');
  assert.deepEqual(attempt.lastInference, { route: 'device-preferred', source: 'cloud', durationMs: 25 });
  assert.equal(attempt.events[0]?.inference.source, 'cloud');
});

test('stops at the configured decision limit and retains the last action and screenshot', async () => {
  let calls = 0;
  const { campaign, actions } = createHarness(() => {
    calls++;
    return reply({ type: 'act', action: { type: 'wait', durationMs: 1 }, expectedChange: 'A tile appears.' });
  });
  const run = await campaign.start(game, { signal: new AbortController().signal });
  const attempt = scoredAttempt(run);
  assert.equal(calls, 20);
  assert.equal(actions.length, 20);
  assert.equal(attempt.decisions, 20);
  assert.equal(attempt.outcome?.stopReason, 'decision-limit');
  const finalEvent = attempt.events.at(-1);
  assert.ok(finalEvent?.afterObservationId);
  assert.ok(finalEvent.observedChange);
  assert.ok(resolveReplayEvidence(run, finalEvent.id));
});

test('times out while waiting for an unresponsive player and flushes the recording', { timeout: 2_000 }, async () => {
  let playerSignal: AbortSignal | undefined;
  const late = Promise.withResolvers<InferenceReply>();
  const { campaign, actions, closes, opens } = createHarness((_, signal) => {
    playerSignal = signal;
    return late.promise;
  });
  const keepAlive = new AbortController();
  const timer = delay(1_500, undefined, { signal: keepAlive.signal }).catch(() => {});
  try {
    const run = await campaign.start({ ...game, limits: { ...game.limits, maxAttemptMs: 100 } }, {
      signal: new AbortController().signal,
    });
    const attempt = scoredAttempt(run);
    assert.equal(playerSignal?.aborted, true);
    assert.equal(attempt.outcome?.stopReason, 'time-limit');
    assert.ok(attempt.evidence.some(({ kind }) => kind === 'video'));
    assert.deepEqual(closes, opens.map(({ attemptId }) => attemptId));
    late.resolve(reply({ type: 'act', action: { type: 'key', key: 'Enter' }, expectedChange: 'Help opens.' }));
    await delay(0);
    assert.equal(actions.length, 0);
  } finally {
    keepAlive.abort();
    await timer;
  }
});

test('Stop discards a late decision and checkpoints paired frames after the recording flush', { timeout: 2_000 }, async () => {
  const waitingForModel = Promise.withResolvers<void>();
  const late = Promise.withResolvers<InferenceReply>();
  const flushing = Promise.withResolvers<void>();
  const flushed = Promise.withResolvers<void>();
  const abort = new AbortController();
  let activeScoredId: AttemptId | undefined;
  const { campaign, snapshots, actions } = createHarness(
    ({ input }) => {
      if (input.history.length === 0) {
        return reply({ type: 'act', action: { type: 'click', x: 0.9, y: 0.1 }, expectedChange: 'Help opens.' });
      }
      waitingForModel.resolve();
      return late.promise;
    },
    {
      onOpen({ attemptId }) {
        activeScoredId = attemptId;
      },
      async onClose(attemptId, video) {
        if (abort.signal.aborted && attemptId === activeScoredId) {
          flushing.resolve();
          await flushed.promise;
        }
        return video;
      },
    },
  );
  const execution = campaign.start(game, { signal: abort.signal });
  await waitingForModel.promise;
  abort.abort();
  await flushing.promise;
  assert.ok(!snapshots.some(({ phase }) => phase === 'stopped'));
  late.resolve(reply({ type: 'act', action: { type: 'key', key: 'Enter' }, expectedChange: 'Help closes.' }));
  flushed.resolve();
  const run = await execution;
  const attempt = scoredAttempt(run);
  assert.equal(run.phase, 'stopped');
  assert.equal(attempt.outcome?.stopReason, 'cancelled');
  assert.equal(actions.length, 1);
  const event = attempt.events[0];
  assert.ok(event);
  assert.equal(resolveReplayEvidence(run, event.id)?.video.attemptId, attempt.id);
  assert.deepEqual(snapshots.at(-1), run);
});

test('Stop closes a context even when its open call has not completed', { timeout: 2_000 }, async () => {
  const opening = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const abort = new AbortController();
  const { campaign, opens, actions, closes } = createHarness(
    () => { throw new Error('Stop during open must not reach the scored player.'); },
    {
      onOpen() {
        opening.resolve();
        return opened.promise;
      },
      onClose() {
        opened.resolve();
        return null;
      },
    },
  );
  const execution = campaign.start(game, { signal: abort.signal });
  await opening.promise;
  abort.abort();
  const run = await execution;
  assert.equal(run.phase, 'stopped');
  assert.equal(run.attempts.length, 1);
  assert.equal(run.attempts[0]?.outcome?.stopReason, 'cancelled');
  assert.deepEqual(closes, opens.map(({ attemptId }) => attemptId));
  assert.equal(actions.length, 0);
});

test('Stop preserves a cancelled input and its before frame while the runner closes', { timeout: 2_000 }, async () => {
  const executing = Promise.withResolvers<ActionExecution>();
  const finished = Promise.withResolvers<ActionExecution>();
  const abort = new AbortController();
  const { campaign, actions } = createHarness(
    () => reply({ type: 'act', action: { type: 'key', key: 'Enter', holdMs: 750 }, expectedChange: 'Help opens.' }),
    {
      onExecute(_, execution) {
        executing.resolve(execution);
        return finished.promise;
      },
      async onClose(_, video) {
        if (abort.signal.aborted) {
          const execution = await executing.promise;
          finished.resolve({ ...execution, result: 'cancelled', detail: 'Released the key on Stop.' });
          await finished.promise;
        }
        return video;
      },
    },
  );
  const running = campaign.start(game, { signal: abort.signal });
  const execution = await executing.promise;
  abort.abort();
  const run = await running;
  const attempt = scoredAttempt(run);
  const event = attempt.events[0];
  assert.ok(event);
  assert.equal(run.phase, 'stopped');
  assert.equal(actions.length, 1);
  assert.equal(attempt.outcome?.stopReason, 'cancelled');
  assert.equal(event.result, 'cancelled');
  assert.equal(event.actionId, execution.actionId);
  assert.equal(event.beforeObservationId, attempt.observations[0]?.id);
  assert.equal(event.afterObservationId, undefined);
  assert.ok(attempt.evidence.some(({ kind }) => kind === 'video'));
  assert.equal(resolveReplayEvidence(run, event.id), null);
});

test('runs a saved follow-up with its reserved IDs and checkpoints its terminal outcome', async () => {
  const { campaign, store, opens, closes } = createHarness(() =>
    reply({ type: 'finish', outcome: 'loss', detail: 'The game displayed its ordinary loss screen.' }),
  );
  const options = { signal: new AbortController().signal };
  const run = await campaign.start(game, options);
  const request: FollowUpRequest = {
    scenario: {
      id: 'scenario_retry_help', kind: 'follow-up', description: 'Retry closing Help.',
      observableOutcome: 'Close removes the overlay.',
    },
    attemptId: 'attempt_retry_help',
    rationale: 'Check if the result repeats from a fresh board.',
    inference: { route: 'cloud-only', source: 'cloud', durationMs: 500 },
  };
  const reserved: RunRecord = {
    ...run, revision: run.revision + 1, phase: 'follow-up',
    scenarios: [...run.scenarios, request.scenario], followUp: { status: 'requested', request },
  };
  await store.saveRun(reserved, run.revision);
  assert.equal(getReportNextStep(reserved), 'run-follow-up');
  const played = await campaign.playFollowUp(reserved, options);
  assert.equal(played.attempts.length, run.attempts.length + 1);
  const attempt = played.attempts.at(-1);
  assert.equal(attempt?.id, request.attemptId);
  assert.equal(attempt?.scenarioId, request.scenario.id);
  assert.equal(attempt?.outcome?.stopReason, 'loss');
  assert.equal(getReportNextStep(played), 'request-follow-up', 'there is budget to investigate a different question');
  assert.equal(opens.at(-1)?.attemptId, request.attemptId);
  assert.equal(closes.at(-1), request.attemptId);
  assert.deepEqual(await store.loadRun(run.id), played);
  const launches = opens.length;
  assert.deepEqual(await campaign.playFollowUp(played, options), played);
  assert.equal(opens.length, launches, 'retry must reuse the saved attempt');
});

test('delayed startup waits within the attempt budget before loss, operates visible start controls, and reaches gameplay in fresh contexts with frame privacy', async () => {
  type Stage = 'loading-0' | 'loading-50' | 'title-start' | 'live-street' | 'live-moved';
  let stage: Stage = 'loading-0';
  let waitCountInAttempt = 0;

  const opens: OpenAttempt[] = [];
  const closes: AttemptId[] = [];
  const executed: ExecuteAction[] = [];
  const snapshots: RunRecord[] = [];
  let active: AttemptId | undefined;
  let frameSeq = 0;

  const runner: BrowserRunner = {
    async openAttempt(input) {
      assert.equal(active, undefined, 'previous context must close before opening next');
      active = input.attemptId;
      stage = 'loading-0';
      waitCountInAttempt = 0;
      opens.push(input);
    },
    async capture(attemptId) {
      assert.equal(active, attemptId);
      const id = ++frameSeq;
      const evidence = { id: `evidence_delayed_${id}`, attemptId, kind: 'frame', mimeType: 'image/png' } as const;
      const diagnostics: StartupDiagnostics = {
        elapsedMs: waitCountInAttempt * 2_000 + 180,
        pendingAssets: stage === 'loading-0' ? 2 : 0,
        failedAssetCount: 0,
        pageErrorCount: 0,
        webglAvailable: true,
      };
      return {
        observation: { id: `observation_delayed_${id}`, frameId: evidence.id, capturedAt: at, width: 960, height: 640 },
        evidence,
        image: { mimeType: 'image/png', base64: Buffer.from(stage).toString('base64') },
        diagnostics,
      };
    },
    async execute(input) {
      assert.equal(active, input.attemptId);
      executed.push(input);
      if (input.action.type === 'wait') {
        waitCountInAttempt++;
        if (stage === 'loading-0') stage = 'loading-50';
        else if (stage === 'loading-50') stage = 'title-start';
      } else if (input.action.type === 'click' && stage === 'title-start') {
        stage = 'live-street';
      } else if (input.action.type === 'key' && stage === 'live-street') {
        stage = 'live-moved';
      }
      return {
        actionId: input.actionId,
        startedAt: at,
        videoOffsetMs: 300 + executed.length * 100,
        observationToInputMs: 20,
        result: 'applied',
      };
    },
    async closeAttempt(attemptId) {
      assert.equal(active, attemptId);
      closes.push(attemptId);
      active = undefined;
      return { id: `evidence_delayed_video_${closes.length}`, kind: 'video', mimeType: 'video/webm', attemptId };
    },
  };

  const store: RunStore = {
    async listRuns() { return snapshots.length ? [structuredClone(snapshots.at(-1)!)] : []; },
    async loadRun(id) { return structuredClone(snapshots.findLast((r) => r.id === id) ?? null); },
    async saveRun(run, prev) {
      assert.equal(prev, snapshots.at(-1)?.revision ?? null);
      snapshots.push(structuredClone(run));
    },
  };

  const inference: InferenceAdapter = {
    async prepareDevice(onStatus) {
      const ready = { state: 'ready' } as const;
      onStatus(ready);
      return ready;
    },
    async generate(request) {
      if (request.purpose === 'review-controls') {
        return reply({ bindings: request.input.observations.map((effect, observation) => ({ observation, supported: true, effect })), objectives: [], questions: [] });
      }
      if (request.purpose === 'discovery') {
        return reply({
          controls: ['Click Start button, then press ArrowRight to steer.'],
          objectives: ['Advance down the street.'],
          triedPaths: ['Waited for loading, clicked Start, steered right.'],
          limitations: ['Frame sharing disabled.'],
        });
      }
      if (request.purpose === 'plan') {
        return reply([{
          description: 'Start a run after loading and steer right.',
          observableOutcome: 'The player moves right in live gameplay.',
        }]);
      }
      assert.equal(request.purpose, 'play');
      assert.equal(request.allowCloudFrames, false, 'frame privacy must stay enforced');
      const visible = Buffer.from(request.input.image.base64, 'base64').toString();
      if (visible === 'loading-0') {
        // Simulate Revision 56 premature Nano loss output on Frame 0 before waiting.
        return reply({ type: 'finish', outcome: 'loss', detail: 'Loading Paris...' });
      }
      if (visible === 'loading-50') {
        // Model chooses explicit startup wait while loading progresses.
        return reply({
          type: 'act',
          action: { type: 'wait', durationMs: 50 },
          expectedChange: 'The game finishes loading and shows its start screen.',
        });
      }
      if (visible === 'title-start') {
        return reply({
          type: 'act',
          action: { type: 'click', x: 0.25, y: 0.58 },
          expectedChange: 'Clicking Start enters live street gameplay.',
          previousObservedChange: 'Loading completed and the Start screen appeared.',
        });
      }
      if (visible === 'live-street') {
        return reply({
          type: 'act',
          action: { type: 'key', key: 'ArrowRight', holdMs: 350 },
          expectedChange: 'The character steers right.',
          previousObservedChange: 'Live gameplay appeared after clicking Start.',
        });
      }
      return reply({
        type: 'finish',
        outcome: 'completed',
        detail: 'Observed lateral movement in live gameplay.',
        previousObservedChange: 'The character steered right.',
      });
    },
  };

  const campaign = createCampaign({ runner, inference, store });
  const run = await campaign.start(
    { mode: 'scenarios', gameUrl: 'http://127.0.0.1:4173/delayed', allowCloudFrames: false, limits: { scoredAttempts: 1 } },
    { signal: new AbortController().signal },
  );

  assert.equal(run.phase, 'investigating');
  assert.equal(opens.length, 3, '2 discovery + 1 scored in separate fresh contexts');
  assert.deepEqual(closes, opens.map((o) => o.attemptId));
  for (const attempt of run.attempts) {
    assert.equal(attempt.outcome?.stopReason, 'completed');
    assert.deepEqual(
      attempt.events.map((e) => e.action.type),
      ['wait', 'wait', 'click', 'key'],
      'waited twice through loading, operated Start control, then applied gameplay key',
    );
    assert.ok(attempt.events.every((e) => e.inference.source === 'device'));
  }
  const scored = scoredAttempt(run);
  const gameplayEvent = scored.events.at(-1)!;
  assert.ok(resolveReplayEvidence(run, gameplayEvent.id), 'gameplay action has replayable paired frames and video');
});

test('persistent failed startup records blocked stopReason and surfaces tester limitations in discovery and cloud report', async () => {
  const opens: OpenAttempt[] = [];
  const snapshots: RunRecord[] = [];
  let active: AttemptId | undefined;
  let frameSeq = 0;

  const runner: BrowserRunner = {
    async openAttempt(input) {
      assert.equal(active, undefined);
      active = input.attemptId;
      opens.push(input);
    },
    async capture(attemptId) {
      assert.equal(active, attemptId);
      const id = ++frameSeq;
      const evidence = { id: `evidence_fail_${id}`, attemptId, kind: 'frame', mimeType: 'image/png' } as const;
      return {
        observation: { id: `observation_fail_${id}`, frameId: evidence.id, capturedAt: at, width: 960, height: 640 },
        evidence,
        image: { mimeType: 'image/png', base64: Buffer.from('stuck-loading-screen').toString('base64') },
        diagnostics: {
          elapsedMs: 1_200,
          pendingAssets: 0,
          failedAssetCount: 1,
          pageErrorCount: 1,
          webglAvailable: false,
        },
      };
    },
    async execute(input) {
      assert.equal(active, input.attemptId);
      return {
        actionId: input.actionId,
        startedAt: at,
        videoOffsetMs: 200,
        observationToInputMs: 15,
        result: 'applied',
      };
    },
    async closeAttempt(attemptId) {
      assert.equal(active, attemptId);
      active = undefined;
      return { id: `evidence_fail_video_${opens.length}`, kind: 'video', mimeType: 'video/webm', attemptId };
    },
  };

  const store: RunStore = {
    async listRuns() { return snapshots.length ? [structuredClone(snapshots.at(-1)!)] : []; },
    async loadRun(id) { return structuredClone(snapshots.findLast((r) => r.id === id) ?? null); },
    async saveRun(run, prev) {
      assert.equal(prev, snapshots.at(-1)?.revision ?? null);
      snapshots.push(structuredClone(run));
    },
  };

  const inference: InferenceAdapter = {
    async prepareDevice(onStatus) {
      const ready = { state: 'ready' } as const;
      onStatus(ready);
      return ready;
    },
    async generate(request) {
      if (request.purpose === 'review-controls') {
        return reply({ bindings: request.input.observations.map((effect, observation) => ({ observation, supported: true, effect })), objectives: [], questions: [] });
      }
      if (request.purpose === 'discovery') {
        return reply({ controls: [], objectives: [], triedPaths: [], limitations: [] });
      }
      if (request.purpose === 'plan') {
        return reply([{
          description: 'Attempt to enter gameplay from the opening screen.',
          observableOutcome: 'Gameplay HUD appears or startup failure is confirmed.',
        }]);
      }
      if (request.purpose === 'play') {
        return reply({ type: 'finish', outcome: 'loss', detail: 'Game failed to load.' });
      }
      if (request.purpose === 'follow-up') {
        return {
          output: null,
          trace: { route: 'cloud-only', source: 'cloud', durationMs: 120, model: 'gemini-3.5-flash-lite' },
        };
      }
      return {
        output: {
          summary: 'Startup never reached interactive gameplay.',
          findings: [],
          leads: [],
          limitations: [],
        },
        trace: { route: 'cloud-only', source: 'cloud', durationMs: 140, model: 'gemini-3.5-flash-lite' },
      };
    },
  };

  const campaign = createCampaign({ runner, inference, store });
  const played = await campaign.start(
    { mode: 'scenarios', gameUrl: 'http://127.0.0.1:4173/broken-load', allowCloudFrames: false, limits: { scoredAttempts: 1, maxAttemptMs: 400 } },
    { signal: new AbortController().signal },
  );

  assert.equal(played.phase, 'investigating');
  assert.equal(played.attempts.length, 3);
  for (const attempt of played.attempts) {
    assert.equal(attempt.outcome?.stopReason, 'blocked', 'persistent startup failure must record blocked, never loss');
    assert.match(attempt.outcome?.observedOutcome ?? '', /Tester limitation:.*WebGL unavailable.*1 failed asset request.*1 uncaught page error/);
    assert.equal(attempt.events.length, 1, 'confirmed once with a bounded wait before stopping blocked');
    assert.equal(attempt.events[0]?.action.type, 'wait');
  }
  assert.ok(
    played.knowledge?.limitations.some((item) => /Tester limitation:.*startup/i.test(item)),
    'discovery knowledge records persistent startup failure as a tester limitation',
  );

  const investigator = createCloudInvestigator({ inference, store });
  const completed = await investigator.investigate(played, { signal: new AbortController().signal });
  assert.equal(completed.phase, 'completed');
  assert.deepEqual(getReportCoverage(completed).stopReasons, { blocked: 3 });
  assert.ok(
    completed.report?.limitations.some((item) => /Tester limitation:.*startup failed or never became playable/i.test(item)),
    'cloud report records persistent startup failure as a tester limitation',
  );
});

test('preserves ordinary gameplay loss after interactive play and cancels cleanly during a startup wait', { timeout: 2_000 }, async () => {
  const { campaign: lossCampaign } = createHarness(({ input }) => {
    if (input.history.length === 0) {
      return reply({ type: 'act', action: { type: 'click', x: 0.5, y: 0.5 }, expectedChange: 'Reveal hazard tile.' });
    }
    return reply({
      type: 'finish',
      outcome: 'loss',
      detail: 'Game over — no turns left; click Reset to start again.',
      previousObservedChange: 'Revealed a miss and exhausted turns.',
    });
  });
  const lossRun = await lossCampaign.start(game, { signal: new AbortController().signal });
  const lossAttempt = scoredAttempt(lossRun);
  assert.equal(lossAttempt.outcome?.stopReason, 'loss');
  assert.match(lossAttempt.outcome?.observedOutcome ?? '', /Game over/);

  const abort = new AbortController();
  const waitStarted = Promise.withResolvers<void>();
  const { campaign: stopCampaign, closes, opens } = createHarness(
    () => reply({ type: 'finish', outcome: 'loss', detail: 'Loading level...' }),
    {
      async onExecute(input, execution) {
        if (input.action.type === 'wait') {
          waitStarted.resolve();
          await delay(500, undefined, { signal: abort.signal }).catch(() => {});
          return { ...execution, result: 'cancelled', detail: 'Stopped during startup wait.' };
        }
        return execution;
      },
    },
  );
  const running = stopCampaign.start(game, { signal: abort.signal });
  await waitStarted.promise;
  abort.abort();
  const stoppedRun = await running;
  assert.equal(stoppedRun.phase, 'stopped');
  assert.equal(stoppedRun.attempts.at(-1)?.outcome?.stopReason, 'cancelled');
  assert.deepEqual(closes, opens.map((o) => o.attemptId));
});

test('progression recovers on a fresh frame, carries a route to another attempt and confirms a final screen', async () => {
  let scored = 0;
  const { campaign, opens, closes } = createHarness(({ input }) => {
    const p = input.progression!;
    if (p.discovery) {
      return reply({ state: 'lost', seen: 'Game over', advance: false, then: 'observe', move: 'wait' });
    }
    if (opens.length === 4) {
      assert.match(p.memory, /Bridge reached/);
      return reply({ state: 'won', seen: 'Game complete', advance: false, then: 'observe', move: 'wait' });
    }
    scored++;
    if (scored === 1) return reply({ invalid: true });
    if (scored === 2) {
      assert.equal(input.afterInvalidDecision, true);
      assert.ok(input.correction);
      assert.equal(input.history.length, 0);
      return reply({ state: 'playing', seen: 'Road', advance: false, then: 'observe', move: 'ArrowRight' });
    }
    if (scored === 3) return reply({ state: 'playing', seen: 'Bridge reached', advance: true, then: 'observe', move: 'Space' });
    return reply({ state: 'lost', seen: 'Game over', advance: false, then: 'observe', move: 'wait' });
  });
  const run = await campaign.start({ ...game, mode: 'progression', limits: { scoredAttempts: 2 } },
    { signal: new AbortController().signal });
  const [first, second] = run.attempts.slice(-2);
  assert.equal(first?.recoveredReplies, 1);
  assert.deepEqual(first?.lastInvalidDecision, { number: 1, reason: 'Invalid or missing field: state.' });
  assert.equal(first?.observations.length, 5); // initial, correction, two action results, terminal confirmation
  assert.deepEqual(first?.checkpoint?.route, ['ArrowRight']);
  assert.equal(first?.outcome?.stopReason, 'loss');
  assert.ok(second?.learnedFrom?.includes(first!.id));
  assert.equal(second?.outcome?.stopReason, 'completed');
  assert.equal(second.decisions, 2);
  assert.equal(opens.length, closes.length);
});

test('preplanned play can restart at an ending and records the final game score separately from task completion', async () => {
  let readResult = false, moves = 0;
  const { campaign } = createHarness(({ input }) => {
    if (!input.history.length) return reply({ type: 'act', action: { type: 'click', x: 0.4, y: 0.6 }, expectedChange: 'Restart the game.' });
    if (input.history.length === 1) return reply({ type: 'act', action: { type: 'key', key: 'ArrowRight' }, expectedChange: 'Move into the goal.' });
    return reply({ type: 'finish', outcome: 'completed', detail: 'The reset and second play were tested.' });
  }, {
    onOpen(input) { readResult = !!input.readResultScreen; moves = 0; },
    onExecute(_input, execution) { moves++; return execution; },
    resultScreen: () => !readResult || moves === 1 ? undefined : !moves ? { kind: 'loss', summary: 'You lost!' } :
      { kind: 'completed', summary: 'Victory! Final score: 9.75', score: 9.75 },
  });
  const run = await campaign.start(game, { signal: new AbortController().signal });
  const attempt = scoredAttempt(run);
  assert.equal(attempt.events.length, 2);
  assert.equal(attempt.outcome?.stopReason, 'completed');
  assert.match(attempt.outcome!.observedOutcome, /reset and second play/);
  assert.equal(attempt.checkpoint?.score, 9.75);
  assert.equal(scoredRoundResults(run).wins, 1);
});

test('a confirmed visible result cancels a queued key, records its score and carries the best route', async () => {
  let applied = false;
  let earlierScore = false;
  let resultFrames = 0;
  const { campaign } = createHarness(({ input }) => {
    if (input.progression && !input.progression.discovery) earlierScore = /6,000/.test(input.progression.memory);
    return reply({ state: 'playing', move: 'ArrowLeft', then: 'ArrowRight', seen: 'Street', advance: false });
  }, {
    onOpen: () => { applied = false; resultFrames = 0; },
    onExecute: (_, result) => { applied = true; return result; },
    resultScreen: () => !applied ? undefined : ++resultFrames === 1
      ? { kind: 'loss', score: 100, summary: 'Game over · 100 points · Run again' }
      : { kind: 'loss', score: 6000, summary: 'Game over · 6,000 points · Run again' },
  });
  const run = await campaign.start({ ...game, mode: 'progression' }, { signal: new AbortController().signal });
  for (const attempt of run.attempts) {
    assert.equal(attempt.events.length, 1);
    assert.equal(attempt.observations.length, 4);
    assert.equal(attempt.outcome?.stopReason, 'loss');
    assert.equal(attempt.checkpoint?.score, 6000);
    assert.equal(attempt.checkpoint.observationId, attempt.observations.at(-1)!.id);
  }
  assert.equal(earlierScore, true);
  const goal = run.scenarios.find(s => s.intent === 'advance')!;
  assert.match(goal.description, /previous final score of 6000/);
  assert.equal(goal.goalEvidence?.text, 'Game over · 6,000 points · Run again');
  assert.ok(run.attempts.some(a => a.observations.some(o => o.id === goal.goalEvidence?.observationId && o.result?.score === 6000)));
});

test('progression respects a visible menu click in a pointer-driven game', async () => {
  const { campaign } = createHarness(({ input }) => reply(input.history.length
    ? { state: 'won', move: 'wait', then: 'observe', seen: 'Victory screen', advance: true }
    : { state: 'menu', move: 'click', then: 'observe', x: 0.3, y: 0.7, seen: 'Start button', advance: false }));
  const run = await campaign.start({ ...game, mode: 'progression', instructions: 'Click the red button.' },
    { signal: new AbortController().signal });
  for (const a of run.attempts) assert.deepEqual(a.events.map(e => e.action), [{ type: 'click', x: 0.3, y: 0.7 }]);
});

test('resource-limited progression gives each scored player the immediately preceding result', async () => {
  let previous = '';
  const { campaign, opens } = createHarness(({ input }) => {
    const n = input.discovery ? undefined : String(opens.length - 2);
    if (n && previous !== n) {
      if (previous) assert.ok(input.progression?.memory.includes('Ending ' + previous));
      previous = n;
    }
    return reply({ state: 'lost', move: 'wait', then: 'observe', seen: 'Ending ' + (n ?? 'discovery'), advance: false });
  });
  const r = await campaign.start({ ...game, mode: 'progression', limits: { scoredAttempts: 5, concurrency: 'auto' } },
    { signal: new AbortController().signal });
  assert.deepEqual(r.attempts.slice(-5).map(a => a.outcome?.observedOutcome),
    ['Ending 1', 'Ending 2', 'Ending 3', 'Ending 4', 'Ending 5']);
});

test('a progression follow-up reuses the constrained player and confirms its own visible target', async () => {
  let confirmations = 0;
  const { campaign } = createHarness(({ input }) => {
    assert.ok(input.progression);
    if (input.progression.followUpTarget) {
      assert.equal(input.progression.followUpTarget, 'Close removes the overlay.');
      confirmations++;
      return reply({ state: 'won', move: 'wait', then: 'observe', seen: 'Overlay removed', advance: false });
    }
    return reply({ state: 'lost', move: 'wait', then: 'observe', seen: 'Game over', advance: false });
  });
  const options = { signal: new AbortController().signal };
  const run = await campaign.start({ ...game, mode: 'progression' }, options);
  const reserved: FollowUpRequest = {
    scenario: { id: 'scenario_probe', kind: 'follow-up', description: 'Check the close button.', observableOutcome: 'Close removes the overlay.' },
    attemptId: 'attempt_probe', rationale: 'Verify overlay behavior.', inference: { source: 'cloud', route: 'cloud-only', durationMs: 10 },
  };
  const result = await campaign.playFollowUp({ ...run, scenarios: [...run.scenarios, reserved.scenario],
    followUp: { status: 'requested', request: reserved } }, options);
  assert.equal(confirmations, 2);
  assert.equal(result.attempts.at(-1)?.outcome?.observedOutcome, 'Overlay removed');
});

test('stalled progression clicks a visible start button and records the recovery on its event', async t => {
  const { ProgressWatch } = await import('../../src/campaign/progression.ts');
  t.mock.method(ProgressWatch.prototype, 'observe', () => 'escape');
  const startControl = { x: 0.25, y: 0.6 };
  const { campaign } = createHarness(({ input }) => reply(input.history.length >= 2
    ? { state: 'won', move: 'wait', then: 'observe', seen: 'Goal reached', advance: false }
    : { state: 'menu', move: 'Space', then: 'observe', seen: 'Start menu', advance: false }), { startControl });
  const r = await campaign.start({ ...game, mode: 'progression' }, { signal: new AbortController().signal });
  for (const a of r.attempts) {
    assert.equal(a.events[0]?.action.type, 'key');
    assert.deepEqual(a.events[1]?.action, { type: 'click', ...startControl });
    assert.equal(a.events[1]?.recovery, 'visible-start-control');
  }
});

test('progression discovery consults the model after each input even if a reply includes another key', async () => {
  const { campaign } = createHarness(({ input }) => {
    if (!input.progression?.discovery || input.history.length >= 2) {
      return reply({ state: 'lost', seen: 'Game over', advance: false, then: 'observe', move: 'wait' });
    }
    return reply({ state: 'playing', seen: 'On the board', advance: false,
      move: input.history.length ? 'Space' : 'ArrowRight', then: 'ArrowLeft' });
  });
  const run = await campaign.start({ ...game, mode: 'progression' }, { signal: new AbortController().signal });
  const discovery = run.attempts.filter(a => run.scenarios.find(s => s.id === a.scenarioId)?.kind === 'discovery');
  assert.ok(discovery.length);
  for (const { events } of discovery) {
    assert.deepEqual(events.map(e => [e.decisionNumber, e.action.type === 'key' && e.action.key]), [[1, 'ArrowRight'], [2, 'Space']]);
    assert.equal(events[1]!.beforeObservationId, events[0]!.afterObservationId);
  }
});

test('default playthrough chooses new objectives from completed evidence and independently retries a visible failure once', async () => {
  let tries = 0;
  let retryAfterFirstFailure = false;
  let decisions = 0;
  const contexts: Array<NonNullable<Extract<InferenceRequest, { purpose: 'plan' }>['input']['playthrough']>> = [];
  const runSessions = new Set<string>();
  const { campaign } = createHarness(({ input }) => {
    assert.ok(input.progression);
    decisions++;
    return reply({ state: 'playing', then: 'observe', move: 'Space', seen: 'The central chamber is open.', advance: true });
  }, {
    controls: [{ label: 'Try again', x: 0.3, y: 0.8 }],
    failureScreen: () => tries >= 1 ? 'Connection lost.' : undefined,
    onOpen(input) { runSessions.add(input.attemptId); tries = 0; },
    onExecute(input, result) {
      if (input.action.type === 'click') {
        assert.equal(tries, 1, 'only one recovery click per session');
        retryAfterFirstFailure = true;
      }
      tries++;
      return result;
    },
    onPlan({ input }) {
      contexts.push(input.playthrough!);
      return input.playthrough!.goalOptions!.map(choices => choices[0]);
    },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 3, concurrency: 1 } },
    { signal: new AbortController().signal });
  assert.equal(run.phase, 'investigating');
  assert.deepEqual(contexts.map(c => c.completed), [2], 'the baseline and single reproduction need no model selection');
  assert.match(run.scenarios.find(s => s.intent === 'reproduce')!.goalEvidence!.text, /Connection lost/);
  assert.ok(contexts[0]!.recent.some(e => e.observed === 'Connection lost.' && e.inputs.includes('click a visible target')));
  assert.deepEqual(run.scenarios.filter(s => s.kind === 'scored').map(s => s.intent), ['advance', 'reproduce', 'vary']);
  assert.equal(run.scenarios.find(s => s.intent === 'reproduce')!.revisitOf, run.attempts[2]!.id);
  for (const a of run.attempts) {
    assert.equal(a.outcome?.stopReason, 'blocked');
    assert.ok(a.outcome.observedOutcome.includes('Connection lost.'));
    assert.equal(a.events.at(-1)?.recovery, 'visible-retry-control');
  }
  assert.equal(decisions, 5, 'a retry never requests a model reply');
  assert.ok(run.attempts.every(a => a.events.at(-1)?.inference.source === 'rule'));
  assert.equal(retryAfterFirstFailure, true);
  assert.equal(runSessions.size, 5);
});

test('default playthrough continues under its budget when the adaptive planner cannot produce a valid goal', async () => {
  let plans = 0;
  const { campaign } = createHarness(() => reply({
    state: 'lost', then: 'observe', move: 'wait', seen: 'Game over', advance: false,
  }), { visibleText: ['Goal: Reach the summit.', 'Goal: Collect the stars.'], onPlan() { plans++; return []; } });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 2, concurrency: 1 } },
    { signal: new AbortController().signal });
  assert.equal(run.phase, 'investigating');
  assert.equal(plans, 4);
  assert.deepEqual(run.planningDiagnostics?.map(d => [d.firstRound, d.count, d.outcome,
    d.requests.map(r => r.reason)]), [1, 2].map(n => [n, 1, 'fallback', Array(2).fill('Model reply did not match the scenario schema.')]));
  assert.deepEqual(run.scenarios.filter(s => s.kind === 'scored').map(s => s.intent), ['advance', 'explore']);
  assert.equal(run.attempts.length, 4);
});

test('a planning retry records the safe provider code, elapsed time and recovery beside its assigned goals', async () => {
  let first = true;
  const { campaign, snapshots } = createHarness(() => reply({
    state: 'lost', then: 'observe', move: 'wait', seen: 'Game over', advance: false,
  }), { visibleText: ['Goal: Reach the summit.', 'Goal: Collect the stars.'], onPlan({ input }) {
    if (first) {
      first = false;
      throw Object.assign(new Error('Private token and game content'), {
        code: 'fetch-error', customErrorData: { status: 429, response: 'private' },
      });
    }
    return input.playthrough!.goalOptions!.map(choices => choices[0]);
  } });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1 } }, { signal: new AbortController().signal });
  const diagnostic = run.planningDiagnostics![0]!;
  assert.equal(diagnostic.outcome, 'recovered');
  assert.equal(diagnostic.requests[0]?.reason, 'Firebase AI error: fetch-error (HTTP 429).');
  assert.ok(Number.isFinite(Date.parse(diagnostic.startedAt)));
  assert.ok(diagnostic.durationMs >= diagnostic.requests[0]!.durationMs);
  assert.doesNotMatch(JSON.stringify(diagnostic), /private/i);
  const firstAssignment = snapshots.find(s => s.scenarios.some(goal => goal.kind === 'scored'));
  assert.deepEqual(firstAssignment?.planningDiagnostics, run.planningDiagnostics);
});

test('a stalled adaptive plan uses the grounded default and continues the scored queue', async t => {
  const original = AbortSignal.timeout.bind(AbortSignal);
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 12_000 ? deadline.signal : original(ms));
  const late = Promise.withResolvers<unknown>();
  const planSignals: Array<AbortSignal | undefined> = [];
  let expected = '';
  const { campaign } = createHarness(() => reply({
    state: 'lost', then: 'observe', move: 'wait', seen: 'Game over', advance: false,
  }), { onPlan({ input }, signal) {
    const goal = input.playthrough!.goalOptions![0]![0]!;
    if (!input.existing.length) return [goal];
    planSignals.push(signal);
    if (planSignals.length === 1) return [];
    expected = goal.description;
    queueMicrotask(() => deadline.abort(new DOMException('Planning deadline', 'TimeoutError')));
    return late.promise;
  } });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 2, concurrency: 1 } },
    { signal: new AbortController().signal });
  assert.equal(planSignals.length, 2);
  assert.equal(planSignals[0], planSignals[1], 'both replies share a deadline');
  assert.ok(planSignals[1]?.aborted);
  assert.equal(run.phase, 'investigating');
  assert.equal(run.attempts.length, 4);
  assert.equal(run.scenarios.at(-1)?.description, expected);
  const [diagnostic] = run.planningDiagnostics!;
  assert.equal(diagnostic!.firstRound, 2);
  assert.equal(diagnostic!.outcome, 'fallback');
  assert.deepEqual(diagnostic!.requests.map(r => r.reason), ['Model reply did not match the scenario schema.', 'Planning deadline reached.']);
  assert.ok(diagnostic!.durationMs >= 0 && diagnostic!.requests.every(r => r.durationMs >= 0));
  late.resolve([scenario]);
  await delay(0);
  assert.equal(run.scenarios.at(-1)?.description, expected);
});

test('Stop during adaptive planning preserves completed plays without starting the next game', async () => {
  const stop = new AbortController();
  const { campaign } = createHarness(() => reply({
    state: 'lost', then: 'observe', move: 'wait', seen: 'Game over', advance: false,
  }), { onPlan({ input }) {
    if (!input.existing.length) return [input.playthrough!.goalOptions![0]![0]];
    queueMicrotask(() => stop.abort());
    return new Promise(() => {});
  } });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 2, concurrency: 1 } },
    { signal: stop.signal });
  assert.equal(run.phase, 'stopped');
  assert.equal(run.scenarios.filter(s => s.kind === 'scored').length, 1);
  assert.deepEqual(run.planningDiagnostics?.map(d => [d.firstRound, d.outcome, d.requests.map(r => r.reason)]),
    [[2, 'cancelled', ['Planning was cancelled.']]]);
  assert.equal(run.attempts.length, 3);
  assert.ok(run.attempts.every(a => a.outcome));
});

test('adaptive planning receives objective instructions grounded in the discovery frame', async () => {
  const goals = ['Bring both crystals to the shrine.', 'Die Lampen müssen leuchten.'];
  let planningGoals: string[] | undefined;
  const { campaign } = createHarness(({ input }) => reply(input.history.length
    ? { state: 'lost', move: 'wait', then: 'observe', seen: 'Game over', advance: false }
    : { state: 'playing', move: 'Space', then: 'observe', seen: 'Chamber', advance: false,
      objectiveQuote: goals[1] }), {
    visibleText: ['Pause', 'Score 215', 'Goal:', ...goals, 'Press Space to continue.'],
    onPlan({ input }) { planningGoals = input.knowledge.objectives; return [scenario]; },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1 } },
    { signal: new AbortController().signal });
  assert.deepEqual(planningGoals, goals);
  for (const attempt of run.attempts) {
    assert.deepEqual(attempt.observedObjectives?.map(g => g.text), goals);
    assert.ok(attempt.observedObjectives!.every(g => attempt.observations.some(o => o.id === g.observationId)));
  }
});

test('second discovery reads a moving guide, practices its directions, exits, and grounds a later goal in a sentence', async () => {
  let screen = 'title';
  let sessions = 0;
  const locations = () => ({ start: sessions % 2 ? 0.25 : 0.7, guide: sessions % 2 ? 0.6 : 0.3 });
  const goal = 'Deliver both letters to the tower.';
  const { campaign } = createHarness(() => reply(screen === 'play'
    ? { state: 'won', move: 'wait', then: 'observe', seen: 'Finished', advance: true }
    : { state: 'menu', move: 'click', x: locations().start, y: 0.5, then: 'observe', seen: 'Menu', advance: false }), {
    onOpen() { sessions++; screen = 'title'; },
    controls: () => screen === 'title' ? [
      { label: 'Start', x: locations().start, y: 0.5 }, { label: 'Tutorial', x: locations().guide, y: 0.5 },
    ] : screen === 'guide' || screen === 'details' ? [{ label: 'Skip tutorial', x: 0.8, y: 0.8 }] : [],
    visibleText: () => screen === 'guide' ? ['Hold J and K together for 0.45 seconds to turn.'] :
      screen === 'details' ? ['Welcome to the city. ' + goal + ' Good luck!'] : [],
    onExecute({ action }, result) {
      if (screen === 'title' && action.type === 'click') screen = action.x === locations().guide ? 'guide' : 'play';
      else if (screen === 'guide' && action.type === 'key' && action.key === 'j' &&
          action.withKey === 'k' && action.holdMs === 450) screen = 'details';
      else if (screen === 'details' && action.type === 'click' && action.x === 0.8) screen = 'play';
      return result;
    },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1 } },
    { signal: new AbortController().signal });
  const [first, second] = run.attempts;
  assert.deepEqual(first?.events.map(e => e.action), [{ type: 'click', x: 0.25, y: 0.5 }]);
  assert.deepEqual(second?.events.map(e => e.action), [{ type: 'click', x: 0.3, y: 0.5 },
    { type: 'key', key: 'j', withKey: 'k', holdMs: 450 }, { type: 'click', x: 0.8, y: 0.8 }]);
  assert.ok(second.events.every(e => e.playState === 'other' && e.inference.source === 'rule'));
  assert.equal(second.outcome?.stopReason, 'completed');
  assert.deepEqual(second.observedObjectives, [{ text: goal, observationId: second.events[1]!.afterObservationId }]);
  assert.deepEqual(run.scenarios.find(s => s.kind === 'scored')?.goalEvidence, second.observedObjectives[0]);
});

test('an intro dismissal still allows the next menu to reveal a single visible help button', async () => {
  let screen = 'intro';
  const { campaign } = createHarness(() => reply(screen === 'guide' || screen === 'play'
    ? { state: 'won', move: 'wait', then: 'observe', seen: 'Finished', advance: true }
    : { state: 'menu', move: 'click', x: 0.25, y: 0.5, then: 'observe', seen: 'Menu', advance: false }), {
    onOpen() { screen = 'intro'; },
    controls: () => screen === 'intro' ? [{ label: 'Skip intro ›', x: .25, y: .5 }] :
      screen === 'menu' ? [{ label: 'New session', x: .25, y: .5 }, { label: '?', x: .84, y: .2 }] : [],
    visibleText: () => screen === 'guide' ? ['Press K to jump.'] : [],
    onExecute({ action }, result) {
      screen = screen === 'intro' ? 'menu' : action.type === 'click' && action.x === .84 ? 'guide' : 'play';
      return result;
    },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1 } }, { signal: new AbortController().signal });
  assert.deepEqual(run.attempts[1]?.observedBindings?.map(b => b.key), ['k']);
  assert.equal(run.attempts[0]?.events[1]?.targetCaption, 'New session');
});

test('unaided second discovery finds a standalone canvas guide and reacquires its location after a stale click', async () => {
  let session = 0, shifted = false, screen = 'menu';
  const { campaign } = createHarness(() => reply(screen === 'menu'
    ? { state: 'menu', move: 'click', x: 0.1, y: 0.3, then: 'observe', seen: 'Menu', advance: false }
    : { state: 'won', move: 'wait', then: 'observe', seen: 'Finished', advance: true }), {
    onOpen() { session++; screen = 'menu'; },
    controls: () => screen !== 'menu' ? [] : [
      { label: shifted ? 'First time?' : 'First time', x: shifted ? 0.35 : 0.7, y: 0.6, source: 'image' as const },
    ].filter(c => isCanvasMenuCaption(c.label)),
    visibleText: () => screen === 'guide' ? ['Press K to jump.'] : [],
    onExecute({ action }, result) {
      if (session === 2 && !shifted) { shifted = true; return { ...result, result: 'stale' }; }
      screen = action.type === 'click' && action.x === 0.35 ? 'guide' : 'play';
      return result;
    },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1 } }, { signal: new AbortController().signal });
  const [first, second, scored] = run.attempts;
  assert.deepEqual(first?.events[0]?.action, { type: 'click', x: 0.1, y: 0.3 });
  assert.deepEqual(second?.events.map(e => [e.action, e.result, e.inference.source]), [
    [{ type: 'click', x: 0.7, y: 0.6 }, 'stale', 'rule'],
    [{ type: 'click', x: 0.35, y: 0.6 }, 'applied', 'rule'],
  ]);
  assert.deepEqual(second.observedBindings, [{ key: 'k', text: 'Press K to jump.', observationId: second.events[1]!.afterObservationId }]);
  assert.deepEqual(scored?.events[0]?.action, first.events[0]?.action);
});

test('known bindings or player notes keep practice mode optional in second discovery', async () => {
  for (const instructions of [undefined, 'Use normal play.']) {
    let playing = false;
    const { campaign } = createHarness(() => reply(playing
      ? { state: 'won', move: 'wait', then: 'observe', seen: 'Finished', advance: true }
      : { state: 'menu', move: 'click', x: 0.25, y: 0.5, then: 'observe', seen: 'Menu', advance: false }), {
      onOpen() { playing = false; },
      controls: () => playing ? [] : [{ label: 'Play', x: 0.25, y: 0.5 }, { label: 'Practice', x: 0.7, y: 0.5 }],
      visibleText: () => playing && !instructions ? ['Press J to jump.'] : [],
      onExecute(_, result) { playing = true; return result; },
    });
    const run = await campaign.start({ gameUrl: game.gameUrl, instructions, limits: { scoredAttempts: 1 } },
      { signal: new AbortController().signal });
    assert.deepEqual(run.attempts[1]?.events[0]?.action, { type: 'click', x: 0.25, y: 0.5 });
  }
});

test('a sole grounded objective is assigned directly while the loading-screen quote is excluded', async () => {
  const place = 'Mountain Valley';
  let plans = 0;
  const { campaign } = createHarness(({ input }) => reply(input.history.length
    ? { state: 'lost', move: 'wait', then: 'observe', seen: 'Game over', advance: false }
    : { state: 'playing', move: 'Space', then: 'observe', seen: 'Opening screen', advance: false,
      objectiveQuote: place }), {
    visibleText: ['Loading ' + place + '…', 'Goal: Reach the summit.'],
    onPlan() { plans++; return [scenario]; },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1 } }, { signal: new AbortController().signal });
  assert.equal(plans, 0);
  assert.equal(run.planningDiagnostics, undefined);
  assert.deepEqual(run.knowledge?.objectives, ['Reach the summit.']);
  assert.equal(run.scenarios.at(-1)?.goalEvidence?.text, 'Reach the summit.');
});

test('tries a newly advertised HUD ability on the same active frame before its prompt disappears', async () => {
  let step = 0;
  const { campaign } = createHarness(() => reply(step > 3
    ? { state: 'lost', move: 'wait', then: 'observe', seen: 'Game over', advance: false }
    : { state: 'playing', move: 'j', then: 'observe', seen: 'A trail', advance: true }), {
    visibleText: () => step === 2 ? ['J Move · Space Pulse'] : ['Use J to move.'],
    onOpen() { step = 0; },
    onExecute(_input, execution) { step++; return execution; },
    onPlan() { return [scenario]; },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 2, concurrency: 1 } }, { signal: new AbortController().signal });
  const scored = run.attempts.find(a => run.scenarios.some(s => s.intent === 'explore' && s.id === a.scenarioId))!;
  const event = scored.events[2]!;
  assert.equal(event.result, 'applied');
  assert.equal(event.controlProbe, true);
  assert.equal(event.action.type === 'key' && event.action.key, 'Space');
  assert.equal(event.playState, 'gameplay');
  assert.ok(event.afterObservationId);
  assert.deepEqual(scored.observedBindings?.find(b => b.key === 'Space'),
    { key: 'Space', text: 'Space Pulse', observationId: event.beforeObservationId });
});

test('retains a terminal HUD binding as advertised without counting an input against the ending', async () => {
  let ended = false;
  const { campaign } = createHarness(() => reply({ state: 'playing', move: 'j', then: 'observe', seen: 'A trail', advance: true }), {
    visibleText: () => ended ? ['J Move · Space Pulse'] : ['Use J to move.'],
    resultScreen: () => ended ? { kind: 'loss', summary: 'Game over', score: 21 } : undefined,
    onOpen() { ended = false; },
    onExecute(_input, execution) { ended = true; return execution; },
    onPlan() { return [scenario]; },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1 } }, { signal: new AbortController().signal });
  const scored = run.attempts.find(a => run.scenarios.some(s => s.kind === 'scored' && s.id === a.scenarioId))!;
  const binding = scored.observedBindings?.find(b => b.key === 'Space');
  assert.ok(binding && scored.observations.find(o => o.id === binding.observationId)?.result);
  assert.ok(!scored.events.some(e => e.action.type === 'key' && e.action.key === 'Space'));
});

test('schedules advertised keys in active gameplay even if discovery pressed them on a menu', async () => {
  const directions = 'Use J to move. Hold Shift for 540 ms to boost. Press K to interact.';
  let step = 0;
  const { campaign } = createHarness(() => {
    if (step === 0) return reply({ state: 'menu', move: 'k', then: 'observe', seen: 'Start screen', advance: false });
    if (step > 7) return reply({ state: 'lost', move: 'wait', then: 'observe', seen: 'Game over', advance: false });
    return reply({ state: 'playing', move: 'j', then: 'observe', seen: 'Driving a spaceship', advance: true });
  }, {
    visibleText: () => step === 0 ? [directions] : ['Objective: Deliver the parcels.'],
    onOpen() { step = 0; },
    onExecute(_input, execution) { step++; return execution; },
    onPlan() { return [{ description: 'Pilot the spaceship toward the moon.', observableOutcome: 'Land on moon.' }]; },
  });
  const r = await campaign.start({gameUrl: game.gameUrl, limits: { scoredAttempts: 2, concurrency: 1 }},
    { signal: new AbortController().signal });
  const scored = r.scenarios.filter(s => s.kind === 'scored');
  for (const s of scored) {
    assert.ok(s.goalEvidence);
    assert.ok(r.attempts.some(a => a.observations.some(o => o.id === s.goalEvidence!.observationId)));
    assert.match(s.description, /Deliver the parcels|Use J to move|Hold Shift for 540 ms to boost|Press K to interact/);
    assert.doesNotMatch(s.description, /spaceship|moon/);
  }
  const a = r.attempts.find(a => a.scenarioId === scored[0]!.id)!;
  assert.equal(a.events[0]?.playState, 'other');
  assert.equal(a.events[0]?.action.type === 'key' && a.events[0].action.key, 'k');
  assert.ok(a.events.every(e => !e.controlProbe));
  const explorer = r.attempts.find(a => a.scenarioId === scored[1]!.id)!;
  for (const key of ['Shift', 'k']) {
    const event = explorer.events.find(e => e.controlProbe && e.action.type === 'key' && e.action.key === key);
    assert.equal(event?.playState, 'gameplay');
    assert.equal(event?.result, 'applied');
    assert.ok(event?.beforeObservationId && event.afterObservationId);
    if (key === 'Shift') assert.ok(event?.action.type === 'key' && event.action.holdMs === 540);
  }
});

test('stopping during final result capture skips score settling and flushes the recording', async () => {
  const stop = new AbortController();
  let frames = 0;
  const { campaign, closes } = createHarness(() => reply({
    state: 'playing', move: 'Space', then: 'observe', seen: 'A parcel', advance: false,
  }), { resultScreen: () => ++frames === 3 ? { kind: 'loss', summary: 'Game over · Final score 42', score: 42 } : undefined });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1, maxDecisionsPerAttempt: 1 } }, {
    signal: stop.signal,
    onProgress(update) { if (update.latestFrame?.observation.result) stop.abort(); },
  });
  assert.equal(run.phase, 'stopped');
  assert.equal(run.attempts[0]?.outcome?.stopReason, 'cancelled');
  assert.equal(frames, 3);
  assert.equal(run.attempts[0]?.events.length, 1);
  assert.equal(run.attempts[0]?.checkpoint?.score, undefined);
  assert.ok(run.attempts[0]?.evidence.some(e => e.kind === 'video'));
  assert.equal(closes.length, 1);
});

test('unavailable final frames preserve the original budget outcome and prior paired evidence', async () => {
  let frames = 0;
  const { campaign } = createHarness(() => reply({
    state: 'playing', move: 'Space', then: 'observe', seen: 'A parcel', advance: false,
  }), {
    onOpen() { frames = 0; },
    resultScreen() { if (++frames === 3) throw Error('Final screenshot unavailable'); return undefined; },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1, maxDecisionsPerAttempt: 1 } },
    { signal: new AbortController().signal });
  const attempt = scoredAttempt(run);
  assert.equal(attempt.outcome?.stopReason, 'decision-limit');
  assert.equal(attempt.observations.length, 2);
  assert.equal(attempt.events[0]?.afterObservationId, attempt.observations[1]?.id);
  assert.ok(attempt.evidence.some(e => e.kind === 'video'));
});

test('a slow decision is cancelled and retried once on a fresh frame, ignoring late input', async t => {
  const original = AbortSignal.timeout.bind(AbortSignal);
  let active = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 20_000) return original(ms);
    active = new AbortController();
    return active.signal;
  });
  for (const alwaysSlow of [false, true]) {
    const late = Promise.withResolvers<InferenceReply>();
    const frames: string[] = [];
    let frame = 0;
    const { campaign, actions } = createHarness(({ input }, signal) => {
      frames.push(input.visibleText![0]!);
      if (frames.length === 1 || alwaysSlow) {
        assert.equal(input.afterDecisionTimeout, frames.length === 1 ? undefined : true);
        queueMicrotask(() => active.abort(new DOMException('Decision timeout', 'TimeoutError')));
        assert.equal(signal?.aborted, false);
        return late.promise;
      }
      assert.equal(input.afterDecisionTimeout, true);
      return reply({ type: 'finish', outcome: 'completed', detail: 'Fresh board visible.' });
    }, { visibleText: () => ['Frame ' + (++frame)] });
    const run = await campaign.start(game, { signal: new AbortController().signal });
    const attempt = scoredAttempt(run);
    assert.equal(attempt.decisions, 2);
    assert.equal(attempt.decisionTimeouts, alwaysSlow ? 2 : 1);
    assert.equal(attempt.outcome?.stopReason, alwaysSlow ? 'model-error' : 'completed');
    assert.equal(new Set(frames).size, 2);
    late.resolve(reply({ type: 'act', action: { type: 'key', key: 'Enter' }, expectedChange: 'Open.' }));
    await delay(0);
    assert.equal(actions.length, 0);
  }
});

test('a model error keeps its cause and captures the ending visible after the failed decision', async () => {
  let ended = false;
  const { campaign } = createHarness(() => {
    ended = true;
    throw Error('Device decision timed out.');
  }, {
    onOpen() { ended = false; },
    resultScreen: () => ended ? { kind: 'completed', summary: 'Victory. Final score 64.', score: 64 } : undefined,
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1 } },
    { signal: new AbortController().signal });
  const attempt = scoredAttempt(run);
  assert.equal(attempt.outcome?.stopReason, 'model-error');
  assert.match(attempt.outcome.observedOutcome, /Device decision timed out.*Final screen: Victory/);
  assert.equal(attempt.events.length, 0);
  assert.equal(attempt.checkpoint?.score, 64);
});

test('a deadline during capture keeps the paired frame before the final observation', async () => {
  let frames = 0;
  const { campaign } = createHarness(() => reply({
    state: 'playing', move: 'Space', then: 'observe', seen: 'A parcel', advance: false,
  }), {
    onOpen() { frames = 0; },
    async onCapture() { if (++frames === 2) await delay(120); },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1, maxAttemptMs: 60 } },
    { signal: new AbortController().signal });
  const attempt = scoredAttempt(run);
  assert.equal(attempt.outcome?.stopReason, 'time-limit');
  assert.equal(attempt.observations.length, 3);
  assert.deepEqual(attempt.observations.map(o => +o.id.split('_').at(-1)!), [...attempt.observations.map(o => +o.id.split('_').at(-1)!)].sort((a,b) => a-b));
  assert.equal(attempt.events[0]?.afterObservationId, attempt.observations[1]?.id);
});

test('a stalled optional review releases the worker and preserves the finished play', async t => {
  const original = AbortSignal.timeout.bind(AbortSignal);
  let cutoff: AbortController | undefined;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 12_000) return original(ms);
    cutoff = new AbortController();
    return cutoff.signal;
  });
  let interrupted: AbortSignal | undefined;
  const { campaign } = createHarness(({ input }) => input.history.length
    ? reply({ type: 'finish', outcome: 'completed', detail: 'Help is open.', previousObservedChange: 'The Help panel is visible.' })
    : reply({ type: 'act', action: { type: 'click', x: .5, y: .5 }, expectedChange: 'Open Help.' }), {
    reviewControls(_request, signal) {
      if (!cutoff) return;
      interrupted = signal;
      cutoff.abort(new DOMException('Review timeout', 'TimeoutError'));
      return new Promise(() => {});
    },
  });
  const run = await campaign.start(game, { signal: new AbortController().signal });
  assert.equal(interrupted?.aborted, true);
  assert.equal(scoredAttempt(run).outcome?.stopReason, 'completed');
  assert.equal(run.phase, 'investigating');
});


test('a sustained movement stall reaches the next player decision and the saved scored attempt', async () => {
  let step = 0, prompt;
  const { campaign } = createHarness(request => {
    if (request.input.correction?.includes('nearly unchanged')) prompt = request.input.correction;
    return reply({ state: 'playing', move: step > 2 && step % 4 !== 0 ? 'j' : 'k', then: 'observe', seen: 'On a path', advance: false });
  }, {
    visibleText: ['Steer with J/K.'],
    onOpen() { step = 0; },
    sample: () => Buffer.alloc(768, step === 0 ? 20 : 160).toString('base64'),
    onExecute(_input, execution) { step++; return { ...execution, videoOffsetMs: step * 7_000 }; },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1, maxDecisionsPerAttempt: 18 } },
    { signal: new AbortController().signal });
  assert.ok(prompt);
  const a = scoredAttempt(run);
  assert.equal(a.stallEvidence?.kind, 'movement');
  assert.ok(a.stallEvidence?.eventIds.every(id => resolveReplayEvidence(run, id)));
});

test('hint-free scored attempts rotate player styles and apply different timing to the on-screen binding', async () => {
  let sawRecovery = false;
  const { campaign } = createHarness(({ input }) => {
    if (input.progression?.style === 'explorer' && /released the previous key early/.test(input.correction ?? '')) sawRecovery = true;
    return reply(input.history.length
      ? { state: 'lost', seen: 'Game over', advance: false, then: 'observe', move: 'wait' }
      : { state: 'playing', seen: 'The path is open', advance: false, then: 'observe', move: 'j', holdMs: 300 });
  }, { visibleText: ['Press J to move along the path.'] });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 3, concurrency: 1 } },
    { signal: new AbortController().signal });
  const scored = run.attempts.filter(a => a.playerStyle);
  assert.deepEqual(scored.map(a => a.playerStyle), ['novice', 'practiced', 'explorer']);
  assert.deepEqual(scored.map(a => a.events[0]?.action), [240, 300, 165].map(holdMs => ({ type: 'key', key: 'j', holdMs })));
  assert.equal(run.attempts.filter(a => !a.playerStyle).length, 2);
  assert.equal(sawRecovery, true);
});

test('animated landmarks trigger a four-frame review while input continues and a later player receives the experiment', async () => {
  let round = 0, step = 0, active = false;
  const reviews: number[] = [];
  let release: (() => void) | undefined;
  const hints: string[] = [];
  const { campaign } = createHarness(({ input }) => {
    hints.push((input.progression?.memory ?? '') + (input.correction ?? ''));
    return reply({ state: 'playing', move: step % 2 ? 'j' : 'k', then: 'observe', seen: 'Along a brick wall', advance: false });
  }, {
    visibleText: ['Steer with J/K.'], onOpen() { round++; active = true; step = 0; },
    sample() {
      const buf = Buffer.alloc(768);
      for (let i = 0; i < buf.length; i++) buf[i] = i % 32 < 9 || i % 32 >= 21 ? (i % 2 ? 110 : 160) : step % 2 ? 0 : 240;
      return buf.toString('base64');
    },
    onExecute(_input, execution) {
      step++; release?.(); release = undefined;
      return { ...execution, videoOffsetMs: step * 6_000 };
    },
    onClose(_id, video) { active = false; return video; },
    async reviewProgress(request) {
      assert.equal(active, true);
      assert.equal(request.input.frames.length, 4);
      reviews.push(round);
      // The next input releases the reviewer; waiting for inference would stop this round.
      await new Promise<void>(resolve => { release = resolve; });
      return { output: { state: 'stalled', observation: 'Travel leaves the avatar by the same brick.',
        nextExperiment: 'Approach the wall from the opposite side.' }, trace: { route: 'cloud-only', source: 'cloud', durationMs: 200 } };
    },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 4, concurrency: 1, maxDecisionsPerAttempt: 12 } },
    { signal: new AbortController().signal });
  assert.deepEqual(reviews, [3, 4, 5], 'three scored reviews per run, excluding discovery');
  assert.equal(scoredAttempt(run).stallEvidence?.landmarkCandidate, true);
  assert.ok(hints.some(hint => hint.includes('opposite side')));
});

test('the default campaign offers familiar moves while the scene is moving and returns to a full decision at a new scene', async () => {
  let inputs = 0;
  let brightness = 20;
  const offered: number[] = [];
  const { campaign } = createHarness(({ input }) => {
    if (input.progression?.discovery || inputs >= 5) return reply({ state: 'lost', move: 'wait', then: 'observe', seen: 'Game over', advance: false });
    if (input.progression?.familiarMoves) offered.push(inputs);
    return reply({ state: 'playing', move: 'j', then: 'observe', seen: 'The path is open.', advance: false });
  }, { visibleText: ['Press J to move on the path.'],
    sample() { return Buffer.alloc(768, brightness).toString('base64'); },
    onOpen() { inputs = 0; brightness = 20; },
    onExecute(_input, execution) { inputs++; brightness += inputs === 4 ? 90 : 5; return execution; },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1, concurrency: 1 } },
    { signal: new AbortController().signal });
  assert.equal(run.phase, 'investigating');
  assert.deepEqual(offered, [2, 3]);
});

test('a pointer-only game automatically tries a displayed hold during gameplay and clicks menus normally', async () => {
  const { campaign } = createHarness(({ input }) => {
    const n = input.history.length;
    return reply(n >= 2 ? { state: 'won', move: 'wait', then: 'observe', seen: 'Victory', advance: false } :
      { state: n ? 'playing' : 'menu', move: 'click', x: 0.2, y: 0.6, then: 'observe', seen: 'Lit pad', advance: false });
  }, { visibleText: ['Click and hold for 400 ms to activate the lit pad.'] });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1 } }, { signal: new AbortController().signal });
  const attempted = run.attempts.find(a => a.playerStyle)!;
  assert.deepEqual(attempted.events.map(e => e.action), [
    { type: 'click', x: 0.2, y: 0.6 }, { type: 'click', x: 0.2, y: 0.6, holdMs: 400 },
  ]);
});

test('two ineffective travel inputs force a full review and another direction without reporting a stall', async () => {
  let counter = 0;
  let reviewed = false;
  const { campaign } = createHarness(({ input }) => {
    if (!input.discovery && input.correction?.includes('Two travel inputs')) {
      assert.equal(input.progression?.familiarMoves, undefined);
      reviewed = true;
    }
    return reply({ state: 'playing', move: 'ArrowRight', then: 'observe', seen: 'A ridge', advance: true });
  }, {
    visibleText: ['Move with the arrow keys.', 'Goal: Reach the summit.'],
    sample() {
      const pixels = Buffer.alloc(32 * 24, 50);
      pixels[8] = counter++;
      return pixels.toString('base64');
    },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1, maxDecisionsPerAttempt: 12 } },
    { signal: new AbortController().signal });
  const attempt = run.attempts.at(-1)!;
  assert.equal(attempt.events.length, 12);
  assert.ok(attempt.events.every(e => !e.controlProbe));
  assert.ok(reviewed);
  const third = attempt.events[2]!.action;
  assert.ok(third.type === 'key' && third.key !== 'ArrowRight');
  assert.equal(attempt.stallEvidence, undefined);
});

test('a new landmark at the same click position keeps the selector active without learning a fixed coordinate', async () => {
  let step = 0;
  const reviewed: string[] = [];
  const { campaign } = createHarness(({ input }) => {
    if (step) assert.equal(input.correction, undefined, 'the new landmark confirms the effect of the previous click');
    return reply({ state: 'interaction', move: 'click', then: 'observe', x: .4, y: .3, seen: 'Beacon', advance: false });
  }, {
    controlsChanged: true,
    controls: () => [{ label: 'Beacon', x: .4, y: .3, color: step ? 'red' : 'blue' }],
    visibleText: () => [['Shore', 'Garden', 'Cavern'][step]!],
    onOpen() { step = 0; },
    onExecute(_, execution) { step++; return execution; },
    reviewControls(request) { reviewed.push(...request.input.observations); return undefined; },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1, maxDecisionsPerAttempt: 2 } },
    { signal: new AbortController().signal });
  const attempt = scoredAttempt(run);
  assert.deepEqual(attempt.actionLessons?.map(l => l.consequence), ['Cavern', 'Garden']);
  assert.deepEqual(reviewed, []);
  assert.equal(run.knowledge?.controls.some(line => line.includes('40%')), false);
});

test('repeated colored controls require the same instruction, a unique match and a fresh model check after two clicks', async () => {
  for (const mode of ['repeat', 'ambiguous', 'changed', 'notes', 'conditional']) {
    let step = 0;
    let openingCue: string | undefined;
    const { campaign } = createHarness(({ input }) => {
      if (!input.discovery && !step) openingCue = input.screenCue?.instruction;
      return reply({ state: 'interaction', move: 'click', x: step % 2 ? .8 : .2, y: .3, seen: 'Bell', then: 'observe', advance: false });
    }, {
      controlsChanged: true,
      controls: () => [
        { label: 'Bell 1', x: .2, y: .3, color: step % 2 && mode !== 'ambiguous' ? 'gray' : 'red' },
        { label: 'Bell 2', x: .8, y: .3, color: step % 2 ? 'red' : 'gray' },
      ],
      visibleText: () => [mode === 'conditional' ? 'Tap the red bell each time unless a gate opens.' :
        mode === 'changed' && step ? 'Choose the other bell.' : 'Tap the red bell on every floor.',
        ['Garden', 'Tower', 'Shore', 'Forest', 'Market'][step]!],
      onOpen() { step = 0; },
      onExecute(_, execution) { step++; return execution; },
    });
    const run = await campaign.start({ gameUrl: game.gameUrl, instructions: mode === 'notes' ? 'Inspect the bells.' : undefined,
      limits: { scoredAttempts: 1, maxDecisionsPerAttempt: 4 } }, { signal: new AbortController().signal });
    const events = scoredAttempt(run).events;
    assert.equal(openingCue, mode === 'repeat' ? 'Tap the red bell on every floor.' : undefined);
    assert.deepEqual(events.map(e => e.inference.source), mode === 'repeat'
      ? ['device', 'rule', 'rule', 'device'] : ['device', 'device', 'device', 'device'], mode);
    assert.deepEqual(events.map(e => e.action.type === 'click' && e.action.x), [.2, .8, .2, .8]);
  }
});

test('a movement suggestion needs the model on the first frame and stops when the marker stays put', async () => {
  const suggestions: (string | undefined)[] = [];
  const { campaign } = createHarness(({ input }) => {
    if (!input.discovery) suggestions.push(input.progression?.familiarMoves?.[0]?.label);
    return reply({ state: 'playing', move: 'ArrowRight', then: 'observe', seen: '', advance: false });
  }, {
    visibleText: ['Move with the arrow keys.', 'Reach the red flag.'],
    markers: () => ({ x: 10, y: 15, goalX: 90, goalY: 15, color: 'blue', goal: 'red', tolerance: 2 }),
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1, maxDecisionsPerAttempt: 2 } },
    { signal: new AbortController().signal });
  assert.deepEqual(suggestions, ['ArrowRight', undefined]);
  assert.ok(scoredAttempt(run).events.every(event => event.inference.source === 'device'));
});

test('confirmed travel rechecks the target after each local step and returns to the player after two', async () => {
  let x = 20;
  const reviews: boolean[] = [];
  const { campaign } = createHarness(({ input }) => {
    if (!input.discovery) reviews.push(!!input.progression?.travelReview);
    return reply({ state: 'playing', move: 'ArrowRight', then: 'observe', seen: 'Garden', advance: true });
  }, {
    visibleText: ['Move with the arrow keys.', 'Goal: Reach the red flag.'],
    markers: () => ({ x, y: 10, goalX: 200, goalY: 10, color: 'pink', goal: 'red', tolerance: 2 }),
    onOpen() { x = 20; },
    onExecute(_, execution) { x += 10; return execution; },
  });
  const run = await campaign.start({ gameUrl: game.gameUrl, limits: { scoredAttempts: 1, maxDecisionsPerAttempt: 4 } },
    { signal: new AbortController().signal });
  const attempt = scoredAttempt(run);
  assert.deepEqual(reviews, [false, true]);
  assert.deepEqual(run.attempts[0]!.events.map(e => e.inference.source), ['device', 'rule', 'rule', 'device']);
  assert.deepEqual(attempt.events.map(e => e.inference.source), ['device', 'rule', 'rule', 'device']);
  assert.ok(attempt.events.every(e => e.beforeObservationId !== e.afterObservationId && e.afterObservationId));
  assert.equal(attempt.milestones?.[0]?.eventId, attempt.events[0]!.id);
});
