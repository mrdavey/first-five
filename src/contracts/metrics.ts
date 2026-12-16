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

export function decisionDelays(attempt: AttemptRecord) {
  const seen = new Set<number>();
  const model: number[] = [], rule: number[] = [], inferenceMs: number[] = [];
  for (const event of attempt.events) {
    if (event.result !== 'applied' || event.action.type === 'wait' || !Number.isFinite(event.observationToInputMs)) continue;
    if (event.decisionNumber !== undefined) {
      if (seen.has(event.decisionNumber)) continue;
      seen.add(event.decisionNumber);
    }
    if (event.inference.source === 'rule') rule.push(event.observationToInputMs);
    else {
      model.push(event.observationToInputMs);
      if (Number.isFinite(event.inference.durationMs)) inferenceMs.push(event.inference.durationMs);
    }
  }
  return { model, rule, inferenceMs };
}
