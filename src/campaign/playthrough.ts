import { branchMap, landmarkKey } from './exploration.ts';
import { taughtHolds } from './key-holds.ts';
import { describeStall, reviewForStall } from './stall.ts';
import { findStartControl, groundedKeys, GUIDE_CAPTION, TRAINING_CAPTION, isCanvasMenuCaption, actionHint, timedKeyPrompt, visibleGameKeys, visibleKeyLegend } from '../game-controls.ts';
import { evaluateObjectives, ownedObservations, isRecoveryCaption, INPUT_LIMITS } from '../contracts/index.ts';
import type { ActionEvent, AttemptRecord, CapturedObservation, GameAction, InferenceRequest, PlayIntent, RunRecord, Scenario, ScenarioDraft, ScreenQuote } from '../contracts/index.ts';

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
  const lines = (frame.visibleText ?? []).flatMap(line => line.split(/(?<=[.!?。！？])\s+|(?<=[。！？])(?=\S)/u).map(sentence => sentence.trim()));
  if (!lines.length) return;
  const captions = new Set(frame.visibleControls?.map(c => c.label.toLowerCase()));
  const labeled = /^(?:(?:current|your|main) )?(?:goal|objective|mission|task|quest|objectif|objetivo|obiettivo|ziel|aufgabe|цель|задача|目標|目标|목표)(?:\s*[:：–—-]\s*|\s+is\s+(?:to\s+)?|\s*$)/i;
  const imperative = /^(?:walk (?:over|to|through)|make (?:it|your way) to|pick up|get (?:to|past|through)|bring|dodge|collect|reach|deliver|survive|avoid|match|arrange|find|activate|rescue|defeat|protect|escape|complete|clear|connect|solve|guide)\b/i;
  const candidates: string[] = [];
  for (const [index, line] of lines.entries()) {
    const label = line.match(labeled);
    if (label) candidates.push(line.slice(label[0].length).trim() || lines[index + 1] || '');
    else if (imperative.test(line)) candidates.push(line);
  }
  // Exact words alone do not turn dialogue, a notification, a location or a bonus
  // into a goal. Use the instruction's own language inside a labelled objective block.
  const quoted = quote?.trim();
  if (quoted && lines.some((line, i) =>
    line.trim().toLowerCase() === quoted.toLowerCase() && !/^(?:[+−-]?\d|loading|initiali[sz]ing|connecting|please wait)\b/i.test(line.trim()) &&
    (imperative.test(line) || lines.slice(Math.max(0, i - 2), i).some(previous => labeled.test(previous))))) {
    candidates.push(quoted);
  }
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

/** Visit an optional guide once. Each step uses the controls and instructions on the current frame. */
export function discoveryGuide() {
  type Phase = 'opening' | 'reading' | 'finished';
  let phase: Phase = 'opening';
  let steps = 0;
  const practiced = new Set<string>();
  type Step = { action: GameAction; purpose: string; after: Phase; practice?: string[] };
  return {
    next(frame: CapturedObservation, remaining: number, seekControls = false): Step | undefined {
      const controls = frame.visibleControls ?? [];
      const click = (caption: RegExp, purpose: string, after: Step['after']): Step | undefined => {
        const target = controls.find(c => caption.test(c.label.trim()));
        if (target) return { action: { type: 'click', x: target.x, y: target.y }, purpose, after };
      };
      if (phase === 'opening' && remaining >= 3 && (seekControls || findStartControl(controls))) {
        const purpose = 'Open the visible guide and read its instructions.';
        const help = controls.filter(c => c.source !== 'image' && c.label.trim() === '?');
        return click(GUIDE_CAPTION, purpose, 'reading') ??
          (seekControls ? click(TRAINING_CAPTION, purpose, 'reading') : undefined) ??
          (seekControls && help.length === 1 ? { action: { type: 'click', x: help[0]!.x, y: help[0]!.y },
            purpose, after: 'reading' } : undefined);
      }
      if (phase !== 'reading') return;
      if (!steps && ((!controls.length && !frame.visibleText?.length) ||
          findStartControl(controls) && controls.some(c => GUIDE_CAPTION.test(c.label.trim()) || TRAINING_CAPTION.test(c.label.trim())))) {
        return { action: { type: 'wait', durationMs: 600 }, purpose: 'Wait for the guide to open.', after: 'reading' };
      }
      const exit = click(/^(?:skip tutorial|start(?: game| run| playing)?|resume(?: game)?|play(?: now| game)?|done|finish(?: tutorial)?)$/i,
        'Enter play after reading the guide.', 'finished') ??
        click(/^(?:back|close|main menu|exit tutorial)$/i, 'Close the guide and return to play.', 'finished');
      if (remaining > 2 && steps < 6) {
        if (controls.some(c => /^(?:skip tutorial|exit tutorial)$/i.test(c.label))) {
          for (const line of new Set([...(frame.renderedText ?? []), ...(frame.visibleText ?? [])])) {
            const keys = visibleGameKeys([line]);
            const key = keys.find(k => !practiced.has(line + k));
            if (!key) continue;
            const hold = [...taughtHolds([line], keys).values()].find(a => a.key === key);
            return { action: hold ?? { type: 'key', key, holdMs: /\bhold\b/i.test(line) ? INPUT_LIMITS.holdMs : 500 },
              purpose: 'Follow the current tutorial instruction: “' + line + '”', after: 'reading',
              practice: hold?.withKey ? [line + key, line + hold.withKey] : [line + key] };
          }
        }
        const next = click(/^(?:next(?: page| step)?|continue tutorial)$/i, 'Read the next guide page.', 'reading');
        if (next) return next;
      }
      if (exit) return exit;
      phase = 'finished';
    },
    applied(step: Step) {
      if (phase === 'reading') steps++;
      phase = step.after;
      for (const key of step.practice ?? []) practiced.add(key);
    },
  };
}

/** Capture each displayed binding once with the exact instruction and its source frame. */
export function readBindings(attempt: AttemptRecord, frame: CapturedObservation) {
  const rendered = frame.renderedText ?? [];
  const renderedKeys = new Set(visibleGameKeys(rendered));
  const additional = (frame.visibleText ?? []).filter(line =>
    // A stray glyph before dialogue punctuation is not a control legend.
    !/^[A-Z]\s*[–—]\s*\p{L}[^.!?]*[.!?]\s+\p{L}/u.test(line.trim()) &&
    visibleGameKeys([line]).some(key => !renderedKeys.has(key)));
  const lines = [...rendered, ...additional];
  const controls = attempt.taughtControls ??= [];
  const bindings = attempt.observedBindings ??= [];
  for (const line of lines) {
    if (timedKeyPrompt([line]) || !visibleGameKeys([line]).length) continue;
    if (!controls.includes(line) && controls.length < 12) controls.push(line);
    const legend = visibleKeyLegend(line);
    const clauses = legend.length ? legend : line.split(/(?<=[.!?])\s+|;\s*/).map(text => ({ text, keys: visibleGameKeys([text]) }));
    for (const { text: clause, keys } of clauses) {
      for (const key of keys) {
        if (bindings.length < 40 && !bindings.some(binding => binding.key === key)) {
          bindings.push({ key, text: clause.trim(), observationId: frame.observation.id });
        }
      }
    }
  }
  return bindings;
}

export function canProbeBinding(text: string) {
  return !/\b(?:quit|exit|pause|restart|reset|main menu|ends? (?:the )?(?:game|run|round)|open (?:settings|menu))\b/i.test(text);
}

export function appliedGameplayKeys(attempts: AttemptRecord[]) {
  const keys = new Set<string>();
  for (const attempt of attempts) {
    const owned = ownedObservations(attempt);
    for (const event of attempt.events) {
      if (event.playState !== 'gameplay' || event.result !== 'applied' || event.action.type !== 'key') continue;
      const before = owned.get(event.beforeObservationId);
      const after = event.afterObservationId && owned.get(event.afterObservationId);
      if (!before || !after || before.frameId === after.frameId) continue;
      keys.add(event.action.key);
      if (event.action.withKey) keys.add(event.action.withKey);
    }
  }
  return keys;
}

export function gameplayFrame(frame: CapturedObservation, state: string) {
  if (state !== 'playing' || frame.startControl || frame.observation.result || frame.observation.visibleFailure) return false;
  // Button text can include a separately rendered keyboard or gamepad hint.
  // A clickable interstitial is outside gameplay, even when it animates.
  if (frame.visibleControls?.some(c => /^(?:skip(?: (?:intro|tutorial|to start))?|resume(?: game)?|play again|run again|try again|next|continue)(?:\s+(?:enter|esc(?:ape)?|space|return)(?:\s*\/\s*\w+)*)?[ ›»→]*$/i.test(c.label))) return false;
  return !frame.visibleText?.some(line => /^(?:loading(?:\s.*)?|please wait|game over|paused|you (?:won|lost))[. …!]*$/i.test(line.trim()));
}

function outcomeSignature(attempt: AttemptRecord) {
  return attempt.observations.find(o => o.visibleFailure)?.visibleFailure ??
    (attempt.stallEvidence && !['progressing', 'scripted'].includes(reviewForStall(attempt)?.state ?? '') ?
      'Repeated inputs left the visible playfield nearly unchanged.' : undefined) ??
    (['blocked', 'no-progress'].includes(attempt.outcome?.stopReason ?? '') ? attempt.outcome?.observedOutcome : undefined);
}

function campaignCoverage(run: RunRecord, finished: AttemptRecord[]): Context['coverage'] {
  const milestones = new Map<string, { scene: string; sessions: number }>();
  const keys = new Map<string, number>();
  const advertised = new Set(run.knowledge?.keys ?? []);
  for (const attempt of finished) {
    for (const key of visibleGameKeys(attempt.taughtControls ?? [])) advertised.add(key);
    const used = appliedGameplayKeys([attempt]);
    for (const key of used) keys.set(key, (keys.get(key) ?? 0) + 1);
    const observations = new Set(attempt.observations.map(o => o.id));
    const visited = new Set<string>();
    for (const milestone of [...(attempt.milestones ?? []), ...(attempt.checkpoint ? [attempt.checkpoint] : [])]) {
      if (!observations.has(milestone.observationId)) continue;
      const name = milestone.scene.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '').trim();
      const identity = landmarkKey(name);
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
    untriedKeys: groundedKeys({ controls: run.knowledge?.controls ?? [], keys: [...advertised], effects: run.knowledge?.effects })
      .filter(key => !keys.has(key)).slice(0, 24),
  };
}

/** Each slot starts with ordinary play, expands coverage, or independently checks a concrete lead. */
export function planContext(run: RunRecord, count: number) {
  const scenarios = new Map(run.scenarios.map(s => [s.id, s]));
  const assigned = run.scenarios.filter(s => s.kind === 'scored');
  const finished = run.attempts.filter(a => a.outcome).sort((a, b) => a.outcome!.endedAt.localeCompare(b.outcome!.endedAt));
  const ended = new Set(finished.map(a => a.scenarioId));
  const answered = new Set(evaluateObjectives(run, finished).filter(a => a.status === 'answered').map(a => a.scenarioId));
  const bounded = (text: string) => text.slice(0, 220);
  const openGoals = assigned.filter(s => !ended.has(s.id)).map(s => bounded(s.description)).slice(-20);
  const recent = finished.slice(-8).map(attempt => ({
    objective: bounded(scenarios.get(attempt.scenarioId)!.description),
    stopped: attempt.outcome!.stopReason,
    observed: bounded(outcomeSignature(attempt) ?? attempt.outcome!.observedOutcome),
    milestone: attempt.checkpoint?.scene,
    inputs: [...new Set(attempt.events.filter(e => e.result === 'applied' && e.action.type !== 'wait')
      .map(e => e.action.type === 'click' ? 'click a visible target' : actionHint(e.action)))].slice(-8),
  }));
  const byId = new Map(finished.map(a => [a.id, a]));
  const revisited = new Set(assigned.flatMap(s => {
    const prior = s.revisitOf && byId.get(s.revisitOf);
    return prior && (!ended.has(s.id) || answered.has(s.id)) ? [outcomeSignature(prior)] : [];
  }));
  const lead = finished.findLast(a => scenarios.get(a.scenarioId)?.kind === 'scored' &&
    outcomeSignature(a) && !revisited.has(outcomeSignature(a)));
  const lastBranch = finished.findLast(a => scenarios.get(a.scenarioId)?.landmarkEvidence);
  const missedBranch = lastBranch && !answered.has(lastBranch.scenarioId);
  const cycle: PlayIntent[] = ['advance', 'explore', 'vary', 'advance', 'recover'];
  const slots = Array.from({ length: count }, (_, index) => {
    const retry = index === 0 ? lead : undefined;
    const intent = retry ? 'reproduce' : cycle[(assigned.length + index) % cycle.length]!;
    const focus = strategies[intent] + (retry ? ' Prior observation: ' + bounded(outcomeSignature(retry)!) : '');
    return { intent, focus, ...(retry ? { revisitOf: retry.id } : {}),
      ...(missedBranch && !retry && intent !== 'advance' ? { preferControls: true } : {}) };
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

type GroundedGoal = Pick<Scenario, 'description' | 'observableOutcome' | 'targetKey' | 'goalEvidence' | 'landmarkEvidence' | 'independentRepeat'> &
  { questionKey: string };

function currentScreenGoal(intent: PlayIntent): GroundedGoal {
  return { questionKey: 'screen:' + intent, description: strategies[intent] + ' Choose the target from this screen.',
    observableOutcome: 'Record a visible milestone, ending, or obstruction and the actions that preceded it.' };
}

/** Give each slot a first choice before allocating alternatives. All options sent to the model
 * are disjoint across workers, including the default used when planning times out. */
function reserveQuestions(pools: GroundedGoal[][], alternativesBySlot: GroundedGoal[][], open: Set<string>,
  slots: ReturnType<typeof planContext>['slots'], assignedCount: number) {
  const claimed = new Set(open);
  const admit = (goal: GroundedGoal) => { claimed.add(goal.questionKey); return goal; };
  const offers = pools.map((pool, i) => {
    const available = (goal: GroundedGoal) => !claimed.has(goal.questionKey);
    const next = pool.find(available) ?? alternativesBySlot[i]?.find(available);
    if (next) return [admit(next)];
    const alternatives: PlayIntent[] = [slots[i]!.intent, 'explore', 'vary', 'recover', 'advance'];
    const fallback = alternatives.map(currentScreenGoal).find(goal => !claimed.has(goal.questionKey));
    if (fallback) return [admit(fallback)];
    const repeat = pool[0]!;
    return [{ ...repeat, independentRepeat: true, description: 'Independent check for round ' + (assignedCount + i + 1) + '. Repeat in this fresh layout. ' + repeat.description }];
  });
  for (const [i, pool] of pools.entries()) {
    for (const choice of pool) {
      if (offers[i]!.length >= 4) break;
      if (!claimed.has(choice.questionKey)) offers[i]!.push(admit(choice));
    }
  }
  return offers;
}

/** A model chooses between routes backed by verbatim screen evidence. Its own descriptions
 * are retained in the recording but cannot introduce new game objects or objectives here. */
export function groundedGoalOptions(run: RunRecord, slots: ReturnType<typeof planContext>['slots'],
  reservedKeys: ReadonlyMap<string, Scenario['id']> = new Map()) {
  const done = run.attempts.filter(a => a.outcome);
  const scored = new Set(run.scenarios.filter(s => s.kind === 'scored').map(s => s.id));
  const tried = appliedGameplayKeys(done.filter(a => scored.has(a.scenarioId)));
  const objectives: ScreenQuote[] = [];
  const bindings: NonNullable<AttemptRecord['observedBindings']> = [];
  for (const attempt of done) {
    const ids = new Set(attempt.observations.map(o => o.id));
    for (const q of attempt.observedObjectives ?? []) {
      if (ids.has(q.observationId) && !objectives.some(o => o.text === q.text)) objectives.push(q);
    }
    for (const b of attempt.observedBindings ?? []) {
      if (ids.has(b.observationId) && !bindings.some(existing => existing.key === b.key)) bindings.push(b);
    }
  }
  const results = done.flatMap(attempt => {
    const frame = attempt.observations.find(o => o.id === attempt.checkpoint?.observationId);
    if (!frame?.result || frame.result.score !== attempt.checkpoint?.score ||
        !attempt.evidence.some(e => e.id === frame.frameId && e.kind === 'frame' && e.attemptId === attempt.id)) return [];
    return [{ observationId: frame.id, ...frame.result }];
  }).sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
  const assigned = run.scenarios.filter(s => s.kind === 'scored');
  const assignedKeys = new Set(assigned.map(s => s.targetKey));
  const used = (text: string) => assigned.filter(s => s.goalEvidence?.text === text).length;
  objectives.sort((a, b) => used(a.text) - used(b.text));
  bindings.sort((a, b) => Number(tried.has(a.key)) - Number(tried.has(b.key)) || used(a.text) - used(b.text));
  const finished = new Set(done.map(a => a.scenarioId));
  const eligible = new Set(groundedKeys({ controls: run.knowledge?.controls ?? [], keys: bindings.map(b => b.key),
    effects: run.knowledge?.effects }));
  const open = new Set(assigned.filter(s => !finished.has(s.id) && s.questionKey).map(s => s.questionKey!));
  const landmarks = branchMap(done).slice(0, 20);
  const alternativesBySlot: GroundedGoal[][] = [];
  const pools = slots.map((slot, index): GroundedGoal[] => {
    const playerStep = {
      advance: 'Play toward the next visible objective.', explore: 'Explore a different option in the current layout.',
      vary: 'Vary the timing or order of an interaction.', recover: 'Recover from a mistake and continue playing.',
      reproduce: 'Check the earlier failure in this fresh session.',
    }[slot.intent];
    if (slot.revisitOf) {
      const prior = done.find(a => a.id === slot.revisitOf);
      const frame = prior?.observations.find(o => o.visibleFailure);
      if (!frame && prior?.stallEvidence) {
        const stall = prior.stallEvidence;
        return [{ questionKey: 'reproduce:' + slot.revisitOf, description: 'Play from a fresh start. ' + describeStall(stall) + ' Check whether that obstruction recurs on the current layout.',
          observableOutcome: 'Look for a change in position or screen after the input, then try another route or control.' }];
      }
      return [{ questionKey: 'reproduce:' + slot.revisitOf, description: playerStep + (frame ? ' Look for “' + frame.visibleFailure + '”.' : ''),
        observableOutcome: 'Observe whether the obstruction recurs or the player recovers.',
        ...(frame?.visibleFailure ? { goalEvidence: { text: frame.visibleFailure, observationId: frame.id } } : {}) }];
    }
    const fromBranches: GroundedGoal[] = landmarks.map(({ evidence, exits }) => {
      const knownExit = [...exits][0];
      return { questionKey: 'branch:' + landmarkKey(evidence.scene), landmarkEvidence: evidence,
        description: 'Look for the landmark previously described as “' + evidence.scene + '” on this layout. ' +
          (knownExit ? 'An earlier route reached “' + knownExit + '”. Try another visible choice there.' :
            'Try a visible route or interaction there and continue beyond it.'),
        observableOutcome: 'Record the next landmark or ending, or record that the prior landmark was absent.' };
    });
    const fromObjectives: GroundedGoal[] = objectives.map(goal => ({
      questionKey: 'objective:' + (landmarkKey(goal.text) || goal.text.toLowerCase()),
      description: playerStep + ' Follow this on-screen objective when available: “' + goal.text + '”',
      observableOutcome: 'Record a visible change toward “' + goal.text + '” and the action that caused it.', goalEvidence: goal,
    }));
    const fromBindings: GroundedGoal[] = bindings.filter(b => eligible.has(b.key) && !reservedKeys.has(b.key) && canProbeBinding(b.text)).map(({ key, text, observationId }) => ({
      questionKey: 'binding:' + key,
      description: playerStep + ' During active play try ' + key + ' as shown: “' + text + '” Then continue toward an ending.',
      observableOutcome: 'Record what happens after ' + key + ' during gameplay, then follow the next visible objective.',
      goalEvidence: { text, observationId }, targetKey: key,
    }));
    const untried = fromBindings.filter(option => !tried.has(option.targetKey!));
    const result = results[0];
    const fromEnding: GroundedGoal[] = result ? [{
      questionKey: 'ending:' + (result.score !== undefined ? 'score' : result.kind),
      description: result.score !== undefined
        ? playerStep + ' Aim to improve on the previous final score of ' + result.score + ' using the game’s scoring rules.'
        : playerStep + ' Reach the observed ending by a different route.',
      observableOutcome: 'Record the new ending and compare it with “' + result.summary + '”.',
      goalEvidence: { text: result.summary, observationId: result.observationId },
    }] : [];
    const progressGoals = [...fromObjectives, ...fromEnding];
    const alternatives = [...untried, ...fromBranches, ...fromObjectives, ...fromBindings.filter(option => tried.has(option.targetKey!))];
    alternativesBySlot[index] = [...alternatives, ...fromEnding];
    // An incidental keypress does not answer a dedicated control trial.
    // After a missed landmark, use the next alternative slots for visible
    // controls before spending more plays searching for a described scene.
    if (slot.preferControls) {
      const pending = fromBindings.filter(option => !assignedKeys.has(option.targetKey) &&
        canProbeBinding(option.goalEvidence!.text));
      if (pending.length) return pending;
    }
    const choices = slot.intent === 'advance' && (progressGoals.length || assigned.length + index === 0) ? progressGoals : alternatives;
    if (!choices.length) return [currentScreenGoal(slot.intent)];
    const fresh = choices.filter(choice => !repeatsObjective(choice, assigned));
    return fresh.length ? [...fresh, ...choices.filter(choice => !fresh.includes(choice))] : choices;
  });
  return reserveQuestions(pools, alternativesBySlot, open, slots, assigned.length);
}

/** A selector names the current control. Only a paired change in the game
 * can establish that the click exercised a mechanic. Ignore hover and menus. */
export function interactionEffect(before: CapturedObservation, after: CapturedObservation, event: ActionEvent) {
  if (event.result !== 'applied' || !event.targetCaption || event.action.type !== 'click' || event.recovery ||
      !gameplayFrame(before, 'playing') || isCanvasMenuCaption(event.targetCaption) || isRecoveryCaption(event.targetCaption) ||
      before.observation.frameId === after.observation.frameId || before.image.base64 === after.image.base64) return;
  const scene = (frame: CapturedObservation) => {
    const captions = new Set(frame.visibleControls?.map(c => c.label));
    return (frame.visibleText ?? []).filter(line => !captions.has(line) && !!landmarkKey(line));
  };
  const prior = scene(before), current = scene(after);
  const landmark = prior.find(line => !current.includes(line)) ?? event.targetCaption;
  const effect = after.observation.visibleFailure ?? after.observation.result?.summary ??
    current.find(line => !prior.includes(line) && !isCanvasMenuCaption(line));
  if (!effect || after.startControl && !after.observation.result) return;
  return { beforeScene: landmark.slice(0, 130), observedChange: effect.slice(0, 160) };
}

/** Only a simple repeated instruction with a unique target and a measured
 * color for every option is eligible. Ambiguity returns to visual review. */
function colorTask(frame: CapturedObservation) {
  if (!gameplayFrame(frame, 'playing')) return;
  const command = /^(?:activate|tap|press|click|choose|select|touch|hit) (?:the )?([a-z]+) ([a-z]+)\b.*\b(?:each|every|repeatedly)\b/i;
  const [instruction, extra] = frame.visibleText?.filter(line => command.test(line)) ?? [];
  if (!instruction || extra ||
      /\b(?:if|when|unless|except|until|before|after|avoid|not|never|then|or|and|hold|double)\b/i.test(instruction)) return;
  const [, color, noun] = instruction.toLowerCase().match(command)!;
  const options = frame.visibleControls ?? [];
  if (!color || !noun || options.length < 2 || options.some(c => !c.color || c.source === 'image' ||
      isCanvasMenuCaption(c.label) || !c.label.toLowerCase().split(/\W+/).includes(noun))) return;
  const matches = options.filter(c => c.color === color);
  if (matches.length === 1) return { target: matches[0]!, instruction };
}

// Only a completed play with a successful repeat can reduce the next opening
// to visible labels and sampled colors. Never use a previous target position.
export function confirmedColorTask(frame: CapturedObservation, attempts: AttemptRecord[]) {
  const task = colorTask(frame);
  if (!task) return;
  for (const attempt of attempts) {
    if (!attempt.outcome || !attempt.actionLessons?.length) continue;
    for (const lesson of attempt.actionLessons) {
      if (lesson.kind !== 'observed') continue;
      const event = attempt.events.find(e => e.id === lesson.eventId);
      if (event?.inference.source !== 'rule' || event.inference.rule !== 'repeat' ||
          event.action.type !== 'click' || event.result !== 'applied' || event.expectedChange !== task.instruction ||
          event.beforeObservationId !== lesson.beforeObservationId || event.afterObservationId !== lesson.afterObservationId) continue;
      const frames = ownedObservations(attempt);
      if (frames.has(event.beforeObservationId) && frames.has(event.afterObservationId)) return task;
    }
  }
}

export function repeatedTarget(before: CapturedObservation, after: CapturedObservation, event: ActionEvent) {
  const action = event.action;
  if (event.playState !== 'gameplay' || event.result !== 'applied' || action.type !== 'click' ||
      action.button && action.button !== 'left' || action.holdMs || !after.controlsChanged ||
      event.afterObservationId !== after.observation.id) return;
  const prior = colorTask(before);
  if (!prior || prior.target.x !== action.x || prior.target.y !== action.y) return;
  const next = colorTask(after);
  if (!next || next.instruction !== prior.instruction) return;
  return { action: { type: 'click' as const, x: next.target.x, y: next.target.y }, instruction: next.instruction, eventId: event.id };
}
