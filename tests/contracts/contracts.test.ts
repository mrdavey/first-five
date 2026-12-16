import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONTROLLER_BRIDGE_VERSION, DEFAULT_RUN_LIMITS, INPUT_LIMITS, assertCloudFramePolicy, createId,
  decisionDelays, inputTimings, timingSummary, gameActionSchema, getFollowUpBudget, getFollowUpRequests, getReportCoverage, getReportNextStep, isRecordId, modelOutputSchemas, normalizeRunInput,
  parseModelOutput, parseReportCorrection, requiresDeviceOnly, resolveReplayEvidence, validateReportDraft,
  validateScenarioBatch,
} from '../../src/contracts/index.ts';
import type { BridgeRequest, EventId, InferenceRequest, ReportCorrectionFeedback } from '../../src/contracts/index.ts';
import { PROGRESSION_EXAMPLE, COMBINED_INPUT_EXAMPLE, REPEATED_CONTROL_EXAMPLE, RUN_EXAMPLES, SECOND_FOLLOW_UP_EXAMPLE } from '../../src/contracts/examples.ts';
import { z } from 'zod';

test('accepts URL-only localhost and public games, with configurable attempt budgets', () => {
  assert.deepEqual(normalizeRunInput({ gameUrl: ' http://localhost:4173 ' }), {
    input: { gameUrl: 'http://localhost:4173/', mode: 'progression', allowCloudFrames: true },
    limits: { ...DEFAULT_RUN_LIMITS, maxDecisionsPerAttempt: 100, maxAttemptMs: 300_000 },
  });
  assert.deepEqual(normalizeRunInput({
    gameUrl: 'https://games.example/play?mode=two#game', mode: 'scenarios',
    instructions: ' Arrow keys to move ',
    allowCloudFrames: true,
    limits: { scoredAttempts: 400 },
  }), {
    input: {
      gameUrl: 'https://games.example/play?mode=two#game', mode: 'scenarios',
      instructions: 'Arrow keys to move',
      allowCloudFrames: true,
    },
    limits: { ...DEFAULT_RUN_LIMITS, scoredAttempts: 400 },
  });
  assert.equal(normalizeRunInput({ gameUrl: 'https://game.test', allowCloudFrames: false }).input.allowCloudFrames, false);
  for (const gameUrl of ['/game', 'http:game', 'file:///tmp/game.html', 'https://me:secret@example.com']) {
    assert.throws(() => normalizeRunInput({ gameUrl }));
  }
  for (const concurrency of [1, 5, 30, 2000, 'auto']) {
    assert.equal(normalizeRunInput({ gameUrl: 'https://games.example/', limits: { concurrency } }).limits.concurrency, concurrency);
  }
  for (const concurrency of [0, -2, 1.5, '5', null, Infinity]) {
    assert.throws(() => normalizeRunInput({ gameUrl: 'https://games.example/', limits: { concurrency } }));
  }
  for (const scoredAttempts of [0, 1_001, 2.5]) {
    assert.throws(() => normalizeRunInput({ gameUrl: 'https://games.example/', limits: { scoredAttempts } }));
  }
  for (const maxFollowUps of [0, 1, 3, 20]) {
    assert.equal(normalizeRunInput({ gameUrl: 'https://games.example/', limits: { maxFollowUps } }).limits.maxFollowUps, maxFollowUps);
  }
  for (const maxFollowUps of [-1, 0.5, 21, '3']) {
    assert.throws(() => normalizeRunInput({ gameUrl: 'https://games.example/', limits: { maxFollowUps } }));
  }
});

test('IDs carry their record kind and do not change across serialization', () => {
  const kinds = ['run', 'scenario', 'attempt', 'action', 'event', 'observation', 'evidence'] as const;
  for (const kind of kinds) {
    const id = createId(kind);
    assert.match(id, new RegExp(`^${kind}_[a-f0-9-]{36}$`));
    assert.equal(isRecordId(kind, id), true);
    assert.notEqual(id, createId(kind));
  }
  assert.equal(isRecordId('evidence', 'evidence_../video'), false);
  assert.equal(isRecordId('evidence', 'event_help_close'), false);
  const request: BridgeRequest = {
    version: CONTROLLER_BRIDGE_VERSION,
    method: 'closeAttempt',
    args: ['attempt_example'],
  };
  assert.deepEqual(JSON.parse(JSON.stringify(request)), request);
  assert.deepEqual(JSON.parse(JSON.stringify(RUN_EXAMPLES.completed)), RUN_EXAMPLES.completed);
  assert.equal(JSON.parse(JSON.stringify(RUN_EXAMPLES.stopped)).metrics.elapsedMs, 10_000);
});

test('accepts bounded input and rejects browser commands or over-budget actions', () => {
  for (const action of [
    { type: 'key', key: 'ArrowRight', holdMs: INPUT_LIMITS.holdMs },
    { type: 'click', x: 0, y: 1, button: 'right' },
    { type: 'click', x: 0.3, y: 0.6, holdMs: INPUT_LIMITS.holdMs },
    { type: 'scroll', x: 0.5, y: 0.5, deltaX: -INPUT_LIMITS.scrollPx, deltaY: 0 },
    { type: 'wait', durationMs: INPUT_LIMITS.waitMs },
  ]) {
    assert.deepEqual(gameActionSchema.parse(action), action);
  }
  for (const action of [
    { type: 'key', key: 'Control+L' },
    { type: 'key', key: 'ArrowRight', holdMs: 1_000 },
    { type: 'click', x: -0.01, y: Infinity },
    { type: 'click', x: 0.3, y: 0.6, holdMs: INPUT_LIMITS.holdMs + 1 },
    { type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 1_201 },
    { type: 'wait', durationMs: 2_001 },
    { type: 'goto', url: 'https://example.org' },
    { type: 'click', x: 0.3, y: 0.4, selector: '#close' },
  ]) {
    assert.throws(() => gameActionSchema.parse(action));
  }
});

test('checks game decisions and distinct scored plans from untrusted model output', () => {
  const decision = {
    type: 'act', action: { type: 'key', key: 'a' },
    expectedChange: 'Move left', previousObservedChange: 'The board opened.',
  };
  assert.deepEqual(parseModelOutput('play', decision), decision);
  assert.throws(() => parseModelOutput('play', { ...decision, expectedChange: ' ' }));
  assert.deepEqual(parseModelOutput('play', { type: 'finish', outcome: 'loss', detail: 'Game over.' }),
    { type: 'finish', outcome: 'loss', detail: 'Game over.' });
  assert.equal(parseModelOutput('follow-up', null), null);
  const question = { description: 'Dismiss Help with Escape', observableOutcome: 'The board returns.',
    rationale: 'The Close button left Help open.', basisAttemptId: 'attempt_help', basisEventId: 'event_help_close' };
  assert.deepEqual(parseModelOutput('follow-up', question), question);
  assert.throws(() => parseModelOutput('follow-up', { ...question, basisEventId: 'action_help_close' }));

  const drafts = [
    { description: 'Open   Help', observableOutcome: 'Help is visible.' },
    { description: 'Close Help', observableOutcome: 'The board is visible.' },
  ];
  assert.deepEqual(validateScenarioBatch(drafts, 2), drafts);
  assert.throws(() => validateScenarioBatch(drafts, 20), /Expected 20/);
  assert.throws(() => validateScenarioBatch([...drafts, {
    description: ' open help ', observableOutcome: 'Visible instructions.',
  }], 3), /must be distinct/);
  for (const schema of Object.values(modelOutputSchemas)) {
    assert.doesNotThrow(() => z.toJSONSchema(schema));
  }
});

test('only sends image inputs through an authorized cloud route', () => {
  const image = { mimeType: 'image/png', base64: 'YWJj' } as const;
  const knowledge = RUN_EXAMPLES.planning.knowledge!;
  const play: InferenceRequest = {
    purpose: 'play', route: 'device-preferred', allowCloudFrames: false,
    input: {
      scenario: { description: 'Click Help', observableOutcome: 'Help opens' },
      image, history: [],
    },
  };
  assert.equal(requiresDeviceOnly(play), true);
  assert.equal(requiresDeviceOnly({ ...play, allowCloudFrames: true }), false);
  const report: InferenceRequest = {
    purpose: 'report', route: 'cloud-only', allowCloudFrames: false,
    input: {
      knowledge, coverage: getReportCoverage(RUN_EXAMPLES.reporting), attempts: [],
      frames: [{ eventId: 'event_help_close', when: 'before', image }],
    },
  };
  assert.throws(() => assertCloudFramePolicy(report), /not authorized/);
  assert.doesNotThrow(() => assertCloudFramePolicy({ ...report, allowCloudFrames: true }));
  assert.doesNotThrow(() => assertCloudFramePolicy({ ...report, input: { ...report.input, frames: [] } }));
});

test('resolves action citations to paired frames and the same attempt video', () => {
  const run = RUN_EXAMPLES.completed;
  const replay = resolveReplayEvidence(run, 'event_help_close');
  assert.equal(replay?.event.videoOffsetMs, 1_000);
  assert.equal(replay?.before.id, 'evidence_help_before');
  assert.equal(replay?.after.id, 'evidence_help_after');
  assert.equal(replay?.video.id, 'evidence_help_video');
  assert.equal(resolveReplayEvidence(run, 'event_unknown'), null);
  const incomplete = structuredClone(run);
  const attempt = incomplete.attempts.find(({ id }) => id === 'attempt_help')!;
  attempt.evidence = attempt.evidence.filter(({ id }) => id !== 'evidence_help_after');
  assert.equal(resolveReplayEvidence(incomplete, 'event_help_close'), null);

  const { summary, findings, leads, limitations } = run.report!;
  const draft = { summary, findings, leads, limitations };
  assert.deepEqual(validateReportDraft(run, draft), draft);
  assert.throws(() => validateReportDraft(incomplete, draft), /no replay evidence/);
  for (const eventIds of [['event_missing'], ['event_help_close', 'event_help_close']] satisfies EventId[][]) {
    assert.throws(() => validateReportDraft(run, { ...draft, findings: [{ ...findings[0], eventIds }] }));
  }
  assert.throws(() => validateReportDraft(run, { ...draft, findings: Array(4).fill(findings[0]) }));
  assert.deepEqual(validateReportDraft(run, { ...draft, findings: [] }).findings, []);
});

test('publishes consistent phase snapshots and counts recorded outcomes separately', () => {
  for (const [phase, record] of Object.entries(RUN_EXAMPLES)) assert.equal(record.phase, phase);
  assert.deepEqual(getReportCoverage(RUN_EXAMPLES.completed), {
    discoveryAttempts: 2, scoredAttempts: 2, followUpAttempts: 1, stopReasons: { completed: 4, loss: 1 },
  });
  assert.deepEqual(getReportCoverage(RUN_EXAMPLES.stopped), {
    discoveryAttempts: 2, scoredAttempts: 1, followUpAttempts: 0, stopReasons: { completed: 2, cancelled: 1 },
  });
});

test('report retries resume from saved investigation checkpoints without replaying games', () => {
  assert.equal(getReportNextStep(RUN_EXAMPLES.scored), null);
  assert.equal(getReportNextStep(RUN_EXAMPLES.stopped), null);
  assert.equal(getReportNextStep(RUN_EXAMPLES.investigating), 'request-follow-up');
  assert.equal(getReportNextStep(RUN_EXAMPLES['follow-up']), 'run-follow-up');
  assert.equal(getReportNextStep(RUN_EXAMPLES.reporting), 'synthesize');
  assert.equal(getReportNextStep(RUN_EXAMPLES.failed), 'synthesize');
  assert.equal(getReportNextStep(RUN_EXAMPLES.completed), 'done');

  const skipped = { ...RUN_EXAMPLES.investigating, followUp: { status: 'skipped', reason: 'No lead.' } } as const;
  assert.equal(getReportNextStep(skipped), 'synthesize');

  const followUp = RUN_EXAMPLES['follow-up'].followUp;
  const attempts = RUN_EXAMPLES.reporting.attempts;
  assert.equal(getReportNextStep({ ...RUN_EXAMPLES.reporting, followUp }), 'synthesize');
  assert.equal(getReportNextStep({ ...RUN_EXAMPLES.reporting, attempts: attempts.slice(0, -1) }), null);
  assert.equal(getReportNextStep({ ...RUN_EXAMPLES.reporting, followUp: { status: 'pending' } }), null);
  assert.equal(getReportNextStep({ ...RUN_EXAMPLES.investigating, attempts: attempts.slice(1, -1) }), null);
  const partial = { ...attempts.at(-1)!, outcome: undefined };
  const interrupted = { ...RUN_EXAMPLES['follow-up'], attempts: [...attempts.slice(0, -1), partial] };
  assert.equal(getReportNextStep(interrupted), 'recover-follow-up');
  assert.equal(getReportNextStep({ ...interrupted, attempts: [...interrupted.attempts, partial] }), null);
  assert.equal(getReportNextStep({ ...interrupted, attempts: [...interrupted.attempts, attempts.at(-1)!] }), null);
  assert.equal(getReportNextStep({ ...interrupted, phase: 'stopped' }), null);
  assert.equal(getReportNextStep({
    ...RUN_EXAMPLES.reporting, followUp, attempts: [...attempts.slice(0, -1), partial],
  }), null);
});

test('counts reservations across retries and only reopens an investigation with budget remaining', () => {
  const run = SECOND_FOLLOW_UP_EXAMPLE;
  const [first, second] = getFollowUpRequests(run);
  assert.ok(first && second);
  assert.equal(getReportNextStep(run), 'run-follow-up');
  assert.equal(getReportCoverage(run).followUpAttempts, 1);
  assert.equal(getFollowUpBudget(RUN_EXAMPLES.reporting), 1);
  assert.equal(getReportNextStep({ ...RUN_EXAMPLES.investigating,
    limits: { ...run.limits, maxFollowUps: 0 } }), 'synthesize');

  const result = { ...run.attempts.at(-1)!, id: second.attemptId, scenarioId: second.scenario.id };
  const played = { ...run, attempts: [...run.attempts, result] };
  assert.equal(getReportCoverage(played).followUpAttempts, 2);
  assert.equal(getReportNextStep(played), 'request-follow-up');
  assert.equal(getReportNextStep({ ...played, limits: { ...run.limits, maxFollowUps: 2 } }), 'synthesize');
  assert.equal(getReportNextStep({ ...played, phase: 'reporting' }), 'synthesize');
  assert.equal(getReportNextStep({ ...played, phase: 'failed',
    failure: { stage: 'report', retryable: true, message: 'Cloud timed out' } }), 'synthesize');
  assert.equal(getReportNextStep({ ...played, phase: 'failed',
    failure: { stage: 'investigation', retryable: true, message: 'Cloud timed out' } }), 'request-follow-up');

  const next = { ...played, followUpHistory: [first, second], followUp: { status: 'pending' } as const };
  assert.equal(getReportNextStep(next), 'request-follow-up');
  assert.equal(getReportNextStep({ ...next, followUp: { status: 'skipped', reason: 'No new lead.' } }), 'synthesize');
  assert.equal(getReportNextStep({ ...played, limits: { ...run.limits, maxFollowUps: 1 } }), null);
  assert.equal(getReportNextStep({ ...run, followUpHistory: [first, first] }), null);
  assert.equal(getReportNextStep({ ...run, followUpHistory: [second] }), null);
  assert.equal(getReportNextStep({ ...run, attempts: run.attempts.filter(a => a.id !== first.attemptId) }), null);
  assert.equal(getReportNextStep({ ...run, attempts: [...run.attempts, { ...result, scenarioId: first.scenario.id }] }), null);
});

test('validates shared report correction feedback and rejects untyped or out-of-range retries', () => {
  const valid: ReportCorrectionFeedback = {
    attempt: 1,
    maxAttempts: 2,
    error: 'Previous report reply failed validation: Report event has no replay evidence: event_missing.',
    rejectedEventIds: ['attempt_help', 'event_missing'],
    eligibleEventIds: ['event_help_close', 'event_help_repeat_close'],
  };
  assert.deepEqual(parseReportCorrection(valid), valid);
  assert.deepEqual(parseReportCorrection({ ...valid, rejectedEventIds: [], eligibleEventIds: [] }), {
    ...valid,
    rejectedEventIds: [],
    eligibleEventIds: [],
  });

  for (const invalid of [
    'invalid-citations',
    { ...valid, attempt: 0 },
    { ...valid, attempt: 3, maxAttempts: 2 },
    { ...valid, error: '   ' },
    { ...valid, eligibleEventIds: ['attempt_help'] },
  ]) {
    assert.throws(() => parseReportCorrection(invalid));
  }
});

test('learned moves have distinct bounded labels and executable inputs', () => {
  const moves = [{ input: 'ArrowRight', label: 'Move right', expectedChange: 'The tile moves right.' }];
  assert.deepEqual(parseModelOutput('learn-moves', moves), moves);
  for (const extra of [
    { ...moves[0], label: 'Review' },
    { ...moves[0], label: moves[0]!.label.toUpperCase() },
    { ...moves[0], label: 'Other', action: { type: 'key', key: 'Control+L' } },
  ]) assert.throws(() => parseModelOutput('learn-moves', [...moves, extra]));
  assert.equal(requiresDeviceOnly({
    purpose: 'learn-moves', route: 'device-preferred', allowCloudFrames: true,
    input: { controls: ['right'], candidates: [] },
  }), true);
});

test('progression defaults, explicit budgets and checkpoint references survive storage', async () => {
  const { PROGRESSION_EXAMPLE } = await import('../../src/contracts/examples.ts');
  const input = { gameUrl: 'http://localhost:4173', mode: 'progression' };
  const defaults = normalizeRunInput(input);
  assert.equal(defaults.limits.maxDecisionsPerAttempt, 100);
  assert.equal(defaults.limits.maxAttemptMs, 300_000);
  assert.equal(normalizeRunInput({ ...input, limits: { maxDecisionsPerAttempt: 10 } }).limits.maxDecisionsPerAttempt, 10);
  const attempt = structuredClone(PROGRESSION_EXAMPLE);
  assert.ok(attempt.observations.some(o => o.id === attempt.checkpoint?.observationId));
  assert.ok(attempt.learnedFrom?.includes('attempt_controls'));
});

test('discovery accepts new keyboard bindings, pointer-only knowledge and older summaries', () => {
  const knowledge = { controls: ['Strike a note.'], objectives: [], triedPaths: [], limitations: [] };
  for (const value of [knowledge, { ...knowledge, keys: ['j', ';'] }, { ...knowledge, keys: [] }]) {
    assert.deepEqual(parseModelOutput('discovery', value), value);
  }
});

test('bounds simultaneous gameplay keys and preserves old single-key actions', () => {
  assert.deepEqual(gameActionSchema.parse(COMBINED_INPUT_EXAMPLE), COMBINED_INPUT_EXAMPLE);
  assert.deepEqual(gameActionSchema.parse({ type: 'key', key: 's' }), { type: 'key', key: 's' });
  for (const override of [{ holdMs: undefined }, { holdMs: INPUT_LIMITS.holdMs + 1 }, { key: 'Shift' }, { withKey: 'Meta' }]) {
    assert.equal(gameActionSchema.safeParse({ ...COMBINED_INPUT_EXAMPLE, ...override }).success, false);
  }
});

test('sparse and full replay indexes agree on duplicate, missing and foreign evidence', async () => {
  const { buildReplayIndex } = await import('../../src/contracts/index.ts');
  const run = structuredClone(RUN_EXAMPLES.completed);
  const source = run.attempts.find(a => a.id === 'attempt_help')!;
  const event = source.events[0]!;
  const valid = { ...event, id: 'event_valid' as const };
  source.events.push(valid);
  // A duplicate from an ineligible discovery attempt must also invalidate the scored event.
  run.attempts[0]!.events.push({ ...event, result: 'failed' });
  const sourceVideo = source.evidence.find(f => f.kind === 'video')!;
  const videoLess = { ...source, id: 'attempt_new' as const,
    evidence: [...source.evidence.filter(f => f.kind === 'frame').map(f => ({ ...f, attemptId: 'attempt_new' as const })), sourceVideo],
    events: [{ ...event, id: 'event_foreign' as const }] };
  run.attempts.push(videoLess);
  const requested = new Set<EventId>([event.id, valid.id, 'event_foreign', 'event_missing']);
  const full = buildReplayIndex(run), sparse = buildReplayIndex(run, requested);
  for (const id of requested) assert.deepEqual(full.get(id), sparse.get(id));
  assert.equal(sparse.size, 3);
  assert.equal(sparse.get(event.id), null);
  assert.equal(sparse.get('event_foreign'), null);
  assert.equal(sparse.get(valid.id)?.event, valid);
});

test('the optional report brief preserves old reports and requires only on-device inference', async () => {
  const { REPORT_BRIEF_EXAMPLE, RUN_EXAMPLES } = await import('../../src/contracts/examples.ts');
  const { parseModelOutput, requiresDeviceOnly } = await import('../../src/contracts/index.ts');
  assert.equal(RUN_EXAMPLES.completed.report?.brief, undefined);
  assert.equal(REPORT_BRIEF_EXAMPLE.inference?.source, 'device');
  assert.equal(requiresDeviceOnly({ purpose: 'report-brief', route: 'device-preferred', allowCloudFrames: false,
    input: { tested: ['Used the menu'], issues: ['Menu stayed open'], nextAction: ['Repeat the click'] } }), true);
  assert.throws(() => parseModelOutput('report-brief', { tested: 'Finished all levels', issues: -1, nextAction: 0 }));
});

test('conditional action lessons point to both playable frames of their original input', () => {
  const saved = structuredClone(RUN_EXAMPLES.completed);
  const attempt = structuredClone(PROGRESSION_EXAMPLE);
  saved.attempts = [attempt];
  const lesson = attempt.actionLessons![0]!;
  const replay = resolveReplayEvidence(saved, lesson.eventId);
  assert.equal(replay?.event.beforeObservationId, lesson.beforeObservationId);
  assert.equal(replay?.event.afterObservationId, lesson.afterObservationId);
  assert.equal(replay?.before.attemptId, attempt.id);
  assert.equal(replay?.after.attemptId, attempt.id);
});

test('a saved repeated click keeps its own measured delay without counting another model generation', () => {
  const attempt = structuredClone(PROGRESSION_EXAMPLE);
  const first = attempt.events[0]!;
  first.id = 'event_first_lamp';
  first.decisionNumber = 1;
  first.targetCaption = 'Lamp A';
  first.action = { type: 'click', x: .3, y: .2 };
  attempt.events.push({ ...first, ...REPEATED_CONTROL_EXAMPLE, id: 'event_second_lamp', actionId: 'action_second_lamp',
    beforeObservationId: first.afterObservationId!, afterObservationId: 'observation_next_path', decisionNumber: 2, observationToInputMs: 87 });
  const saved = JSON.parse(JSON.stringify(attempt)) as typeof attempt;
  const delays = decisionDelays(saved);
  assert.deepEqual(delays.inferenceMs, [first.inference.durationMs]);
  assert.deepEqual(delays.rule, [87]);
  assert.equal(saved.events[1]!.learnedFromEvent, saved.events[0]!.id);
});

test('input timing separates the actual player from review and ignores stale and repeated inputs', () => {
  const attempt = structuredClone(PROGRESSION_EXAMPLE);
  const event = { ...attempt.events[0]!, decisionNumber: 1, observationToInputMs: 200,
    inference: { model: 'choice', source: 'cloud', route: 'decision-preferred', playMode: 'decision', durationMs: 170 } } as const;
  attempt.events = [
    { ...event, result: 'stale', observationToInputMs: 5000 },
    { ...event, action: { type: 'wait', durationMs: 100 } },
    event, { ...event, observationToInputMs: 999 },
    { ...event, decisionNumber: 2, observationToInputMs: 830,
      inference: { ...event.inference, model: 'full', playMode: 'review' } },
    { ...event, decisionNumber: 3, observationToInputMs: -10 },
    { ...event, decisionNumber: 3, observationToInputMs: 30 },
  ];
  assert.deepEqual(inputTimings([attempt, { ...attempt, events: [{ ...event, observationToInputMs: 81 }] }]), [
    { label: 'choice · cloud · decision', samples: 2, median: 140.5, p95: 200 },
    { label: 'full · cloud · review', samples: 1, median: 830, p95: 830 },
  ]);
  assert.deepEqual(timingSummary([]), { samples: 0, median: null, p95: null });
  assert.deepEqual(decisionDelays(attempt).model, [200, 830]);
});

test('frame comparisons keep an explicit inconclusive outcome and reuse the saved trial assignment', async () => {
  const { STALL_CONTROL_TRIAL } = await import('../../src/contracts/examples.ts');
  assert.deepEqual(JSON.parse(JSON.stringify(STALL_CONTROL_TRIAL)), { basisAttemptId: 'attempt_travel', role: 'open-route' });
  const reply = { state: 'uncertain', observation: 'The landmark was out of view.',
    nextExperiment: 'Approach it from another side.', comparison: 'inconclusive' };
  assert.deepEqual(parseModelOutput('review-progress', reply), reply);
  assert.throws(() => parseModelOutput('review-progress', { ...reply, comparison: 'confirmed' }));
});

test('independent goals require their own paired key or matching failure even after reopening', async () => {
  const { evaluateObjectives } = await import('../../src/contracts/index.ts');
  const run = structuredClone(RUN_EXAMPLES.reporting);
  const first = run.attempts.at(-2)!, repeat = run.attempts.at(-1)!;
  const one = run.scenarios.find(s => s.id === first.scenarioId)!;
  const two = run.scenarios.find(s => s.id === repeat.scenarioId)!;
  one.observableOutcome = two.observableOutcome;
  one.targetKey = two.targetKey = 'Shift';
  first.observations[1]!.result = { kind: 'completed', summary: 'You win!' };
  const event = repeat.events[0]!;
  event.action = { type: 'key', key: 'Shift' };
  event.playState = 'gameplay';
  assert.deepEqual(evaluateObjectives(JSON.parse(JSON.stringify(run))).slice(-2).map(a => a.status), ['untested', 'answered']);
  event.result = 'stale';
  assert.equal(evaluateObjectives(run).at(-1)!.status, 'untested');
  event.result = 'applied';
  two.requirement = 'reproduction';
  two.revisitOf = first.id;
  first.observations[1]!.visibleFailure = 'Transfer failed.';
  assert.equal(evaluateObjectives(run).at(-1)!.status, 'inconclusive');
  repeat.observations[1]!.visibleFailure = 'Transfer failed.';
  assert.deepEqual(evaluateObjectives(run).at(-1)!.eventIds, [event.id]);
  repeat.evidence = repeat.evidence.filter(e => e.kind !== 'video');
  assert.equal(evaluateObjectives(run).at(-1)!.status, 'inconclusive');
});

test('only shared runs opt into the selected Decision 2 interval and retain metered input on save', async () => {
  const { DECISIONS_EXAMPLE } = await import('../../src/contracts/examples.ts');
  const { input } = DECISIONS_EXAMPLE;
  assert.deepEqual(normalizeRunInput(input).input, input);
  assert.equal(normalizeRunInput({ ...input, decisionIntervalMs: 1000 }).input.decisionIntervalMs, 1000);
  assert.throws(() => normalizeRunInput({ ...input, decisionIntervalMs: 100 }));
  assert.equal(normalizeRunInput({ ...input, allowCloudFrames: false }).input.decisionIntervalMs, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(DECISIONS_EXAMPLE)).metrics.decisions, DECISIONS_EXAMPLE.metrics!.decisions);
});
