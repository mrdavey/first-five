import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCampaign } from '../../src/campaign/index.ts';
import { createId, getReportCoverage, getReportNextStep, resolveReplayEvidence } from '../../src/contracts/index.ts';
import type {
  AttemptId, BrowserRunner, DiscoveryKnowledge, InferenceAdapter, InferenceRequest, ObservationId,
  OpenAttempt, RunRecord, RunStore, ScenarioDraft,
} from '../../src/contracts/index.ts';

type PlanRequest = Extract<InferenceRequest, { purpose: 'plan' }>;

function knowledgeAfter(attempts: number): DiscoveryKnowledge {
  return {
    controls: ['ArrowRight advances the board.', ...(attempts > 1 ? ['Click a numbered tile to select it.'] : [])],
    objectives: ['Select the requested tile.'],
    triedPaths: attempts > 1 ? ['Advance from the opening board.', 'Select a tile.'] : ['Advance from the opening board.'],
    limitations: [],
  };
}

function tileScenario(number: number): ScenarioDraft {
  return {
    description: `Select tile ${number} on the opening board.`,
    observableOutcome: `Tile ${number} is highlighted.`,
  };
}

function fixture(
  revisePlan?: (request: PlanRequest, drafts: ScenarioDraft[], call: number) => unknown,
  learnOverride?: () => unknown,
) {
  let saved: RunRecord | undefined;
  const sessions = new Map<AttemptId, {
    id: AttemptId;
    beforeObservationId?: ObservationId;
    selected?: number | 'advanced';
  }>();
  let draftsGenerated = 0;
  const calls = {
    peak: 0,
    prepare: 0,
    learn: [] as Array<Extract<InferenceRequest, { purpose: 'learn-moves' }>>,
    open: [] as OpenAttempt[],
    close: [] as AttemptId[],
    discovery: [] as Array<Extract<InferenceRequest, { purpose: 'discovery' }>>,
    play: [] as Array<Extract<InferenceRequest, { purpose: 'play' }>>,
    plan: [] as PlanRequest[],
    checkpointsOnOpen: [] as Array<{ planned: number; terminal: number }>,
    knowledgeOnPlan: [] as Array<DiscoveryKnowledge | undefined>,
  };

  const store: RunStore = {
    async listRuns() { return saved ? [structuredClone(saved)] : []; },
    async loadRun(runId) { return saved?.id === runId ? structuredClone(saved) : null; },
    async saveRun(run, previousRevision) {
      assert.equal(previousRevision, saved?.revision ?? null);
      assert.equal(run.revision, (previousRevision ?? -1) + 1);
      saved = structuredClone(run);
    },
  };
  const runner: BrowserRunner = {
    async openAttempt(input) {
      assert.equal(sessions.has(input.attemptId), false);
      assert.equal(input.runId, saved?.id);
      calls.open.push(input);
      const planned = saved?.scenarios.filter(({ kind }) => kind === 'scored').length ?? 0;
      const terminal = saved?.attempts.filter(({ outcome }) => outcome).length ?? 0;
      calls.checkpointsOnOpen.push({ planned, terminal });
      sessions.set(input.attemptId, { id: input.attemptId });
      calls.peak = Math.max(calls.peak, sessions.size);
    },
    async capture(attemptId) {
      const active = sessions.get(attemptId);
      assert.ok(active);
      const id = createId('observation');
      const frameId = createId('evidence');
      active.beforeObservationId = id;
      return {
        observation: { id, frameId, capturedAt: new Date().toISOString(), width: 1_000, height: 600 },
        evidence: { id: frameId, attemptId, kind: 'frame', mimeType: 'image/png' },
        image: { mimeType: 'image/png', base64: Buffer.from(String(active.selected ?? 'opening board')).toString('base64') },
      };
    },
    async execute({ attemptId, actionId, beforeObservationId, action }) {
      const active = sessions.get(attemptId);
      assert.ok(active);
      assert.equal(beforeObservationId, active.beforeObservationId);
      if (action.type === 'click') active.selected = Math.round(action.x * 1_000);
      else {
        assert.deepEqual(action, { type: 'key', key: 'ArrowRight' });
        active.selected = 'advanced';
      }
      return {
        actionId, startedAt: new Date().toISOString(), videoOffsetMs: 50,
        observationToInputMs: 13, result: 'applied',
      };
    },
    async closeAttempt(attemptId) {
      if (!sessions.delete(attemptId)) return null;
      calls.close.push(attemptId);
      return { id: createId('evidence'), attemptId, kind: 'video', mimeType: 'video/webm' };
    },
  };
  const inference: InferenceAdapter = {
    async prepareDevice(onStatus) {
      calls.prepare++;
      onStatus({ state: 'ready' });
      return { state: 'ready' };
    },
    async generate(request) {
      assert.equal(request.route, 'device-preferred');
      const trace = { route: request.route, source: 'device', durationMs: 7 } as const;
      if (request.purpose === 'review-controls') {
        return { trace, output: { bindings: request.input.observations.map((effect, observation) => ({ observation, supported: true, effect })),
          objectives: [], questions: [] } };
      }
      if (request.purpose === 'discovery') {
        calls.discovery.push(request);
        return { trace, output: knowledgeAfter(request.input.attempts.length) };
      }
      if (request.purpose === 'learn-moves') {
        calls.learn.push(request);
        if (learnOverride) return { trace, output: learnOverride() };
        return { trace, output: [
          { label: 'Advance', input: 'ArrowRight', expectedChange: 'The board advances.' },
          { label: 'Select tile', input: 'click 2', expectedChange: 'Tile selected.' },
          { label: 'Other tile', input: 'click 99', expectedChange: 'Tile selected.' },
        ] };
      }
      if (request.purpose === 'plan') {
        calls.plan.push(request);
        calls.knowledgeOnPlan.push(saved?.knowledge);
        const drafts = Array.from({ length: request.input.count }, (_, index) => tileScenario(draftsGenerated + index + 1));
        draftsGenerated += drafts.length;
        return { trace, output: revisePlan ? revisePlan(request, drafts, calls.plan.length) : drafts };
      }
      assert.equal(request.purpose, 'play');
      calls.play.push(request);
      if (request.input.progression) {
        return { trace, output: { state: 'lost', move: 'wait', then: 'observe', seen: 'Game over', advance: false } };
      }
      const board = Buffer.from(request.input.image.base64, 'base64').toString();
      if (request.input.history.length) {
        assert.notEqual(board, 'opening board');
        const detail = board !== 'advanced'
          ? `Tile ${board} is highlighted.` : 'The board advanced.';
        return { trace, output: { type: 'finish', outcome: 'completed', detail, previousObservedChange: detail } };
      }
      assert.equal(board, 'opening board');
      const tile = request.input.scenario.description.match(/^Select tile (\d+) on the opening board\.$/)?.[1];
      if (!tile && request.input.knowledge?.triedPaths.length !== 1) {
        return { trace, output: { type: 'act', action: { type: 'key', key: 'ArrowRight' }, expectedChange: 'The board advances.' } };
      }
      const number = tile ? Number(tile) : 1;
      return {
        trace, output: {
          type: 'act', action: { type: 'click', x: number / 1_000, y: 0.5 },
          expectedChange: tileScenario(number).observableOutcome,
        },
      };
    },
  };

  return { campaign: createCampaign({ runner, inference, store }), calls, store };
}

test('a concurrent batch with only one available goal per slot opens both games without a planning request', async () => {
  const { campaign, calls } = fixture();
  const run = await campaign.start({
    gameUrl: 'http://localhost:4173', limits: { scoredAttempts: 3, concurrency: 2 },
  }, { signal: new AbortController().signal });
  assert.equal(run.phase, 'investigating');
  assert.deepEqual(calls.checkpointsOnOpen.slice(2).map(c => c.planned), [1, 3, 3]);
  assert.equal(calls.peak, 2);
  assert.deepEqual(calls.plan, []);
  assert.equal(run.planningDiagnostics, undefined);
});

test('discovers the game twice, saves learned controls, then plays and checkpoints the default 20 scenarios', async () => {
  const { campaign, calls, store } = fixture();
  const durable: RunRecord[] = [];
  const pending = campaign.start({ mode: 'scenarios', gameUrl: ' http://localhost:4173 ', instructions: ' Try the arrow keys. ' }, {
    signal: new AbortController().signal,
    onCheckpoint: (run) => durable.push(structuredClone(run)),
  });
  assert.equal(calls.prepare, 1);
  const run = await pending;

  assert.equal(run.phase, 'investigating');
  assert.equal(run.input.gameUrl, 'http://localhost:4173/');
  assert.equal(getReportNextStep(run), 'request-follow-up');
  assert.deepEqual(calls.discovery.map(({ input }) => input.attempts.length), [1, 2]);
  assert.deepEqual(calls.discovery.map(({ input }) => input.instructions), ['Try the arrow keys.', 'Try the arrow keys.']);
  assert.ok(calls.discovery[1]?.input.attempts[0]?.events.some(({ observedChange }) => observedChange === 'The board advanced.'));
  assert.ok(calls.discovery[1]?.input.attempts[1]?.events.some(({ observedChange }) => observedChange === 'Tile 1 is highlighted.'));
  const secondDiscoveryPlay = calls.play.find(({ input }) => input.knowledge?.triedPaths.length === 1);
  assert.deepEqual(secondDiscoveryPlay?.input.knowledge, knowledgeAfter(1));
  assert.equal(secondDiscoveryPlay?.input.instructions, 'Try the arrow keys.');
  assert.ok(knowledgeAfter(2).controls.every(line => run.knowledge?.controls.includes(line)));
  assert.ok(run.knowledge?.triedPaths.includes('Tile 1 is highlighted.'));
  assert.equal(calls.learn.length, 1);
  assert.deepEqual(calls.learn[0]?.input.controls, knowledgeAfter(2).controls);
  assert.deepEqual(run.moves?.map(move => move.label), ['Advance', 'Select tile']);
  assert.deepEqual(durable.find(record => record.phase === 'planning')?.moves, run.moves);
  for (const { input } of calls.play) {
    assert.deepEqual(input.moves, input.scenario.description.startsWith('Select tile') ? run.moves : undefined);
  }
  assert.ok(calls.knowledgeOnPlan.length > 0);
  for (const knowledge of calls.knowledgeOnPlan) assert.deepEqual(knowledge, knowledgeAfter(2));
  assert.equal(calls.plan.reduce((sum, { input }) => sum + input.count, 0), 20);

  const scored = run.scenarios.filter(({ kind }) => kind === 'scored');
  assert.deepEqual(scored.map(({ description, observableOutcome }) => ({ description, observableOutcome })),
    Array.from({ length: 20 }, (_, index) => tileScenario(index + 1)));
  assert.deepEqual(getReportCoverage(run), {
    discoveryAttempts: 2, scoredAttempts: 20, followUpAttempts: 0, stopReasons: { completed: 22 },
  });
  assert.equal(new Set(calls.open.map(({ attemptId }) => attemptId)).size, 22);
  assert.deepEqual(new Set(calls.open.map(({ attemptId }) => attemptId)), new Set(calls.close));
  assert.ok(calls.peak >= 2, 'Auto opens overlapping scenarios');
  assert.ok(calls.checkpointsOnOpen.slice(2).every(item => item.planned === 20 && item.terminal >= 2));
  const later = calls.play.filter(request => request.input.scenario.description === tileScenario(3).description);
  assert.ok(later.length);
  assert.ok(later.every(request => request.input.priorPlays?.some(lesson => lesson.observed === 'Tile 1 is highlighted.')));
  const [first, second, third] = run.attempts.slice(2);
  assert.ok(!second?.learnedFrom?.includes(first!.id));
  assert.ok(third?.learnedFrom?.includes(first!.id));
  assert.ok(durable.every((record, index) => record.revision === index));
  assert.deepEqual(durable.at(-1), await store.loadRun(run.id));
  for (const [index, attempt] of run.attempts.slice(2).entries()) {
    assert.equal(attempt.scenarioId, scored[index]?.id);
    const event = attempt.events[0];
    assert.ok(event);
    assert.equal(event.expectedChange, tileScenario(index + 1).observableOutcome);
    assert.equal(event.observedChange, event.expectedChange);
    assert.equal(event.inference.source, 'device');
    assert.equal(event.observationToInputMs, 13);
    assert.equal(attempt.outcome?.observedOutcome, event.observedChange);
    const replay = resolveReplayEvidence(run, event.id);
    assert.equal(replay?.attemptId, attempt.id);
    assert.equal(replay?.event.videoOffsetMs, 50);
  }
});

test('generates a configured 205-scenario batch in bounded groups before any scoring', async () => {
  const { campaign, calls, store } = fixture();
  const count = 205;
  const run = await campaign.start({ mode: 'scenarios', gameUrl: 'https://game.example/', limits: { scoredAttempts: count, concurrency: 1 } }, {
    signal: new AbortController().signal,
  });

  assert.equal(run.phase, 'investigating');
  assert.equal(run.limits.scoredAttempts, count);
  assert.equal(getReportCoverage(run).scoredAttempts, count);
  assert.equal(new Set(run.scenarios.filter(({ kind }) => kind === 'scored').map(({ description }) => description)).size, count);
  assert.ok(calls.plan.length > 1);
  assert.ok(calls.plan.every(({ input }) => input.count <= 10));
  assert.ok(calls.plan.every(({ input }) => input.existing.length <= 40));
  assert.equal(calls.plan[0]?.input.existing.length, 0);
  assert.ok((calls.plan[1]?.input.existing.length ?? 0) > 0);
  assert.equal(calls.plan.reduce((sum, { input }) => sum + input.count, 0), count);
  assert.deepEqual(calls.checkpointsOnOpen[2], { planned: count, terminal: 2 });
  assert.deepEqual(calls.checkpointsOnOpen.at(-1), { planned: count, terminal: count + 1 });
  assert.equal(calls.open.length, count + 2);
  assert.deepEqual(new Set(calls.open.map(({ attemptId }) => attemptId)), new Set(calls.close));
  assert.deepEqual(await store.loadRun(run.id), run);
});

test('rejects duplicates across planning groups and stops after a bounded invalid retry', async () => {
  const { campaign, calls, store } = fixture((_request, drafts, call) => {
    if (call <= 5) return drafts;
    if (call === 6) return [{ ...tileScenario(1), description: '  select  TILE 1 on the opening board.  ' }];
    return { description: 'A batch must be an array.' };
  });
  const run = await campaign.start({ mode: 'scenarios', gameUrl: 'https://game.example/', limits: { scoredAttempts: 51 } }, {
    signal: new AbortController().signal,
  });

  assert.equal(run.phase, 'failed');
  assert.equal(run.failure?.stage, 'campaign');
  assert.equal(calls.plan.length, 7);
  assert.ok(!calls.plan[5]?.input.existing.some(({ description }) => description === tileScenario(1).description));
  assert.equal(calls.open.length, 2);
  assert.deepEqual(run.knowledge?.controls, knowledgeAfter(2).controls);
  assert.equal(getReportCoverage(run).scoredAttempts, 0);
  assert.deepEqual(await store.loadRun(run.id), run);
});

test('an unavailable or malformed move set leaves scoring on the full player', async () => {
  for (const learn of [() => [], () => [{ label: 'review' }], () => { throw new Error('Unavailable'); }]) {
    const { campaign, calls } = fixture(undefined, learn);
    const run = await campaign.start({ mode: 'scenarios', gameUrl: 'http://localhost/', limits: { scoredAttempts: 1 } }, {
      signal: new AbortController().signal,
    });
    assert.equal(run.phase, 'investigating');
    assert.equal(run.moves, undefined);
    assert.equal(calls.learn.length, 1);
    assert.ok(calls.play.every(request => request.input.moves === undefined));
  }
});

test('campaign ports keep every text-bearing request local and finish without an investigator', async () => {
  const { campaign, calls } = fixture();
  const result = await campaign.start({ mode: 'scenarios', gameUrl: 'https://game.example/', allowCloudText: false,
    allowCloudFrames: true, decisionIntervalMs: 500, limits: { scoredAttempts: 1 } }, { signal: new AbortController().signal });
  assert.equal(result.phase, 'completed', result.failure?.message);
  assert.equal(result.followUp.status, 'skipped');
  assert.ok(calls.plan.length && calls.play.length && calls.discovery.length);
  for (const request of [...calls.play, ...calls.discovery, ...calls.plan, ...calls.learn]) {
    assert.equal(request.allowCloudText, false);
    assert.equal(request.route, 'device-preferred');
  }
});
