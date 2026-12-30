import { decisionDelays } from '../contracts/index.ts';
import type { ActionExecution, AttemptRecord, PlayConcurrency, Scenario } from '../contracts/index.ts';

type InputTiming = Pick<ActionExecution, 'result' | 'observationToInputMs'>;

interface Sample {
  attempt: AttemptRecord;
  elapsedMs: number;
  generation: number;
}

/** Compare full groups at the same width. A slow or failed play can trigger backoff immediately. */
class AutoConcurrency {
  limit = 1;
  generation = 0;
  private durations: number[] = [];
  private soloLatency?: number;
  private previousRate = 0;
  private coolingDown = false;
  private readonly inputBackoffs = new Map<number, { healthyGroups: number; remaining: number }>();

  observeInputs(recent: InputTiming[], generation: number) {
    if (generation !== this.generation || this.limit <= 1 || recent.length < 3) return;
    const stale = recent.filter(input => input.result === 'stale').length;
    const baseline = this.soloLatency;
    const slow = baseline !== undefined && recent.slice(-3).every(input =>
      input.observationToInputMs > baseline + Math.max(750, baseline * 0.75));
    if (stale >= 2 || slow) this.backOffInput();
  }

  private backOffInput() {
    if (this.limit > 1) {
      const previous = this.inputBackoffs.get(this.limit);
      const healthyGroups = Math.min(8, (previous?.healthyGroups ?? 1) * 2);
      this.inputBackoffs.set(this.limit, { healthyGroups, remaining: healthyGroups });
    }
    this.resize(Math.max(1, Math.floor(this.limit / 2)), true);
  }

  observe({ attempt, elapsedMs, generation }: Sample, headroom: boolean, manualBaseline = false) {
    if (generation !== this.generation) return;
    const delays = decisionDelays(attempt).model.sort((a, b) => a - b);
    const latency = delays[Math.floor(delays.length / 2)] ?? attempt.lastInference?.durationMs;
    if ((manualBaseline || this.limit === 1 || this.soloLatency === undefined) && latency !== undefined) this.soloLatency = latency;
    const slow = latency !== undefined && this.soloLatency !== undefined &&
      latency > this.soloLatency + Math.max(250, this.soloLatency * 0.5);
    const reason = attempt.outcome?.stopReason;
    const failed = reason === 'time-limit' || reason === 'browser-error';
    if (manualBaseline) {
      // The baseline ran alone. A timeout at that width is no reason to add workers.
      if (failed || reason === 'model-error' || attempt.decisionTimeouts) this.resize(1, true);
      return;
    }
    if (reason === 'model-error' || attempt.decisionTimeouts || slow) {
      this.backOffInput();
      return;
    }
    if (!headroom || failed) {
      this.resize(Math.max(1, Math.floor(this.limit / 2)), true);
      return;
    }
    this.durations.push(Math.max(1, elapsedMs));
    if (this.durations.length < this.limit) return;

    const meanDuration = this.durations.reduce((a, b) => a + b, 0) / this.durations.length;
    const rate = this.limit / meanDuration;
    // A full healthy group rehabilitates this width. Repeated failures there
    // require progressively more healthy work at the width immediately below it.
    this.inputBackoffs.delete(this.limit);
    const nextWidth = this.inputBackoffs.get(this.limit + 1);
    if (nextWidth && nextWidth.remaining > 0) nextWidth.remaining--;
    if (this.coolingDown) {
      this.resize(this.limit, false);
    } else if (this.limit > 1 && rate <= this.previousRate) {
      this.resize(this.limit - 1, true);
    } else if (nextWidth && nextWidth.remaining > 0) {
      this.resize(this.limit, false);
    } else {
      this.resize(this.limit + 1, false);
      this.previousRate = rate;
    }
  }

  private resize(limit: number, coolDown: boolean) {
    this.limit = limit;
    this.generation++;
    this.durations = [];
    this.coolingDown = coolDown;
    this.previousRate = 0;
  }
}

interface AdaptiveQueue {
  count: number;
  plan(count: number, signal: AbortSignal): Promise<Scenario[]>;
}

export async function playScoredQueue(
  source: Scenario[] | AdaptiveQueue, concurrency: PlayConcurrency, signal: AbortSignal,
  play: (scenario: Scenario, signal: AbortSignal, onInputTiming?: (input: InputTiming) => void) => Promise<AttemptRecord>,
  hasComputeHeadroom: () => Promise<boolean>,
) {
  const auto = new AutoConcurrency();
  if (concurrency !== 'auto') auto.limit = concurrency;
  const scenarios = Array.isArray(source) ? source : [];
  const total = Array.isArray(source) ? source.length : source.count;
  if (Array.isArray(source) && concurrency === 'auto' && total > 1 && !signal.aborted && await hasComputeHeadroom().catch(() => false)) {
    auto.limit = 2;
  }
  const stop = new AbortController();
  const workerSignal = AbortSignal.any([signal, stop.signal]);
  // One completion callback per worker. Repeated Promise.race calls otherwise retain
  // one handler per finished sibling on the slowest outstanding attempt.
  type Finished = (Sample & { index: number }) | { error: unknown };
  const active = new Map<number, Promise<void>>();
  const completed: Finished[] = [];
  let ready = Promise.withResolvers<void>();
  const finish = (result: Finished) => {
    completed.push(result);
    ready.resolve();
  };
  let next = 0;
  try {
    while (next < total || active.size) {
      // Complete one baseline play before assigning its first alternatives.
      const baseline = next === 0 && !Array.isArray(source);
      const limit = () => baseline ? 1 : concurrency === 'auto' ? auto.limit : Math.min(auto.limit, concurrency);
      while (!workerSignal.aborted && next < total && active.size < limit()) {
        if (!Array.isArray(source) && next === scenarios.length) {
          const count = Math.min(10, limit() - active.size, total - next);
          const batch = await source.plan(count, workerSignal);
          if (batch.length !== count) throw new Error('The planner returned an incomplete group of objectives.');
          scenarios.push(...batch);
          if (workerSignal.aborted || active.size >= limit()) break;
        }
        const index = next++;
        const start = performance.now();
        const generation = auto.generation;
        const recent: InputTiming[] = [];
        const onInputTiming = (input: InputTiming) => {
          recent.push(input);
          if (recent.length > 4) recent.shift();
          auto.observeInputs(recent, generation);
        };
        active.set(index, play(scenarios[index]!, workerSignal, onInputTiming).then(attempt => finish({
          index, attempt, generation, elapsedMs: performance.now() - start,
        }), (error: unknown) => finish({ error })));
      }
      if (!active.size) break;
      await ready.promise;
      const finished = completed.shift()!;
      if (!completed.length) ready = Promise.withResolvers<void>();
      if ('error' in finished) throw finished.error;
      active.delete(finished.index);
      if (next < total && !workerSignal.aborted && finished.generation === auto.generation) {
        const manual = concurrency !== 'auto';
        auto.observe(finished, manual || await hasComputeHeadroom().catch(() => false), manual && baseline);
        if (manual) auto.limit = Math.min(auto.limit, concurrency);
      }
    }
  } finally {
    stop.abort();
    await Promise.allSettled(active.values());
  }
  signal.throwIfAborted();
}
