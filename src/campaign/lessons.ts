import type { InferenceRequest, RunRecord, Scenario } from '../contracts/index.ts';

type PriorPlay = NonNullable<Extract<InferenceRequest, { purpose: 'play' }>['input']['priorPlays']>[number];

function keywords(text: string) {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter(word => word.length > 2));
}

/** Read only finished plays from this run. Prefer related scenarios, then recent observations. */
export function priorPlays(run: RunRecord, target: Scenario): PriorPlay[] {
  if (target.kind === 'discovery') return [];
  const goals = keywords(target.description + ' ' + target.observableOutcome);
  const scenarios = new Map(run.scenarios.map(scenario => [scenario.id, scenario]));
  const candidates = [];
  for (const attempt of run.attempts) {
    const { outcome } = attempt;
    const scenario = scenarios.get(attempt.scenarioId);
    if (!scenario || !outcome || scenario.id === target.id) continue;
    if (!['completed', 'loss', 'blocked', 'decision-limit'].includes(outcome.stopReason)) continue;
    const event = attempt.events.findLast(item => item.result === 'applied' && item.afterObservationId &&
      item.observedChange && !item.observedChange.startsWith('The captured image '));
    if (!event && outcome.stopReason === 'decision-limit') continue;
    const lesson: PriorPlay = {
      attemptId: attempt.id,
      scenario: scenario.description.slice(0, 160),
      observed: (outcome.stopReason === 'decision-limit' ? event!.observedChange! : outcome.observedOutcome).slice(0, 220),
      ...(event && { change: event.observedChange!.slice(0, 160) }),
      ...(event && event.action.type !== 'move' && event.action.type !== 'drag' && { action: event.action }),
    };
    const words = keywords(lesson.scenario + ' ' + lesson.observed);
    const overlap = [...goals].filter(word => words.has(word)).length;
    candidates.push({ lesson, overlap, endedAt: outcome.endedAt });
  }
  candidates.sort((a, b) => b.overlap - a.overlap || b.endedAt.localeCompare(a.endedAt));
  const distinct = new Set<string>();
  const selected: PriorPlay[] = [];
  for (const { lesson } of candidates) {
    const key = JSON.stringify([lesson.observed, lesson.action, lesson.change]);
    if (distinct.has(key)) continue;
    distinct.add(key);
    selected.push(lesson);
    if (selected.length === 3) break;
  }
  return selected;
}
