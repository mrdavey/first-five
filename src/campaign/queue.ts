import type { AttemptRecord, PlayConcurrency, Scenario } from '../contracts/index.ts';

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

  observe({ attempt, elapsedMs, generation }: Sample, headroom: boolean) {
    if (generation !== this.generation) return;
    const delays = attempt.events.map(event => event.observationToInputMs).sort((a, b) => a - b);
    const latency = delays[Math.floor(delays.length / 2)] ?? attempt.lastInference?.durationMs;
    if ((this.limit === 1 || this.soloLatency === undefined) && latency !== undefined) this.soloLatency = latency;
    const slow = latency !== undefined && this.soloLatency !== undefined &&
      latency > this.soloLatency + Math.max(250, this.soloLatency * 0.5);
    const failed = ['time-limit', 'model-error', 'browser-error'].includes(attempt.outcome?.stopReason ?? '');
    if (!headroom || slow || failed) {
      this.resize(Math.max(1, Math.floor(this.limit / 2)), true);
      return;
    }
    this.durations.push(Math.max(1, elapsedMs));
    if (this.durations.length < this.limit) return;

    const meanDuration = this.durations.reduce((a, b) => a + b, 0) / this.durations.length;
    const rate = this.limit / meanDuration;
    if (this.coolingDown) {
      this.resize(this.limit, false);
    } else if (this.limit > 1 && rate <= this.previousRate) {
      this.resize(this.limit - 1, true);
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

export async function playScoredQueue(
  scenarios: Scenario[], concurrency: PlayConcurrency, signal: AbortSignal,
  play: (scenario: Scenario, signal: AbortSignal) => Promise<AttemptRecord>,
  hasComputeHeadroom: () => Promise<boolean>,
) {
  const auto = new AutoConcurrency();
  if (concurrency === 'auto' && scenarios.length > 1 && !signal.aborted && await hasComputeHeadroom().catch(() => false)) {
    auto.limit = 2;
  }
  const stop = new AbortController();
  const workerSignal = AbortSignal.any([signal, stop.signal]);
  const active = new Map<number, Promise<Sample & { index: number }>>();
  let next = 0;
  try {
    while (next < scenarios.length || active.size) {
      const limit = concurrency === 'auto' ? auto.limit : concurrency;
      while (!workerSignal.aborted && next < scenarios.length && active.size < limit) {
        const index = next++;
        const start = performance.now();
        const generation = auto.generation;
        active.set(index, play(scenarios[index]!, workerSignal).then(attempt => ({
          index, attempt, generation, elapsedMs: performance.now() - start,
        })));
      }
      if (!active.size) break;
      const finished = await Promise.race(active.values());
      active.delete(finished.index);
      if (concurrency === 'auto' && next < scenarios.length && !workerSignal.aborted &&
          finished.generation === auto.generation) {
        auto.observe(finished, await hasComputeHeadroom().catch(() => false));
      }
    }
  } finally {
    stop.abort();
    await Promise.allSettled(active.values());
  }
  signal.throwIfAborted();
}
