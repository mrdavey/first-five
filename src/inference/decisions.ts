import { gameActionSchema } from '../contracts/index.ts';
import type {
  ControllerBridge, DecisionObserver, GameAction, InferenceRequest, VisibleControl,
} from '../contracts/index.ts';
import { findStartControl, isCanvasMenuCaption, visibleGameKeys, visibleMotion } from '../game-controls.ts';
import { styleInstruction } from '../campaign/player-style.ts';
import { adaptiveHolds } from '../campaign/key-holds.ts';
import { untilAborted } from '../campaign/model.ts';
import { canLocateObjects, type PointerTarget } from './pointer-targets.ts';

type Play = Extract<InferenceRequest, { purpose: 'play' }>;
export type DecisionsBridge = Pick<ControllerBridge, 'decideMove' | 'cancelDecision'>;
const MIN_CONFIDENCE = 0.6;

function context({ scenario, instructions, knowledge, visibleText, progression, history, priorPlays }: Play['input']) {
  const recent = history.slice(-4).map(e => [e.action, e.result, e.observedChange?.slice(0, 80)]);
  return [
    'Goal: ' + (progression?.followUpTarget || progression?.objective || scenario.description).slice(0, 380),
    'Expected: ' + scenario.observableOutcome.slice(0, 200),
    instructions && 'Player notes: ' + instructions.slice(0, 500),
    progression?.style && styleInstruction[progression.style],
    'Learned controls: ' + (knowledge?.controls ?? []).join(' | ').slice(0, 450),
    'Visible text and taught inputs: ' + (visibleText ?? []).join(' | ').slice(0, 600),
    'Recent actions and results: ' + JSON.stringify(recent).slice(0, 600),
    'Prior hints, verify on screen: ' + (progression?.memory ?? JSON.stringify(priorPlays ?? [])).slice(0, 350),
  ].filter(Boolean).join('\n');
}

interface Candidate {
  action: GameAction;
  description: string;
  label?: string;
  expectedChange?: string;
}

// Keep equivalent directional bindings from competing for the same choice.
// This labels existing candidates only. Never introduce a key from video.
function keyMeaning(input: Play['input'], key: string) {
  const known = input.knowledge;
  const trial = known?.effects?.find(e => e.key === key);
  const directions = new Set(known?.videoLessons?.flatMap(v =>
    v.instructions.filter(i => i.key === key).map(i => i.effect)));
  if (trial && trial.effect !== 'automatic' && trial.effect !== 'unclear') directions.add(trial.effect);
  if (directions.size !== 1 || trial?.effect === 'unclear' || trial?.effect === 'automatic') return;
  return [...directions][0];
}

/** Only local, validated actions can be selected. Never replay coordinates from a prior layout. */
function candidates(input: Play['input'], targets: VisibleControl[], points: PointerTarget[] = []) {
  const moves = new Map<string, Candidate>();
  function add(candidate: Candidate) {
    if (moves.size >= 30 || !gameActionSchema.safeParse(candidate.action).success) return;
    moves.set('move' + moves.size, candidate);
  }
  const entry = input.discovery && !input.instructions ? findStartControl(targets) : undefined;
  for (const { label, x, y, color } of (entry ? [entry] : targets.slice(0, 12))) {
    add({ action: { type: 'click', x, y }, label,
      description: 'Click ' + JSON.stringify(label.slice(0, 90)) + ' ' + (color ?? '') +
        ' at ' + Math.round(x * 100) + '% across, ' + Math.round(y * 100) + '% down.' });
  }
  const path = !entry && visibleMotion([...(input.visibleText ?? []), input.instructions ?? ''], targets);
  if (path) {
    const taught = input.moves?.find(m => m.action.type === path.action.type)?.action;
    if (taught?.type === 'move' || taught?.type === 'drag') {
      path.action.durationMs = taught.durationMs;
      path.action.samples = taught.samples;
    }
    add(path);
  }
  const known = input.progression?.controls ?? input.knowledge?.keys ??
    visibleGameKeys([input.instructions ?? '', ...(input.visibleText ?? []), ...(input.knowledge?.controls ?? [])]);
  const offered = new Set<string>();
  if (!entry) {
    for (const [description, action] of adaptiveHolds(input)) add({ action, description });
    for (const move of input.progression ? [] : input.moves ?? []) {
      const { action } = move;
      if (action.type !== 'key' || (input.knowledge?.keys && (!known.includes(action.key) || (action.withKey && !known.includes(action.withKey))))) continue;
      if (!action.withKey) offered.add(action.key);
      add({ action, description: move.label + ' ' + JSON.stringify(action), expectedChange: move.expectedChange });
    }
    const directions = new Set<string>();
    const group = input.progression?.style && !input.instructions && !input.discovery && !input.progression.followUpTarget;
    for (const key of new Set(known)) {
      if (offered.has(key)) continue;
      const meaning = group ? keyMeaning(input, key) : undefined;
      if (meaning === 'left' || meaning === 'right') {
        if (directions.has(meaning)) continue;
        directions.add(meaning);
      }
      add({ action: { type: 'key', key, holdMs: key === 'Enter' ? 70 : 220 },
        description: meaning ? 'Press ' + key + ' for ' + meaning : 'Press ' + key });
    }
  }
  // Keep all gestures inside the choice budget even when there are many sprites.
  // Keep object names separate from the navigation captions used by menu recovery.
  const describe = (point: PointerTarget) => JSON.stringify(point.name) + ' at ' +
    Math.round(point.x * 100) + '% across, ' + Math.round(point.y * 100) + '% down';
  const focus = points.slice(0, 3);
  for (const point of focus) {
    const { x, y } = point;
    add({ action: { type: 'click', x, y }, description: 'Click ' + describe(point) });
    add({ action: { type: 'click', x, y, holdMs: 500 }, description: 'Hold the mouse button for 500 ms on ' + describe(point) });
    for (const end of focus) {
      if (end === point) continue;
      for (const type of ['move', 'drag'] as const) {
        add({ action: { type, x, y, toX: end.x, toY: end.y, durationMs: 300, samples: 12 },
          description: (type === 'move' ? 'Move the pointer without pressing' : 'Drag') +
            ' from ' + describe(point) + ' to ' + describe(end) });
      }
    }
  }
  if (moves.size) add({ action: { type: 'wait', durationMs: 400 }, description: 'Wait briefly for motion or a transition.' });
  return moves;
}

/** Check the result before repeating a choice or declaring a one-shot test complete. */
export function reviewPreviousMove({ history, progression, scenario, instructions }: Play['input']) {
  const last = history.at(-1);
  const mode = last?.inference.playMode;
  if (!last || (mode !== 'decision' && mode !== 'fixed-move')) return false;
  const previous = history.at(-2);
  const singleInput = /\bonce\b|\b(?:a single|one) (?:click|tap|key press|keystroke)\b/i;
  return last.result !== 'applied' || singleInput.test(scenario.description + ' ' + (instructions ?? '')) ||
    last.action.type === 'drag' || last.action.type === 'move' ||
    (!progression && (last.action.type === 'click' || last.action.type === 'scroll')) ||
    last.observedChange === 'The captured image matched the previous frame.' ||
    (previous?.inference.playMode === mode && JSON.stringify(previous.action) === JSON.stringify(last.action));
}

export async function selectDecision(
  bridge: DecisionsBridge, request: Play, targets: VisibleControl[], signal?: AbortSignal, observe?: DecisionObserver,
  locate?: () => Promise<PointerTarget[]>,
) {
  const { input } = request;
  const last = input.history.at(-1);
  if (request.allowCloudFrames !== true || request.allowCloudText === false || request.route !== 'decision-preferred' || input.correction ||
      input.afterDecisionTimeout || input.afterInvalidDecision || input.progression?.travelReview ||
      (last && last.result !== 'applied') || reviewPreviousMove(input)) return;
  let moves = candidates(input, targets);
  let localized = false;
  if (!moves.size && locate && canLocateObjects(request)) {
    signal?.throwIfAborted();
    const points = await (signal ? untilAborted(signal, locate) : locate());
    signal?.throwIfAborted();
    if (points.length) {
      moves = candidates(input, targets, points);
      localized = true;
    }
  }
  if (!moves.size) {
    observe?.('unavailable', undefined, { reason: 'no-candidates', sent: false });
    return;
  }
  const choices = Object.fromEntries([...moves].map(([key, move]) => [key, move.description.slice(0, 300)]));
  choices.review = 'Need a different input, closer inspection, or confirmation of a milestone, ending or completed goal.';
  const id = crypto.randomUUID();
  const cancel = () => { void bridge.cancelDecision(id).catch(() => {}); };
  const guidance = localized ? '\nObject locations are estimates for this frame. Choose review unless the objects match and gameplay is active.' : '';
  const call = () => bridge.decideMove({ id, diagnostics: true, allowCloudFrames: true, image: input.image,
    context: context(input) + guidance, choices });
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  let answer;
  try {
    answer = await (signal ? untilAborted(signal, call) : call());
  } catch {
    if (signal?.aborted) observe?.('unavailable', undefined, { reason: 'cancelled', sent: true });
    signal?.throwIfAborted();
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
  signal?.throwIfAborted();
  if (answer && 'reason' in answer) {
    observe?.('unavailable', answer.inputTokens, answer);
    if (answer.reason === 'timeout') throw new Error('Decision frame expired.');
    return;
  }
  const selected = answer && moves.get(answer.choice);
  const menuChord = input.progression && answer?.scene === 'menu' && selected?.action.type === 'key' && selected.action.withKey;
  const needsReview = answer?.scene === 'review' || localized && answer?.scene !== 'playing';
  if (!selected || !answer || needsReview || menuChord ||
      !(answer.confidence >= MIN_CONFIDENCE && answer.sceneConfidence >= MIN_CONFIDENCE)) {
    const reason = !answer ? 'unavailable' : answer.choice === 'review' || needsReview ? 'requested-review'
      : !selected || menuChord ? 'invalid-reply' : 'low-confidence';
    observe?.(answer ? 'review' : 'unavailable', answer?.inputTokens, { reason, sent: true });
    return;
  }
  observe?.('selected', answer.inputTokens);
  const { action, label } = selected;
  const expectedChange = selected.expectedChange || (label ? 'Activate “' + label.slice(0, 100) + '”.' : input.scenario.observableOutcome);
  if (!input.progression) return { type: 'act', action, expectedChange };
  const state = label && answer.scene !== 'menu' ? isCanvasMenuCaption(label) ? 'menu' : 'interaction' : answer.scene;
  return {
    state, advance: false, then: 'observe', seen: '', expect: expectedChange.slice(0, 200),
    move: action.type === 'key' ? action.key : action.type === 'click' && action.holdMs ? 'hold' : action.type,
    ...(action.type === 'click' && action.holdMs && { holdMs: action.holdMs }),
    ...(action.type === 'click' && { x: action.x, y: action.y }),
    ...((action.type === 'move' || action.type === 'drag') && {
      x: action.x, y: action.y, toX: action.toX, toY: action.toY, durationMs: action.durationMs, samples: action.samples,
    }),
    ...(action.type === 'key' && { holdMs: action.holdMs, ...(action.withKey && { withKey: action.withKey }) }),
  };
}
