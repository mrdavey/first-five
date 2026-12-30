import { z } from 'zod';
import { controlEffects, isRecordId } from './records.ts';
import type { AttemptRecord, DiscoveryVideoLesson, ControlEffect } from './records.ts';

// A visual interpreter may identify a visible gameplay hint. It cannot issue a
// browser command, provide executable actions or add arbitrary prompt text.
export const discoveryKey = z.string().regex(/^(?:[a-z0-9]|Arrow(?:Left|Right|Up|Down)|Space|Shift)$/);
const offset = z.int().nonnegative();
const marked = z.strictObject({
  key: discoveryKey, effect: z.enum(controlEffects).exclude(['unclear', 'automatic']), atMs: offset,
});
export const discoveryVideoSchema = z.strictObject({
  attemptId: z.string().refine(id => isRecordId('attempt', id)),
  objective: z.enum(['reach-target', 'avoid-obstacles', 'collect', 'solve', 'survive', 'unclear']),
  experiments: z.array(z.enum(['steering', 'sprint'])).max(2).optional(),
  perspective: z.enum(['auto-run', 'direct', 'pointer', 'unclear']),
  atMs: offset,
  instructions: z.array(marked).max(8),
  effects: z.array(z.strictObject({
    key: discoveryKey, effect: z.enum(controlEffects),
    baselineId: z.string(), eventId: z.string(), source: z.literal('video'),
  })).max(6),
});

/** Tie each comparison to two actual gameplay inputs in one completed recording. */
export function pairedEffect(attempt: AttemptRecord, effect: ControlEffect) {
  const baseline = attempt.events.findIndex(e => e.id === effect.baselineId);
  const input = attempt.events.findIndex(e => e.id === effect.eventId);
  const base = attempt.events[baseline], action = attempt.events[input];
  if (!base || !action || baseline >= input || base.action.type !== 'wait' ||
      action.action.type !== 'key' || action.action.withKey || action.action.key !== effect.key ||
      !isRecordId('event', base.id) || !isRecordId('event', action.id) ||
      !(base.videoOffsetMs >= 0 && action.videoOffsetMs > base.videoOffsetMs && action.videoOffsetMs - base.videoOffsetMs <= 10_000)) return false;
  const observed = new Set(attempt.observations.map(o => o.id));
  return attempt.events.slice(baseline, input + 1).every(e =>
    e.playState === 'gameplay' && e.result === 'applied' && e.afterObservationId &&
    observed.has(e.beforeObservationId) && observed.has(e.afterObservationId) &&
    (e.action.type === 'wait' || e.action.type === 'key' && e.controlProbe));
}

export function readDiscoveryVideo(value: unknown, attempt: AttemptRecord): DiscoveryVideoLesson | undefined {
  const parsed = discoveryVideoSchema.safeParse(value);
  if (!parsed.success || !attempt.outcome || !attempt.evidence.some(f => f.kind === 'video' && f.attemptId === attempt.id)) return;
  const data = parsed.data;
  if (data.attemptId !== attempt.id || new Set(data.instructions.map(i => i.key)).size !== data.instructions.length ||
      new Set(data.effects.map(i => i.eventId)).size !== data.effects.length) return;
  if (data.experiments?.length && (!['direct', 'auto-run'].includes(data.perspective) ||
      new Set(data.experiments).size !== data.experiments.length)) return;
  const effects: ControlEffect[] = [];
  for (const item of data.effects) {
    if (!isRecordId('event', item.baselineId) || !isRecordId('event', item.eventId)) return;
    const effect = { ...item, baselineId: item.baselineId, eventId: item.eventId };
    if (!pairedEffect(attempt, effect)) return;
    effects.push(effect);
  }
  return { ...data, attemptId: attempt.id, effects };
}
