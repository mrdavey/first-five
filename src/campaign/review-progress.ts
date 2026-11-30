import { buildReplayIndex, MAX_CLOUD_FRAMES, parseModelOutput } from '../contracts/index.ts';
import type { AttemptRecord, InferenceAdapter, RunOptions, RunRecord } from '../contracts/index.ts';
import { formatGameAction } from '../game-controls.ts';
import type { FrameLoader } from '../investigator/types.ts';
import { checkInferenceTrace, untilAborted } from './model.ts';

/** Sample the suspected episode while the campaign is running, before assigning further scenarios. */
export async function reviewProgress(run: RunRecord, attempt: AttemptRecord, loadFrame: FrameLoader,
  inference: InferenceAdapter, options: RunOptions): Promise<AttemptRecord['progressReview']> {
  if (!run.input.allowCloudFrames || !attempt.stallEvidence || !attempt.outcome || options.signal.aborted) return;
  const replays = buildReplayIndex(run, new Set(attempt.stallEvidence.eventIds));
  const owned = new Map(attempt.evidence.filter(file => file.kind === 'frame').map(file => [file.id, file]));
  const anchors = new Set([...replays.values()].flatMap(r => r?.attemptId === attempt.id ? [r.before.id, r.after.id] : []));
  const samples = attempt.observations.filter(o => anchors.has(o.frameId));
  if (samples.length < MAX_CLOUD_FRAMES) return;
  const selected = Array.from({ length: MAX_CLOUD_FRAMES }, (_, i) =>
    samples[Math.round(i * (samples.length - 1) / (MAX_CLOUD_FRAMES - 1))]!);
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(12_000)]);
  const position = new Map(attempt.observations.map((o, i) => [o.id, i]));
  try {
    return await untilAborted(signal, async () => {
      const frames = await Promise.all(selected.map(async (observation, i) => {
        const frame = owned.get(observation.frameId);
        if (!frame) return null;
        const image = await loadFrame(run.id, frame, signal);
        if (!image) return null;
        const counts = new Map<string, number>();
        const start = position.get(selected[Math.max(i - 1, 0)]!.id)!;
        const end = position.get(observation.id)!;
        for (const event of attempt.events) {
          const after = event.afterObservationId && position.get(event.afterObservationId);
          if (event.result !== 'applied' || after === undefined || after <= start || after > end) continue;
          const label = formatGameAction(event.action);
          counts.set(label, (counts.get(label) ?? 0) + 1);
        }
        return { image, elapsedMs: Date.parse(observation.capturedAt) - Date.parse(attempt.startedAt),
          inputs: i === 0 ? 'Initial sample' : [...counts].map(([label, count]) => label + ' ×' + count).join(', ').slice(0, 450) || 'None recorded' };
      }));
      const available = frames.filter(frame => frame !== null);
      if (available.length !== MAX_CLOUD_FRAMES) return;
      signal.throwIfAborted();
      const request = { purpose: 'review-progress', route: 'cloud-only', allowCloudFrames: true, input: { frames: available } } as const;
      const reply = await inference.generate(request, signal);
      signal.throwIfAborted();
      checkInferenceTrace(request, reply);
      if (reply.trace.source !== 'cloud') return;
      const output = parseModelOutput('review-progress', reply.output);
      options.onProgress?.({ inference: reply.trace });
      return { ...output, frameIds: selected.map(o => o.frameId), inference: reply.trace };
    });
  } catch {
    // The local evidence remains available if this optional review is interrupted.
    return;
  }
}
