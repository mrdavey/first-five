import type { AttemptRecord } from './records.ts';
import type { InferenceRequest, DecisionFailureReason } from './ports.ts';

/** Cumulative host CPU ticks and instantaneous memory. No game or model data. */
export interface HostCounters {
  idle: number;
  total: number;
  totalMemory: number;
  freeMemory: number;
  runnerRss: number;
  availableBytes?: number;
}

export interface ComputeSample {
  at: string;
  cpuPercent?: number;
  usedMemory: number;
  totalMemory: number;
  runnerRss: number;
}

export type TimingStage = 'capture' | 'ocr' | 'queue' | 'generation' | 'targetCheck' | 'dispatch' | 'checkpoint' | 'recordingFlush';

export interface RunMetrics {
  sdkCalls?: {
    started: number; failed: number; cancelled: number; device: number; cloud: number; unknown: number;
    inputMetered: number; outputMetered: number; inputTokens: number; outputTokens: number;
  };
  decisions?: { selected: number; review: number; unavailable: number; metered: number; inputTokens: number;
    fallbackReasons?: Partial<Record<DecisionFailureReason, number>> };
  timings?: Partial<Record<TimingStage, number[]>>;
  decisionTimeouts?: number;
  availableBytes?: number;
  /** Active wall time across play and report invocations. Null marks an unknown historical portion. */
  elapsedMs?: number | null;
  /** Successful decisions after shortening a prompt that exceeded the model's context. */
  contextRecoveries?: { visual: number; text: number };
  /** A legacy run can start collecting telemetry when its report is retried. */
  partial: boolean;
  requests: Partial<Record<InferenceRequest['purpose'], {
    device: number; cloud: number; failed: number; cancelled: number; durationMs: number;
  }>>;
  computeSamples: number;
  recentCompute: ComputeSample[];
  peakCpuPercent?: number;
  peakRunnerRss?: number;
  peakHostMemory?: number;
  /** Total bytes of recorded evidence at this checkpoint, if every file has a size. */
  evidenceBytes?: number;
}

/** Measure the first applied, non-wait input per decision in this attempt.
 * Multiple inputs can use the same reply, but their delays must not skew the sample. */
function* timedInputs(attempt: AttemptRecord) {
  const seen = new Set<number>();
  for (const event of attempt.events) {
    if (event.result !== 'applied' || event.action.type === 'wait') continue;
    if (event.decisionNumber !== undefined) {
      if (seen.has(event.decisionNumber)) continue;
      seen.add(event.decisionNumber);
    }
    if (Number.isFinite(event.observationToInputMs) && event.observationToInputMs >= 0) yield event;
  }
}

export function decisionDelays(attempt: AttemptRecord) {
  const model: number[] = [], rule: number[] = [], inferenceMs: number[] = [];
  for (const event of timedInputs(attempt)) {
    if (event.inference.source === 'rule') rule.push(event.observationToInputMs);
    else {
      model.push(event.observationToInputMs);
      if (Number.isFinite(event.inference.durationMs)) inferenceMs.push(event.inference.durationMs);
    }
  }
  return { model, rule, inferenceMs };
}

export function timingSummary(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const samples = sorted.length;
  const middle = Math.floor(samples / 2);
  return {
    samples,
    median: samples ? (sorted[middle]! + sorted[Math.floor((samples - 1) / 2)]!) / 2 : null,
    p95: sorted[Math.ceil(samples * 0.95) - 1] ?? null,
  };
}

/** Group by the actual executor. A review includes time spent on any initial choice. */
export function inputTimings(attempts: AttemptRecord[]) {
  const buckets = new Map<string, number[]>();
  for (const attempt of attempts) {
    for (const { inference, observationToInputMs } of timedInputs(attempt)) {
      const label = inference.source === 'rule' ? 'Local rule'
        : [inference.model, inference.source, inference.playMode].filter(Boolean).join(' · ');
      const bucket = buckets.get(label) ?? [];
      bucket.push(observationToInputMs);
      buckets.set(label, bucket);
    }
  }
  return Array.from(buckets, ([label, values]) => ({ label, ...timingSummary(values) }));
}
