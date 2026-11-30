import { untilAborted } from '../campaign/model.ts';
import type { ControllerBridge, HostCounters, InferenceAdapter, RunMetrics, RunOptions, RunRecord } from '../contracts/index.ts';

const SAMPLE_INTERVAL_MS = 2000;

/** Older recordings have no invocation clock. Only use their timestamps when the
 * host samples corroborate the whole interval; an idle gap before retry is unknown. */
export function savedElapsedMs(run: RunRecord): number | null {
  const measured = run.metrics?.elapsedMs;
  if (measured !== undefined) return typeof measured === 'number' && Number.isFinite(measured) && measured >= 0 ? measured : null;
  const metrics = run.metrics;
  const begin = Date.parse(run.createdAt);
  const end = Date.parse(run.phase === 'completed' ? run.report?.completedAt ?? '' : run.updatedAt);
  const elapsed = end - begin;
  if (!metrics || metrics.partial || !metrics.computeSamples || !Number.isFinite(elapsed) || elapsed < 0 ||
      elapsed > (metrics.computeSamples + 1) * SAMPLE_INTERVAL_MS) return null;
  const sampledAtEnd = metrics.recentCompute.some(sample => Math.abs(Date.parse(sample.at) - end) <= SAMPLE_INTERVAL_MS * 2);
  return sampledAtEnd ? elapsed : null;
}

export function formatRunTime(ms: number | null) {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'Unavailable';
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600), minutes = Math.floor(total / 60) % 60, seconds = total % 60;
  return (hours ? hours + 'h ' : '') + (hours || minutes ? minutes + 'm ' : '') + seconds + 's';
}

export function emptyMetrics(partial = false): RunMetrics {
  return { partial, requests: {}, contextRecoveries: { visual: 0, text: 0 }, recentCompute: [], computeSamples: 0 };
}

export function sampleCompute(metrics: RunMetrics, host: HostCounters, previous?: HostCounters) {
  const ticks = previous ? host.total - previous.total : 0;
  const cpuPercent = previous && ticks > 0
    ? Math.min(100, Math.max(0, 100 * (1 - (host.idle - previous.idle) / ticks))) : undefined;
  metrics.computeSamples++;
  if (cpuPercent !== undefined) metrics.peakCpuPercent = Math.max(metrics.peakCpuPercent ?? 0, cpuPercent);
  metrics.peakRunnerRss = Math.max(metrics.peakRunnerRss ?? 0, host.runnerRss);
  metrics.recentCompute.push({ at: new Date().toISOString(), cpuPercent, usedMemory: host.totalMemory - host.freeMemory,
    totalMemory: host.totalMemory, runnerRss: host.runnerRss });
  if (metrics.recentCompute.length > 120) metrics.recentCompute.shift();
}

/** One invocation owns its counters, including concurrent plays and any reporting retry. */
export async function withRunMetrics(
  bridge: ControllerBridge, inference: InferenceAdapter, options: RunOptions,
  run: (bridge: ControllerBridge, model: InferenceAdapter, options: RunOptions) => Promise<RunRecord>,
  operation: 'start' | 'retry' | 'brief',
): Promise<RunRecord> {
  const startedAt = performance.now();
  const retry = operation !== 'start';
  let priorMs: number | null = retry ? null : 0;
  let metrics = emptyMetrics(retry);
  let previous: HostCounters | undefined;
  let saved: RunRecord | undefined;
  let sampling = false;
  let open = true;
  let hydrated = !retry;
  function currentMetrics() {
    const elapsedMs = priorMs === null ? null : priorMs + (operation === 'brief' ? 0 : Math.round(performance.now() - startedAt));
    return { ...structuredClone(metrics), elapsedMs };
  }
  function publish() {
    if (open && hydrated) options.onProgress?.({ metrics: currentMetrics() });
  }
  async function sample() {
    if (sampling || !hydrated) return;
    sampling = true;
    try {
      const host = await bridge.readHostCounters();
      if (open) {
        sampleCompute(metrics, host, previous);
        previous = host;
        publish();
      }
    } catch { /* Host telemetry is optional when the runner disconnects. */ }
    finally { sampling = false; }
  }
  const model: InferenceAdapter = {
    prepareDevice: (notify, signal) => inference.prepareDevice(notify, signal),
    async generate(request, signal) {
      const counts = metrics.requests[request.purpose] ??= { device: 0, cloud: 0, failed: 0, cancelled: 0, durationMs: 0 };
      try {
        const execute = () => inference.generate(request, signal);
        const reply = signal ? await untilAborted(signal, execute) : await execute();
        counts[reply.trace.source]++;
        counts.durationMs += reply.trace.durationMs;
        if (reply.trace.contextRecovery) {
          const recoveries = metrics.contextRecoveries ??= { visual: 0, text: 0 };
          recoveries[reply.trace.contextRecovery]++;
        }
        return reply;
      } catch (error) {
        if (signal?.aborted) counts.cancelled++;
        else counts.failed++;
        throw error;
      } finally { publish(); }
    },
  };
  function snapshot(record: RunRecord) {
    return { ...record, metrics: currentMetrics() };
  }
  const measuredBridge: ControllerBridge = {
    ...bridge,
    async loadRun(id) {
      const record = await bridge.loadRun(id);
      if (!hydrated && record) {
        priorMs = savedElapsedMs(record);
        metrics = structuredClone(record.metrics ?? emptyMetrics(true));
        hydrated = true;
        void sample();
      }
      return record;
    },
    async saveRun(record, revision) {
      const next = snapshot(record);
      await bridge.saveRun(next, revision);
      saved = next;
    },
  };
  void sample();
  // The clock also updates if host telemetry is unavailable or its first read hangs.
  const interval = setInterval(() => { publish(); void sample(); }, SAMPLE_INTERVAL_MS);
  try {
    const result = await run(measuredBridge, model, { ...options,
      onCheckpoint: record => options.onCheckpoint?.(saved?.revision === record.revision ? saved : snapshot(record)) });
    // Return the identical durable snapshot, even if a sample arrived during the final write.
    return saved?.revision === result.revision ? saved : result;
  } finally {
    open = false;
    clearInterval(interval);
  }
}
