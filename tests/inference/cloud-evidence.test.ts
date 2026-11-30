import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FirebaseApp } from 'firebase/app';
import type { AttemptSummary, InvestigationInput, ReportCorrectionFeedback } from '../../src/contracts/index.ts';
import {
  FirebaseInferenceAdapter, type FirebaseAIBinding, type ModelPart,
} from '../../src/inference/index.ts';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { buildInvestigationInput, buildSynthesisInput } from '../../src/investigator/summaries.ts';

function captureCloudRequests() {
  const calls: ModelPart[][] = [];
  const binding: FirebaseAIBinding = {
    modes: { ONLY_IN_CLOUD: 'cloud', ONLY_ON_DEVICE: 'device', PREFER_ON_DEVICE: 'prefer' },
    initializeApp: () => ({} as FirebaseApp),
    initializeAppCheck() {},
    createAI: () => ({}),
    createModel(_ai, params) {
      assert.equal(params.mode, 'cloud');
      return {
        async initializeDeviceModel() { assert.fail('Unexpected device model initialization'); },
        async generateContent(parts) {
          calls.push(parts);
          return { response: { inferenceSource: 'in_cloud', text: () => 'null' } };
        },
      };
    },
  };
  const adapter = new FirebaseInferenceAdapter({
    binding, config: { apiKey: 'test', appId: 'test', projectId: 'test', authDomain: 'test' },
  });
  return { adapter, calls };
}

function scoredAttempt(index: number, actionCount: number): AttemptSummary {
  return {
    attemptId: `attempt_scored_${index}`,
    scenarioId: `scenario_path_${index}`,
    kind: 'scored',
    description: `Try crossing bridge ${index} after opening the inventory.`,
    observableOutcome: `The bridge ${index} exit becomes reachable.`,
    observedOutcome: `The player crossed bridge ${index} and reached the exit.`,
    stopReason: 'completed',
    events: Array.from({ length: actionCount }, (_, step) => ({
      id: `event_${index}_step_${step}`,
      action: { type: 'click', x: (index + step) / 400, y: step / 20 },
      expectedChange: `Bridge ${index}, tile ${step} should light up.`,
      observedChange: `The player landed on tile ${step} of bridge ${index}.`,
      inference: { source: 'device', route: 'device-preferred', durationMs: 2 },
      result: 'applied',
    })),
  };
}

const followUp: AttemptSummary = {
  attemptId: 'attempt_6f0eb3dc-4546-48e8-bf67-87df25b07c8d',
  scenarioId: 'scenario_c39ede51-1f1e-4711-bbe0-1b98ad885fb6',
  kind: 'follow-up',
  description: 'Press ArrowRight twice followed by ArrowDown',
  observableOutcome: 'The player moves right twice and then down towards G.',
  observedOutcome: 'On-device model is unavailable. The screenshot was not sent to the cloud.',
  stopReason: 'model-error',
  events: [],
};

function campaign(attempts: AttemptSummary[]): InvestigationInput {
  const scoredAttempts = attempts.filter(({ kind }) => kind === 'scored').length;
  const followUpAttempts = attempts.length - scoredAttempts;
  return {
    knowledge: { controls: ['Click a tile'], objectives: ['Cross the bridge'], triedPaths: [], limitations: [] },
    coverage: {
      discoveryAttempts: 2, scoredAttempts, followUpAttempts,
      stopReasons: { completed: 2 + scoredAttempts, 'model-error': followUpAttempts },
    },
    attempts,
    eligibleEventIds: attempts.flatMap(({ events }) => events.map(({ id }) => id)),
    frames: [],
  };
}

function readEvidence(parts: ModelPart[]) {
  const part = parts.find(({ text }) => text?.startsWith('{') && text.includes('"attempts"'));
  assert.ok(part?.text, 'Cloud request must include a complete JSON evidence document');
  return JSON.parse(part.text);
}

function checkAttemptRecords(parts: ModelPart[], input: InvestigationInput) {
  const evidence = readEvidence(parts);
  assert.deepEqual(evidence.coverage, input.coverage);
  assert.equal(evidence.attempts.length, input.attempts.length);
  for (const [index, { events, ...metadata }] of input.attempts.entries()) {
    const actual = evidence.attempts[index];
    for (const [key, value] of Object.entries(metadata)) {
      assert.deepEqual(actual[key], value, `${metadata.attemptId}.${key}`);
    }
    assert.equal(actual.totalEvents, events.length);
    assert.ok(Array.isArray(actual.events));
    if (!events.length) assert.deepEqual(actual.events, []);
  }
  return evidence;
}

for (const purpose of ['follow-up', 'report'] as const) {
  test(`${purpose} sends complete revision 62-shaped evidence with exact action ownership and no images`, async () => {
    // Eight events in the first attempt also exercise the former six-event tail limit.
    const scored = Array.from({ length: 20 }, (_, index) =>
      scoredAttempt(index, index === 0 ? 8 : index < 12 ? 3 : 2));
    assert.equal(scored.flatMap(({ events }) => events).length, 57);
    const input = campaign(purpose === 'report' ? [...scored, followUp] : scored);
    const { adapter, calls } = captureCloudRequests();
    await adapter.generate({ purpose, route: 'cloud-only', allowCloudFrames: false, input });
    assert.equal(calls.length, 1);
    const parts = calls[0]!;
    assert.ok(parts.every((part) => Object.keys(part).length === 1 && typeof part.text === 'string'));
    const evidence = checkAttemptRecords(parts, input);
    for (const [index, attempt] of input.attempts.entries()) {
      const actual = evidence.attempts[index].events;
      assert.equal(actual.length, attempt.events.length);
      for (const [step, event] of attempt.events.entries()) {
        assert.equal(actual[step].id, event.id);
        assert.equal(actual[step].eligible, true);
        assert.deepEqual(actual[step].action, event.action);
        assert.equal(actual[step].expectedChange, event.expectedChange);
        assert.equal(actual[step].observedChange, event.observedChange);
        assert.equal(actual[step].result, event.result);
        assert.equal(actual[step].source, event.inference.source);
      }
    }
  });
}

test('cloud synthesis covers every scenario and the zero-action follow-up in a 300-attempt batch', async () => {
  const scored = Array.from({ length: 300 }, (_, index) => scoredAttempt(index, 20));
  const input = campaign([...scored, followUp]);
  const { adapter, calls } = captureCloudRequests();
  await adapter.generate({ purpose: 'report', route: 'cloud-only', allowCloudFrames: false, input });
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.every((part) => !part.inlineData));
  const evidence = checkAttemptRecords(calls[0]!, input);
  const eligibleIds = new Set(input.eligibleEventIds);
  let retained = 0;
  for (const [index, attempt] of scored.entries()) {
    const selected = evidence.attempts[index].events;
    assert.ok(selected.length > 0, `No action context for ${attempt.attemptId}`);
    const saved = new Map(attempt.events.map((event) => [event.id, event]));
    for (const action of selected) {
      const event = saved.get(action.id);
      assert.ok(event, `Unknown, duplicate, or misplaced action ${action.id}`);
      assert.equal(action.eligible, eligibleIds.has(event.id));
      assert.deepEqual(action.action, event.action);
      assert.equal(action.expectedChange, event.expectedChange);
      assert.equal(action.observedChange, event.observedChange);
      assert.equal(action.result, event.result);
      assert.equal(action.source, event.inference.source);
      saved.delete(event.id);
      retained++;
    }
  }
  assert.ok(retained < 6_000, 'The batch should exercise the request budget');
});

test('the full cloud report receives verified score coverage and replay-backed stalls with frame sharing off', async () => {
  const run = structuredClone(RUN_EXAMPLES.completed);
  run.input.allowCloudFrames = false;
  const session = run.attempts.find(a => a.id === 'attempt_help')!;
  for (const obs of session.observations) obs.result = { kind: 'loss', score: 120, summary: 'Game over. 120 points.' };
  const first = session.events[0]!;
  const second = { ...first, id: 'event_repeat_control' } as const;
  session.events.push(second);
  session.stallEvidence = { kind: 'control', keys: ['Close'], inputCount: 6, spanMs: 21_000,
    eventIds: [first.id, second.id, 'event_missing'] };
  const { input } = await buildSynthesisInput({ run, loadFrame: async () => assert.fail('Frames must stay local') });
  const { adapter, calls } = captureCloudRequests();
  await adapter.generate({ purpose: 'report', route: 'cloud-only', allowCloudFrames: false, input });
  const facts = readEvidence(calls[0]!).reportFacts;
  assert.deepEqual(facts.scoredRounds, { total: 2, wins: 0, losses: 1, unknown: 1, verifiedScores: 1,
    highestScore: 120, medianScore: 120, distribution: [{ label: '120', count: 1 }] });
  assert.equal(facts.totalStallSessions, 1);
  assert.equal(facts.suspectedStalls[0].attemptId, session.id);
  assert.deepEqual(facts.suspectedStalls[0].eventIds, [first.id, second.id]);
  assert.match(facts.suspectedStalls[0].observation, /6 clicks.*21 seconds/);
  assert.ok(calls[0]!.every(part => !part.inlineData));
  assert.equal((await buildInvestigationInput({ run })).reportFacts, undefined);
  await adapter.generate({ purpose: 'report', route: 'cloud-only', allowCloudFrames: false, input: { ...input,
    correction: { attempt: 1, maxAttempts: 1, error: 'Only one citation remains.', rejectedEventIds: [], eligibleEventIds: [first.id] } } });
  assert.deepEqual(readEvidence(calls[1]!).reportFacts.suspectedStalls, []);
});

test('only replay-verified actions are marked eligible, including when older callers omit eligibility', async () => {
  const input = campaign([scoredAttempt(1, 2)]);
  const [first, second] = input.attempts[0]!.events;
  const { adapter, calls } = captureCloudRequests();
  const request = { purpose: 'report', route: 'cloud-only', allowCloudFrames: false, input } as const;

  input.eligibleEventIds = [second!.id];
  await adapter.generate(request);
  delete input.eligibleEventIds;
  await adapter.generate(request);
  assert.equal(calls.length, 2);
  const flags = calls.map((parts) => readEvidence(parts).attempts[0].events.map(
    ({ id, eligible }: { id: string; eligible: boolean }) => [id, eligible],
  ));
  assert.deepEqual(flags, [
    [[first!.id, false], [second!.id, true]],
    [[first!.id, false], [second!.id, false]],
  ]);
});

test('each shared image follows its own event ID and before/after label', async () => {
  const input = campaign(Array.from({ length: 300 }, (_, index) => scoredAttempt(index, 20)));
  // Request late actions out of attempt order so a budget cannot silently orphan a frame.
  const owners = [299, 47, 102];
  const eventIds = owners.map((index) => input.attempts[index]!.events[16]!.id);
  for (const [index, eventId] of eventIds.entries()) {
    for (const when of ['before', 'after'] as const) {
      input.frames.push({
        eventId, when,
        image: { mimeType: 'image/png', base64: Buffer.from(`frame ${index} ${when}`).toString('base64') },
      });
    }
  }
  const { adapter, calls } = captureCloudRequests();
  await adapter.generate({ purpose: 'report', route: 'cloud-only', allowCloudFrames: true, input });
  assert.equal(calls.length, 1);
  const parts = calls[0]!;
  const evidence = checkAttemptRecords(parts, input);
  for (const index of owners.slice(0, 2)) {
    const event = input.attempts[index]!.events[16]!;
    assert.ok(evidence.attempts[index].events.some((action: { id: string }) => action.id === event.id));
  }
  const images = parts.flatMap(({ inlineData }, i) => inlineData
    ? [{ label: JSON.parse(parts[i - 1]!.text!), inlineData }] : []);
  assert.deepEqual(images, input.frames.slice(0, 4).map(({ eventId, when, image }) => ({
    label: { eventId, when },
    inlineData: { mimeType: image.mimeType, data: image.base64 },
  })));
});

function readCorrection(parts: ModelPart[]): ReportCorrectionFeedback {
  const header = parts[0]?.text ?? '';
  const marker = '\nCorrection: ';
  const index = header.indexOf(marker);
  assert.notEqual(index, -1, 'Expected structured Correction JSON in report prompt');
  return JSON.parse(header.slice(index + marker.length)) as ReportCorrectionFeedback;
}

test('a report correction carries the same complete evidence and offers only replayable outgoing IDs', async () => {
  const scored = scoredAttempt(0, 3);
  const [firstEvent, secondEvent, thirdEvent] = scored.events;
  const input: InvestigationInput = {
    ...campaign([scored, followUp]),
    // Mark only the first two outgoing events as replay-eligible; leave the third ineligible.
    eligibleEventIds: [firstEvent!.id, secondEvent!.id],
  };
  const correction: ReportCorrectionFeedback = {
    attempt: 1,
    maxAttempts: 2,
    error: 'Previous report reply failed validation: Report event is not in the eligible synthesis actions.',
    rejectedEventIds: ['attempt_scored_0', thirdEvent!.id],
    // Include an ineligible outgoing ID and an ID absent from outgoing evidence; adapter must filter both out.
    eligibleEventIds: [firstEvent!.id, secondEvent!.id, thirdEvent!.id, 'event_omitted_from_evidence'],
  };
  const request = { purpose: 'report', route: 'cloud-only', allowCloudFrames: false, input } as const;
  const { adapter, calls } = captureCloudRequests();
  await adapter.generate(request);
  await adapter.generate({ ...request, input: { ...input, correction } });
  assert.doesNotMatch(calls[0]![0]!.text!, /previous citations failed/i);
  assert.equal(calls[0]![0]!.text!.includes('\nCorrection: '), false);
  assert.match(calls[1]![0]!.text!, /Correction retry 1 of 2/i);
  assert.match(calls[1]![0]!.text!, /previous citations failed/i);
  assert.deepEqual(calls[1]!.slice(1), calls[0]!.slice(1));
  assert.ok(calls[1]!.every((part) => !part.inlineData));

  const parsedCorrection = readCorrection(calls[1]!);
  const evidence = readEvidence(calls[1]!);
  const outgoingReplayableIds = evidence.attempts.flatMap(
    (attempt: { events: Array<{ id: string; eligible: boolean }> }) =>
      attempt.events.filter((event) => event.eligible).map((event) => event.id),
  );
  assert.deepEqual(parsedCorrection, {
    attempt: 1,
    maxAttempts: 2,
    error: correction.error,
    rejectedEventIds: ['attempt_scored_0', thirdEvent!.id],
    eligibleEventIds: [firstEvent!.id, secondEvent!.id],
  });
  assert.deepEqual(parsedCorrection.eligibleEventIds, outgoingReplayableIds);

  await assert.rejects(
    () => adapter.generate({
      ...request,
      input: { ...input, correction: 'invalid-citations' as unknown as ReportCorrectionFeedback },
    }),
  );
});

test('large cloud evidence retains rare late behavior, exact framed actions and samples each timeline in chronological order', async () => {
  const { selectCloudEvidenceAttempts } = await import('../../src/contracts/index.ts');
  const attempts = Array.from({ length: 250 }, (_, i) => scoredAttempt(i, 100));
  for (const attempt of attempts) {
    for (const event of attempt.events) event.observedChange = 'The captured image differed from the previous frame.';
    attempt.events[81]!.observedChange = 'The reward chest did not open after taking the key.';
    attempt.events[99]!.observedChange = 'The title screen is visible.';
  }
  const input = campaign(attempts);
  const source = attempts[0]!.events[17]!;
  input.frames = [{ eventId: source.id, when: 'before', image: { mimeType: 'image/png', base64: 'AA==' } }];
  const selected = selectCloudEvidenceAttempts(input);
  assert.equal(selected.flatMap(a => a.events).length, 2000);
  assert.ok(selected[0]!.events.includes(source));
  for (const [index, attempt] of selected.entries()) {
    const positions = attempt.events.map(event => attempts[index]!.events.indexOf(event));
    assert.ok(positions.includes(81));
    assert.deepEqual(positions, [...new Set(positions)].sort((a, b) => a - b));
    for (const start of [0, 25, 50, 75]) {
      assert.ok(positions.some(position => position >= start && position < start + 25));
    }
  }
});
