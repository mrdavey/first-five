import type { InferenceRequest } from './ports.ts';

/** Cumulative host CPU ticks and instantaneous memory. No game or model data. */
export interface HostCounters {
  idle: number;
  total: number;
  totalMemory: number;
  freeMemory: number;
  runnerRss: number;
}

export interface ComputeSample {
  at: string;
  cpuPercent?: number;
  usedMemory: number;
  totalMemory: number;
  runnerRss: number;
}

export interface RunMetrics {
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
}
