import { z } from 'zod';
import { isRecordId, type RunRecord } from './records.ts';

const id = (kind: Parameters<typeof isRecordId>[0]) => z.string().refine(value => isRecordId(kind, value));
const counter = z.int().nonnegative();
export const portablePhase = z.enum(['setup', 'discovery', 'planning', 'scored', 'investigating',
  'follow-up', 'reporting', 'completed', 'stopped', 'failed']);
export const portableStop = z.enum(['completed', 'loss', 'blocked', 'decision-limit', 'time-limit', 'input-limit', 'startup-limit',
  'game-ended', 'no-progress', 'cancelled', 'model-error', 'browser-error']);
const attemptId = id('attempt');
const envelope = {
  schema: z.literal('Progress'), version: z.literal(1), runId: id('run'),
  sequence: z.int().positive(), revision: counter, elapsedMs: counter,
};
export const progressEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...envelope, kind: z.literal('run'), assigned: counter }),
  z.strictObject({ ...envelope, kind: z.literal('attempt'), attemptId, scenarioId: id('scenario') }),
  z.strictObject({ ...envelope, kind: z.literal('input'), attemptId, eventId: id('event'),
    result: z.enum(['applied', 'failed', 'cancelled', 'stale']) }),
  z.strictObject({ ...envelope, kind: z.literal('evidence'), attemptId, observationId: id('observation') }),
  z.strictObject({ ...envelope, kind: z.literal('intervention'), attemptId, deliveredMs: counter }),
  z.strictObject({ ...envelope, kind: z.literal('stop'), attemptId, reason: portableStop }),
  z.strictObject({ ...envelope, kind: z.enum(['checkpoint', 'completion']), phase: portablePhase,
    cost: z.strictObject({ metered: counter, inputTokens: counter }).optional() }),
]);
export type ProgressEvent = z.infer<typeof progressEventSchema>;

/** Call from onCheckpoint only. Sequence depends on the durable revision plus
 * append-only rows, so another process can continue at a reloaded checkpoint. */
export function checkpointProgress(emit: (event: ProgressEvent) => void, previous?: RunRecord) {
  let runId = previous?.id;
  let revision = previous?.revision ?? -1;
  let sequence = previous ? revision + 2 : 0;
  const sizes = (a: RunRecord['attempts'][number]) => ({
    events: a.events.length, observations: a.observations.length,
    hint: a.trial?.hint?.deliveredMs !== undefined, stopped: !!a.outcome,
  });
  const known = new Map((previous?.attempts ?? []).map(a => {
    const counts = sizes(a);
    sequence += 1 + counts.events + counts.observations + Number(counts.hint) + Number(counts.stopped);
    return [a.id, counts];
  }));
  return (run: RunRecord) => {
    runId ??= run.id;
    if (run.id !== runId) throw Error('Progress belongs to another run.');
    if (run.revision <= revision) return;
    if (run.revision !== revision + 1) throw Error('Progress gap. Reload the saved checkpoint.');
    revision = run.revision;
    const elapsedMs = Math.max(0, Math.round(run.metrics?.elapsedMs ?? Date.parse(run.updatedAt) - Date.parse(run.createdAt)));
    const send = (data: object) => emit(progressEventSchema.parse({
      schema: 'Progress', version: 1, runId, sequence: ++sequence, revision, elapsedMs, ...data,
    }));
    if (!revision) send({ kind: 'run', assigned: run.limits.scoredAttempts });
    for (const a of run.attempts) {
      const attemptId = a.id;
      const prior = known.get(attemptId);
      if (!prior) send({ kind: 'attempt', attemptId, scenarioId: a.scenarioId });
      for (const obs of a.observations.slice(prior?.observations ?? 0)) send({ kind: 'evidence', attemptId, observationId: obs.id });
      for (const event of a.events.slice(prior?.events ?? 0)) send({ kind: 'input', attemptId, eventId: event.id, result: event.result });
      const deliveredMs = a.trial?.hint?.deliveredMs;
      if (!prior?.hint && deliveredMs !== undefined) send({ kind: 'intervention', attemptId, deliveredMs });
      if (!prior?.stopped && a.outcome) send({ kind: 'stop', attemptId, reason: a.outcome.stopReason });
      known.set(attemptId, sizes(a));
    }
    const usage = run.metrics?.decisions;
    send({ kind: run.phase === 'completed' ? 'completion' : 'checkpoint', phase: run.phase,
      ...(usage ? { cost: { metered: usage.metered, inputTokens: usage.inputTokens } } : {}) });
  };
}

export const exampleProgress: ProgressEvent = {
  schema: 'Progress', version: 1, runId: 'run_trial-beacon-a-01', sequence: 1, revision: 0, elapsedMs: 0, kind: 'run', assigned: 1,
};
