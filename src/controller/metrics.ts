import { untilAborted } from '../campaign/model.ts';
import type { ControllerBridge, HostCounters, InferenceAdapter, RunMetrics, RunOptions, RunRecord, TimingStage } from '../contracts/index.ts';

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
  return { partial, decisionTimeouts: 0, requests: {}, contextRecoveries: { visual: 0, text: 0 }, recentCompute: [], computeSamples: 0 };
}

export function sampleCompute(metrics: RunMetrics, host: HostCounters, previous?: HostCounters) {
  const ticks = previous ? host.total - previous.total : 0;
  const cpuPercent = previous && ticks > 0
    ? Math.min(100, Math.max(0, 100 * (1 - (host.idle - previous.idle) / ticks))) : undefined;
  metrics.availableBytes = host.availableBytes;
  metrics.computeSamples++;
  if (cpuPercent !== undefined) metrics.peakCpuPercent = Math.max(metrics.peakCpuPercent ?? 0, cpuPercent);
  metrics.peakHostMemory = Math.max(metrics.peakHostMemory ?? 0, host.totalMemory - host.freeMemory);
  metrics.peakRunnerRss = Math.max(metrics.peakRunnerRss ?? 0, host.runnerRss);
  metrics.recentCompute.push({ at: new Date().toISOString(), cpuPercent, usedMemory: host.totalMemory - host.freeMemory,
    totalMemory: host.totalMemory, runnerRss: host.runnerRss });
  if (metrics.recentCompute.length > 120) metrics.recentCompute.shift();
}

export function recordTiming(metrics: RunMetrics, stage: TimingStage, ms?: number) {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return;
  const samples = (metrics.timings ??= {})[stage] ??= [];
  samples.push(Math.round(ms));
  if (samples.length > 120) samples.shift();
}

export function recordingEstimate(run: RunRecord, available?: number) {
  const finished = run.attempts.filter(a => a.outcome);
  const measured = finished.filter(a => a.evidence.length && a.evidence.every(e => e.bytes !== undefined));
  if (!measured.length || available === undefined) return;
  const bytes = measured.reduce((sum, a) => sum + a.evidence.reduce((n, e) => n + e.bytes!, 0), 0);
  const trial = run.input.mode === 'independent' || run.input.mode === 'directed';
  const total = run.limits.scoredAttempts + (trial ? 0 : (run.demonstration ? 1 : 2) + (run.limits.maxFollowUps ?? 1));
  const remaining = Math.max(0, total - finished.length) * (bytes / measured.length);
  return { remaining, available, low: remaining > 0 && remaining * 1.2 > available };
}

/** One invocation owns its counters, including concurrent plays and any reporting retry. */
export async function withRunMetrics<T extends Pick<ControllerBridge,
  'readHostCounters' | 'capture' | 'execute' | 'closeAttempt' | 'loadRun' | 'saveRun'>>(
  bridge: T, inference: InferenceAdapter, options: RunOptions,
  run: (bridge: T, model: InferenceAdapter, options: RunOptions) => Promise<RunRecord>,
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
  let playing = 0;
  let idle = Promise.withResolvers<void>();
  const model: InferenceAdapter = {
    prepareDevice: (notify, signal) => inference.prepareDevice(notify, signal),
    async generate(request, signal) {
      const queued = performance.now();
      if (request.purpose === 'review-controls' && playing) {
        const wait = async () => { while (playing && !signal?.aborted) await idle.promise; };
        if (signal) await untilAborted(signal, wait);
        else await wait();
      }
      if (request.purpose === 'play') playing++;
      const counts = metrics.requests[request.purpose] ??= { device: 0, cloud: 0, failed: 0, cancelled: 0, durationMs: 0 };
      try {
        const execute = async () => {
          if (request.purpose === 'play' || request.purpose === 'review-controls') recordTiming(metrics, 'queue', performance.now() - queued);
          const start = performance.now();
          try {
            return await inference.generate(request, signal, (result, tokens, diagnostic) => {
              if (!open) return;
              const usage = metrics.decisions ??= { selected: 0, review: 0, unavailable: 0, metered: 0, inputTokens: 0 };
              if (diagnostic) {
                const reasons = usage.fallbackReasons ??= {};
                reasons[diagnostic.reason] = (reasons[diagnostic.reason] ?? 0) + 1;
              }
              if (diagnostic?.sent === false) return;
              usage[result]++;
              if (tokens !== undefined) {
                usage.metered++;
                usage.inputTokens += tokens;
              }
            }, event => {
              if (!open) return;
              const sdk = metrics.sdkCalls ??= { started: 0, failed: 0, cancelled: 0, cloud: 0, device: 0, unknown: 0,
                inputMetered: 0, outputMetered: 0, inputTokens: 0, outputTokens: 0 };
              if (event.status === 'returned') {
                sdk[event.source ?? 'unknown']++;
                if (event.inputTokens !== undefined) { sdk.inputMetered++; sdk.inputTokens += event.inputTokens; }
                if (event.outputTokens !== undefined) { sdk.outputMetered++; sdk.outputTokens += event.outputTokens; }
              } else sdk[event.status]++;
            });
          } finally {
            if (open && request.purpose === 'play' && !signal?.aborted) recordTiming(metrics, 'generation', performance.now() - start);
          }
        };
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
      } finally {
        if (request.purpose === 'play' && --playing === 0) {
          idle.resolve();
          idle = Promise.withResolvers<void>();
        }
        publish();
      }
    },
  };
  function snapshot(record: RunRecord) {
    // Count evidence by checkpoint, so retries and repeated close calls cannot inflate the total.
    const files = record.attempts.flatMap(a => a.evidence);
    metrics.evidenceBytes = files.length && files.every(file => file.bytes !== undefined)
      ? files.reduce((sum, file) => sum + file.bytes!, 0) : undefined;
    const current = currentMetrics();
    current.decisionTimeouts = record.attempts.reduce((sum, attempt) => sum + (attempt.decisionTimeouts ?? 0), 0);
    metrics.decisionTimeouts = current.decisionTimeouts;
    return { ...record, metrics: current };
  }
  const measuredBridge: T = {
    ...bridge,
    async capture(id) {
      const frame = await bridge.capture(id);
      recordTiming(metrics, 'capture', frame.timing?.captureMs);
      recordTiming(metrics, 'ocr', frame.timing?.ocrMs);
      return frame;
    },
    async execute(input) {
      const result = await bridge.execute(input);
      recordTiming(metrics, 'targetCheck', result.targetCheckMs);
      recordTiming(metrics, 'dispatch', result.dispatchMs);
      return result;
    },
    async closeAttempt(id) {
      const start = performance.now();
      const video = await bridge.closeAttempt(id);
      if (video) recordTiming(metrics, 'recordingFlush', performance.now() - start);
      return video;
    },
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
      const start = performance.now();
      await bridge.saveRun(next, revision);
      recordTiming(metrics, 'checkpoint', performance.now() - start);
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
