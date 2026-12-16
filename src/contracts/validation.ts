import { z } from 'zod';
import { portableAssignmentSchema, portableDefaults, portableRunInput } from './portable.ts';
import { DEFAULT_ALLOW_CLOUD_FRAMES, DEFAULT_RUN_LIMITS, DISCOVERY_ATTEMPT_COUNT, MAX_RUN_LIMITS, getFollowUpBudget, getFollowUpRequests, isRecordId } from './records.ts';
import type { InferenceOutputs, InferenceRequest, ReportCorrectionFeedback } from './ports.ts';
import type {
  ActionEvent, AttemptRecord, EventId, EvidenceFile, GameAction, ReportCoverage,
  ReportDraft, RunInput, RunLimits, RunRecord,
} from './records.ts';

export const INPUT_LIMITS = { holdMs: 750, waitMs: 2_000, scrollPx: 1_200, motionMs: 2_000, samples: 60 } as const;
export const MAX_FINDINGS = 3;
export const MAX_INSTRUCTION_LENGTH = 8_000;

const text = z.string().trim().min(1).max(2_000);
const unit = z.number().min(0).max(1);
const motion = {
  x: unit, y: unit, toX: unit, toY: unit,
  durationMs: z.number().int().min(1).max(INPUT_LIMITS.motionMs),
  samples: z.number().int().min(1).max(INPUT_LIMITS.samples),
};
const hasDistance = (path: Extract<GameAction, { type: 'move' | 'drag' }>) => path.x !== path.toX || path.y !== path.toY;
const pixels = z.number().int().min(-INPUT_LIMITS.scrollPx).max(INPUT_LIMITS.scrollPx);
const gameKey = z.string().regex(/^(?:[a-zA-Z0-9.,;'/\x60=\[\]\\-]|Arrow(?:Up|Down|Left|Right)|Space|Enter|Escape|Tab|Backspace|Delete|Shift|Home|End|PageUp|PageDown)$/);

export const gameActionSchema: z.ZodType<GameAction> = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('key'), key: gameKey, withKey: gameKey.optional(), holdMs: z.number().int().min(1).max(INPUT_LIMITS.holdMs).optional(),
  }).refine(a => !a.withKey || (a.withKey.toLowerCase() !== a.key.toLowerCase() && !!a.holdMs),
    'Simultaneous keys require two distinct keys and a bounded hold.'),
  z.strictObject({
    type: z.literal('click'), x: unit, y: unit, button: z.enum(['left', 'middle', 'right']).optional(),
    holdMs: z.number().int().min(1).max(INPUT_LIMITS.holdMs).optional(),
  }),
  z.strictObject({ type: z.literal('scroll'), x: unit, y: unit, deltaX: pixels, deltaY: pixels }),
  z.strictObject({ type: z.literal('move'), ...motion }).refine(hasDistance, 'Choose distinct endpoints.'),
  z.strictObject({ type: z.literal('drag'), ...motion, button: z.enum(['left', 'middle', 'right']).optional() })
    .refine(hasDistance, 'Choose distinct endpoints.'),
  z.strictObject({
    type: z.literal('wait'), durationMs: z.number().int().min(1).max(INPUT_LIMITS.waitMs),
  }),
]);

export const gameUrlSchema = z.string().trim().max(4_096).transform((value, ctx) => {
  const url = URL.parse(value);
  if (!/^https?:\/\//i.test(value) || !url || url.username || url.password) {
    ctx.addIssue({ code: 'custom', message: 'Enter an HTTP or HTTPS game URL without credentials.' });
    return z.NEVER;
  }
  return url.href;
});

const runInputSchema: z.ZodType<RunInput> = z.strictObject({
  gameUrl: gameUrlSchema,
  sound: z.boolean().optional(),
  mode: z.enum(['progression', 'scenarios', 'independent', 'directed']).optional(),
  portable: portableAssignmentSchema.optional(),
  allowCloudText: z.boolean().optional(),
  instructions: z.string().trim().max(MAX_INSTRUCTION_LENGTH).optional(),
  allowCloudFrames: z.boolean().optional(),
  decisionIntervalMs: z.union([z.literal(500), z.literal(1000)]).optional(),
  limits: z.strictObject({
    concurrency: z.union([z.literal('auto'), z.number().int().positive()]).optional(),
    scoredAttempts: z.number().int().min(1).max(MAX_RUN_LIMITS.scoredAttempts).optional(),
    maxFollowUps: z.number().int().min(0).max(MAX_RUN_LIMITS.maxFollowUps).optional(),
    maxDecisionsPerAttempt: z.number().int().min(1).max(600).optional(),
    maxInputsPerAttempt: z.number().int().positive().max(1200).optional(),
    maxStartupMs: z.number().int().positive().max(120_000).optional(),
    maxAttemptMs: z.number().int().min(1).max(MAX_RUN_LIMITS.maxAttemptMs).optional(),
  }).optional(),
});

export function normalizeRunInput(value: unknown): Pick<RunRecord, 'input' | 'limits'> {
  const { gameUrl, sound, mode, instructions, allowCloudFrames, allowCloudText, decisionIntervalMs, limits, portable } = runInputSchema.parse(value);
  if (portable || mode === 'independent' || mode === 'directed') {
    const request = portable?.request;
    const trialMode = request?.mode ?? mode;
    if (!trialMode || (mode && mode !== trialMode) || (trialMode === 'directed' && !portable?.test.playerBrief) || instructions) {
      throw Error('Independent play uses a neutral objective. Directed play requires an approved player brief.');
    }
    const sealedLimits = portable ? portableRunInput(portable).limits : undefined;
    if (request && (gameUrl !== gameUrlSchema.parse(request.gameUrl) ||
        (allowCloudText !== undefined && allowCloudText !== request.permissions.cloudText) ||
        (allowCloudFrames !== undefined && allowCloudFrames !== request.permissions.cloudFrames) ||
        (decisionIntervalMs !== undefined && decisionIntervalMs !== request.decisionIntervalMs) ||
        Object.entries(limits ?? {}).some(([key, val]) => val !== sealedLimits?.[key as keyof RunLimits]))) {
      throw Error('Run settings conflict with the approved request.');
    }
    const settings = sealedLimits ?? limits;
    if (settings?.maxFollowUps) throw Error('Independent play does not support follow-ups.');
    const frames = request?.permissions.cloudFrames ?? allowCloudFrames ?? false;
    const shareText = request?.permissions.cloudText ?? allowCloudText ?? false;
    const interval = request?.decisionIntervalMs ?? decisionIntervalMs;
    if (interval && (!frames || !shareText || request?.player.route === 'device-only')) throw Error('Shared decisions require permission to send text and frames.');
    return {
      input: { gameUrl, mode: trialMode, allowCloudFrames: frames, allowCloudText: shareText,
        ...(portable ? { portable } : {}), ...(sound !== undefined ? { sound } : {}), ...(interval ? { decisionIntervalMs: interval } : {}) },
      limits: { ...portableDefaults, ...settings },
    };
  }
  if ((limits?.maxDecisionsPerAttempt ?? 0) > MAX_RUN_LIMITS.maxDecisionsPerAttempt || limits?.maxInputsPerAttempt || limits?.maxStartupMs) {
    throw Error('Extended budgets require independent or directed play.');
  }
  const resolved: RunLimits = {
    concurrency: limits?.concurrency ?? DEFAULT_RUN_LIMITS.concurrency,
    scoredAttempts: limits?.scoredAttempts ?? DEFAULT_RUN_LIMITS.scoredAttempts,
    maxFollowUps: limits?.maxFollowUps ?? DEFAULT_RUN_LIMITS.maxFollowUps,
    maxDecisionsPerAttempt: limits?.maxDecisionsPerAttempt ?? (mode !== 'scenarios' ? 100 : DEFAULT_RUN_LIMITS.maxDecisionsPerAttempt),
    maxAttemptMs: limits?.maxAttemptMs ?? (mode !== 'scenarios' ? 300_000 : DEFAULT_RUN_LIMITS.maxAttemptMs),
  };
  return {
    input: { gameUrl, ...(sound !== undefined ? { sound } : {}), mode: mode ?? 'progression', allowCloudFrames: allowCloudFrames ?? DEFAULT_ALLOW_CLOUD_FRAMES,
      ...(allowCloudText !== undefined ? { allowCloudText } : {}),
      ...(allowCloudFrames !== false && decisionIntervalMs ? { decisionIntervalMs } : {}), ...(instructions ? { instructions } : {}) },
    limits: resolved,
  };
}

const scenario = z.strictObject({ description: text, observableOutcome: text });
const eventId = z.templateLiteral(['event_', z.string()])
  .refine((value) => isRecordId('event', value), 'Invalid event ID.');
const finding = z.strictObject({
  title: text,
  description: text,
  eventIds: z.array(eventId).min(1).max(20),
});

export const reportCorrectionSchema: z.ZodType<ReportCorrectionFeedback> = z.strictObject({
  attempt: z.number().int().min(1),
  maxAttempts: z.number().int().min(1),
  error: text,
  rejectedEventIds: z.array(z.string().max(200)).max(50),
  eligibleEventIds: z.array(eventId),
}).refine(({ attempt, maxAttempts }) => attempt <= maxAttempts, {
  message: 'Correction attempt cannot exceed maxAttempts.',
});

export function parseReportCorrection(value: unknown): ReportCorrectionFeedback {
  return reportCorrectionSchema.parse(value);
}

export const modelOutputSchemas: { [Purpose in keyof InferenceOutputs]: z.ZodType<InferenceOutputs[Purpose]> } = {
  'review-progress': z.strictObject({ state: z.enum(['stalled', 'progressing', 'scripted', 'uncertain']),
    comparison: z.enum(['stalled', 'escaped', 'advanced', 'inconclusive']).optional(),
    observation: z.string().trim().min(1).max(240), nextExperiment: z.string().trim().min(1).max(180) }),
  'report-brief': z.strictObject({ tested: z.int().nonnegative(), issues: z.int().nonnegative(), nextAction: z.int().nonnegative() }),
  'review-controls': z.strictObject({
    bindings: z.array(z.strictObject({ observation: z.number().int().nonnegative(), supported: z.boolean(), effect: text })).max(32),
    objectives: z.array(text).max(5), questions: z.array(text).max(3),
  }),
  demonstration: z.strictObject({ observed: z.boolean(), effect: text }),
  discovery: z.strictObject({
    clarifications: z.array(text).optional(),
    controls: z.array(text),
    keys: z.array(text).optional(),
    objectives: z.array(text),
    triedPaths: z.array(text),
    limitations: z.array(text),
  }),
  'learn-moves': z.array(z.strictObject({
    label: z.string().trim().min(1).max(48).regex(/^[a-zA-Z0-9][a-zA-Z0-9 _-]*$/)
      .refine(label => label.toLowerCase() !== 'review'),
    input: z.string().min(1).max(48),
    expectedChange: z.string().trim().min(1).max(160),
  })).max(24).refine(moves => new Set(moves.map(move => move.label.toLowerCase())).size === moves.length),
  plan: z.array(scenario).min(1).max(MAX_RUN_LIMITS.scoredAttempts),
  play: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('act'), action: gameActionSchema, expectedChange: text, previousObservedChange: text.optional(), acknowledgedHint: z.boolean().optional(),
    }),
    z.strictObject({
      type: z.literal('finish'), outcome: z.enum(['completed', 'loss', 'blocked']), detail: text,
      previousObservedChange: text.optional(), acknowledgedHint: z.boolean().optional(),
    }),
  ]),
  'follow-up': scenario.extend({
    rationale: text,
    basisAttemptId: z.templateLiteral(['attempt_', z.string()]).refine(id => isRecordId('attempt', id)).optional(),
    basisEventId: eventId.optional(),
  }).nullable(),
  report: z.strictObject({
    summary: text,
    findings: z.array(finding).max(MAX_FINDINGS),
    leads: z.array(finding),
    limitations: z.array(text),
  }),
};

export function parseModelOutput<Purpose extends keyof InferenceOutputs>(
  purpose: Purpose,
  value: unknown,
): InferenceOutputs[Purpose] {
  return modelOutputSchemas[purpose].parse(value);
}

export function validateScenarioBatch(value: unknown, count: number) {
  const drafts = parseModelOutput('plan', value);
  if (drafts.length !== count) throw new Error(`Expected ${count} scored scenarios.`);
  const descriptions = new Set(drafts.map(({ description }) => description.replace(/\s+/g, ' ').toLowerCase()));
  if (descriptions.size !== count) throw new Error('Scored scenario descriptions must be distinct.');
  return drafts;
}

/** The adapter must prevent automatic cloud fallback when it would upload a restricted frame. */
export function requiresDeviceOnly(request: InferenceRequest): boolean {
  return request.allowCloudText === false || request.purpose === 'report-brief' || request.purpose === 'learn-moves' || (!request.allowCloudFrames && (request.purpose === 'play' ||
    (request.purpose === 'demonstration' && Boolean(request.input.frames))));
}

export function assertCloudFramePolicy(request: InferenceRequest): void {
  if (request.purpose === 'review-progress' && !request.allowCloudFrames && request.input.reference) {
    throw new Error('Cloud frame sharing was not authorized.');
  }
  if ((request.purpose === 'review-progress' || request.purpose === 'follow-up' || request.purpose === 'report') &&
      !request.allowCloudFrames && request.input.frames.length > 0) {
    throw new Error('Cloud frame sharing was not authorized.');
  }
}

export interface ReplayEvidence {
  attemptId: AttemptRecord['id'];
  event: ActionEvent;
  video: Extract<EvidenceFile, { kind: 'video' }>;
  before: Extract<EvidenceFile, { kind: 'frame' }>;
  after: Extract<EvidenceFile, { kind: 'frame' }>;
}

/** Resolve event IDs in one pass. A duplicate anywhere, even on a failed or
 * ineligible attempt, makes the ID ambiguous. Per-attempt maps are discarded as
 * soon as that attempt is indexed; sparse lookups keep only the requested IDs. */
export function buildReplayIndex(run: RunRecord, wanted?: ReadonlySet<EventId>): ReadonlyMap<EventId, ReplayEvidence | null> {
  const index = new Map<EventId, ReplayEvidence | null>();
  if (wanted?.size === 0) return index;
  for (const attempt of run.attempts) {
    if (wanted && !attempt.events.some(event => wanted.has(event.id))) continue;
    const frames = new Map<AttemptRecord['observations'][number]['id'], EvidenceFile['id']>();
    for (const obs of attempt.observations) if (!frames.has(obs.id)) frames.set(obs.id, obs.frameId);
    const owned = new Map<EvidenceFile['id'], EvidenceFile>();
    let video: ReplayEvidence['video'] | undefined;
    for (const file of attempt.evidence) {
      if (file.attemptId !== attempt.id) continue;
      if (!owned.has(file.id)) owned.set(file.id, file);
      if (!video && file.kind === 'video') video = file;
    }
    for (const event of attempt.events) {
      if (wanted && !wanted.has(event.id)) continue;
      let replay: ReplayEvidence | null = null;
      if (!index.has(event.id) && event.result === 'applied' && video && event.afterObservationId &&
          Number.isFinite(event.videoOffsetMs) && event.videoOffsetMs >= 0) {
        const beforeId = frames.get(event.beforeObservationId);
        const afterId = frames.get(event.afterObservationId);
        const before = beforeId && owned.get(beforeId);
        const after = afterId && owned.get(afterId);
        if (before?.kind === 'frame' && after?.kind === 'frame' && before.id !== after.id) {
          replay = { attemptId: attempt.id, event, before, after, video };
        }
      }
      index.set(event.id, replay);
    }
  }
  return index;
}

export function resolveReplayEvidence(run: RunRecord, id: EventId): ReplayEvidence | null {
  return buildReplayIndex(run, new Set([id])).get(id) ?? null;
}

export function validateReportDraft(run: RunRecord, value: unknown): ReportDraft {
  const draft = parseModelOutput('report', value);
  const items = [...draft.findings, ...draft.leads];
  const replays = buildReplayIndex(run, new Set(items.flatMap(item => item.eventIds)));
  for (const finding of items) {
    const uniqueIds = new Set(finding.eventIds);
    if (uniqueIds.size !== finding.eventIds.length) throw new Error('Duplicate report event ID.');
    for (const id of uniqueIds) {
      if (!replays.get(id)) throw new Error(`Report event has no replay evidence: ${id}`);
    }
  }
  return draft;
}

/** Counts saved terminal attempts by scenario kind, including losses and cancellations. */
export function getReportCoverage(run: RunRecord): ReportCoverage {
  const coverage: ReportCoverage = {
    discoveryAttempts: 0, scoredAttempts: 0, followUpAttempts: 0, stopReasons: {},
  };
  const scenarios = new Map(run.scenarios.map(({ id, kind }) => [id, kind]));
  const reservations = new Map(getFollowUpRequests(run).map(r => [r.attemptId, r.scenario.id]));
  for (const attempt of run.attempts) {
    if (!attempt.outcome) continue;
    const kind = scenarios.get(attempt.scenarioId);
    if (kind === undefined) throw new Error(`Unknown scenario: ${attempt.scenarioId}`);
    if (kind === 'follow-up' && reservations.get(attempt.id) !== attempt.scenarioId) continue;
    if (kind === 'discovery') coverage.discoveryAttempts++;
    if (kind === 'scored') coverage.scoredAttempts++;
    if (kind === 'follow-up') coverage.followUpAttempts++;
    const { stopReason } = attempt.outcome;
    coverage.stopReasons[stopReason] = (coverage.stopReasons[stopReason] ?? 0) + 1;
  }
  return coverage;
}

export type ReportNextStep = 'request-follow-up' | 'run-follow-up' | 'recover-follow-up' | 'synthesize' | 'done';

function nextFollowUpStep(run: RunRecord): ReportNextStep | null {
  const budget = getFollowUpBudget(run);
  const requests = getFollowUpRequests(run);
  const reserved = new Map(requests.map(request => [request.attemptId, request.scenario.id]));
  const scenarioIds = new Set(reserved.values());
  if (!Number.isInteger(budget) || budget < 0 || budget > MAX_RUN_LIMITS.maxFollowUps ||
      requests.length > budget || reserved.size !== requests.length || scenarioIds.size !== requests.length) return null;

  const planned = run.scenarios.filter(scenario => scenario.kind === 'follow-up');
  const plannedIds = new Set(planned.map(scenario => scenario.id));
  if (plannedIds.size !== planned.length || requests.some(request => !plannedIds.has(request.scenario.id))) return null;
  // A player can finish early between saving a reservation and opening its browser.
  if (!run.endedEarly && planned.length !== requests.length) return null;
  const current = run.followUp;
  const completed = new Set<AttemptRecord['id']>();
  let interrupted: AttemptRecord['id'] | undefined;
  for (const attempt of run.attempts) {
    if (!reserved.has(attempt.id) && !plannedIds.has(attempt.scenarioId)) continue;
    if (reserved.get(attempt.id) !== attempt.scenarioId || completed.has(attempt.id) || attempt.id === interrupted) return null;
    if (attempt.outcome) completed.add(attempt.id);
    else {
      if (current.status !== 'requested' || current.request.attemptId !== attempt.id) return null;
      interrupted = attempt.id;
    }
  }
  if (run.followUpHistory?.some(request => !completed.has(request.attemptId))) return null;

  const reporting = run.endedEarly || run.phase === 'reporting' || (run.phase === 'failed' && run.failure?.stage === 'report');
  if (interrupted) return run.phase === 'follow-up' || (run.phase === 'failed' && !reporting) ? 'recover-follow-up' : null;
  if (current.status === 'skipped') return 'synthesize';
  if (current.status === 'completed' && !completed.has(current.request.attemptId)) return null;
  if (current.status === 'requested' && !completed.has(current.request.attemptId)) return reporting ? null : 'run-follow-up';
  return requests.length === budget || reporting ? 'synthesize' : 'request-follow-up';
}

/** A retry starts at the first missing investigation checkpoint. */
export function getReportNextStep(run: RunRecord): ReportNextStep | null {
  if (run.phase === 'completed' && (run.report || run.input.allowCloudText === false ||
      run.input.mode === 'independent' || run.input.mode === 'directed')) return 'done';
  if (run.phase === 'failed' &&
      (!run.failure?.retryable || !['investigation', 'report'].includes(run.failure.stage))) return null;
  if (!['investigating', 'follow-up', 'reporting', 'failed'].includes(run.phase)) return null;

  if (run.endedEarly) {
    if (!run.knowledge || !['reporting', 'failed'].includes(run.phase) || !run.attempts.every(a => a.outcome)) return null;
    return nextFollowUpStep(run);
  }
  const coverage = getReportCoverage(run);
  if (!run.knowledge || coverage.discoveryAttempts !== (run.demonstration ? 1 : DISCOVERY_ATTEMPT_COUNT) ||
      coverage.scoredAttempts !== run.limits.scoredAttempts) return null;
  const planned = run.scenarios.filter(({ kind }) => kind === 'scored').map(({ id }) => id);
  const finished = new Set(run.attempts.filter(({ outcome }) => outcome).map(({ scenarioId }) => scenarioId));
  if (planned.length !== run.limits.scoredAttempts || new Set(planned).size !== planned.length ||
      !planned.every((id) => finished.has(id))) return null;

  return nextFollowUpStep(run);
}

export function verifyTrial(basis: AttemptRecord | undefined, attempt: AttemptRecord, replays: ReturnType<typeof buildReplayIndex>) {
  const review = attempt.trialReview;
  const events = (review?.eventIds ?? []).filter(id => replays.get(id)?.attemptId === attempt.id);
  const ownedFrames = new Set(events.flatMap(id => [replays.get(id)!.before.id, replays.get(id)!.after.id]));
  const matchingBasis = basis?.stallEvidence?.eventIds.some(id => {
    const pair = replays.get(id);
    return !!pair && pair.attemptId === basis.id && pair.after.id === review?.basisFrameId;
  });
  const verified = matchingBasis && review?.inference.source === 'cloud' && new Set(events).size >= 2 &&
    new Set(review.frameIds).size === 4 && review.frameIds.every(id => ownedFrames.has(id));
  return { verified, events, review };
}
