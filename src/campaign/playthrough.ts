import { formatGameAction, visibleGameKeys } from '../game-controls.ts';
import type { AttemptRecord, CapturedObservation, InferenceRequest, PlayIntent, RunRecord, Scenario, ScenarioDraft } from '../contracts/index.ts';

type Context = NonNullable<Extract<InferenceRequest, { purpose: 'plan' }>['input']['playthrough']>;

const strategies: Record<PlayIntent, string> = {
  advance: 'Play toward the game objective, continuing beyond the furthest observed milestone until a visible ending or the budget.',
  explore: 'Choose an available branch or advertised mechanic that earlier players have not explored. Continue playing after trying it.',
  vary: 'Reach a familiar situation and vary one plausible choice, ordering, timing or interaction. Observe the consequence and keep playing.',
  recover: 'Approach a challenge like a new player. Make a plausible mistake, try to recover, and continue toward the game objective.',
  reproduce: 'Independently revisit the conditions of the earlier failure and check whether it recurs or recovers.',
};

/** Prefer labeled instructions; a visual model may also point out an exact objective quote.
 * Keep the source observation and exclude button captions, input hints and numeric HUD labels. */
export function recordVisibleObjectives(attempt: AttemptRecord, frame: CapturedObservation, quote?: string) {
  const lines = frame.visibleText ?? [];
  if (!lines.length) return;
  const captions = new Set(frame.visibleControls?.map(c => c.label.toLowerCase()));
  const labeled = /^(?:(?:current|your|main) )?(?:goal|objective|mission|task|quest)(?:\s*[:–—-]\s*|\s+is\s+(?:to\s+)?|\s*$)/i;
  const imperative = /^(?:collect|reach|deliver|survive|avoid|match|arrange|find|activate|rescue|defeat|protect|escape|complete|clear|connect|solve|guide)\b/i;
  const candidates: string[] = [];
  for (const [index, line] of lines.entries()) {
    const label = line.match(labeled);
    if (label) candidates.push(line.slice(label[0].length).trim() || lines[index + 1] || '');
    else if (imperative.test(line)) candidates.push(line);
  }
  // A model can copy a real place name from a loading screen before play starts.
  // Keep explicitly labeled objectives, but never promote that status via a model quote.
  if (quote?.trim() && lines.some(line => !/^(?:loading|initiali[sz]ing|connecting|please wait)\b/i.test(line.trim()) &&
      line.toLowerCase().includes(quote.trim().toLowerCase()))) candidates.push(quote);
  for (const text of candidates.map(s => s.trim())) {
    if (text.length < 8 || text.length > 220 || !/\p{L}{2}.*\s+.*\p{L}{2}/u.test(text) ||
        captions.has(text.toLowerCase()) || /^(?:score|time(?:r)?|points?|loading|fps)\b.*\d/i.test(text)) continue;
    const current = attempt.observedObjectives ??= [];
    if (current.length >= 8) break;
    if (!current.some(goal => goal.text.toLowerCase() === text.toLowerCase())) {
      current.push({ text, observationId: frame.observation.id });
    }
  }
}

function outcomeSignature(attempt: AttemptRecord) {
  return attempt.observations.find(o => o.visibleFailure)?.visibleFailure ??
    (['blocked', 'no-progress'].includes(attempt.outcome?.stopReason ?? '') ? attempt.outcome?.observedOutcome : undefined);
}

function campaignCoverage(run: RunRecord, finished: AttemptRecord[]): Context['coverage'] {
  const milestones = new Map<string, { scene: string; sessions: number }>();
  const keys = new Map<string, number>();
  const advertised = new Set(run.knowledge?.keys ?? []);
  for (const attempt of finished) {
    for (const key of visibleGameKeys(attempt.taughtControls ?? [])) advertised.add(key);
    const used = new Set<string>();
    for (const event of attempt.events) {
      if (event.result !== 'applied' || event.action.type !== 'key') continue;
      used.add(event.action.key);
      if (event.action.withKey) used.add(event.action.withKey);
    }
    for (const key of used) keys.set(key, (keys.get(key) ?? 0) + 1);
    const observations = new Set(attempt.observations.map(o => o.id));
    const visited = new Set<string>();
    for (const milestone of [...(attempt.milestones ?? []), ...(attempt.checkpoint ? [attempt.checkpoint] : [])]) {
      if (!observations.has(milestone.observationId)) continue;
      const name = milestone.scene.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '').trim();
      const identity = name.toLowerCase().replace(/\s+/g, ' ');
      if (!identity || visited.has(identity)) continue;
      visited.add(identity);
      const match = milestones.get(identity);
      milestones.set(identity, { scene: name.slice(0, 110), sessions: (match?.sessions ?? 0) + 1 });
    }
  }
  return {
    uniqueMilestones: milestones.size,
    leastVisited: [...milestones.values()].sort((a, b) => a.sessions - b.sessions).slice(0, 8),
    appliedKeys: Array.from(keys, ([key, sessions]) => ({ key, sessions })).sort((a, b) => a.sessions - b.sessions).slice(0, 24),
    untriedKeys: [...advertised].filter(key => !keys.has(key)).slice(0, 24),
  };
}

/** Each slot starts with ordinary play, expands coverage, or independently checks a concrete lead. */
export function planContext(run: RunRecord, count: number) {
  const scenarios = new Map(run.scenarios.map(s => [s.id, s]));
  const assigned = run.scenarios.filter(s => s.kind === 'scored');
  const finished = run.attempts.filter(a => a.outcome).sort((a, b) => a.outcome!.endedAt.localeCompare(b.outcome!.endedAt));
  const ended = new Set(finished.map(a => a.scenarioId));
  const bounded = (text: string) => text.slice(0, 220);
  const openGoals = assigned.filter(s => !ended.has(s.id)).map(s => bounded(s.description)).slice(-20);
  const recent = finished.slice(-8).map(attempt => ({
    objective: bounded(scenarios.get(attempt.scenarioId)!.description),
    stopped: attempt.outcome!.stopReason,
    observed: bounded(outcomeSignature(attempt) ?? attempt.outcome!.observedOutcome),
    milestone: attempt.checkpoint?.scene,
    inputs: [...new Set(attempt.events.filter(e => e.result === 'applied' && e.action.type !== 'wait')
      .map(e => e.action.type === 'click' ? 'click a visible target' : formatGameAction(e.action)))].slice(-8),
  }));
  const byId = new Map(finished.map(a => [a.id, a]));
  const revisited = new Set(assigned.flatMap(s => {
    const prior = s.revisitOf && byId.get(s.revisitOf);
    return prior ? [outcomeSignature(prior)] : [];
  }));
  const lead = finished.findLast(a => scenarios.get(a.scenarioId)?.kind === 'scored' &&
    outcomeSignature(a) && !revisited.has(outcomeSignature(a)));
  const cycle: PlayIntent[] = ['advance', 'explore', 'vary', 'advance', 'recover'];
  const slots = Array.from({ length: count }, (_, index) => {
    const retry = index === 0 ? lead : undefined;
    const intent = retry ? 'reproduce' : cycle[(assigned.length + index) % cycle.length]!;
    const focus = strategies[intent] + (retry ? ' Prior observation: ' + bounded(outcomeSignature(retry)!) : '');
    return { intent, focus, ...(retry ? { revisitOf: retry.id } : {}) };
  });
  const context: Context = {
    completed: finished.filter(a => scenarios.get(a.scenarioId)?.kind === 'scored').length,
    coverage: campaignCoverage(run, finished),
    focus: slots.map((s, i) => String(i + 1) + '. ' + s.focus).join('\n'), openGoals, recent,
  };
  return { context, slots };
}

/** Catch small wording changes to the same assignment. Keep numbers, directions,
 * timings and target names because a small change to any of those can be a new test. */
export function repeatsObjective(draft: ScenarioDraft, existing: ScenarioDraft[]): boolean {
  const normalized = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => !['a', 'an', 'the', 'to', 'and', 'player', 'try', 'attempt', 'use', 'uses', 'using'].includes(word)).join(' ');
  const goal = normalized(draft.description), outcome = normalized(draft.observableOutcome);
  return existing.some(s => s.description.trim().toLowerCase() === draft.description.trim().toLowerCase() ||
    (goal && goal === normalized(s.description) && outcome === normalized(s.observableOutcome)));
}

export function fallbackObjective(slot: ReturnType<typeof planContext>['slots'][number], run: RunRecord, context: Context, index: number) {
  const next = context.completed + index;
  const objectives = run.knowledge?.objectives ?? [];
  const target = objectives[next % Math.max(1, objectives.length)] ?? 'the objective shown by the game';
  const { untriedKeys, leastVisited } = context.coverage;
  const untried = untriedKeys[next % Math.max(1, untriedKeys.length)];
  const landmark = leastVisited[next % Math.max(1, leastVisited.length)];
  let condition = '';
  if (slot.intent === 'explore' && untried) {
    condition = ' Use the advertised ' + untried + ' control when the corresponding situation is visible.';
  } else if (landmark && slot.intent !== 'reproduce') {
    condition = ' If this situation recurs, choose a feasible next step from the current layout: ' + landmark.scene + '.';
  }
  return {
    description: slot.focus + ' Play toward ' + target.slice(0, 180) + '.' + condition,
    observableOutcome: slot.intent === 'reproduce' ? 'Record the visible failure or a successful recovery in the new session.'
      : 'Record a new visible milestone, an ending, or the obstacle that prevented further play.',
  } satisfies Pick<Scenario, 'description' | 'observableOutcome'>;
}
