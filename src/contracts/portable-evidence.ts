import { z } from 'zod';
import { matchingCaption, observeMilestones, verifiedStudyTrials, type StudyEvidence } from './objectives.ts';
import { gameActionSchema } from './validation.ts';
import { isRecordId, type RecordId, type RunRecord } from './records.ts';
import { canonicalJson } from './portable-json.ts';
import { portablePhase, portableStop } from './portable-progress.ts';
import { portableAssignmentSchema, portableId, requestFields, sha256Schema, testSpecSchema, verifyAssignment } from './portable.ts';

const id = <K extends Parameters<typeof isRecordId>[0]>(kind: K) => z.custom<RecordId<K>>(value => isRecordId(kind, value));
const count = z.int().nonnegative();
const label = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,95}$/);
const event = z.strictObject({
  id: id('event'), actionId: id('action'), action: gameActionSchema, decisionNumber: count.optional(),
  result: z.enum(['applied', 'failed', 'cancelled', 'stale']), beforeObservationId: id('observation'),
  afterObservationId: id('observation').optional(), videoOffsetMs: count, source: z.enum(['device', 'cloud', 'rule']),
  route: z.enum(['local', 'device-preferred', 'decision-preferred', 'cloud-only']), model: label.optional(),
});
const observation = z.strictObject({
  id: id('observation'), frameId: id('evidence'), gameVersion: label.optional(), playMs: count.optional(),
  captions: z.array(z.string().max(500)).max(100),
});
const milestone = z.strictObject({
  id: portableId, elapsedMs: count, observationId: id('observation'), eventId: id('event').optional(), quote: z.string().max(500),
});
const attempt = z.strictObject({
  id: id('attempt'), scenarioId: id('scenario'), conditionId: portableId, stopReason: portableStop.optional(),
  startupMs: count.optional(), startObservationId: id('observation').optional(), elapsedMs: count.optional(),
  decisions: count, inputs: count.optional(), rejected: count,
  hint: z.strictObject({ eligibleMs: count.optional(), observationId: id('observation').optional(),
    deliveredMs: count.optional(), decisionNumber: count.optional(), acknowledgedMs: count.optional() }).optional(),
  observations: z.array(observation), events: z.array(event),
  milestones: z.array(milestone).max(32), failures: z.array(milestone).max(32),
});
export const MAX_MEDIA_BYTES = 256 * 1024 * 1024;
const media = z.strictObject({
  id: id('evidence'), attemptId: id('attempt'), bytes: z.int().positive().max(MAX_MEDIA_BYTES),
  path: z.string().regex(/^media\/evidence_[A-Za-z0-9_-]{1,96}\.(?:jpg|png|mp4|webm)$/),
  mimeType: z.enum(['image/png', 'image/jpeg', 'video/webm', 'video/mp4']), sha256: sha256Schema,
  startMs: count.optional(), endMs: count.optional(), eventIds: z.array(id('event')),
});
const shape = z.strictObject({
  schema: z.literal('EvidenceBundle'), version: z.literal(1), test: testSpecSchema, request: requestFields.omit({ gameUrl: true }),
  engineVersion: label, runId: id('run'), revision: count, phase: portablePhase, attempts: z.array(attempt).max(1000),
  sdkCalls: z.strictObject({
    started: count, failed: count, cancelled: count, device: count, cloud: count, unknown: count,
    inputMetered: count, outputMetered: count, inputTokens: count, outputTokens: count,
  }).optional(),
  elapsedMs: count.optional(), usage: z.strictObject({ metered: count, inputTokens: count, calls: count }).optional(),
  media: z.array(media).max(2048), mediaPolicy: z.enum(['omitted', 'selection']),
});
export type EvidenceBundle = z.infer<typeof shape>;
export type EvidenceMedia = EvidenceBundle['media'][number];

function approvedCaptions(test: EvidenceBundle['test']) {
  return [test.startGate, ...test.milestones.flatMap(m => [m.visibleText ?? m.condition, m.beforeText, m.failureText])]
    .filter((v): v is string => v !== undefined);
}
function assignment(bundle: EvidenceBundle) {
  return { test: bundle.test, request: { ...bundle.request, gameUrl: 'https://omitted.invalid/' }, engineVersion: bundle.engineVersion };
}

export const evidenceBundleSchema = shape.superRefine((bundle, ctx) => {
  const { test, request, attempts } = bundle;
  const problem = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (!portableAssignmentSchema.safeParse(assignment(bundle)).success || bundle.runId !== 'run_' + request.requestId) {
    problem('Invalid assignment or run identity.');
  }
  const seen = new Set<string>();
  const own = (value: string) => {
    if (seen.has(value)) problem('Duplicate evidence identifier.');
    seen.add(value);
  };
  const allowed = new Set(approvedCaptions(test));
  const slots = new Map([[request.conditionId, request.limits.scoredAttempts]]);
  if (request.alternate && test.hint) slots.set(test.hint.conditionId, request.limits.scoredAttempts);
  for (const a of attempts) {
    own(a.id);
    own(a.scenarioId);
    const left = slots.get(a.conditionId);
    if (!left) problem('Attempt exceeds the assigned condition budget.');
    else slots.set(a.conditionId, left - 1);
    if (a.decisions > request.limits.maxDecisionsPerAttempt || a.events.length > (a.inputs ?? 0) || (a.inputs ?? 0) > request.limits.maxInputsPerAttempt) {
      problem('Attempt exceeds its limits.');
    }
    const frames = new Map(a.observations.map((frame, i) => [frame.id, i]));
    const actions = new Map(a.events.map(e => [e.beforeObservationId, e]));
    if (actions.size !== a.events.length) problem('Several actions claim one before frame.');
    for (const e of a.events) {
      own(e.id);
      own(e.actionId);
      const before = frames.get(e.beforeObservationId);
      if (before === undefined || (e.afterObservationId && (frames.get(e.afterObservationId) ?? -1) <= before)) {
        problem('Broken or unordered action reference.');
      }
      if ((e.source === 'rule') !== (e.route === 'local') || (e.source === 'cloud' &&
          (!request.permissions.cloudFrames || !request.permissions.cloudText || request.player.route === 'device-only'))) {
        problem('Action provenance conflicts with the assigned route.');
      }
    }
    const evidence: StudyEvidence = { milestones: [], failures: [] };
    let prior: typeof a.observations[number] | undefined;
    let started = false;
    for (const frame of a.observations) {
      own(frame.id);
      own(frame.frameId);
      if (frame.captions.some(c => !allowed.has(c))) problem('Unapproved observation text.');
      if (frame.playMs === undefined) { prior = undefined; continue; }
      if (!started && (frame.id !== a.startObservationId || frame.playMs !== 0 ||
          (test.startGate && !matchingCaption(frame, test.startGate)))) problem('Invalid start observation.');
      if (frame.playMs < (prior?.playMs ?? 0) || frame.playMs > (a.elapsedMs ?? -1) || frame.playMs >= request.limits.maxAttemptMs) {
        problem('Observation falls outside the scoring window.');
      }
      started = true;
      observeMilestones(test, evidence, frame, prior, prior && actions.get(prior.id));
      prior = frame;
    }
    if (a.startObservationId && !started) problem('Missing start observation.');
    if (canonicalJson([evidence.milestones, evidence.failures]) !== canonicalJson([a.milestones, a.failures])) {
      problem('Milestone references disagree with the recorded observations and actions.');
    }
    const hint = a.hint;
    if (hint && (a.conditionId !== test.hint?.conditionId || (hint.observationId && !frames.has(hint.observationId)) ||
        (hint.deliveredMs !== undefined && (hint.eligibleMs === undefined || hint.deliveredMs < hint.eligibleMs ||
          hint.deliveredMs > (a.elapsedMs ?? -1))) ||
        (hint.acknowledgedMs !== undefined && (hint.deliveredMs === undefined || hint.acknowledgedMs < hint.deliveredMs)))) {
      problem('Invalid hint ownership or delivery.');
    }
  }
  if ((bundle.mediaPolicy === 'omitted') !== !bundle.media.length ||
      bundle.media.reduce((sum, file) => sum + file.bytes, 0) > MAX_MEDIA_BYTES) problem('Invalid media selection or size.');
  const selected = new Set<string>();
  for (const file of bundle.media) {
    const owner = attempts.find(a => a.id === file.attemptId);
    const image = file.mimeType.startsWith('image/');
    const ext = file.mimeType === 'image/jpeg' ? 'jpg' : file.mimeType.split('/')[1];
    const frame = owner?.observations.find(f => f.frameId === file.id);
    if (!owner || selected.has(file.id) || file.path !== 'media/' + file.id + '.' + ext ||
        (image ? !frame || file.startMs !== undefined || file.endMs !== undefined :
          seen.has(file.id) || file.startMs === undefined || file.endMs === undefined || file.endMs <= file.startMs || file.endMs - file.startMs > 120_000)) {
      problem('Invalid media name, type, owner or range.');
      continue;
    }
    selected.add(file.id);
    const expected = owner.events.filter(e => image ? e.beforeObservationId === frame?.id || e.afterObservationId === frame?.id :
      e.result === 'applied' && e.videoOffsetMs >= file.startMs! && e.videoOffsetMs < file.endMs!).map(e => e.id);
    if (canonicalJson(file.eventIds) !== canonicalJson(expected)) problem('Invalid media event references.');
  }
});

export async function verifyEvidenceBundle(value: unknown) {
  const bundle = evidenceBundleSchema.parse(value);
  await verifyAssignment(assignment(bundle));
  return bundle;
}

/** Only approved literal captions leave the checkpoint. Do not project
 * generated prose, the URL, provider prompts, diagnostic strings or paths. */
export function evidenceBundle(run: RunRecord): EvidenceBundle {
  const sealed = run.input.portable;
  if (!sealed) throw Error('A portable test assignment is required for evidence export.');
  const { gameUrl: _url, ...request } = sealed.request;
  const verified = verifiedStudyTrials(run);
  const captions = approvedCaptions(sealed.test);
  const usage = run.metrics?.decisions;
  const observations = (a: RunRecord['attempts'][number]) => a.observations.map(frame => ({
    id: frame.id, frameId: frame.frameId, gameVersion: frame.gameVersion, playMs: frame.playMs,
    captions: captions.filter(c => matchingCaption(frame, c)),
  }));
  const attempts = run.attempts.map(a => {
    const trial = a.trial;
    const approved = verified.get(a.id);
    const frames = observations(a);
    const project = (rows: StudyEvidence['milestones'] = []) => rows.map(row => ({
      ...row, quote: frames.find(f => f.id === row.observationId)?.captions.find(c =>
        c.trim().toLowerCase().replace(/\s+/g, ' ') === row.quote.trim().toLowerCase().replace(/\s+/g, ' ')),
    }));
    return {
      id: a.id, scenarioId: a.scenarioId, conditionId: run.scenarios.find(s => s.id === a.scenarioId)?.conditionId,
      stopReason: a.outcome?.stopReason, decisions: a.decisions, inputs: trial?.inputs, rejected: a.invalidReplies ?? 0,
      startupMs: trial?.startupMs, elapsedMs: trial?.elapsedMs, startObservationId: trial?.startObservationId, hint: trial?.hint,
      observations: frames, milestones: project(approved?.milestones), failures: project(approved?.failures),
      events: a.events.map(e => ({
        id: e.id, actionId: e.actionId, decisionNumber: e.decisionNumber, result: e.result, action: e.action,
        beforeObservationId: e.beforeObservationId, afterObservationId: e.afterObservationId, videoOffsetMs: e.videoOffsetMs,
        source: e.inference.source, route: e.inference.route,
        model: 'model' in e.inference && label.safeParse(e.inference.model).success ? e.inference.model : undefined,
      })),
    };
  });
  return evidenceBundleSchema.parse(JSON.parse(JSON.stringify({
    schema: 'EvidenceBundle', version: 1, engineVersion: sealed.engineVersion, runId: run.id, revision: run.revision,
    phase: run.phase, elapsedMs: run.metrics?.elapsedMs ?? undefined, test: sealed.test, request, attempts,
    sdkCalls: run.metrics?.sdkCalls,
    usage: usage && { metered: usage.metered, inputTokens: usage.inputTokens, calls: usage.selected + usage.review + usage.unavailable },
    media: [], mediaPolicy: 'omitted',
  })));
}

export function summarizeEvidence(bundle: EvidenceBundle) {
  const conditions = bundle.request.alternate ? ['unaided', bundle.test.hint!.conditionId] : [bundle.request.conditionId];
  return conditions.map(conditionId => {
    const attempts = bundle.attempts.filter(a => a.conditionId === conditionId);
    const assigned = bundle.request.limits.scoredAttempts;
    return { conditionId, assigned, notStarted: assigned - attempts.length, finished: attempts.filter(a => a.stopReason).length,
      delivered: attempts.filter(a => a.hint?.deliveredMs !== undefined).length,
      successes: attempts.filter(a => a.milestones.length === bundle.test.milestones.length).length };
  });
}
