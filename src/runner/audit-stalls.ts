import { readFile } from 'node:fs/promises';
import { PNG } from 'pngjs';
import type { ObservationId, RunRecord } from '../contracts/index.ts';
import { StallWatch } from '../campaign/stall.ts';
import { sampleLuminance } from '../scene-sample.ts';
import { findSavedMedia } from './storage.ts';

/** Reuse the live comparison on a private in-memory copy. No writes or inference.
 * Historical control targets were transient, so only movement can be reconstructed. */
export async function auditMovementStalls(root: string, run: RunRecord) {
  let scanned = 0, unavailable = 0;
  const scenarios = new Map(run.scenarios.map(s => [s.id, s.kind]));
  for (const attempt of run.attempts) {
    if (!attempt.outcome || scenarios.get(attempt.scenarioId) === 'discovery') continue;
    const watch = new StallWatch();
    const owned = new Set(attempt.evidence.filter(e => e.kind === 'frame' && e.attemptId === attempt.id).map(e => e.id));
    const observations = new Map(attempt.observations.map(o => [o.id, o]));
    const last = new Map<string, string | undefined>();
    async function screen(id: ObservationId | undefined) {
      if (!id) return;
      const o = observations.get(id);
      if (!o || !owned.has(o.frameId)) return;
      if (!last.has(o.id)) {
        let bytes: string | undefined;
        const file = await findSavedMedia(root, run.id, o.frameId);
        if (file?.mime === 'image/png') {
          try {
            const png = PNG.sync.read(await readFile(file.path));
            bytes = Buffer.from(sampleLuminance(png.data, png.width, png.height)).toString('base64');
          } catch { /* Unreadable evidence cannot contribute to a candidate. */ }
        }
        if (bytes) scanned++; else unavailable++;
        if (last.size >= 2) last.delete(last.keys().next().value!);
        last.set(o.id, bytes);
      }
      return { observation: o, sceneSample: last.get(o.id) };
    }
    for (const event of attempt.events) {
      const before = await screen(event.beforeObservationId);
      const after = await screen(event.afterObservationId);
      const evidence = watch.observe(event, before ?? { observation: {} }, after ?? { observation: {} }, attempt.observedBindings);
      if (evidence && evidence.spanMs > (attempt.stallEvidence?.spanMs ?? 0)) attempt.stallEvidence = evidence;
    }
  }
  return { scanned, unavailable };
}
