import { decisionDelays, evaluateObjectives, inputTimings } from '../contracts/index.ts';
import type { RunRecord } from '../contracts/index.ts';
import { terminalAttempts } from './play-coverage.ts';

export function p95(values: number[]) {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? null;
}

/** Repeated sessions can verify a question but cannot create new questions. */
export function measurePlay(run: RunRecord, elapsedMs = run.metrics?.elapsedMs) {
  const scenarios = new Map(run.scenarios.map(s => [s.id, s]));
  const attempts = terminalAttempts(run);
  const questions = new Set<string>();
  for (const answer of evaluateObjectives(run, attempts)) {
    if (answer.status !== 'answered' || !answer.eventIds.length) continue;
    const scenario = scenarios.get(answer.scenarioId)!;
    const prior = scenario.revisitOf && run.attempts.find(a => a.id === scenario.revisitOf);
    const target = scenario.targetKey ?? scenario.landmarkEvidence?.scene ?? scenario.goalEvidence?.text ??
      (prior ? prior.observations.find(o => o.visibleFailure)?.visibleFailure ?? prior.stallEvidence?.kind : undefined) ??
      scenario.questionKey ?? scenario.observableOutcome;
    questions.add(JSON.stringify([answer.requirement, target.toLowerCase().trim(), scenario.stallTrial?.role,
      scenario.intent === 'vary' || scenario.intent === 'recover' ? scenario.intent : undefined]));
  }
  const scored = attempts.filter(a => scenarios.get(a.scenarioId)?.kind === 'scored');
  const samples = scored.map(decisionDelays);
  const model = samples.flatMap(s => s.model), rule = samples.flatMap(s => s.rule);
  const inferenceMs = samples.flatMap(s => s.inferenceMs);
  const stale = scored.reduce((n, a) => n + a.events.filter(e => e.result === 'stale').length, 0);
  return { questions: questions.size, perMinute: elapsedMs && elapsedMs > 0 ? questions.size * 60000 / elapsedMs : null,
    model, rule, inferenceMs, stale, bySource: inputTimings(scored), timeouts: run.metrics?.decisionTimeouts ?? null };
}
