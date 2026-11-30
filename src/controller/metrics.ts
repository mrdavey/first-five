import { untilAborted } from '../campaign/model.ts';
import type { ControllerBridge, HostCounters, InferenceAdapter, RunMetrics, RunOptions, RunRecord } from '../contracts/index.ts';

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
  retry: boolean,
): Promise<RunRecord> {
  let metrics = emptyMetrics(retry);
  let previous: HostCounters | undefined;
  let saved: RunRecord | undefined;
  let sampling = false;
  let open = true;
  let hydrated = !retry;
  function publish() {
    if (open && hydrated) options.onProgress?.({ metrics: structuredClone(metrics) });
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
    return { ...record, metrics: structuredClone(metrics) };
  }
  const measuredBridge: ControllerBridge = {
    ...bridge,
    async loadRun(id) {
      const record = await bridge.loadRun(id);
      if (!hydrated && record) {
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
  const interval = setInterval(() => void sample(), 2000);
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
