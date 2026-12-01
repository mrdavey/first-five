import { buildReplayIndex, MAX_CLOUD_FRAMES, parseModelOutput } from '../contracts/index.ts';
import type { AttemptRecord, EventId, InferenceAdapter, InferenceRequest, RunOptions, RunRecord, Scenario } from '../contracts/index.ts';
import { formatGameAction } from '../game-controls.ts';
import type { FrameLoader } from '../investigator/types.ts';
import { checkInferenceTrace, untilAborted } from './model.ts';

type Reference = NonNullable<Extract<InferenceRequest, { purpose: 'review-progress' }>['input']['reference']>;

function sampleEvents<T>(values: T[], count: number) {
  if (values.length <= count) return values;
  return Array.from({ length: count }, (_, i) => values[Math.round(i * (values.length - 1) / (count - 1))]!);
}

async function compareFrames(run: RunRecord, attempt: AttemptRecord, events: EventId[], loadFrame: FrameLoader,
  inference: InferenceAdapter, options: RunOptions, reference?: Reference) {
  if (!run.input.allowCloudFrames || options.signal.aborted ||
      !run.attempts.some(a => a.id === attempt.id && a.scenarioId === attempt.scenarioId)) return;
  const owned = new Map(attempt.evidence.flatMap(f => f.kind === 'frame' && f.attemptId === attempt.id ? [[f.id, f] as const] : []));
  const observations = new Map(attempt.observations.filter(o => owned.has(o.frameId)).map(o => [o.id, o]));
  const anchors = new Set<string>();
  const validEvents: EventId[] = [];
  for (const e of attempt.events) {
    if (!events.includes(e.id) || !e.afterObservationId || e.result !== 'applied') continue;
    const before = observations.get(e.beforeObservationId), after = observations.get(e.afterObservationId);
    if (!before || !after || before.frameId === after.frameId) continue;
    anchors.add(before.frameId); anchors.add(after.frameId); validEvents.push(e.id);
  }
  if (anchors.size < MAX_CLOUD_FRAMES || validEvents.length < 2) return;
  const selected = sampleEvents(attempt.observations.filter(o => anchors.delete(o.frameId)), MAX_CLOUD_FRAMES);
  const position = new Map(attempt.observations.map((o, i) => [o.id, i]));
  const frames = await Promise.all(selected.map(async (o, i) => {
    const image = await loadFrame(run.id, owned.get(o.frameId)!, options.signal);
    if (!image) return;
    const counts = new Map<string, number>();
    const start = position.get(selected[Math.max(0, i - 1)]!.id)!, end = position.get(o.id)!;
    for (const event of attempt.events) {
      const after = event.afterObservationId && position.get(event.afterObservationId);
      if (event.result !== 'applied' || after === undefined || after <= start || after > end) continue;
      const label = formatGameAction(event.action);
      counts.set(label, 1 + (counts.get(label) ?? 0));
    }
    return { image, elapsedMs: Date.parse(o.capturedAt) - Date.parse(attempt.startedAt),
      inputs: i ? [...counts].map(([label, count]) => label + ' ×' + count).join(', ').slice(0, 450) || 'None recorded' : 'Initial sample' };
  }));
  const available = frames.filter(f => f !== undefined);
  if (available.length !== MAX_CLOUD_FRAMES) return;
  options.signal.throwIfAborted();
  const request = { purpose: 'review-progress', route: 'cloud-only', allowCloudFrames: true,
    input: { frames: available, ...(reference ? { reference } : {}) } } as const;
  const reply = await inference.generate(request, options.signal);
  options.signal.throwIfAborted();
  checkInferenceTrace(request, reply);
  if (reply.trace.source !== 'cloud') return;
  const output = parseModelOutput('review-progress', reply.output);
  options.onProgress?.({ inference: reply.trace });
  return { output, frameIds: selected.map(o => o.frameId), eventIds: validEvents, inference: reply.trace };
}

/** A live episode has paired frames on disk before the recorder finalizes its video. */
export async function reviewProgress(run: RunRecord, attempt: AttemptRecord, loadFrame: FrameLoader,
  inference: InferenceAdapter, options: RunOptions, episode = attempt.stallEvidence): Promise<AttemptRecord['progressReview']> {
  if (!episode || !run.input.allowCloudFrames || options.signal.aborted) return;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(12_000)]);
  try {
    const result = await untilAborted(signal, () => compareFrames(run, attempt, episode.eventIds, loadFrame, inference, { ...options, signal }));
    if (!result) return;
    const { state, observation, nextExperiment } = result.output;
    return { state, observation, nextExperiment, frameIds: result.frameIds, inference: result.inference, eventIds: result.eventIds };
  } catch { return; }
}

/** At most one comparison per reserved follow-up, using an original landmark and four trial frames. */
export async function reviewStallTrial(run: RunRecord, scenario: Scenario, attempt: AttemptRecord, loadFrame: FrameLoader,
  inference: InferenceAdapter, options: RunOptions): Promise<AttemptRecord['trialReview']> {
  const trial = scenario.stallTrial;
  if (!trial || !run.input.allowCloudFrames || options.signal.aborted || !attempt.outcome) return;
  const basis = run.attempts.find(a => a.id === trial.basisAttemptId);
  const episode = basis?.stallEvidence;
  if (!basis || !episode) return;
  const replay = buildReplayIndex(run, new Set(episode.eventIds));
  const frame = episode.eventIds.map(id => replay.get(id)).find(r => r?.attemptId === basis.id)?.after;
  if (!frame) return;
  const keys = new Set(episode.keys);
  const events = attempt.events.filter(e => e.result === 'applied' && e.afterObservationId && (episode.kind === 'movement' ?
    e.playState === 'gameplay' && e.action.type === 'key' && (keys.has(e.action.key) || keys.has(e.action.withKey ?? '')) :
    e.action.type === 'click'));
  if (events.length < 2) return;
  const focus = attempt.stallEvidence?.eventIds.filter(id => events.some(e => e.id === id)) ?? [];
  const ids = focus.length >= 2 ? [...new Set([...focus, events.at(-1)!.id])] : sampleEvents(events, 4).map(e => e.id);
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(12_000)]);
  try {
    return await untilAborted(signal, async () => {
      const image = await loadFrame(run.id, frame, signal);
      if (!image) return;
      const result = await compareFrames(run, attempt, ids, loadFrame, inference, { ...options, signal },
        { role: trial.role, image, inputs: episode.keys.join(', ') });
      if (!result) return;
      const { state, comparison } = result.output;
      const supported = comparison === 'stalled' ? state === 'stalled' :
        (comparison === 'advanced' || comparison === 'escaped') && state === 'progressing';
      return { basisFrameId: frame.id, frameIds: result.frameIds, eventIds: result.eventIds, inference: result.inference,
        outcome: comparison && supported ? comparison : 'inconclusive', observation: result.output.observation };
    });
  } catch { return; }
}
