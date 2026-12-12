import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { FirebaseApp } from 'firebase/app';
import {
  DEFAULT_RUN_LIMITS, RUN_SCHEMA_VERSION, getReportCoverage, getReportNextStep, resolveReplayEvidence,
} from '../../src/contracts/index.ts';
import type {
  ActionExecution, AttemptId, AttemptRecord, BrowserRunner, CapturedObservation, EvidenceFile,
  EvidenceId, EvidenceReader, EventId, ExecuteAction, InferenceAdapter, InferenceReply,
  InferenceRequest, OpenAttempt, ReportCorrectionFeedback, RunId, RunRecord, RunStore,
  Scenario,
} from '../../src/contracts/index.ts';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import {
  FirebaseInferenceAdapter, type FirebaseAIBinding, type ModelPart,
} from '../../src/inference/index.ts';
import {
  DEFAULT_MAX_REPORT_CORRECTIONS, MAX_REPORT_CORRECTIONS, buildSynthesisInput,
  collectEligibleReportEvents, createCloudInvestigator, createEvidenceFrameLoader, investigateRun,
  retryRunReport, validateGroundedReportDraft,
} from '../../src/investigator/index.ts';
import type { SynthesisInvestigationInput } from '../../src/investigator/index.ts';

const PNG_PIXEL_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const JPEG_STUB_BASE64 = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

const CLOUD_TRACE = {
  route: 'cloud-only',
  source: 'cloud',
  durationMs: 620,
  model: 'gemini-2.5-pro',
} as const;

const DEVICE_TRACE = {
  route: 'device-preferred',
  source: 'device',
  durationMs: 95,
  model: 'gemini-nano',
} as const;

function isoAt(secondOffset: number): string {
  return new Date(Date.UTC(2026, 10, 29, 12, 0, secondOffset)).toISOString();
}

class StrictMemoryRunStore implements RunStore {
  private readonly records = new Map<RunId, RunRecord>();
  public saveHistory: RunRecord[] = [];

  seed(run: RunRecord): void {
    this.records.set(run.id, structuredClone(run));
  }

  async listRuns(): Promise<RunRecord[]> {
    return [...this.records.values()].map((record) => structuredClone(record));
  }

  async loadRun(runId: RunId): Promise<RunRecord | null> {
    const found = this.records.get(runId);
    return found ? structuredClone(found) : null;
  }

  async saveRun(run: RunRecord, previousRevision: number | null): Promise<void> {
    const existing = this.records.get(run.id);
    if (previousRevision === null) {
      if (existing) {
        throw new Error(`Run ${run.id} already exists at revision ${existing.revision}.`);
      }
      if (run.revision !== 0) {
        throw new Error(`Initial save for ${run.id} must have revision 0.`);
      }
    } else {
      if (!existing) {
        throw new Error(`Cannot update missing run ${run.id} from revision ${previousRevision}.`);
      }
      if (existing.revision !== previousRevision) {
        throw new Error(
          `Revision conflict for ${run.id}: expected ${existing.revision}, got ${previousRevision}.`,
        );
      }
      if (run.revision !== previousRevision + 1) {
        throw new Error(
          `Next revision for ${run.id} must be ${previousRevision + 1}, got ${run.revision}.`,
        );
      }
    }
    const copy = structuredClone(run);
    this.records.set(run.id, copy);
    this.saveHistory.push(structuredClone(copy));
  }
}

function makeScoredFixtureRun(options?: {
  scoredCount?: number;
  allowCloudFrames?: boolean;
  phase?: 'scored' | 'investigating';
}): RunRecord {
  const scoredCount = options?.scoredCount ?? DEFAULT_RUN_LIMITS.scoredAttempts;
  const allowCloudFrames = options?.allowCloudFrames ?? true;
  const phase = options?.phase ?? 'investigating';

  const discoveryScenarios: Scenario[] = [
    {
      id: 'scenario_disc_1',
      kind: 'discovery',
      description: 'Discover primary board controls.',
      observableOutcome: 'A tile moves on the board.',
    },
    {
      id: 'scenario_disc_2',
      kind: 'discovery',
      description: 'Inspect Help overlay and rules.',
      observableOutcome: 'Help panel displays win condition.',
    },
  ];

  const discoveryAttempts: AttemptRecord[] = discoveryScenarios.map((scenario, idx) => ({
    id: `attempt_disc_${idx + 1}`,
    scenarioId: scenario.id,
    startedAt: isoAt(idx * 3 + 1),
    observations: [],
    events: [],
    evidence: [],
    decisions: 2,
    outcome: {
      stopReason: 'completed',
      observedOutcome: `Completed ${scenario.id}.`,
      endedAt: isoAt(idx * 3 + 2),
    },
  }));

  const scoredScenarios: Scenario[] = [];
  const scoredAttempts: AttemptRecord[] = [];

  for (let index = 1; index <= scoredCount; index++) {
    const scenarioId = `scenario_scored_${index}` as const;
    const attemptId = `attempt_scored_${index}` as const;
    const isHelpBugScenario = index === 4;
    const isOneOffLeadScenario = index === 11;
    const isOrdinaryLossScenario = index === 7;

    scoredScenarios.push({
      id: scenarioId,
      kind: 'scored',
      description: isHelpBugScenario
        ? 'Open Help and click Close to return to the board.'
        : isOneOffLeadScenario
          ? 'Scroll the sidebar scoreboard rapidly.'
          : `Exercise gameplay path #${index} with valid moves.`,
      observableOutcome: isHelpBugScenario
        ? 'The Help overlay closes after clicking Close.'
        : isOneOffLeadScenario
          ? 'The sidebar scrolls smoothly without clipping.'
          : `Board state advances along path #${index}.`,
    });

    const beforeObsId = `observation_scored_${index}_before` as const;
    const afterObsId = `observation_scored_${index}_after` as const;
    const beforeEvidenceId = `evidence_scored_${index}_before` as const;
    const afterEvidenceId = `evidence_scored_${index}_after` as const;
    const videoEvidenceId = `evidence_scored_${index}_video` as const;
    const eventId = `event_scored_${index}_act` as const;

    const expectedChange = isHelpBugScenario
      ? 'The Help overlay closes.'
      : isOneOffLeadScenario
        ? 'The scoreboard scrolls without visual glitches.'
        : `Move #${index} updates the board.`;
    const observedChange = isHelpBugScenario
      ? 'The Help overlay stays open over the board.'
      : isOneOffLeadScenario
        ? 'Score label briefly flickered during scroll.'
        : expectedChange;

    scoredAttempts.push({
      id: attemptId,
      scenarioId,
      startedAt: isoAt(10 + index * 3),
      observations: [
        {
          id: beforeObsId,
          frameId: beforeEvidenceId,
          capturedAt: isoAt(10 + index * 3),
          width: 960,
          height: 540,
        },
        {
          id: afterObsId,
          frameId: afterEvidenceId,
          capturedAt: isoAt(11 + index * 3),
          width: 960,
          height: 540,
        },
      ],
      evidence: [
        { id: beforeEvidenceId, attemptId, kind: 'frame', mimeType: 'image/png' },
        { id: afterEvidenceId, attemptId, kind: 'frame', mimeType: 'image/png' },
        { id: videoEvidenceId, attemptId, kind: 'video', mimeType: 'video/webm' },
      ],
      events: [
        {
          id: eventId,
          actionId: `action_scored_${index}_act`,
          startedAt: isoAt(10 + index * 3),
          action: isHelpBugScenario
            ? { type: 'click', x: 0.85, y: 0.2 }
            : { type: 'key', key: 'ArrowRight' },
          beforeObservationId: beforeObsId,
          afterObservationId: afterObsId,
          videoOffsetMs: 800,
          observationToInputMs: 110,
          result: 'applied',
          expectedChange,
          observedChange,
          inference: DEVICE_TRACE,
        },
      ],
      decisions: 2,
      lastInference: DEVICE_TRACE,
      outcome: {
        stopReason: isOrdinaryLossScenario ? 'loss' : 'completed',
        observedOutcome: isHelpBugScenario
          ? 'Help stayed open after clicking Close.'
          : isOrdinaryLossScenario
            ? 'Player hit a hazard tile and lost normally.'
            : observedChange,
        endedAt: isoAt(12 + index * 3),
      },
    });
  }

  return {
    schemaVersion: RUN_SCHEMA_VERSION,
    id: 'run_twenty_batch',
    revision: 24,
    phase,
    createdAt: isoAt(0),
    updatedAt: isoAt(90),
    input: {
      gameUrl: 'http://127.0.0.1:4173/game.html',
      instructions: 'Use arrow keys to move and click Help to read rules.',
      allowCloudFrames,
    },
    limits: {
      scoredAttempts: scoredCount,
      maxDecisionsPerAttempt: 20,
      maxAttemptMs: 120_000,
    },
    knowledge: {
      controls: ['Arrow keys move the player.', 'Click Help / Close buttons with left mouse.'],
      objectives: ['Reach the goal tile without touching hazards.'],
      triedPaths: ['Moved right from start.', 'Opened Help overlay.'],
      limitations: ['Audio cues were not evaluated.'],
    },
    scenarios: [...discoveryScenarios, ...scoredScenarios],
    attempts: [...discoveryAttempts, ...scoredAttempts],
    followUp: { status: 'pending' },
  };
}

class MockBrowserRunner implements BrowserRunner {
  public openedAttempts: OpenAttempt[] = [];
  public executedActions: ExecuteAction[] = [];
  public closedAttempts: AttemptId[] = [];
  private captureCounter = 0;
  private failFirstExecute = false;

  constructor(options?: { failFirstExecute?: boolean }) {
    this.failFirstExecute = options?.failFirstExecute ?? false;
  }

  async openAttempt(input: OpenAttempt): Promise<void> {
    this.openedAttempts.push(input);
  }

  async capture(attemptId: AttemptId): Promise<CapturedObservation> {
    this.captureCounter++;
    const obsId = `observation_followup_${this.captureCounter}` as const;
    const frameId = `evidence_followup_frame_${this.captureCounter}` as const;
    return {
      observation: {
        id: obsId,
        frameId,
        capturedAt: isoAt(100 + this.captureCounter),
        width: 960,
        height: 540,
      },
      evidence: {
        id: frameId,
        attemptId,
        kind: 'frame',
        mimeType: 'image/png',
      },
      image: {
        mimeType: 'image/png',
        base64: PNG_PIXEL_BASE64,
      },
    };
  }

  async execute(input: ExecuteAction): Promise<ActionExecution> {
    this.executedActions.push(input);
    if (this.failFirstExecute && this.executedActions.length === 1) {
      return {
        actionId: input.actionId,
        startedAt: isoAt(110),
        videoOffsetMs: 450,
        observationToInputMs: 90,
        result: 'failed',
        detail: 'Overlay animation still settling.',
      };
    }
    return {
      actionId: input.actionId,
      startedAt: isoAt(112 + this.executedActions.length),
      videoOffsetMs: 900 + this.executedActions.length * 300,
      observationToInputMs: 95,
      result: 'applied',
    };
  }

  async closeAttempt(attemptId: AttemptId): Promise<Extract<EvidenceFile, { kind: 'video' }> | null> {
    this.closedAttempts.push(attemptId);
    return {
      id: `evidence_${attemptId}_video`,
      attemptId,
      kind: 'video',
      mimeType: 'video/webm',
    };
  }
}

test('runs cloud investigation over 20 scored tests, checkpoints follow-up, recovers from failed action, and validates citations', async () => {
  const initialRun = makeScoredFixtureRun({ scoredCount: 20, allowCloudFrames: true, phase: 'scored' });
  const store = new StrictMemoryRunStore();
  store.seed(initialRun);

  const evidenceRequests: EvidenceId[] = [];
  const evidence: EvidenceReader = {
    async evidenceUrl(_runId, evidenceId) {
      evidenceRequests.push(evidenceId);
      return `data:image/png;base64,${PNG_PIXEL_BASE64}`;
    },
  };

  const runner = new MockBrowserRunner({ failFirstExecute: true });
  const seenRequests: InferenceRequest[] = [];
  let checkpointBeforeOpen = false;
  let checkpointBeforeReport = false;
  const checkpoints: RunRecord[] = [];

  let playCallCount = 0;
  const inference: InferenceAdapter = {
    async prepareDevice() {
      return { state: 'ready' };
    },
    async generate(request): Promise<InferenceReply> {
      seenRequests.push(structuredClone(request));

      if (request.purpose === 'follow-up') {
        assert.equal(request.route, 'cloud-only');
        assert.equal(request.allowCloudFrames, true);
        assert.equal(request.input.attempts.length, 20);
        assert.ok(request.input.attempts.every((summary) => summary.kind === 'scored'));
        assert.deepEqual(request.input.coverage, {
          discoveryAttempts: 2,
          scoredAttempts: 20,
          followUpAttempts: 0,
          stopReasons: { completed: 21, loss: 1 },
        });
        assert.ok(request.input.frames.length > 0);
        // Priority frame selection must include the Help mismatch event's before and after frames.
        const helpFrames = request.input.frames.filter((frame) => frame.eventId === 'event_scored_4_act');
        assert.equal(helpFrames.length, 2);

        return {
          output: {
            description: 'Open Help from a fresh game board and click Close once.',
            observableOutcome: 'Verify whether the Help overlay closes or stays open.',
            rationale: 'Attempt 4 left Help open after clicking Close; confirm reproducibility.',
          },
          trace: CLOUD_TRACE,
        };
      }

      if (request.purpose === 'play') {
        playCallCount++;
        if (playCallCount === 1) {
          assert.equal(runner.openedAttempts.length, 1);
          return {
            output: {
              type: 'act',
              action: { type: 'click', x: 0.85, y: 0.2 },
              expectedChange: 'Close button triggers while Help is open.',
            },
            trace: DEVICE_TRACE,
          };
        }
        if (playCallCount === 2) {
          // Verify recovery context includes the failed first action!
          assert.equal(request.input.history.length, 1);
          assert.equal(request.input.history[0]?.result, 'failed');
          return {
            output: {
              type: 'act',
              action: { type: 'click', x: 0.85, y: 0.2 },
              expectedChange: 'The Help overlay closes after clicking Close.',
              previousObservedChange: 'First click failed while overlay settled; retrying click.',
            },
            trace: DEVICE_TRACE,
          };
        }
        return {
          output: {
            type: 'finish',
            outcome: 'completed',
            detail: 'Help overlay remained visible after clicking Close in a fresh context.',
            previousObservedChange: 'The Help overlay stayed open over the board.',
          },
          trace: DEVICE_TRACE,
        };
      }

      if (request.purpose === 'report') {
        const storedBeforeReport = await store.loadRun(initialRun.id);
        checkpointBeforeReport = storedBeforeReport?.phase === 'reporting' &&
          storedBeforeReport.followUp.status === 'completed';

        assert.equal(request.input.attempts.length, 21);
        const followUpSummary = request.input.attempts.at(-1);
        assert.equal(followUpSummary?.kind, 'follow-up');
        assert.equal(
          followUpSummary?.events.length,
          1,
          'Failed follow-up actions must be omitted from synthesis eligible events',
        );
        const appliedFollowUpEvent = followUpSummary?.events.find((event) => event.result === 'applied');
        assert.ok(appliedFollowUpEvent);
        const synthesisInput = request.input as SynthesisInvestigationInput;
        assert.equal(synthesisInput.eligibleEventIds.length, 21);
        assert.equal(synthesisInput.eligibleEventIds.at(-1), appliedFollowUpEvent.id);
        assert.equal(synthesisInput.correction, undefined);
        assert.equal(
          appliedFollowUpEvent.observedChange,
          'The Help overlay stayed open over the board.',
        );

        // Follow-up paired frames must also be prioritized into the report call.
        const followUpFrames = request.input.frames.filter(
          (frame) => frame.eventId === appliedFollowUpEvent.id,
        );
        assert.equal(followUpFrames.length, 2);

        return {
          output: {
            summary: 'Across 20 scored scenarios and 1 targeted follow-up, Help failed to close in two fresh contexts.',
            findings: [
              {
                title: 'Help overlay stays open after clicking Close',
                description: 'Clicking Close inside Help left the overlay open in both scored attempt 4 and the fresh follow-up attempt.',
                eventIds: ['event_scored_4_act', appliedFollowUpEvent.id],
              },
            ],
            leads: [
              {
                title: 'Scoreboard flicker during rapid scroll',
                description: 'Observed once in attempt 11 without a second reproduction.',
                eventIds: ['event_scored_11_act'],
              },
            ],
            limitations: [
              'Audio cues were not evaluated.',
              'Only single-player board interactions were tested.',
            ],
          },
          trace: CLOUD_TRACE,
        };
      }

      throw new Error(`Unexpected inference purpose: ${request.purpose}`);
    },
  };

  let tick = 200;
  const completed = await investigateRun(
    initialRun,
    {
      inference,
      store,
      evidence,
      runner,
      maxSelectedEventPairs: 4,
      now: () => new Date(Date.UTC(2026, 10, 29, 12, 0, tick++)),
    },
    {
      signal: new AbortController().signal,
      onCheckpoint: (snapshot) => {
        checkpoints.push(snapshot);
        if (snapshot.phase === 'follow-up' && runner.openedAttempts.length === 0) {
          checkpointBeforeOpen = true;
        }
      },
    },
  );

  assert.equal(checkpointBeforeOpen, true, 'Follow-up request must be checkpointed before opening browser context');
  assert.equal(checkpointBeforeReport, true, 'Follow-up completion must be checkpointed before report synthesis');
  assert.deepEqual(
    checkpoints.map((snapshot) => snapshot.phase),
    ['investigating', 'follow-up', 'reporting', 'completed'],
  );

  assert.equal(runner.openedAttempts.length, 1);
  assert.equal(runner.closedAttempts.length, 1);
  assert.equal(runner.openedAttempts[0]?.attemptId, runner.closedAttempts[0]);
  assert.ok(evidenceRequests.length > 0);

  assert.equal(completed.phase, 'completed');
  assert.ok(completed.report);
  assert.deepEqual(completed.report.coverage, {
    discoveryAttempts: 2,
    scoredAttempts: 20,
    followUpAttempts: 1,
    stopReasons: { completed: 22, loss: 1 },
  });
  assert.deepEqual(completed.report.coverage, getReportCoverage(completed));
  assert.equal(completed.report.findings.length, 1);
  assert.equal(completed.report.leads.length, 1);
  assert.deepEqual(completed.report.limitations, [
    'Audio cues were not evaluated.',
    'Only single-player board interactions were tested.',
  ]);
  assert.deepEqual(completed.report.inference, CLOUD_TRACE);

  for (const item of [...completed.report.findings, ...completed.report.leads]) {
    for (const citedEventId of item.eventIds) {
      assert.ok(resolveReplayEvidence(completed, citedEventId), `Expected replay evidence for ${citedEventId}`);
    }
  }
});

test('keeps frames off cloud requests when frame sharing is disabled and supports clean runs with zero follow-ups', async () => {
  const cleanRun = makeScoredFixtureRun({ scoredCount: 20, allowCloudFrames: false, phase: 'investigating' });
  const store = new StrictMemoryRunStore();
  store.seed(cleanRun);

  let evidenceCalled = false;
  const evidence: EvidenceReader = {
    async evidenceUrl() {
      evidenceCalled = true;
      return `data:image/jpeg;base64,${JPEG_STUB_BASE64}`;
    },
  };

  const runner = new MockBrowserRunner();
  const cloudPurposes: string[] = [];

  const inference: InferenceAdapter = {
    async prepareDevice() {
      return { state: 'ready' };
    },
    async generate(request): Promise<InferenceReply> {
      if (request.purpose === 'report-brief') return { output: { tested: 0, issues: 0, nextAction: 0 }, trace: DEVICE_TRACE };
      cloudPurposes.push(request.purpose);
      assert.equal(request.allowCloudFrames, false);
      if (request.purpose === 'follow-up' || request.purpose === 'report') {
        assert.deepEqual(request.input.frames, []);
        assert.equal(request.input.attempts.length, 20);
      }

      if (request.purpose === 'follow-up') {
        return { output: null, trace: CLOUD_TRACE };
      }
      if (request.purpose === 'report') {
        return {
          output: {
            summary: 'All 20 scenarios behaved as expected with one ordinary hazard loss and no confirmed defects.',
            findings: [],
            leads: [],
            limitations: ['Cloud visual frame inspection was disabled by developer preference.'],
          },
          trace: CLOUD_TRACE,
        };
      }
      throw new Error(`Unexpected purpose: ${request.purpose}`);
    },
  };

  const investigator = createCloudInvestigator({ inference, store, evidence, runner });
  const finished = await investigator.investigate(cleanRun, { signal: new AbortController().signal });

  assert.equal(evidenceCalled, false);
  assert.deepEqual(cloudPurposes, ['follow-up', 'report']);
  assert.equal(runner.openedAttempts.length, 0);
  assert.deepEqual(finished.followUp, {
    status: 'skipped',
    reason: 'Cloud investigation requested no follow-up scenario.',
  });
  assert.equal(finished.phase, 'completed');
  assert.deepEqual(finished.report?.findings, []);
  assert.deepEqual(finished.report?.leads, []);
  assert.deepEqual(finished.report?.limitations, [
    'Cloud visual frame inspection was disabled by developer preference.',
  ]);
  assert.equal(finished.report?.coverage.followUpAttempts, 0);
  assert.equal(finished.report?.coverage.scoredAttempts, 20);
});

for (const { caseName, stopReason, observedOutcome } of [
  { caseName: 'the revision-56 loading loss', stopReason: 'loss', observedOutcome: 'Loading Paris failed.' },
  {
    caseName: 'a blocked startup wait', stopReason: 'blocked',
    observedOutcome: 'Tester limitation: game startup did not reach playable gameplay.',
  },
] as const) {
  test(`saves the untested follow-up scenario after ${caseName} with only a general loading limitation`, async () => {
    const checkpoint = structuredClone(RUN_EXAMPLES.reporting);
    assert.equal(checkpoint.followUp.status, 'completed');
    const request = checkpoint.followUp.request;
    const scenario = {
      ...request.scenario,
      description: 'Restarting the game and loading without pause menus.',
      observableOutcome: 'Main menu loads successfully.',
    };
    request.scenario = scenario;
    checkpoint.scenarios = checkpoint.scenarios.map((saved) => saved.id === scenario.id ? scenario : saved);
    const attempt = checkpoint.attempts.find((saved) => saved.id === request.attemptId)!;
    attempt.decisions = 1;
    if (stopReason === 'loss') {
      attempt.events = [];
      attempt.observations = attempt.observations.slice(0, 1);
      attempt.evidence = attempt.evidence.filter((file) =>
        file.kind === 'video' || file.id === attempt.observations[0]!.frameId,
      );
    } else {
      const wait = attempt.events[0]!;
      wait.action = { type: 'wait', durationMs: 1000 };
      wait.expectedChange = 'Wait for startup.';
      wait.observedChange = 'The loading screen stayed visible.';
    }
    attempt.outcome = { stopReason, observedOutcome, endedAt: attempt.outcome!.endedAt };
    checkpoint.input.allowCloudFrames = false;
    const store = new StrictMemoryRunStore();
    store.seed(checkpoint);
    const runner = new MockBrowserRunner();
    const generalLimitation = 'Frequent loading failures and stalls';

    await retryRunReport(checkpoint.id, {
      store, runner,
      inference: {
        async prepareDevice() { assert.fail('Synthesis should use the saved attempt'); },
        async generate(call) {
          assert.equal(call.purpose, 'report');
          assert.equal(call.route, 'cloud-only');
          return {
            output: { summary: 'Loading failed.', findings: [], leads: [], limitations: [generalLimitation] },
            trace: CLOUD_TRACE,
          };
        },
      },
    }, { signal: new AbortController().signal });

    const saved = await store.loadRun(checkpoint.id);
    assert.equal(saved?.phase, 'completed');
    assert.deepEqual(saved.attempts, checkpoint.attempts);
    assert.deepEqual(saved.followUp, checkpoint.followUp);
    assert.equal(runner.openedAttempts.length, 0);
    assert.ok(saved.report);
    assert.deepEqual(saved.report.inference, CLOUD_TRACE);
    assert.deepEqual(saved.report.findings, []);
    assert.deepEqual(saved.report.leads, []);
    assert.ok(saved.report.limitations.includes(generalLimitation));
    const limitation = saved.report.limitations.find((text) => text.includes(scenario.description));
    assert.ok(limitation, 'The saved limitation should name the requested scenario');
    assert.match(limitation, /follow-up/i);
    assert.match(limitation, /untested|not (?:tested|exercised)/i);
  });
}

test('loads selected frames over HTTP via EvidenceReader when cloud frame sharing is enabled', async () => {
  const pngBytes = Buffer.from(PNG_PIXEL_BASE64, 'base64');
  const requestedPaths: string[] = [];
  const server = createServer((req, res) => {
    requestedPaths.push(req.url ?? '');
    if (req.url?.includes('missing')) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(pngBytes);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const loader = createEvidenceFrameLoader({
      async evidenceUrl(runId, evidenceId) {
        return `${baseUrl}/runs/${runId}/${evidenceId}`;
      },
    });

    const loaded = await loader('run_http', {
      id: 'evidence_ok',
      attemptId: 'attempt_1',
      kind: 'frame',
      mimeType: 'image/png',
    });
    assert.deepEqual(loaded, { mimeType: 'image/png', base64: PNG_PIXEL_BASE64 });

    const missing = await loader('run_http', {
      id: 'evidence_missing',
      attemptId: 'attempt_1',
      kind: 'frame',
      mimeType: 'image/png',
    });
    assert.equal(missing, null);
    assert.equal(requestedPaths.length, 2);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('rejects invalid citations, duplicate event IDs, >3 findings, and non-cloud provenance, then succeeds on retry', async () => {
  const store = new StrictMemoryRunStore();
  store.seed(RUN_EXAMPLES.reporting);

  const invalidPayloads: Array<{ output: unknown; trace: InferenceReply['trace']; label: string }> = [
    {
      label: 'unknown event ID',
      output: {
        summary: 'Bad citation.',
        findings: [{ title: 'Bug', description: 'Missing event.', eventIds: ['event_does_not_exist'] }],
        leads: [],
        limitations: [],
      },
      trace: CLOUD_TRACE,
    },
    {
      label: 'duplicate event IDs',
      output: {
        summary: 'Duplicate citation.',
        findings: [{ title: 'Bug', description: 'Duplicate.', eventIds: ['event_help_close', 'event_help_close'] }],
        leads: [],
        limitations: [],
      },
      trace: CLOUD_TRACE,
    },
    {
      label: 'more than three findings',
      output: {
        summary: 'Too many findings.',
        findings: Array.from({ length: 4 }, (_, idx) => ({
          title: `Bug ${idx + 1}`,
          description: 'Confirmed.',
          eventIds: ['event_help_close'],
        })),
        leads: [],
        limitations: [],
      },
      trace: CLOUD_TRACE,
    },
    {
      label: 'device provenance on cloud report',
      output: {
        summary: 'Valid structure, wrong provenance.',
        findings: [],
        leads: [],
        limitations: [],
      },
      trace: { route: 'cloud-only', source: 'device', durationMs: 100 },
    },
  ];

  let attemptIndex = 0;
  let followUpCalls = 0;
  let playerCalls = 0;

  const investigator = createCloudInvestigator({
    store,
    maxReportCorrections: 0,
    player: async () => {
      playerCalls++;
      throw new Error('Player must not run when follow-up is already completed.');
    },
    inference: {
      async prepareDevice() {
        return { state: 'ready' };
      },
      async generate(request): Promise<InferenceReply> {
        if (request.purpose === 'follow-up') {
          followUpCalls++;
          throw new Error('Follow-up must not be re-requested.');
        }
        const bad = invalidPayloads[attemptIndex++];
        if (bad) return { output: bad.output, trace: bad.trace };

        return {
          output: {
            summary: 'Help stayed open after Close in both the scored batch and follow-up.',
            findings: [
              {
                title: 'Help stays open after Close',
                description: 'Reproduced across two fresh browser contexts.',
                eventIds: ['event_help_close', 'event_help_repeat_close'],
              },
            ],
            leads: [],
            limitations: ['Only keyboard movement and Help were tested.'],
          },
          trace: CLOUD_TRACE,
        };
      },
    },
  });

  // First failure via initial investigate on `reporting` snapshot
  let result = await investigator.investigate(RUN_EXAMPLES.reporting, {
    signal: new AbortController().signal,
  });
  assert.equal(result.phase, 'failed');
  assert.equal(result.failure?.stage, 'report');
  assert.equal(result.failure?.retryable, true);

  // Subsequent 3 invalid replies via retryReport
  for (let idx = 1; idx < invalidPayloads.length; idx++) {
    result = await investigator.retryReport(RUN_EXAMPLES.reporting.id, {
      signal: new AbortController().signal,
    });
    assert.equal(result.phase, 'failed');
    assert.equal(result.failure?.stage, 'report');
    assert.equal(result.failure?.retryable, true);
  }

  // Final retry succeeds and reuses saved scored + follow-up attempts without replaying
  const recovered = await investigator.retryReport(RUN_EXAMPLES.reporting.id, {
    signal: new AbortController().signal,
  });
  assert.equal(recovered.phase, 'completed');
  assert.equal(recovered.failure, undefined);
  assert.equal(followUpCalls, 0);
  assert.equal(playerCalls, 0);
  assert.equal(recovered.attempts.length, RUN_EXAMPLES.reporting.attempts.length);
  assert.deepEqual(recovered.report?.findings[0]?.eventIds, [
    'event_help_close',
    'event_help_repeat_close',
  ]);

  // Calling retryReport again on a completed run is a no-op
  const idempotent = await investigator.retryReport(RUN_EXAMPLES.reporting.id, {
    signal: new AbortController().signal,
  });
  assert.equal(idempotent.revision, recovered.revision);
  assert.equal(idempotent.phase, 'completed');
});

test('retries cleanly from failures before and after follow-up while reusing completed playtests and follow-up evidence', async () => {
  // Stage 1: Failure during `request-follow-up`, then failure during `run-follow-up`,
  // then failure during `synthesize` after follow-up completes, then final recovery!
  const initialRun = makeScoredFixtureRun({ scoredCount: 20, allowCloudFrames: false, phase: 'investigating' });
  const store = new StrictMemoryRunStore();
  store.seed(initialRun);

  let followUpModelCalls = 0;
  let reportModelCalls = 0;
  let playerInvocations = 0;

  const config = {
    store,
    player: async ({ scenario, attemptId, run }: Parameters<NonNullable<Parameters<typeof createCloudInvestigator>[0]['player']>>[0]) => {
      playerInvocations++;
      if (playerInvocations === 1) {
        throw new Error('Transient browser launcher disconnect before opening context.');
      }

      // Simulate a campaign player that also checkpoints an intermediate revision to RunStore!
      const intermediate: RunRecord = {
        ...run,
        revision: run.revision + 1,
        updatedAt: isoAt(150),
      };
      await store.saveRun(intermediate, run.revision);

      const attempt: AttemptRecord = {
        id: attemptId,
        scenarioId: scenario.id,
        startedAt: isoAt(151),
        observations: [
          { id: 'observation_fu_before', frameId: 'evidence_fu_before', capturedAt: isoAt(151), width: 960, height: 540 },
          { id: 'observation_fu_after', frameId: 'evidence_fu_after', capturedAt: isoAt(152), width: 960, height: 540 },
        ],
        evidence: [
          { id: 'evidence_fu_before', attemptId, kind: 'frame', mimeType: 'image/png' },
          { id: 'evidence_fu_after', attemptId, kind: 'frame', mimeType: 'image/png' },
          { id: 'evidence_fu_video', attemptId, kind: 'video', mimeType: 'video/webm' },
        ],
        events: [
          {
            id: 'event_fu_close',
            actionId: 'action_fu_close',
            startedAt: isoAt(151),
            action: { type: 'click', x: 0.85, y: 0.2 },
            beforeObservationId: 'observation_fu_before',
            afterObservationId: 'observation_fu_after',
            videoOffsetMs: 600,
            observationToInputMs: 85,
            result: 'applied',
            expectedChange: 'Help closes.',
            observedChange: 'Help stays open.',
            inference: DEVICE_TRACE,
          },
        ],
        decisions: 2,
        lastInference: DEVICE_TRACE,
        outcome: {
          stopReason: 'completed',
          observedOutcome: 'Help remained open in follow-up.',
          endedAt: isoAt(153),
        },
      };
      return attempt;
    },
    inference: {
      async prepareDevice() {
        return { state: 'ready' as const };
      },
      async generate(request: InferenceRequest): Promise<InferenceReply> {
        if (request.purpose === 'follow-up') {
          followUpModelCalls++;
          if (followUpModelCalls === 1) {
            throw new Error('Cloud follow-up request timed out.');
          }
          return {
            output: {
              description: 'Re-test Help Close button from a fresh context.',
              observableOutcome: 'Determine whether Help closes.',
              rationale: 'Confirm single-attempt Help failure.',
            },
            trace: CLOUD_TRACE,
          };
        }

        if (request.purpose === 'report') {
          reportModelCalls++;
          if (reportModelCalls === 1) {
            throw new Error('Cloud report synthesis quota exceeded.');
          }
          return {
            output: {
              summary: 'Confirmed Help Close bug across scored and follow-up playtests.',
              findings: [
                {
                  title: 'Help Close button does not dismiss Help',
                  description: 'Confirmed in scored test 4 and dedicated follow-up.',
                  eventIds: ['event_scored_4_act', 'event_fu_close'],
                },
              ],
              leads: [],
              limitations: ['Audio cues were not evaluated.'],
            },
            trace: CLOUD_TRACE,
          };
        }

        throw new Error(`Unexpected purpose: ${request.purpose}`);
      },
    },
  };

  // Attempt 1: Fails during `request-follow-up` (before any follow-up exists)
  const failedAtInvestigation = await investigateRun(initialRun, config, {
    signal: new AbortController().signal,
  });
  assert.equal(failedAtInvestigation.phase, 'failed');
  assert.equal(failedAtInvestigation.failure?.stage, 'investigation');
  assert.equal(failedAtInvestigation.followUp.status, 'pending');
  assert.equal(failedAtInvestigation.attempts.length, 22); // 2 discovery + 20 scored preserved

  // Retry 1: Requests follow-up (persisting `requested`), then fails before follow-up attempt starts
  const failedBeforeAttempt = await retryRunReport(initialRun.id, config, {
    signal: new AbortController().signal,
  });
  assert.equal(failedBeforeAttempt.phase, 'failed');
  assert.equal(failedBeforeAttempt.failure?.stage, 'investigation');
  assert.equal(failedBeforeAttempt.followUp.status, 'requested');
  const reservedAttemptId = failedBeforeAttempt.followUp.request.attemptId;
  const reservedScenarioId = failedBeforeAttempt.followUp.request.scenario.id;
  assert.equal(followUpModelCalls, 2);
  assert.equal(playerInvocations, 1);

  // Retry 2: Reuses saved `requested` follow-up (no 3rd follow-up model call!), runs follow-up,
  // commits `completed`, then fails during `report` synthesis!
  const failedAtReport = await retryRunReport(initialRun.id, config, {
    signal: new AbortController().signal,
  });
  assert.equal(followUpModelCalls, 2, 'Must not re-request follow-up once persisted');
  assert.equal(playerInvocations, 2);
  assert.equal(reportModelCalls, 1);
  assert.equal(failedAtReport.phase, 'failed');
  assert.equal(failedAtReport.failure?.stage, 'report');
  assert.equal(failedAtReport.followUp.status, 'completed');
  assert.equal(failedAtReport.followUp.request.attemptId, reservedAttemptId);
  assert.equal(failedAtReport.followUp.request.scenario.id, reservedScenarioId);
  assert.equal(failedAtReport.attempts.length, 23);

  // Retry 3: Reuses all 20 scored tests + completed follow-up (no follow-up call, no player call!)
  const succeeded = await retryRunReport(initialRun.id, config, {
    signal: new AbortController().signal,
  });
  assert.equal(followUpModelCalls, 2);
  assert.equal(playerInvocations, 2);
  assert.equal(reportModelCalls, 2);
  assert.equal(succeeded.phase, 'completed');
  assert.equal(succeeded.report?.coverage.scoredAttempts, 20);
  assert.equal(succeeded.report?.coverage.followUpAttempts, 1);
  assert.deepEqual(succeeded.report?.findings[0]?.eventIds, ['event_scored_4_act', 'event_fu_close']);
});

test('commits completed follow-up checkpoint before synthesis when resuming from a requested snapshot with a finished attempt, and retries skipped follow-up report failures', async () => {
  // Part A: `followUp` is still `requested`, but the completed follow-up attempt is already in `attempts`
  const requestedWithFinishedAttempt: RunRecord = {
    ...RUN_EXAMPLES.reporting,
    phase: 'follow-up',
    followUp: RUN_EXAMPLES['follow-up'].followUp,
  };
  const storeA = new StrictMemoryRunStore();
  storeA.seed(requestedWithFinishedAttempt);

  let statusDuringReportCall: string | undefined;
  const completedA = await retryRunReport(
    requestedWithFinishedAttempt.id,
    {
      store: storeA,
      inference: {
        async prepareDevice() {
          return { state: 'ready' };
        },
        async generate(request): Promise<InferenceReply> {
          assert.equal(request.purpose, 'report');
          const latest = await storeA.loadRun(requestedWithFinishedAttempt.id);
          statusDuringReportCall = latest?.followUp.status;
          return {
            output: {
              summary: 'Synthesized from recovered follow-up attempt.',
              findings: [{
                title: 'Help stays open after Close',
                description: 'Confirmed in two fresh attempts.',
                eventIds: ['event_help_close', 'event_help_repeat_close'],
              }],
              leads: [],
              limitations: [],
            },
            trace: CLOUD_TRACE,
          };
        },
      },
    },
    { signal: new AbortController().signal },
  );

  assert.equal(
    statusDuringReportCall,
    'completed',
    'Must commit followUp.status = "completed" before calling cloud report synthesis',
  );
  assert.equal(completedA.phase, 'completed');

  // Part B: Report failed after follow-up was skipped (`status: 'skipped'`)
  const failedAfterSkip: RunRecord = {
    ...RUN_EXAMPLES.investigating,
    revision: 9,
    phase: 'failed',
    followUp: { status: 'skipped', reason: 'No follow-up needed.' },
    failure: { stage: 'report', message: 'Network reset.', retryable: true },
  };
  const storeB = new StrictMemoryRunStore();
  storeB.seed(failedAfterSkip);

  const purposesB: string[] = [];
  const completedB = await retryRunReport(
    failedAfterSkip.id,
    {
      store: storeB,
      inference: {
        async prepareDevice() {
          return { state: 'ready' };
        },
        async generate(request): Promise<InferenceReply> {
          if (request.purpose === 'report-brief') return { output: { tested: 0, issues: 0, nextAction: 0 }, trace: DEVICE_TRACE };
          purposesB.push(request.purpose);
          return {
            output: {
              summary: 'Synthesized without re-running skipped follow-up.',
              findings: [],
              leads: [{
                title: 'Single Help close failure',
                description: 'Observed once when follow-up was skipped.',
                eventIds: ['event_help_close'],
              }],
              limitations: [],
            },
            trace: CLOUD_TRACE,
          };
        },
      },
    },
    { signal: new AbortController().signal },
  );

  assert.deepEqual(purposesB, ['report']);
  assert.equal(completedB.phase, 'completed');
  assert.equal(completedB.report?.leads.length, 1);
});

test('aborts cleanly on Stop during follow-up play, closes game context, preserves partial evidence, and blocks invalid retries', async () => {
  const store = new StrictMemoryRunStore();
  store.seed(RUN_EXAMPLES['follow-up']);

  const abortController = new AbortController();
  const runner = new MockBrowserRunner();

  const investigator = createCloudInvestigator({
    store,
    runner,
    inference: {
      async prepareDevice() {
        return { state: 'ready' };
      },
      async generate(request): Promise<InferenceReply> {
        assert.equal(request.purpose, 'play');
        // Simulate user clicking Stop while model response is in flight!
        abortController.abort();
        return {
          output: {
            type: 'act',
            action: { type: 'key', key: 'ArrowRight' },
            expectedChange: 'Late model reply that must be discarded.',
          },
          trace: DEVICE_TRACE,
        };
      },
    },
  });

  const stopped = await investigator.investigate(RUN_EXAMPLES['follow-up'], {
    signal: abortController.signal,
  });

  assert.equal(stopped.phase, 'stopped');
  assert.equal(runner.openedAttempts.length, 1);
  assert.equal(runner.executedActions.length, 0, 'Late model reply after Stop must not execute input');
  assert.equal(runner.closedAttempts.length, 1, 'Browser context must be closed before stopped checkpoint');

  assert.equal(
    RUN_EXAMPLES['follow-up'].followUp.status,
    'requested',
  );
  const expectedAttemptId = RUN_EXAMPLES['follow-up'].followUp.request.attemptId;
  const cancelledAttempt = stopped.attempts.find((attempt) => attempt.id === expectedAttemptId);
  assert.equal(cancelledAttempt?.outcome?.stopReason, 'cancelled');
  assert.ok((cancelledAttempt?.evidence.length ?? 0) >= 2, 'Captured initial frame and flushed video are preserved');

  // Stopped runs, missing runs, and attempts outside the saved reservation cannot be retried.
  await assert.rejects(
    () => investigator.retryReport(stopped.id, { signal: new AbortController().signal }),
    /cannot start or retry/,
  );
  await assert.rejects(
    () => investigator.retryReport('run_missing', { signal: new AbortController().signal }),
    /Run not found/,
  );

  const incompleteFollowUp: RunRecord = {
    ...RUN_EXAMPLES.reporting,
    phase: 'follow-up',
    followUp: RUN_EXAMPLES['follow-up'].followUp,
    attempts: [
      ...RUN_EXAMPLES.reporting.attempts.slice(0, -1),
      { ...RUN_EXAMPLES.reporting.attempts.at(-1)!, id: 'attempt_unreserved', outcome: undefined },
    ],
  };
  store.seed({ ...incompleteFollowUp, id: 'run_interrupted' });
  await assert.rejects(
    () => investigator.retryReport('run_interrupted', { signal: new AbortController().signal }),
    /cannot start or retry/,
  );
});

test('enforces device-only follow-up play when cloud frame sharing is off and rejects failed-action citations', async () => {
  const baseRun = makeScoredFixtureRun({ scoredCount: 20, allowCloudFrames: false, phase: 'investigating' });
  const store = new StrictMemoryRunStore();
  store.seed(baseRun);
  const runner = new MockBrowserRunner();

  let reportCall = 0;
  const investigator = createCloudInvestigator({
    store,
    runner,
    inference: {
      async prepareDevice() {
        return { state: 'ready' };
      },
      async generate(request): Promise<InferenceReply> {
        if (request.purpose === 'follow-up') {
          return {
            output: {
              description: 'Try Help Close in a fresh context without cloud frame fallback.',
              observableOutcome: 'Observe whether Help closes locally.',
              rationale: 'Re-check Help Close with local Nano only.',
            },
            trace: CLOUD_TRACE,
          };
        }
        if (request.purpose === 'play') {
          // Violates requiresDeviceOnly when allowCloudFrames is false!
          return {
            output: {
              type: 'act',
              action: { type: 'click', x: 0.85, y: 0.2 },
              expectedChange: 'Should be rejected because source is cloud.',
            },
            trace: { route: 'device-preferred', source: 'cloud', durationMs: 220 },
          };
        }
        if (request.purpose === 'report') {
          reportCall++;
          if (reportCall === 1) {
            // Attempt to cite an unapplied / missing event ID -> rejected
            return {
              output: {
                summary: 'Invalid lead.',
                findings: [],
                leads: [{ title: 'Bad', description: 'Invalid ref', eventIds: ['event_unapplied'] }],
                limitations: [],
              },
              trace: CLOUD_TRACE,
            };
          }
          if (reportCall === 2) {
            // Bounded correction retry also returns a malformed attempt_ ID -> exhausts recovery!
            return {
              output: {
                summary: 'Still invalid citation.',
                findings: [],
                leads: [{ title: 'Bad retry', description: 'Malformed ID', eventIds: ['attempt_scored_4'] }],
                limitations: [],
              },
              trace: CLOUD_TRACE,
            };
          }
          return {
            output: {
              summary: 'Follow-up hit local model unavailability; Help Close remains a single-attempt lead.',
              findings: [],
              leads: [
                {
                  title: 'Help overlay stayed open once',
                  description: 'Observed in scored attempt 4; follow-up ended with local model error.',
                  eventIds: ['event_scored_4_act'],
                },
              ],
              limitations: ['Local model was unavailable during follow-up with cloud frame sharing off.'],
            },
            trace: CLOUD_TRACE,
          };
        }
        throw new Error(`Unexpected purpose: ${request.purpose}`);
      },
    },
  });

  const firstAttempt = await investigator.investigate(baseRun, { signal: new AbortController().signal });
  assert.equal(firstAttempt.phase, 'failed');
  assert.equal(firstAttempt.failure?.stage, 'report');
  assert.equal(reportCall, 1 + DEFAULT_MAX_REPORT_CORRECTIONS);
  assert.equal(runner.executedActions.length, 0, 'Cloud fallback play decision must not execute when allowCloudFrames is false');

  const retried = await investigator.retryReport(baseRun.id, { signal: new AbortController().signal });
  assert.equal(retried.phase, 'completed');
  assert.equal(retried.report?.coverage.stopReasons['model-error'], 1);
  assert.equal(retried.report?.leads.length, 1);
});

test('builds an unambiguous eligible action set, enforces evidence ownership, and never guesses malformed or mismatched event IDs', async () => {
  const base = makeScoredFixtureRun({ scoredCount: 6, allowCloudFrames: false, phase: 'reporting' as 'investigating' });
  const followUpScenarioId = 'scenario_fu_owned' as const;
  const followUpAttemptId = 'attempt_fu_owned' as const;

  // Give discovery attempt 1 a complete replayable action: still ineligible for synthesis citations!
  const discoveryWithReplay: AttemptRecord = {
    ...base.attempts[0]!,
    observations: [
      { id: 'observation_disc_before', frameId: 'evidence_disc_before', capturedAt: isoAt(1), width: 960, height: 540 },
      { id: 'observation_disc_after', frameId: 'evidence_disc_after', capturedAt: isoAt(2), width: 960, height: 540 },
    ],
    evidence: [
      { id: 'evidence_disc_before', attemptId: 'attempt_disc_1', kind: 'frame', mimeType: 'image/png' },
      { id: 'evidence_disc_after', attemptId: 'attempt_disc_1', kind: 'frame', mimeType: 'image/png' },
      { id: 'evidence_disc_video', attemptId: 'attempt_disc_1', kind: 'video', mimeType: 'video/webm' },
    ],
    events: [
      {
        id: 'event_disc_1_apply',
        actionId: 'action_disc_1_apply',
        startedAt: isoAt(1),
        action: { type: 'key', key: 'ArrowRight' },
        beforeObservationId: 'observation_disc_before',
        afterObservationId: 'observation_disc_after',
        videoOffsetMs: 500,
        observationToInputMs: 80,
        result: 'applied',
        expectedChange: 'Tile moves right.',
        observedChange: 'Tile moved right.',
        inference: DEVICE_TRACE,
      },
    ],
  };

  // Scored attempt 1: mix failed, cancelled, missing-after, and one valid applied event
  const scoredMixedAttempt: AttemptRecord = {
    ...base.attempts[2]!,
    events: [
      {
        ...base.attempts[2]!.events[0]!,
        id: 'event_scored_1_failed',
        actionId: 'action_scored_1_failed',
        result: 'failed',
      },
      {
        ...base.attempts[2]!.events[0]!,
        id: 'event_scored_1_cancelled',
        actionId: 'action_scored_1_cancelled',
        result: 'cancelled',
      },
      {
        ...base.attempts[2]!.events[0]!,
        id: 'event_scored_1_no_after',
        actionId: 'action_scored_1_no_after',
        afterObservationId: undefined,
      },
      base.attempts[2]!.events[0]!,
    ],
  };

  // Scored attempt 2: evidence ownership mismatch (video belongs to a different attemptId)
  const scoredUnownedMediaAttempt: AttemptRecord = {
    ...base.attempts[3]!,
    evidence: [
      base.attempts[3]!.evidence[0]!,
      base.attempts[3]!.evidence[1]!,
      { id: 'evidence_scored_2_video', attemptId: 'attempt_foreign_owner', kind: 'video', mimeType: 'video/webm' },
    ],
  };

  // Scored attempt 3: zero applied actions (model-error tester limitation)
  const scoredZeroEventAttempt: AttemptRecord = {
    ...base.attempts[4]!,
    observations: [],
    evidence: [],
    events: [],
    outcome: {
      stopReason: 'model-error',
      observedOutcome: 'Local player returned invalid JSON.',
      endedAt: isoAt(21),
    },
  };

  const ownedFollowUpAttempt: AttemptRecord = {
    id: followUpAttemptId,
    scenarioId: followUpScenarioId,
    startedAt: isoAt(60),
    observations: [
      { id: 'observation_fu_b', frameId: 'evidence_fu_b', capturedAt: isoAt(60), width: 960, height: 540 },
      { id: 'observation_fu_a', frameId: 'evidence_fu_a', capturedAt: isoAt(61), width: 960, height: 540 },
    ],
    evidence: [
      { id: 'evidence_fu_b', attemptId: followUpAttemptId, kind: 'frame', mimeType: 'image/png' },
      { id: 'evidence_fu_a', attemptId: followUpAttemptId, kind: 'frame', mimeType: 'image/png' },
      { id: 'evidence_fu_v', attemptId: followUpAttemptId, kind: 'video', mimeType: 'video/webm' },
    ],
    events: [
      {
        id: 'event_fu_owned_act',
        actionId: 'action_fu_owned_act',
        startedAt: isoAt(60),
        action: { type: 'click', x: 0.85, y: 0.2 },
        beforeObservationId: 'observation_fu_b',
        afterObservationId: 'observation_fu_a',
        videoOffsetMs: 700,
        observationToInputMs: 90,
        result: 'applied',
        expectedChange: 'The Help overlay closes.',
        observedChange: 'The Help overlay stays open over the board.',
        inference: DEVICE_TRACE,
      },
    ],
    decisions: 2,
    lastInference: DEVICE_TRACE,
    outcome: {
      stopReason: 'completed',
      observedOutcome: 'Help stayed open in follow-up.',
      endedAt: isoAt(62),
    },
  };

  // Unowned stray follow-up attempt must be ignored even if its own media looks internally valid
  const strayFollowUpAttempt: AttemptRecord = {
    ...ownedFollowUpAttempt,
    id: 'attempt_fu_stray',
    observations: [
      { id: 'observation_stray_b', frameId: 'evidence_stray_b', capturedAt: isoAt(63), width: 960, height: 540 },
      { id: 'observation_stray_a', frameId: 'evidence_stray_a', capturedAt: isoAt(64), width: 960, height: 540 },
    ],
    evidence: [
      { id: 'evidence_stray_b', attemptId: 'attempt_fu_stray', kind: 'frame', mimeType: 'image/png' },
      { id: 'evidence_stray_a', attemptId: 'attempt_fu_stray', kind: 'frame', mimeType: 'image/png' },
      { id: 'evidence_stray_v', attemptId: 'attempt_fu_stray', kind: 'video', mimeType: 'video/webm' },
    ],
    events: [
      {
        ...ownedFollowUpAttempt.events[0]!,
        id: 'event_fu_stray_act',
        actionId: 'action_fu_stray_act',
        beforeObservationId: 'observation_stray_b',
        afterObservationId: 'observation_stray_a',
      },
    ],
  };

  const run: RunRecord = {
    ...base,
    phase: 'reporting',
    scenarios: [
      ...base.scenarios,
      {
        id: followUpScenarioId,
        kind: 'follow-up',
        description: 'Re-test Help Close in a fresh context.',
        observableOutcome: 'Observe whether Help closes.',
      },
    ],
    attempts: [
      discoveryWithReplay,
      base.attempts[1]!,
      scoredMixedAttempt,
      scoredUnownedMediaAttempt,
      scoredZeroEventAttempt,
      base.attempts[5]!,
      base.attempts[6]!,
      base.attempts[7]!,
      ownedFollowUpAttempt,
      strayFollowUpAttempt,
    ],
    followUp: {
      status: 'completed',
      request: {
        scenario: {
          id: followUpScenarioId,
          kind: 'follow-up',
          description: 'Re-test Help Close in a fresh context.',
          observableOutcome: 'Observe whether Help closes.',
        },
        attemptId: followUpAttemptId,
        rationale: 'Verify scored attempt 4.',
        inference: CLOUD_TRACE,
      },
    },
  };

  const eligibleMap = collectEligibleReportEvents(run);
  const { input } = await buildSynthesisInput({ run });

  // Exactly scored 1, 4, 5, 6 and owned follow-up have owned replayable events
  const expectedEligibleIds = [
    'event_scored_1_act',
    'event_scored_4_act',
    'event_scored_5_act',
    'event_scored_6_act',
    'event_fu_owned_act',
  ];
  assert.deepEqual([...eligibleMap.keys()], expectedEligibleIds);
  assert.deepEqual(input.eligibleEventIds, expectedEligibleIds);
  assert.equal(input.attempts.length, 7, '6 scored + 1 owned follow-up (stray follow-up and discovery excluded)');
  assert.deepEqual(
    input.attempts.flatMap((summary) => summary.events.map((event) => event.id)),
    expectedEligibleIds,
  );
  // Prose fields remain clean and unmodified
  assert.deepEqual(input.knowledge, run.knowledge);
  assert.equal(input.attempts[2]?.events.length, 0, 'Zero-event attempt stays in coverage summaries with empty events');

  // Never guess from malformed, unprefixed, padded, truncated, uppercase, or wrong-kind IDs;
  // also reject invented IDs, discovery IDs, failed IDs, unowned media IDs, and stray follow-up IDs.
  const rejectedEventIdLists: string[][] = [
    ['attempt_scored_4'],
    ['scored_4_act'],
    ['action_scored_4_act'],
    ['observation_scored_4_before'],
    ['evidence_scored_4_video'],
    [' event_scored_4_act'],
    ['event_scored_4_act '],
    ['EVENT_scored_4_act'],
    ['event_scored_4'],
    ['0'],
    [],
    ['event_00000000-0000-4000-8000-000000000000'],
    ['event_disc_1_apply'],
    ['event_scored_1_failed'],
    ['event_scored_1_cancelled'],
    ['event_scored_1_no_after'],
    ['event_scored_2_act'],
    ['event_fu_stray_act'],
  ];

  for (const badIds of rejectedEventIdLists) {
    assert.throws(
      () => validateGroundedReportDraft(
        run,
        {
          summary: 'Candidate report.',
          findings: [{ title: 'Candidate', description: 'Check citation.', eventIds: badIds }],
          leads: [],
          limitations: [],
        },
        eligibleMap,
      ),
      `Expected citation list ${JSON.stringify(badIds)} to be rejected without guessing`,
    );
  }

  // Valid exact citations and clean reports both pass
  const validWithCitations = validateGroundedReportDraft(
    run,
    {
      summary: 'Help stayed open across two fresh contexts.',
      findings: [{
        title: 'Help stays open after clicking Close',
        description: 'Reproduced in scored attempt 4 and follow-up.',
        eventIds: ['event_scored_4_act', 'event_fu_owned_act'],
      }],
      leads: [{
        title: 'Single path observation',
        description: 'Observed once in attempt 1.',
        eventIds: ['event_scored_1_act'],
      }],
      limitations: ['One scored attempt stopped on a local model JSON error.'],
    },
    eligibleMap,
  );
  assert.deepEqual(validWithCitations.findings[0]?.eventIds, ['event_scored_4_act', 'event_fu_owned_act']);

  const validClean = validateGroundedReportDraft(
    run,
    {
      summary: 'No reproducible game issue was confirmed.',
      findings: [],
      leads: [],
      limitations: ['Local model errors limited coverage on one attempt.'],
    },
    eligibleMap,
  );
  assert.deepEqual(validClean.findings, []);
  assert.deepEqual(validClean.leads, []);
});

test('bounds model correction requests, recovers from malformed citations and invalid JSON, supports zero-eligible-event clean reports, and stops when exhausted', async () => {
  // Config validation and upper cap enforcement
  assert.throws(
    () => createCloudInvestigator({
      store: new StrictMemoryRunStore(),
      maxReportCorrections: -1,
      inference: { async prepareDevice() { return { state: 'ready' }; }, async generate() { throw new Error('unused'); } },
    }),
    /non-negative integer/,
  );
  assert.throws(
    () => createCloudInvestigator({
      store: new StrictMemoryRunStore(),
      maxReportCorrections: 1.5,
      inference: { async prepareDevice() { return { state: 'ready' }; }, async generate() { throw new Error('unused'); } },
    }),
    /non-negative integer/,
  );

  // Part A: Recovers from malformed JSON on initial synthesis call via 1 bounded correction
  const storeA = new StrictMemoryRunStore();
  storeA.seed(RUN_EXAMPLES.reporting);
  const seenSynthesisInputsA: SynthesisInvestigationInput[] = [];
  let callsA = 0;

  const recoveredFromBadJson = await investigateRun(
    RUN_EXAMPLES.reporting,
    {
      store: storeA,
      inference: {
        async prepareDevice() {
          return { state: 'ready' };
        },
        async generate(request): Promise<InferenceReply> {
          assert.equal(request.purpose, 'report');
          callsA++;
          seenSynthesisInputsA.push(structuredClone(request.input as SynthesisInvestigationInput));
          if (callsA === 1) {
            throw new Error('Model returned invalid JSON: Sure, here is the report...');
          }
          return {
            output: {
              summary: 'Help stayed open after Close in two fresh attempts.',
              findings: [{
                title: 'Help stays open after Close',
                description: 'Confirmed in scored and follow-up attempts.',
                eventIds: ['event_help_close', 'event_help_repeat_close'],
              }],
              leads: [],
              limitations: [],
            },
            trace: CLOUD_TRACE,
          };
        },
      },
    },
    { signal: new AbortController().signal },
  );

  assert.equal(callsA, 2);
  assert.equal(seenSynthesisInputsA[0]?.correction, undefined);
  assert.equal(seenSynthesisInputsA[1]?.correction?.attempt, 1);
  assert.equal(seenSynthesisInputsA[1]?.correction?.maxAttempts, 1);
  assert.deepEqual(seenSynthesisInputsA[1]?.correction?.eligibleEventIds, [
    'event_help_close',
    'event_help_repeat_close',
  ]);
  assert.deepEqual(seenSynthesisInputsA[1]?.knowledge, RUN_EXAMPLES.reporting.knowledge);
  assert.equal(recoveredFromBadJson.phase, 'completed');

  // Part B: Zero-eligible-event run recovers to a clean report when call 1 invents an event ID
  const zeroEventBase = makeScoredFixtureRun({ scoredCount: 2, allowCloudFrames: false, phase: 'investigating' });
  const zeroEligibleRun: RunRecord = {
    ...zeroEventBase,
    phase: 'reporting',
    followUp: { status: 'skipped', reason: 'No follow-up requested.' },
    attempts: zeroEventBase.attempts.map((attempt) => ({
      ...attempt,
      observations: [],
      events: [],
      evidence: [],
      outcome: {
        stopReason: 'model-error',
        observedOutcome: 'On-device model returned invalid JSON.',
        endedAt: isoAt(40),
      },
    })),
  };
  const storeB = new StrictMemoryRunStore();
  storeB.seed(zeroEligibleRun);
  let callsB = 0;
  let secondInputB: SynthesisInvestigationInput | undefined;

  const completedCleanZeroEvents = await investigateRun(
    zeroEligibleRun,
    {
      store: storeB,
      inference: {
        async prepareDevice() {
          return { state: 'ready' };
        },
        async generate(request): Promise<InferenceReply> {
          if (request.purpose === 'report-brief') return { output: { tested: 0, issues: 0, nextAction: 0 }, trace: DEVICE_TRACE };
          callsB++;
          if (callsB === 1) {
            return {
              output: {
                summary: 'Invented citation on zero-event run.',
                findings: [{ title: 'Hallucinated', description: 'No events exist.', eventIds: ['event_invented_1'] }],
                leads: [],
                limitations: [],
              },
              trace: CLOUD_TRACE,
            };
          }
          secondInputB = structuredClone(request.input as SynthesisInvestigationInput);
          return {
            output: {
              summary: 'No gameplay actions completed with replayable media; no issues confirmed.',
              findings: [],
              leads: [],
              limitations: ['All scored attempts stopped early on local model errors.'],
            },
            trace: CLOUD_TRACE,
          };
        },
      },
    },
    { signal: new AbortController().signal },
  );

  assert.equal(callsB, 2);
  assert.deepEqual(secondInputB?.eligibleEventIds, []);
  assert.deepEqual(secondInputB?.correction?.rejectedEventIds, ['event_invented_1']);
  assert.match(secondInputB?.correction?.error ?? '', /No saved actions have replayable evidence/);
  assert.equal(completedCleanZeroEvents.phase, 'completed');
  assert.deepEqual(completedCleanZeroEvents.report?.findings, []);
  assert.deepEqual(completedCleanZeroEvents.report?.leads, []);

  // Part C: Passing maxReportCorrections above MAX_REPORT_CORRECTIONS is capped and fails when exhausted
  const storeC = new StrictMemoryRunStore();
  storeC.seed(RUN_EXAMPLES.reporting);
  let callsC = 0;

  const exhausted = await investigateRun(
    RUN_EXAMPLES.reporting,
    {
      store: storeC,
      maxReportCorrections: 99,
      inference: {
        async prepareDevice() {
          return { state: 'ready' };
        },
        async generate(): Promise<InferenceReply> {
          callsC++;
          return {
            output: {
              summary: `Bad reply #${callsC}`,
              findings: [{ title: 'Invalid', description: 'Invented event.', eventIds: [`event_missing_${callsC}`] }],
              leads: [],
              limitations: [],
            },
            trace: CLOUD_TRACE,
          };
        },
      },
    },
    { signal: new AbortController().signal },
  );

  assert.equal(callsC, 1 + MAX_REPORT_CORRECTIONS, 'Correction requests must never exceed MAX_REPORT_CORRECTIONS');
  assert.equal(exhausted.phase, 'failed');
  assert.equal(exhausted.failure?.stage, 'report');
  assert.equal(exhausted.failure?.retryable, true);
  assert.match(exhausted.failure?.message ?? '', /event_missing_3/);
});

test('resumes revision-62 saved run on synthesis retry, reuses all 20 scored and zero-decision follow-up attempts with zero new contexts', async () => {
  // Construct a faithful revision-62 snapshot: 2 discovery attempts (7 applied events),
  // 20 scored attempts (57 applied events across decision-limit, loss, and model-error),
  // 1 completed zero-decision follow-up attempt (model-error, 0 events), allowCloudFrames: false,
  // and the exact revision-62 report citation failure.
  const discoveryScenarios: Scenario[] = [
    {
      id: 'scenario_b544fe01-88f1-4f8e-9e4f-3e6e0521cbd7',
      kind: 'discovery',
      description: 'Learn the controls and objective from the opening screen and try a basic action.',
      observableOutcome: 'Identify a visible instruction or a visible response to a game input.',
    },
    {
      id: 'scenario_095d1c6b-869e-4459-ba9a-b1152f0de323',
      kind: 'discovery',
      description: 'Use the earlier discovery to try another visible path or verify an uncertain control.',
      observableOutcome: 'Observe a different response or confirm how a previously uncertain control works.',
    },
  ];

  const makeReplayableAttempt = (
    attemptId: AttemptId,
    scenarioId: Scenario['id'],
    eventCount: number,
    stopReason: AttemptRecord['outcome'] extends infer O ? O extends { stopReason: infer S } ? S : never : never,
    observedOutcome: string,
    prefix: string,
  ): AttemptRecord => {
    const observations: AttemptRecord['observations'] = [];
    const evidence: EvidenceFile[] = [];
    const events: AttemptRecord['events'] = [];

    if (eventCount > 0) {
      for (let step = 0; step <= eventCount; step++) {
        const obsId = `observation_${prefix}_${step}` as const;
        const frameId = `evidence_${prefix}_frame_${step}` as const;
        observations.push({
          id: obsId,
          frameId,
          capturedAt: isoAt(step + 1),
          width: 960,
          height: 640,
        });
        evidence.push({ id: frameId, attemptId, kind: 'frame', mimeType: 'image/png' });
      }
      evidence.push({ id: `evidence_${prefix}_video`, attemptId, kind: 'video', mimeType: 'video/webm' });

      for (let idx = 0; idx < eventCount; idx++) {
        events.push({
          id: `event_${prefix}_${idx + 1}`,
          actionId: `action_${prefix}_${idx + 1}`,
          startedAt: isoAt(idx + 1),
          action: { type: 'key', key: 'ArrowRight' },
          beforeObservationId: `observation_${prefix}_${idx}`,
          afterObservationId: `observation_${prefix}_${idx + 1}`,
          videoOffsetMs: 1_500 + idx * 1_800,
          observationToInputMs: 1_600,
          result: 'applied',
          expectedChange: 'P moves right',
          observedChange: 'The captured image differed from the previous frame.',
          inference: DEVICE_TRACE,
        });
      }
    } else {
      observations.push({
        id: `observation_${prefix}_0`,
        frameId: `evidence_${prefix}_frame_0`,
        capturedAt: isoAt(1),
        width: 960,
        height: 640,
      });
      evidence.push(
        { id: `evidence_${prefix}_frame_0`, attemptId, kind: 'frame', mimeType: 'image/png' },
        { id: `evidence_${prefix}_video`, attemptId, kind: 'video', mimeType: 'video/webm' },
      );
    }

    return {
      id: attemptId,
      scenarioId,
      startedAt: isoAt(1),
      observations,
      events,
      evidence,
      decisions: eventCount === 0 ? 0 : eventCount + 1,
      ...(eventCount > 0 ? { lastInference: DEVICE_TRACE } : {}),
      outcome: {
        stopReason,
        observedOutcome,
        endedAt: isoAt(eventCount + 2),
      },
    };
  };

  const discoveryAttempts: AttemptRecord[] = [
    makeReplayableAttempt(
      'attempt_852b035d-7d5c-4a1a-9dd0-59a29df2b4d0',
      discoveryScenarios[0]!.id,
      1,
      'model-error',
      'The player returned an invalid decision.',
      'disc1',
    ),
    makeReplayableAttempt(
      'attempt_0a870ce0-2673-4a59-9050-1b5af019d27d',
      discoveryScenarios[1]!.id,
      6,
      'decision-limit',
      'The decision limit was reached.',
      'disc2',
    ),
  ];

  // 20 scored attempts totaling 57 applied replayable events (19 * 3 = 57, with varied counts matching 57)
  const scoredEventCounts = [1, 1, 8, 1, 1, 1, 8, 1, 1, 1, 2, 1, 3, 6, 7, 1, 8, 2, 2, 1];
  assert.equal(scoredEventCounts.reduce((sum, n) => sum + n, 0), 57);

  const scoredScenarios: Scenario[] = [];
  const scoredAttempts: AttemptRecord[] = [];
  for (let idx = 0; idx < 20; idx++) {
    const scenarioId = `scenario_rev62_scored_${idx + 1}` as const;
    const attemptId = `attempt_rev62_scored_${idx + 1}` as const;
    scoredScenarios.push({
      id: scenarioId,
      kind: 'scored',
      description: `Grid Runner path #${idx + 1}.`,
      observableOutcome: idx === 9 ? 'G reached.' : 'Blocked.',
    });
    scoredAttempts.push(
      makeReplayableAttempt(
        attemptId,
        scenarioId,
        scoredEventCounts[idx]!,
        idx === 5 ? 'loss' : 'model-error',
        idx === 5 ? 'Ran out of moves before reaching G.' : 'The player returned an invalid decision.',
        `sc${idx + 1}`,
      ),
    );
  }

  const followUpScenario: Scenario & { kind: 'follow-up' } = {
    id: 'scenario_c39ede51-1f1e-4711-bbe0-1b98ad885fb6',
    kind: 'follow-up',
    description: 'Press ArrowRight twice followed by ArrowDown',
    observableOutcome: 'The player moves right twice and then down towards G.',
  };
  const followUpAttempt = makeReplayableAttempt(
    'attempt_6f0eb3dc-4546-48e8-bf67-87df25b07c8d',
    followUpScenario.id,
    0,
    'model-error',
    'Follow-up player inference failed: On-device model is unavailable. The screenshot was not sent to the cloud.',
    'fu',
  );

  const rev62Run: RunRecord = {
    schemaVersion: RUN_SCHEMA_VERSION,
    id: 'run_a520cd55-425e-4fbe-904e-170dea73ea39',
    revision: 62,
    phase: 'failed',
    createdAt: '2026-11-29T17:48:45.703Z',
    updatedAt: '2026-11-29T18:37:08.733Z',
    input: {
      gameUrl: 'http://127.0.0.1:62512/keyboard?seed=2',
      instructions: 'Arrow keys move the blue P one cell. Reach the purple G before the moves run out.',
      allowCloudFrames: false,
    },
    limits: DEFAULT_RUN_LIMITS,
    knowledge: {
      controls: ['Arrow Keys'],
      objectives: ['Reach G'],
      triedPaths: ['Right Arrow Repeatedly'],
      limitations: ['Limited moves', 'Single cell movement'],
    },
    scenarios: [...discoveryScenarios, ...scoredScenarios, followUpScenario],
    attempts: [...discoveryAttempts, ...scoredAttempts, followUpAttempt],
    followUp: {
      status: 'completed',
      request: {
        scenario: followUpScenario,
        attemptId: followUpAttempt.id,
        rationale: 'Previous path exploration shows that moving right and down navigates towards G.',
        inference: CLOUD_TRACE,
      },
    },
    failure: {
      stage: 'report',
      message: JSON.stringify([
        {
          code: 'invalid_format',
          format: 'template_literal',
          pattern: '^event_[\\s\\S]{0,}$',
          path: ['findings', 0, 'eventIds', 0],
          message: 'Invalid input',
        },
      ]),
      retryable: true,
    },
  };

  const preservedAttemptIds = rev62Run.attempts.map((attempt) => attempt.id);
  assert.equal(preservedAttemptIds.length, 23);

  const store = new StrictMemoryRunStore();
  store.seed(rev62Run);
  const runner = new MockBrowserRunner();
  let playerCalls = 0;
  let frameLoads = 0;
  let followUpCalls = 0;
  let reportCalls = 0;

  const retried = await retryRunReport(
    rev62Run.id,
    {
      store,
      runner,
      loadFrame: async () => {
        frameLoads++;
        return { mimeType: 'image/png', base64: PNG_PIXEL_BASE64 };
      },
      player: async () => {
        playerCalls++;
        throw new Error('Follow-up must never be replayed on synthesis retry.');
      },
      inference: {
        async prepareDevice() {
          return { state: 'ready' };
        },
        async generate(request): Promise<InferenceReply> {
          if (request.purpose === 'follow-up') {
            followUpCalls++;
            throw new Error('Investigation follow-up must never be re-requested.');
          }
          assert.equal(request.purpose, 'report');
          reportCalls++;

          const input = request.input as SynthesisInvestigationInput;
          assert.equal(input.attempts.length, 21, 'All 20 scored + 1 follow-up attempts must be summarized');
          assert.equal(input.attempts.at(-1)?.attemptId, followUpAttempt.id);
          assert.equal(input.attempts.at(-1)?.stopReason, 'model-error');
          assert.deepEqual(input.attempts.at(-1)?.events, []);
          assert.equal(input.eligibleEventIds.length, 57, 'All 57 scored replayable events must be eligible');
          assert.ok(
            input.eligibleEventIds.every((id) => !id.startsWith('event_disc')),
            'Discovery events must never enter synthesis eligibleEventIds',
          );
          assert.deepEqual(input.frames, []);

          if (reportCalls === 1) {
            assert.equal(input.correction, undefined);
            // Attempt to cite both a malformed attempt ID (rev 62 error) and a discovery event ID
            return {
              output: {
                summary: 'Invalid initial draft.',
                findings: [{
                  title: 'Invalid citation mix',
                  description: 'Cites an attempt ID and a discovery event ID.',
                  eventIds: ['attempt_rev62_scored_1', 'event_disc1_1'],
                }],
                leads: [],
                limitations: [],
              },
              trace: CLOUD_TRACE,
            };
          }

          assert.equal(input.correction?.attempt, 1);
          assert.deepEqual(input.correction?.rejectedEventIds, ['attempt_rev62_scored_1', 'event_disc1_1']);
          return {
            output: {
              summary: 'Arrow-key movement worked across all 20 scored attempts with no confirmed game issues.',
              findings: [],
              leads: [],
              limitations: [
                'On-device Nano emitted invalid JSON on later decisions in 19 scored attempts.',
                'The reopened follow-up attempt recorded zero decisions because the on-device model was not prepared with frame sharing off.',
              ],
            },
            trace: CLOUD_TRACE,
          };
        },
      },
    },
    { signal: new AbortController().signal },
  );

  assert.equal(retried.phase, 'completed');
  assert.equal(retried.failure, undefined);
  assert.equal(runner.openedAttempts.length, 0, 'Zero additional browser contexts may open');
  assert.equal(playerCalls, 0);
  assert.equal(followUpCalls, 0);
  assert.equal(frameLoads, 0);
  assert.equal(reportCalls, 2);
  assert.deepEqual(retried.attempts.map((attempt) => attempt.id), preservedAttemptIds);
  assert.deepEqual(retried.report?.coverage, {
    discoveryAttempts: 2,
    scoredAttempts: 20,
    followUpAttempts: 1,
    stopReasons: {
      'model-error': 21,
      'decision-limit': 1,
      loss: 1,
    },
  });
  assert.deepEqual(retried.report?.findings, []);
  assert.deepEqual(retried.report?.leads, []);
  assert.equal(retried.report?.limitations.length, 2);
});

test('exercises actual investigator-to-FirebaseInferenceAdapter correction requests, outgoing replayable ID filtering, retry exhaustion, clean reports, and checkpoint compatibility', async () => {
  const firebaseConfig = {
    apiKey: 'placeholder-key',
    authDomain: 'demo-first-five.firebaseapp.com',
    projectId: 'demo-first-five',
    appId: '1:123:web:abc',
  };

  function createCapturedCloudAdapter(responder: (parts: ModelPart[], callIndex: number) => unknown) {
    const calls: ModelPart[][] = [];
    let tick = 100;
    const binding: FirebaseAIBinding = {
      modes: {
        ONLY_IN_CLOUD: 'only_in_cloud',
        ONLY_ON_DEVICE: 'only_on_device',
        PREFER_ON_DEVICE: 'prefer_on_device',
      },
      initializeApp: () => ({} as FirebaseApp),
      initializeAppCheck() {},
      createAI: () => ({}),
      createModel(_ai, params) {
        assert.equal(params.mode, 'only_in_cloud', 'Report synthesis must use ONLY_IN_CLOUD');
        return {
          async initializeDeviceModel() {
            assert.fail('Synthesis must not initialize the on-device model');
          },
          async generateContent(parts) {
            calls.push(structuredClone(parts));
            const reply = responder(parts, calls.length - 1);
            const text = typeof reply === 'string' ? reply : JSON.stringify(reply);
            return {
              response: {
                inferenceSource: 'in_cloud',
                text: () => text,
              },
            };
          },
        };
      },
    };
    const adapter = new FirebaseInferenceAdapter({
      config: firebaseConfig,
      binding,
      cloudModel: 'gemini-3.5-flash-lite',
      now: () => (tick += 25),
    });
    return { adapter, calls };
  }

  function parsePromptEvidence(parts: ModelPart[]): {
    knowledge: unknown;
    coverage: unknown;
    attempts: Array<{
      attemptId: string;
      events: Array<{ id: EventId; eligible: boolean }>;
    }>;
  } {
    const evidencePart = parts.find(({ text }) => text?.startsWith('{') && text.includes('"attempts"'));
    assert.ok(evidencePart?.text, 'Expected JSON evidence part in generateContent request');
    return JSON.parse(evidencePart.text);
  }

  function parsePromptCorrection(parts: ModelPart[]): ReportCorrectionFeedback {
    const text = parts[0]?.text ?? '';
    const marker = '\nCorrection: ';
    const offset = text.indexOf(marker);
    assert.notEqual(offset, -1, 'Expected structured Correction payload in generateContent prompt');
    return JSON.parse(text.slice(offset + marker.length)) as ReportCorrectionFeedback;
  }

  // Part 1: Saved failed-report checkpoint -> invalid first citation -> inspect next generateContent
  // request -> successful correction, zero new contexts, zero images with sharing off.
  const baseCheckpoint = makeScoredFixtureRun({
    scoredCount: 20,
    allowCloudFrames: false,
    phase: 'investigating',
  });
  const discoveryWithAppliedEvent: AttemptRecord = {
    ...baseCheckpoint.attempts[0]!,
    observations: [
      { id: 'observation_disc_b', frameId: 'evidence_disc_b', capturedAt: isoAt(1), width: 960, height: 540 },
      { id: 'observation_disc_a', frameId: 'evidence_disc_a', capturedAt: isoAt(2), width: 960, height: 540 },
    ],
    evidence: [
      { id: 'evidence_disc_b', attemptId: 'attempt_disc_1', kind: 'frame', mimeType: 'image/png' },
      { id: 'evidence_disc_a', attemptId: 'attempt_disc_1', kind: 'frame', mimeType: 'image/png' },
      { id: 'evidence_disc_v', attemptId: 'attempt_disc_1', kind: 'video', mimeType: 'video/webm' },
    ],
    events: [
      {
        id: 'event_disc_1_act',
        actionId: 'action_disc_1_act',
        startedAt: isoAt(1),
        action: { type: 'key', key: 'ArrowRight' },
        beforeObservationId: 'observation_disc_b',
        afterObservationId: 'observation_disc_a',
        videoOffsetMs: 500,
        observationToInputMs: 80,
        result: 'applied',
        expectedChange: 'Player moves right.',
        observedChange: 'Player moved right.',
        inference: DEVICE_TRACE,
      },
    ],
  };
  const scoredWithFailedAction: AttemptRecord = {
    ...baseCheckpoint.attempts[2]!,
    events: [
      {
        ...baseCheckpoint.attempts[2]!.events[0]!,
        id: 'event_scored_1_failed',
        actionId: 'action_scored_1_failed',
        result: 'failed',
      },
      baseCheckpoint.attempts[2]!.events[0]!,
    ],
  };
  const scoredWithForeignVideo: AttemptRecord = {
    ...baseCheckpoint.attempts[3]!,
    evidence: [
      baseCheckpoint.attempts[3]!.evidence[0]!,
      baseCheckpoint.attempts[3]!.evidence[1]!,
      { id: 'evidence_scored_2_video', attemptId: 'attempt_other', kind: 'video', mimeType: 'video/webm' },
    ],
  };
  const followUpScenario: Scenario & { kind: 'follow-up' } = {
    id: 'scenario_saved_fu',
    kind: 'follow-up',
    description: 'Re-test Help Close from a fresh board.',
    observableOutcome: 'Observe whether Help closes.',
  };
  const zeroDecisionFollowUp: AttemptRecord = {
    id: 'attempt_saved_fu',
    scenarioId: followUpScenario.id,
    startedAt: isoAt(95),
    observations: [
      { id: 'observation_saved_fu_0', frameId: 'evidence_saved_fu_0', capturedAt: isoAt(95), width: 960, height: 540 },
    ],
    evidence: [
      { id: 'evidence_saved_fu_0', attemptId: 'attempt_saved_fu', kind: 'frame', mimeType: 'image/png' },
      { id: 'evidence_saved_fu_v', attemptId: 'attempt_saved_fu', kind: 'video', mimeType: 'video/webm' },
    ],
    events: [],
    decisions: 0,
    outcome: {
      stopReason: 'model-error',
      observedOutcome: 'On-device model is unavailable. The screenshot was not sent to the cloud.',
      endedAt: isoAt(96),
    },
  };

  const savedFailedCheckpoint: RunRecord = {
    ...baseCheckpoint,
    revision: 62,
    phase: 'failed',
    scenarios: [...baseCheckpoint.scenarios, followUpScenario],
    attempts: [
      discoveryWithAppliedEvent,
      baseCheckpoint.attempts[1]!,
      scoredWithFailedAction,
      scoredWithForeignVideo,
      ...baseCheckpoint.attempts.slice(4),
      zeroDecisionFollowUp,
    ],
    followUp: {
      status: 'completed',
      request: {
        scenario: followUpScenario,
        attemptId: zeroDecisionFollowUp.id,
        rationale: 'Check whether Help Close reproduces.',
        inference: CLOUD_TRACE,
      },
    },
    failure: {
      stage: 'report',
      message: 'Previous report citation check failed.',
      retryable: true,
    },
  };
  assert.equal(getReportNextStep(savedFailedCheckpoint), 'synthesize');
  const savedAttemptIds = savedFailedCheckpoint.attempts.map((attempt) => attempt.id);

  const store1 = new StrictMemoryRunStore();
  store1.seed(savedFailedCheckpoint);
  const runner1 = new MockBrowserRunner();
  let frameLoads1 = 0;

  const { adapter: adapter1, calls: calls1 } = createCapturedCloudAdapter((_parts, callIndex) => {
    if (callIndex === 0) {
      return {
        summary: 'Initial synthesis draft with invalid citations.',
        findings: [
          {
            title: 'Invalid citation mix',
            description: 'Cites an attempt ID, a discovery ID, a failed action ID, an unowned-media ID, and an invented ID.',
            eventIds: [
              'attempt_scored_4',
              'event_disc_1_act',
              'event_scored_1_failed',
              'event_scored_2_act',
              'event_invented_999',
            ],
          },
        ],
        leads: [],
        limitations: [],
      };
    }
    return {
      summary: 'Help stayed open in scored attempt 4; follow-up stopped before any local decision.',
      findings: [],
      leads: [
        {
          title: 'Help overlay stayed open after clicking Close once',
          description: 'Observed in scored attempt 4 with verified local replay media.',
          eventIds: ['event_scored_4_act'],
        },
      ],
      limitations: ['Follow-up ended on on-device model unavailability with cloud frame sharing off.'],
    };
  });

  const recovered1 = await retryRunReport(
    savedFailedCheckpoint.id,
    {
      store: store1,
      inference: adapter1,
      runner: runner1,
      loadFrame: async () => {
        frameLoads1++;
        return { mimeType: 'image/png', base64: PNG_PIXEL_BASE64 };
      },
    },
    { signal: new AbortController().signal },
  );

  assert.equal(calls1.length, 2, 'Expected initial generateContent call plus one correction call');
  assert.equal(runner1.openedAttempts.length, 0, 'Zero new game contexts may open during synthesis');
  assert.equal(frameLoads1, 0, 'Zero frames may be loaded when allowCloudFrames is false');
  assert.ok(calls1[0]!.every((part) => !part.inlineData), 'First request must send zero images');
  assert.ok(calls1[1]!.every((part) => !part.inlineData), 'Correction request must send zero images');
  assert.equal(calls1[0]![0]!.text!.includes('\nCorrection: '), false);
  assert.deepEqual(calls1[1]!.slice(1), calls1[0]!.slice(1), 'Outgoing evidence must stay intact on correction');

  assert.match(calls1[1]![0]!.text!, /Correction retry 1 of 1/);
  const nextRequestCorrection = parsePromptCorrection(calls1[1]!);
  const nextRequestEvidence = parsePromptEvidence(calls1[1]!);
  const outgoingEvidenceIds = nextRequestEvidence.attempts.flatMap((attempt) =>
    attempt.events.filter((event) => event.eligible).map((event) => event.id),
  );
  assert.equal(nextRequestEvidence.attempts.length, 21);
  assert.equal(outgoingEvidenceIds.length, 19, '19 of 20 scored attempts have owned replayable actions');
  assert.equal(nextRequestCorrection.attempt, 1);
  assert.equal(nextRequestCorrection.maxAttempts, 1);
  assert.deepEqual(nextRequestCorrection.rejectedEventIds, [
    'attempt_scored_4',
    'event_disc_1_act',
    'event_scored_1_failed',
    'event_scored_2_act',
    'event_invented_999',
  ]);
  assert.deepEqual(
    nextRequestCorrection.eligibleEventIds,
    outgoingEvidenceIds,
    'Correction must offer only replayable IDs included in the outgoing evidence',
  );
  for (const id of nextRequestCorrection.eligibleEventIds) {
    assert.ok(resolveReplayEvidence(savedFailedCheckpoint, id), `Offered ID ${id} must have replay evidence`);
    assert.notEqual(id, 'event_disc_1_act');
    assert.notEqual(id, 'event_scored_1_failed');
    assert.notEqual(id, 'event_scored_2_act');
  }

  assert.equal(recovered1.phase, 'completed');
  assert.equal(recovered1.failure, undefined);
  assert.deepEqual(recovered1.attempts.map((attempt) => attempt.id), savedAttemptIds);
  assert.ok(
    store1.saveHistory.every((snapshot) => !('correction' in snapshot)),
    'Ephemeral correction state must never be persisted in RunRecord checkpoints',
  );
  assert.equal(recovered1.report?.inference.source, 'cloud');
  assert.equal(recovered1.report?.inference.route, 'cloud-only');
  assert.deepEqual(recovered1.report?.leads[0]?.eventIds, ['event_scored_4_act']);

  // Part 2: Over-budget (>2,000 actions) campaign through investigator -> FirebaseInferenceAdapter:
  // replayable events omitted from outgoing evidence by selectCloudEvidenceAttempts are never offered!
  const overBudgetBase = makeScoredFixtureRun({
    scoredCount: 25,
    allowCloudFrames: false,
    phase: 'investigating',
  });
  const overBudgetAttempts: AttemptRecord[] = overBudgetBase.attempts.map((attempt, idx) => {
    if (idx < 2) return attempt; // 2 discovery attempts
    const scoredIdx = idx - 1;
    const attemptId = attempt.id;
    const observations: AttemptRecord['observations'] = [];
    const evidence: EvidenceFile[] = [];
    const events: AttemptRecord['events'] = [];
    for (let step = 0; step <= 100; step++) {
      const obsId = `observation_ob_${scoredIdx}_${step}` as const;
      const frameId = `evidence_ob_${scoredIdx}_${step}` as const;
      observations.push({ id: obsId, frameId, capturedAt: isoAt(step + 1), width: 960, height: 540 });
      evidence.push({ id: frameId, attemptId, kind: 'frame', mimeType: 'image/png' });
    }
    evidence.push({ id: `evidence_ob_${scoredIdx}_video`, attemptId, kind: 'video', mimeType: 'video/webm' });
    for (let step = 0; step < 100; step++) {
      events.push({
        id: `event_ob_${scoredIdx}_${step}`,
        actionId: `action_ob_${scoredIdx}_${step}`,
        startedAt: isoAt(step + 1),
        action: { type: 'key', key: 'ArrowRight' },
        beforeObservationId: `observation_ob_${scoredIdx}_${step}`,
        afterObservationId: `observation_ob_${scoredIdx}_${step + 1}`,
        videoOffsetMs: 200 + step * 100,
        observationToInputMs: 50,
        result: 'applied',
        expectedChange: 'Advance one cell.',
        observedChange: 'Advanced one cell.',
        inference: DEVICE_TRACE,
      });
    }
    return { ...attempt, observations, evidence, events, decisions: 100 };
  });
  const overBudgetRun: RunRecord = {
    ...overBudgetBase,
    phase: 'reporting',
    attempts: overBudgetAttempts,
    followUp: { status: 'skipped', reason: 'No follow-up requested.' },
  };
  // Pick a genuinely omitted replayable ID from the actual request. The
  // investigation must reject it even though the underlying action was saved.
  let omittedReplayableId: EventId;
  const store2 = new StrictMemoryRunStore();
  store2.seed(overBudgetRun);
  const runner2 = new MockBrowserRunner();
  const { adapter: adapter2, calls: calls2 } = createCapturedCloudAdapter((parts, callIndex) => {
    if (callIndex === 0) {
      const row = parsePromptEvidence(parts).attempts.find(attempt => attempt.attemptId === overBudgetAttempts[2]!.id)!;
      const admitted = new Set(row.events.map(event => event.id));
      assert.ok(admitted.has('event_ob_1_99'), 'late-game evidence reaches synthesis');
      omittedReplayableId = overBudgetAttempts[2]!.events.find(event => !admitted.has(event.id))!.id;
      assert.ok(resolveReplayEvidence(overBudgetRun, omittedReplayableId));
      return {
        summary: 'Cites a replayable event that was omitted from the 2,000-action outgoing evidence budget.',
        findings: [{ title: 'Omitted ref', description: 'Not in prompt.', eventIds: [omittedReplayableId] }],
        leads: [],
        limitations: [],
      };
    }
    const corr = parsePromptCorrection(parts);
    return {
      summary: 'Cited an admitted replayable action from the outgoing evidence.',
      findings: [],
      leads: [{ title: 'Admitted ref', description: 'In prompt.', eventIds: [corr.eligibleEventIds[0]!] }],
      limitations: [],
    };
  });

  const recovered2 = await investigateRun(
    overBudgetRun,
    { store: store2, inference: adapter2, runner: runner2 },
    { signal: new AbortController().signal },
  );
  assert.equal(calls2.length, 2);
  assert.equal(runner2.openedAttempts.length, 0);
  assert.ok(calls2.every((parts) => parts.every((part) => !part.inlineData)));
  const overBudgetCorrection = parsePromptCorrection(calls2[1]!);
  const overBudgetEvidence = parsePromptEvidence(calls2[1]!);
  const admittedOutgoingIds = overBudgetEvidence.attempts.flatMap((attempt) =>
    attempt.events.filter((event) => event.eligible).map((event) => event.id),
  );
  assert.equal(admittedOutgoingIds.length, 2_000);
  assert.equal(admittedOutgoingIds.includes(omittedReplayableId!), false);
  assert.deepEqual(overBudgetCorrection.rejectedEventIds, [omittedReplayableId!]);
  assert.deepEqual(overBudgetCorrection.eligibleEventIds, admittedOutgoingIds);
  assert.equal(recovered2.phase, 'completed');

  // Part 3: Exhausted retries through investigator -> FirebaseInferenceAdapter, followed by clean
  // saved-checkpoint recovery and zero-eligible-event clean report preservation.
  const store3 = new StrictMemoryRunStore();
  const reportingNoFrames: RunRecord = {
    ...RUN_EXAMPLES.reporting,
    input: { ...RUN_EXAMPLES.reporting.input, allowCloudFrames: false },
  };
  store3.seed(reportingNoFrames);
  const runner3 = new MockBrowserRunner();
  let allowRecovery3 = false;
  const { adapter: adapter3, calls: calls3 } = createCapturedCloudAdapter((_parts, callIndex) => {
    if (!allowRecovery3) {
      return {
        summary: `Invalid citation attempt #${callIndex + 1}`,
        findings: [{ title: 'Bad ref', description: 'Invented.', eventIds: [`event_bad_${callIndex + 1}`] }],
        leads: [],
        limitations: [],
      };
    }
    return {
      summary: 'Clean report with empty findings and leads on retry.',
      findings: [],
      leads: [],
      limitations: ['Only keyboard movement and Help were exercised.'],
    };
  });

  const exhausted3 = await investigateRun(
    reportingNoFrames,
    { store: store3, inference: adapter3, runner: runner3, maxReportCorrections: 2 },
    { signal: new AbortController().signal },
  );
  assert.equal(calls3.length, 3, 'Initial request + 2 bounded correction retries');
  assert.equal(parsePromptCorrection(calls3[1]!).attempt, 1);
  assert.equal(parsePromptCorrection(calls3[1]!).maxAttempts, 2);
  assert.deepEqual(parsePromptCorrection(calls3[1]!).rejectedEventIds, ['event_bad_1']);
  assert.equal(parsePromptCorrection(calls3[2]!).attempt, 2);
  assert.equal(parsePromptCorrection(calls3[2]!).maxAttempts, 2);
  assert.deepEqual(parsePromptCorrection(calls3[2]!).rejectedEventIds, ['event_bad_2']);
  assert.ok(calls3.every((parts) => parts.every((part) => !part.inlineData)));
  assert.equal(runner3.openedAttempts.length, 0);
  assert.equal(exhausted3.phase, 'failed');
  assert.equal(exhausted3.failure?.stage, 'report');
  assert.equal(exhausted3.failure?.retryable, true);
  assert.equal(exhausted3.report, undefined);
  assert.equal(getReportNextStep(exhausted3), 'synthesize');

  // Saved failed checkpoint remains compatible with retryRunReport and preserves clean reports!
  allowRecovery3 = true;
  const cleanAfterExhaustion = await retryRunReport(
    reportingNoFrames.id,
    { store: store3, inference: adapter3, runner: runner3, maxReportCorrections: 2 },
    { signal: new AbortController().signal },
  );
  assert.equal(calls3.length, 4, 'Clean report on first retry call triggers no extra correction');
  assert.equal(calls3[3]![0]!.text!.includes('\nCorrection: '), false);
  assert.ok(calls3[3]!.every((part) => !part.inlineData));
  assert.equal(runner3.openedAttempts.length, 0);
  assert.equal(cleanAfterExhaustion.phase, 'completed');
  assert.deepEqual(cleanAfterExhaustion.report?.findings, []);
  assert.deepEqual(cleanAfterExhaustion.report?.leads, []);
});

test('runs distinct evidence-backed follow-ups up to budget and retries cloud synthesis without more gameplay', async () => {
  const run = makeScoredFixtureRun({ scoredCount: 11, phase: 'scored' });
  run.limits.maxFollowUps = 2;
  const store = new StrictMemoryRunStore();
  store.seed(run);
  const played: AttemptId[] = [];
  const purposes: string[] = [];
  let reports = 0;
  const investigator = createCloudInvestigator({
    store,
    async player({ attemptId, scenario }) {
      played.push(attemptId);
      return {
        id: attemptId, scenarioId: scenario.id, startedAt: isoAt(92),
        observations: [], evidence: [], events: [], decisions: 1,
        outcome: { stopReason: 'completed', observedOutcome: scenario.observableOutcome, endedAt: isoAt(94) },
      };
    },
    inference: {
      async prepareDevice() { return { state: 'ready' }; },
      async generate(request) {
        purposes.push(request.purpose);
        if (request.purpose === 'follow-up') {
          const previous = request.input.attempts.filter(a => a.kind === 'follow-up');
          assert.deepEqual(previous.map(a => a.attemptId), played);
          return { output: previous.length ? {
            description: 'Scroll the scoreboard sideways.', observableOutcome: 'The score label remains legible.',
            rationale: 'Investigate score label flicker.', basisAttemptId: 'attempt_scored_11', basisEventId: 'event_scored_11_act',
          } : {
            description: 'Open Help and click Close.', observableOutcome: 'Help closes.',
            rationale: 'Investigate the Help overlay.', basisAttemptId: 'attempt_scored_4', basisEventId: 'event_scored_4_act',
          }, trace: CLOUD_TRACE };
        }
        if (request.purpose === 'report') {
          assert.equal(request.route, 'cloud-only');
          assert.deepEqual(request.input.attempts.filter(a => a.kind === 'follow-up').map(a => a.attemptId), played);
          if (++reports === 1) throw new Error('Report service unavailable.');
          return { output: { summary: 'Tested Help and score display.', findings: [], leads: [], limitations: [] }, trace: CLOUD_TRACE };
        }
        throw new Error('Device brief unavailable.');
      },
    },
  });
  const failed = await investigator.investigate(run, { signal: new AbortController().signal });
  assert.equal(failed.failure?.stage, 'report');
  assert.equal(played.length, 2);
  assert.equal(new Set(played).size, 2);
  const completed = await investigator.retryReport(run.id, { signal: new AbortController().signal });
  assert.equal(completed.phase, 'completed');
  assert.equal(completed.report?.inference.source, 'cloud');
  assert.equal(completed.report?.coverage.followUpAttempts, 2);
  assert.deepEqual(purposes, ['follow-up', 'follow-up', 'report', 'report', 'report-brief']);
  assert.deepEqual(completed.followUpHistory?.map(r => [r.attemptId, r.basisEventId]), [[played[0], 'event_scored_4_act']]);
});

for (const [name, proposal, expectedReason] of [
  ['reworded question', { description: 'Press Space again.', observableOutcome: 'Check whether the gate opens.', basisAttemptId: 'attempt_scored_2' }, /repeated a question/],
  ['reused observation', { description: 'Examine the locked entrance.', observableOutcome: 'Determine if the door unlatches.', basisAttemptId: 'attempt_scored_1', basisEventId: 'event_scored_1_act' }, /already investigated/],
  ['missing basis', { description: 'Search for new doors.', observableOutcome: 'Another exit is visible.' }, /did not cite/],
  ['invented basis', { description: 'Inspect a portal.', observableOutcome: 'Portal appears.', basisAttemptId: 'attempt_unknown' }, /did not cite/],
  ['unowned action', { description: 'Try the gate.', observableOutcome: 'The gate swings.', basisAttemptId: 'attempt_scored_2', basisEventId: 'event_scored_1_act' }, /outside its supporting attempt/],
] as const) {
  test(`ends further selection on a ${name}, retaining the first follow-up for cloud synthesis`, async () => {
    const run = makeScoredFixtureRun({ scoredCount: 2 });
    run.limits.maxFollowUps = 5;
    const store = new StrictMemoryRunStore();
    store.seed(run);
    let played = 0;
    const investigator = createCloudInvestigator({
      store,
      async player({ attemptId, scenario }) {
        played++;
        return { id: attemptId, scenarioId: scenario.id, startedAt: isoAt(92), observations: [], evidence: [], events: [], decisions: 1,
          outcome: { stopReason: 'completed', observedOutcome: 'The gate stayed closed.', endedAt: isoAt(94) } };
      },
      inference: {
        async prepareDevice() { return { state: 'ready' }; },
        async generate(request) {
          if (request.purpose === 'follow-up') return { output: { rationale: 'Check the lock.', ...(played ? proposal : {
            description: 'Use the Space key.', observableOutcome: 'The gate opens.',
            basisAttemptId: 'attempt_scored_1', basisEventId: 'event_scored_1_act',
          }) }, trace: CLOUD_TRACE };
          if (request.purpose === 'report') {
            assert.equal(request.input.coverage.followUpAttempts, 1);
            assert.equal(request.input.attempts.at(-1)?.kind, 'follow-up');
            return { output: { summary: 'Checked the lock.', findings: [], leads: [], limitations: [] }, trace: CLOUD_TRACE };
          }
          throw new Error('Device brief unavailable.');
        },
      },
    });
    const result = await investigator.investigate(run, { signal: new AbortController().signal });
    assert.equal(result.phase, 'completed');
    assert.equal(played, 1);
    assert.equal(result.followUp.status, 'skipped');
    assert.match(result.followUp.reason, expectedReason);
    assert.equal(result.followUpHistory?.length, 1);
  });
}

test('a zero follow-up budget goes directly from scored play to cloud synthesis', async () => {
  const run = makeScoredFixtureRun({ scoredCount: 2, phase: 'scored' });
  run.limits.maxFollowUps = 0;
  const store = new StrictMemoryRunStore();
  store.seed(run);
  const purposes: string[] = [];
  const completed = await investigateRun(run, {
    store, inference: {
      async prepareDevice() { return { state: 'ready' }; },
      async generate(request) {
        purposes.push(request.purpose);
        if (request.purpose !== 'report') throw new Error('Device brief unavailable.');
        return { output: { summary: 'Scored rounds complete.', findings: [], leads: [], limitations: [] }, trace: CLOUD_TRACE };
      },
    },
  }, { signal: new AbortController().signal });
  assert.equal(completed.phase, 'completed');
  assert.equal(completed.report?.coverage.followUpAttempts, 0);
  assert.deepEqual(purposes, ['report', 'report-brief']);
});

test('a replay-backed obstruction automatically gets a paired ordinary case and alternate approach within its budget', async () => {
  const { summarizeStallTrials } = await import('../../src/investigator/stall-trials.ts');
  for (const allowCloudFrames of [true, false]) {
    const run = makeScoredFixtureRun({ scoredCount: 1, allowCloudFrames });
    run.limits.maxFollowUps = 3;
    const basis = run.attempts.at(-1)!;
    basis.events.push({ ...basis.events[0]!, id: 'event_repeat', videoOffsetMs: 42_000 });
    basis.stallEvidence = { kind: 'movement', keys: ['ArrowRight'], inputCount: 8, spanMs: 42_000,
      eventIds: basis.events.map(e => e.id) };
    const store = new StrictMemoryRunStore();
    store.seed(run);
    const roles: string[] = [];
    let reviewCalls = 0, reads = 0;
    const service = createCloudInvestigator({ store,
      async loadFrame() { reads++; return { mimeType: 'image/png', base64: PNG_PIXEL_BASE64 }; },
      player: async ({ scenario, attemptId }) => {
        roles.push(scenario.stallTrial!.role);
        const observations = Array.from({ length: 4 }, (_, i) => ({ ...basis.observations[0]!,
          capturedAt: isoAt(i + 30), id: `observation_${attemptId}_${i}` as const, frameId: `evidence_${attemptId}_${i}` as const }));
        return { ...basis, id: attemptId, scenarioId: scenario.id, observations, stallEvidence: undefined,
          events: [0, 2].map(n => ({ ...basis.events[0]!, playState: 'gameplay', id: `event_${attemptId}_${n}`,
            beforeObservationId: observations[n]!.id, afterObservationId: observations[n + 1]!.id })),
          evidence: [...observations.map(o => ({ id: o.frameId, kind: 'frame' as const, mimeType: 'image/png' as const, attemptId })),
            { id: `evidence_video_${attemptId}`, kind: 'video', mimeType: 'video/webm', attemptId }] };
      }, inference: {
        async prepareDevice() { return { state: 'ready' }; },
        async generate(request) {
          if (request.purpose === 'review-progress') {
            assert.equal(allowCloudFrames, true);
            assert.equal(request.input.frames.length, 4);
            assert.equal(request.input.reference?.role, roles.at(-1));
            const comparison = ['stalled', 'advanced', 'escaped'][reviewCalls++]!;
            return { trace: CLOUD_TRACE, output: { state: comparison === 'stalled' ? 'stalled' : 'progressing', observation: 'Position beside the rail was compared.',
              nextExperiment: 'Approach from another side.', comparison } };
          }
          if (request.purpose === 'report-brief') return { trace: DEVICE_TRACE, output: { tested: 0, issues: 0, nextAction: 0 } };
          assert.equal(request.purpose, 'report');
          const counts = request.input.reportFacts!.stallTrials![0]!;
          assert.equal(counts.attempted, 3);
          assert.equal(counts.controls, 1);
          assert.equal(counts.controlAdvanced, Number(allowCloudFrames));
          assert.equal(counts.recurred, allowCloudFrames ? 2 : 0);
          assert.equal(counts.escaped, Number(allowCloudFrames));
          assert.equal(counts.inconclusive, allowCloudFrames ? 0 : 3);
          return { trace: CLOUD_TRACE, output: { summary: 'Tested movement on fresh layouts.', findings: [], leads: [], limitations: [] } };
        },
      },
    });
    const result = await service.investigate(run, { signal: new AbortController().signal });
    assert.equal(result.phase, 'completed', result.failure?.message);
    assert.deepEqual(roles, ['reapproach', 'open-route', 'alternate-approach']);
    assert.equal(reviewCalls, allowCloudFrames ? 3 : 0);
    if (!allowCloudFrames) assert.equal(reads, 0);
    if (allowCloudFrames) {
      const first = result.attempts.find(a => a.trialReview)!;
      first.evidence = first.evidence.filter(e => e.kind !== 'video');
      const counts = summarizeStallTrials(result)[0]!;
      assert.equal(counts.recurred, 1);
      assert.equal(counts.inconclusive, 1);
    }
  }
});

test('report selection stops at two complete pairs, skips missing files and respects opt-out', async () => {
  const { selectInvestigationFrames } = await import('../../src/investigator/summaries.ts');
  const run = makeScoredFixtureRun({ scoredCount: 20, allowCloudFrames: true });
  let reads = 0;
  const loadFrame = async () => {
    if (++reads === 1) throw Error('Missing');
    return { mimeType: 'image/png' as const, base64: PNG_PIXEL_BASE64 };
  };
  const frames = await selectInvestigationFrames({ run, kinds: ['scored'], maxEventPairs: 99, loadFrame });
  assert.equal(reads, 6);
  assert.equal(frames.length, 4);
  for (const i of [0, 2]) assert.equal(frames[i]!.eventId, frames[i + 1]!.eventId);
  run.input.allowCloudFrames = false;
  assert.deepEqual(await selectInvestigationFrames({ run, kinds: ['scored'], loadFrame }), []);
  assert.equal(reads, 6);
});
