import { GRID_HEIGHT, GRID_WIDTH } from '../scene-sample.ts';
import { isCanvasMenuCaption, isClockCaption, visibleGameKeys } from '../game-controls.ts';
import { INPUT_LIMITS } from '../contracts/index.ts';
import type { AttemptRecord, CapturedObservation, GameAction, LearnedMove, PlayerStyle, RunRecord, Scenario } from '../contracts/index.ts';
import { movementKeys } from './stall.ts';
import { gameplayFrame } from './playthrough.ts';

const styles = ['novice', 'practiced', 'explorer'] as const;
export const styleInstruction: Record<PlayerStyle, string> = {
  novice: 'Read visible directions; try the most obvious route one input at a time. Stop and reorient after a mistake.',
  practiced: 'Pursue the goal efficiently. Anticipate familiar obstacles, combine supported inputs, and recover quickly.',
  explorer: 'Inspect optional paths and unfamiliar objects. On familiar routes try different timing, then check what changed.',
};

export function playerStyleFor(run: RunRecord, scenario: Scenario) {
  if (run.input.mode !== 'progression' || scenario.kind !== 'scored') return;
  const ordinal = run.scenarios.filter(s => s.kind === 'scored').findIndex(s => s.id === scenario.id);
  if (ordinal < 0) return;
  const source = scenario.intent === 'reproduce' && run.attempts.find(a => a.id === scenario.revisitOf);
  return (source && source.playerStyle) || styles[ordinal % styles.length];
}

/** Account for the time already spent observing and deciding. */
export function remainingReactionMs(style: PlayerStyle, capturedAt: string, now: number) {
  const age = now - Date.parse(capturedAt);
  if (!Number.isFinite(age)) return 0;
  const floor = { novice: 340, practiced: 120, explorer: 225 }[style];
  return Math.max(0, floor - Math.max(0, age));
}

export function timedGameplayKey(action: GameAction, style: PlayerStyle, step: number,
  binding: AttemptRecord['observedBindings'], demonstrated: GameAction[], notes?: string): GameAction {
  if (action.type !== 'key') return action;
  const clue = binding?.find(b => b.key === action.key)?.text;
  const demo = demonstrated.find(a => a.type === 'key' && a.key === action.key && a.withKey === action.withKey);
  if (!clue && !demo) return action;
  // Respect exact durations and explicit hold instructions or paired-key experiments.
  if (/\b\d+(?:\.\d+)?\s*(?:ms|milliseconds?|seconds?|s)\b/i.test([clue, notes].join(' '))) return action;
  if (action.withKey) return action;
  if (style !== 'novice' && step % 3 === 0 && clue && /\btogether\b|\w\s*\+\s*\w|\bwhile (?:holding|pressing)\b/i.test(clue)) {
    const keys = visibleGameKeys([clue]);
    const partner = keys.length === 2 && keys.includes(action.key) ? keys.find(k => k !== action.key) : undefined;
    if (partner) return { ...action, withKey: partner, holdMs: action.holdMs ?? 220 };
  }
  const basis = demo?.type === 'key' ? demo.holdMs ?? 90 : action.holdMs ?? 220;
  const multiplier = style === 'novice' ? 0.8 : style === 'practiced' ? 1 : [0.55, 1, 1.65][step % 3]!;
  const min = /\bhold\b/i.test(clue ?? '') ? Math.min(action.holdMs ?? basis, 500) : 70;
  return { ...action, holdMs: Math.max(min, Math.min(INPUT_LIMITS.holdMs, Math.round(basis * multiplier))) };
}

/** Keep the fresh, model-selected target; only its hold duration transfers across layouts. */
export function timedGameplayClick(action: Extract<GameAction, { type: 'click' }>, style: PlayerStyle, step: number,
  frame: CapturedObservation, demonstrated: GameAction[], suggestedMs?: number) {
  const target = frame.visibleControls?.find(c => Math.abs(action.x - c.x) < 0.025 && Math.abs(action.y - c.y) < 0.025);
  if (target && (isCanvasMenuCaption(target.label) || isClockCaption(target.label) ||
      /^(?:menu|pause|sound|music|mute|unmute|volume|fullscreen)\b/i.test(target.label.trim()))) return action;
  const button = action.button ?? 'left';
  const lines = [...(frame.visibleText ?? []), ...(frame.renderedText ?? [])];
  const cue = lines.find(text => {
    const advertised = /\b(?:(?:long[- ]press|click[- ]and[- ]hold|tap[- ]and[- ]hold|touch[- ]and[- ]hold)|hold (?:down )?(?:(?:the |your )?(?:(?:left|right|middle) )?(?:mouse|pointer|finger|touch|click)))/i.test(text);
    const which = text.match(/\b(left|right|middle)(?:[- ](?:mouse|click|button))/i)?.[1]?.toLowerCase() ?? 'left';
    return advertised && which === button;
  });
  const demo = demonstrated.find(a => a.type === 'click' && (a.button ?? 'left') === button && a.holdMs);
  if (!cue && !demo) return action;
  const duration = cue?.match(/\b(\d+(?:\.\d+)?)\s*(ms|milliseconds?|seconds?|s)\b/i);
  const exact = duration ? Number(duration[1]) * (/^m/i.test(duration[2]!) ? 1 : 1000) : undefined;
  const reference = demo?.type === 'click' ? demo.holdMs : undefined;
  const basis = reference ?? suggestedMs ?? 420;
  const factor = style === 'novice' ? 0.85 : style === 'explorer' ? [0.6, 1, 1.4][step % 3]! : 1;
  return { ...action, holdMs: Math.max(1, Math.min(INPUT_LIMITS.holdMs, Math.round(exact ?? basis * factor))) };
}

/** Only adjust the timing of a path that the visual player has chosen again. */
export function timedGameplayMotion(action: Extract<GameAction, { type: 'move' | 'drag' }>, style: PlayerStyle,
  previous: AttemptRecord['events'][number] | undefined, frame: CapturedObservation, demonstrated: GameAction[], notes?: string) {
  if (/\b\d+(?:\.\d+)?\s*(?:ms|milliseconds?|seconds?|s)\b/i.test([notes, ...(frame.visibleText ?? [])].join(' '))) return action;
  const sameGesture = (a: GameAction) => a.type === action.type &&
    (a.type !== 'drag' || action.type === 'drag' && (a.button ?? 'left') === (action.button ?? 'left'));
  const last = previous?.action;
  if (style === 'explorer' && previous?.result === 'applied' && previous.afterObservationId === frame.observation.id &&
      previous.observedChange === 'The captured image matched the previous frame.' &&
      last && (last.type === 'drag' || last.type === 'move') && sameGesture(last) &&
      last.durationMs === action.durationMs && last.x === action.x && last.y === action.y && last.toX === action.toX && last.toY === action.toY) {
    const basis = previous.dispatchMs ?? last.durationMs;
    return { ...action, durationMs: Math.min(INPUT_LIMITS.motionMs, Math.max(1, Math.round(basis * 1.5))) };
  }
  const demo = demonstrated.find(sameGesture);
  if (style === 'practiced' && (demo?.type === 'drag' || demo?.type === 'move')) return { ...action, durationMs: demo.durationMs };
  return action;
}

/** The runner's bounded luminance samples also work when the controller has no image decoder. */
export function sampledSceneChange(before?: string, after?: string) {
  const size = GRID_WIDTH * GRID_HEIGHT;
  if (before?.length !== size * 4 / 3 || after?.length !== before.length) return 1;
  try {
    const a = atob(before), b = atob(after);
    if (a.length !== size || b.length !== size) return 1;
    let delta = 0;
    for (let i = 0; i < size; i++) delta += Math.abs(a.charCodeAt(i) - b.charCodeAt(i));
    return delta / (size * 255);
  } catch { return 1; }
}

/** Offer the short selector only after two observed movements in a familiar scene. */
export function familiarMovement(attempt: AttemptRecord, frame: CapturedObservation, changes: readonly number[]): LearnedMove[] | undefined {
  if (!attempt.playerStyle || !gameplayFrame(frame, 'playing') || frame.controlsChanged ||
      changes.length !== 2 || changes.some(delta => !Number.isFinite(delta) || delta < 0.001 || delta > 0.08)) return;
  const freshCue = [...(attempt.observedObjectives ?? []), ...(attempt.observedBindings ?? [])]
    .some(cue => cue.observationId === frame.observation.id);
  if (freshCue) return;
  const recent = attempt.events.slice(-2);
  if (recent.length < 2 || recent.some(e => e.inference.source === 'rule') || recent.every(event => event.inference.playMode === 'quick-move')) return;
  const travel = movementKeys(attempt.observedBindings);
  const moves = new Map<string, LearnedMove>();
  for (const event of recent) {
    const key = event.action;
    if (event.result !== 'applied' || !event.afterObservationId || event.playState !== 'gameplay' ||
        event.controlProbe || key.type !== 'key' || key.withKey || !travel.has(key.key)) return;
    moves.set(key.key, { label: key.key, action: { type: 'key', key: key.key }, expectedChange: event.expectedChange });
  }
  if (recent.at(-1)?.afterObservationId !== frame.observation.id) return;
  return [...moves.values()];
}
