import { groundedKeys, visibleGameKeys } from '../game-controls.ts';
import { mergeKnowledge, pairedEffect, readDiscoveryVideo } from '../contracts/index.ts';
import type { AttemptRecord, ControlEffect, DiscoveryKnowledge, DiscoveryVideoLesson, RunOptions, RunRecord } from '../contracts/index.ts';
import { untilAborted } from './model.ts';

// A sequence of menu choices can consume an entire discovery before the
// player sees a control. Allow one longer second look inside the saved caps.
export function discoveryLimits(run: RunRecord, options: RunOptions) {
  const first = run.attempts[0];
  const more = options.reviewDiscovery && run.input.mode === 'progression' && !run.demonstration &&
    run.input.allowCloudFrames === true && run.input.allowCloudText === true && run.attempts.length === 1 &&
    (first?.outcome?.stopReason === 'decision-limit' || first?.outcome?.stopReason === 'time-limit') &&
    !first.controlEffects?.length && first.events.some(e => e.action.type === 'click' &&
      (e.playState === 'other' || !run.knowledge?.videoLessons?.length)) &&
    !first.events.some(e => e.playState === 'gameplay' && e.result === 'applied' &&
      (e.action.type === 'key' || e.action.type === 'drag' || e.action.type === 'move'));
  // If no control surface was identified, leave room for a cutscene or
  // another loading screen after setup. Never extend a known pointer game.
  const unresolved = more && !run.knowledge?.keys?.length &&
    !run.knowledge?.videoLessons?.some(v => v.perspective !== 'unclear');
  return {
    ...run.limits,
    maxDecisionsPerAttempt: Math.min(run.limits.maxDecisionsPerAttempt, unresolved ? 50 : more ? 18 : 10),
    maxAttemptMs: Math.min(run.limits.maxAttemptMs, unresolved ? 210_000 : more ? 105_000 : 60_000),
  };
}

// Reconcile observations within this run. A disagreement must not become
// a fast rule, even when the more recent observer was confident.
function reconcile(trials: ControlEffect[]) {
  const conflicts = new Set<string>();
  const byKey = new Map<string, ControlEffect>();
  for (const trial of trials) {
    const previous = byKey.get(trial.key);
    if (!previous || previous.effect === 'unclear' && !conflicts.has(trial.key)) {
      byKey.set(trial.key, trial);
    } else if (trial.effect !== 'unclear' && previous.effect !== trial.effect) {
      conflicts.add(trial.key);
      byKey.set(trial.key, { ...trial, effect: 'unclear', cue: undefined });
    } else if (previous.effect === trial.effect && trial.cue) {
      byKey.set(trial.key, trial);
    }
  }
  return [...byKey.values()];
}

export async function discoveryKnowledge(run: RunRecord, attempts: AttemptRecord[],
  taught: DiscoveryKnowledge | undefined, options: RunOptions): Promise<DiscoveryKnowledge> {
  const current = attempts.at(-1)!;
  const videos: DiscoveryVideoLesson[] = [...(run.knowledge?.videoLessons ?? [])];
  const review = options.reviewDiscovery;
  if (review && !run.demonstration && run.input.allowCloudFrames === true && run.input.allowCloudText === true &&
      current.outcome && !['cancelled', 'model-error', 'browser-error'].includes(current.outcome.stopReason) &&
      current.evidence.some(e => e.kind === 'video' && e.attemptId === current.id)) {
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(65_000)]);
    try {
      const response = await untilAborted(signal, () => review({ runId: run.id, attemptId: current.id }, signal));
      const lesson = readDiscoveryVideo(response, current);
      if (lesson) videos.push(lesson);
    } catch {
      options.signal.throwIfAborted();
    }
  }
  options.signal.throwIfAborted();
  const local = attempts.flatMap(a => (a.controlEffects ?? []).filter(t => pairedEffect(a, t)));
  const effects = reconcile([...local, ...videos.flatMap(v => v.effects)]);
  const hints = videos.flatMap(v => v.instructions);
  const taughtControls = attempts.flatMap(a => a.taughtControls ?? []);
  const controls = [
    ...effects.filter(e => e.effect !== 'unclear').map(e => e.effect === 'automatic'
      ? 'Motion continued without ' + e.key + '. Do not use it to move.'
      : e.key + ' — observed ' + e.effect + ' compared with waiting.'),
    ...videos.flatMap(v => v.perspective === 'auto-run' ? ['Automatic movement. Verify steering separately.'] : []),
    ...hints.filter(i => !effects.some(e => e.key === i.key && e.effect !== 'unclear'))
      .map(i => i.key + ' — visible instruction for ' + i.effect + '. Verify in play.'),
    ...taughtControls,
  ];
  const next = mergeKnowledge(taught, {
    ...(effects.length ? { effects } : {}),
    ...(videos.length ? { videoLessons: videos } : {}),
    controls: [...new Set(controls)],
    keys: [...new Set([...visibleGameKeys(taughtControls), ...hints.map(i => i.key), ...attempts.flatMap(a =>
      a.events.flatMap(e => {
        const action = e.action;
        if (e.result !== 'applied' || action.type !== 'key') return [];
        if (e.experimentalKey &&
            !effects.some(t => t.key === action.key && t.effect !== 'unclear')) return [];
        return [action.key];
      }))])],
    objectives: [...new Set([...attempts.flatMap(a => a.observedObjectives?.map(q => q.text) ?? []),
      ...videos.flatMap(v => v.objective === 'unclear' ? [] : ['Possible objective from video — ' + v.objective.replaceAll('-', ' ')])])],
    triedPaths: attempts.flatMap(a => a.checkpoint ? [a.checkpoint.scene] : []),
    limitations: attempts.filter(a => a.outcome?.stopReason === 'model-error').map(a => a.outcome!.observedOutcome),
  });
  next.keys = groundedKeys(next);
  return next;
}
