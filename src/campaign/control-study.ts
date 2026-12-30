import { discoveryKey, ownedObservations, pairedEffect } from '../contracts/index.ts';
import type { ActionEvent, AttemptRecord, CapturedObservation, ControlEffect, GameAction, RunRecord } from '../contracts/index.ts';
import { START_CAPTION, isCanvasMenuCaption, isClockCaption, safeTimedAction, timedKeyPrompt, visibleKeyLegend } from '../game-controls.ts';
import { GRID_HEIGHT, GRID_WIDTH } from '../scene-sample.ts';
import { taughtHolds } from './key-holds.ts';
import { canProbeBinding, gameplayFrame } from './playthrough.ts';

const TRIAL_MS = 350;
const MAX_TRIALS = 4;
const travel = /\b(?:steer|turn|move|movement|walk|strafe|run|drive|fly|swim|left|right|forward|navigate)\b/i;
const ability = /\b(?:sprint|boost|dash|jump|leap|interact|inspect|collect|grab|pick up|activate|dodge|slide)\b/i;

type Binding = { key: string; text: string; experiment?: true };

// A visible lane or sprint meter can suggest an experiment when a game hides
// its legend. Keep this small set out of the general player's available keys.
function videoExperiments(run: RunRecord, known: Binding[]): Binding[] {
  if (!run.input.allowCloudFrames || !run.input.allowCloudText) return [];
  const lesson = run.knowledge?.videoLessons?.[0];
  if (!lesson || !run.attempts.some(a => a.id === lesson.attemptId && a.outcome)) return [];
  const tests = lesson.experiments ?? [];
  const candidates: Binding[] = [];
  if (tests.includes('steering') && !known.some(b => travel.test(b.text))) {
    candidates.push({ key: 'ArrowLeft', text: 'left', experiment: true },
      { key: 'ArrowRight', text: 'right', experiment: true });
  }
  if (tests.includes('sprint') && !known.some(b => /\b(?:sprint|boost|dash)\b/i.test(b.text))) {
    candidates.push({ key: 'Shift', text: 'sprint', experiment: true });
  }
  return candidates.filter(c => !known.some(b => b.key === c.key));
}
type Trial = { action: GameAction; expectedChange: string; binding?: Binding };
type Motion = { source: 'marker' | 'distance' | 'scene'; rendered?: boolean; dx: number; dy: number; tolerance: number; elapsed: number };

function eligible({ key, text }: Binding) {
  return discoveryKey.safeParse(key).success && canProbeBinding(text) && (travel.test(text) || ability.test(text)) &&
    !/\b(?:cursor|camera|menu|selection|tile|inventory|unless|instead|never|avoid|not|together|while)\b|\w\s*\+\s*\w/i.test(text);
}

function activeField(frame: CapturedObservation) {
  return gameplayFrame(frame, 'playing') && !frame.visibleControls?.some(c => isCanvasMenuCaption(c.label)) &&
    !frame.visibleText?.some(line => /^(?:tutorial|instructions|how to play|press .{1,10} to (?:start|continue))\b/i.test(line.trim()));
}

function distance(frame: CapturedObservation) {
  for (const text of frame.visibleText ?? []) {
    const meter = text.trim().match(/^distance(?: travel(?:l)?ed)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(?:m|meters?|metres?|km|ft)?$/i);
    if (meter) {
      const rendered = frame.renderedText?.includes(text) ?? false;
      const at = rendered ? frame.timing?.renderedAtMs : Date.parse(frame.observation.capturedAt);
      return { value: Number(meter[1]), rendered, at };
    }
  }
}

// Compare the central playfield only. A ticking HUD, isolated sprite or full-screen
// fade cannot demonstrate camera motion. Require a coherent displacement of texture.
function sceneShift(before?: string, after?: string) {
  if (before?.length !== GRID_WIDTH * GRID_HEIGHT * 4 / 3 || after?.length !== before.length) return;
  let a: string, b: string;
  try { a = atob(before); b = atob(after); } catch { return; }
  function error(dx: number, dy: number) {
    let sum = 0;
    for (let y = 4; y < GRID_HEIGHT - 4; y++) for (let x = 4; x < GRID_WIDTH - 4; x++) {
      const i = y * GRID_WIDTH + x;
      sum += Math.abs(a.charCodeAt(i) - b.charCodeAt(i + dy * GRID_WIDTH + dx));
    }
    return sum / ((GRID_WIDTH - 8) * (GRID_HEIGHT - 8));
  }
  const still = error(0, 0);
  if (still < 12) return;
  let best = still * .45, shift;
  for (let dx = -3; dx <= 3; dx++) for (let dy = -3; dy <= 3; dy++) {
    const difference = error(dx, dy);
    if (difference < best) { best = difference; shift = { dx, dy }; }
  }
  return shift;
}

function movement(before: CapturedObservation, after: CapturedObservation): Motion | undefined {
  const elapsed = Date.parse(after.observation.capturedAt) - Date.parse(before.observation.capturedAt);
  if (!(elapsed > 0 && elapsed <= 2_500)) return;
  const a = before.markers, b = after.markers;
  if (a && b && a.color === b.color && a.goal === b.goal &&
      Math.hypot(a.goalX - b.goalX, a.goalY - b.goalY) <= b.tolerance) {
    return { source: 'marker', dx: b.x - a.x, dy: b.y - a.y, tolerance: b.tolerance, elapsed };
  }
  const start = distance(before), end = distance(after);
  if (start && end) {
    // DOM values are acquired after the screenshot. Compare like sources and
    // keep the same freshness bound on both the images and the meter samples.
    if (start.rendered !== end.rendered || start.at === undefined || end.at === undefined || end.value < start.value) return;
    const interval = end.at - start.at;
    if (!(interval > 0 && interval <= 2_500)) return;
    return { source: 'distance', rendered: start.rendered, dx: 0, dy: end.value - start.value, tolerance: 0.5, elapsed: interval };
  }
  const shift = sceneShift(before.sceneSample, after.sceneSample);
  if (shift) return { source: 'scene', ...shift, tolerance: 0.4, elapsed };
}

function classify(passive: Motion | undefined, active: Motion | undefined, text: string): ControlEffect['effect'] {
  if (!passive || active?.source !== passive.source || active.rendered !== passive.rendered) return 'unclear';
  const scale = active.elapsed / passive.elapsed;
  const dx = active.dx - passive.dx * scale, dy = active.dy - passive.dy * scale;
  const baseline = Math.hypot(passive.dx, passive.dy) * scale;
  const tol = Math.max(active.tolerance, baseline * .25);
  if (active.source === 'marker' && Math.abs(dx) > Math.max(tol, Math.abs(dy)) && travel.test(text)) {
    return dx < 0 ? 'left' : 'right';
  }
  if (active.source === 'marker' && dy < -tol && /\b(?:jump|leap)\b/i.test(text)) return 'jump';
  if (active.source === 'distance' && dy > tol && /\bforward\b/i.test(text)) return 'forward';
  if (baseline > passive.tolerance && /\b(?:sprint|boost|dash)\b/i.test(text) &&
      Math.hypot(active.dx, active.dy) > baseline * 1.5 && active.dx * passive.dx + active.dy * passive.dy > 0) return 'sprint';
  // Distance alone says nothing about a turn or a jump, even if the game keeps advancing.
  if (baseline > passive.tolerance && Math.hypot(active.dx, active.dy) > active.tolerance &&
      Math.hypot(dx, dy) <= tol && travel.test(text) &&
      (active.source === 'marker' || /\bforward\b/i.test(text))) return 'automatic';
  return 'unclear';
}

/** One contiguous series per autonomous discovery, recorded like any other decision.
 * No frame samples or predicted outcomes are stored as binding evidence. */
export class ControlStudy {
  private baseline?: { event: ActionEvent; motion?: Motion };
  private finished = false;
  private tried = new Set<string>();

  next(run: RunRecord, attempt: AttemptRecord, frame: CapturedObservation, controls: string[], remaining: number, warned = new Set<string>()): Trial | undefined {
    if (this.finished || !activeField(frame) || !frame.sceneSample || remaining < 1) return;
    const previous = attempt.events.at(-1);
    const taught = run.knowledge?.videoLessons?.flatMap(lesson =>
      lesson.instructions.map(i => ({ key: i.key, text: i.effect }))) ?? [];
    const earlier = run.attempts.flatMap(a => a.outcome ? a.observedBindings ?? [] : []);
    const known = [...(attempt.observedBindings ?? []), ...earlier, ...taught];
    const candidates = [...known.filter(b => controls.includes(b.key)), ...videoExperiments(run, known)]
      .filter(b => !warned.has(b.key) && eligible(b) && !this.tried.has(b.key));
    const prior = new Set(run.knowledge?.effects?.map(e => e.key));
    candidates.sort((a, b) => Number(prior.has(a.key)) - Number(prior.has(b.key)));
    const binding = candidates[0];
    if (!binding) return;
    if (!this.baseline) {
      const entered = previous?.result === 'applied' && previous.afterObservationId === frame.observation.id &&
        (previous.playState === 'gameplay' || START_CAPTION.test(previous.targetCaption ?? ''));
      const hud = frame.visibleText?.some(line => visibleKeyLegend(line).length);
      if (remaining < 2 || !(entered || hud)) return;
      return { action: { type: 'wait', durationMs: TRIAL_MS }, expectedChange: 'Observe motion without pressing a key.' };
    }
    if (this.tried.size >= MAX_TRIALS || previous?.afterObservationId !== frame.observation.id ||
        previous.inference.source !== 'rule' || previous.inference.rule !== 'probe' ||
        (frame.controlsChanged && !frame.visibleControls?.every(c => isClockCaption(c.label))) ||
        previous.videoOffsetMs - this.baseline.event.videoOffsetMs > 5_000) return;
    const hold = [...taughtHolds([binding.text], controls).values()].find(a => !a.withKey && a.key === binding.key);
    return { binding, action: hold ?? { type: 'key', key: binding.key, holdMs: TRIAL_MS },
      expectedChange: 'Compare ' + binding.key + ' with the no-input observation.' };
  }

  observe(attempt: AttemptRecord, event: ActionEvent, before: CapturedObservation, after: CapturedObservation, trial: Trial) {
    if (event.result !== 'applied' || event.playState !== 'gameplay' || !activeField(after)) {
      this.finished = true;
      return;
    }
    const motion = movement(before, after);
    if (!trial.binding) {
      this.baseline = { event, motion };
      if (motion && Math.hypot(motion.dx, motion.dy) > motion.tolerance) {
        event.observedChange = motion.source === 'distance' ? 'Distance increased without any input.'
          : 'The ' + (motion.source === 'marker' ? 'marker' : 'playfield') + ' moved without any input.';
      }
      return;
    }
    const { key, text } = trial.binding;
    this.tried.add(key);
    if (!this.baseline) return;
    const observed = classify(this.baseline.motion, motion, text);
    const effect: ControlEffect = { key, ...(!trial.binding.experiment && observed !== 'unclear' ? { cue: text.slice(0, 120) } : {}), source: 'local',
      effect: observed, eventId: event.id, baselineId: this.baseline.event.id };
    if (pairedEffect(attempt, effect)) (attempt.controlEffects ??= []).push(effect);
  }
}

export function learnedCue(run: RunRecord, attempt: AttemptRecord, frame: CapturedObservation, controls: string[],
  previousMarker?: CapturedObservation['markers']) {
  if (!activeField(frame)) return;
  const effects = run.knowledge?.effects?.filter(e => controls.includes(e.key) && e.effect !== 'unclear' &&
    e.effect !== 'automatic' && run.attempts.some(a => a.outcome && pairedEffect(a, e))) ?? [];
  const prompt = timedKeyPrompt(frame.visibleText ?? []);
  const prior = attempt.events.at(-1);
  if (prior && (prior.afterObservationId !== frame.observation.id || prior.result !== 'applied')) return;
  if (prompt && prompt.durationMs > 0 && safeTimedAction(prompt.label) && controls.includes(prompt.key)) {
    if (prior?.action.type === 'key' && prior.action.key === prompt.key) return;
    const verb = prompt.label.replace(/^(?:to |turn )+| now$/g, '');
    const effect = effects.find(e => e.key === prompt.key);
    const taught = run.attempts.some(a => a.outcome && a.observedBindings?.some(b => b.key === prompt.key && eligible(b) &&
      b.text.toLowerCase().split(/\W+/).includes(verb) && ownedObservations(a).has(b.observationId)));
    if (effect ? effect.effect === verb : taught) return { key: prompt.key, eventId: effect?.eventId, cue: prompt.text, holdMs: 100 };
  }
  const marker = frame.markers;
  if (!marker || frame.controlsChanged || prior?.observedChange === 'The captured image matched the previous frame.') return;
  if (previousMarker && (marker.color !== previousMarker.color || marker.goal !== previousMarker.goal ||
      Math.hypot(marker.goalX - previousMarker.goalX, marker.goalY - previousMarker.goalY) > marker.tolerance ||
      Math.abs(previousMarker.goalX - previousMarker.x) <= Math.abs(marker.goalX - marker.x) + marker.tolerance)) return;
  const dx = marker.goalX - marker.x;
  if (Math.abs(dx) <= Math.max(marker.tolerance, Math.abs(marker.goalY - marker.y))) return;
  const effect = effects.find(e => e.effect === (dx < 0 ? 'left' : 'right'));
  if (effect) return { key: effect.key, eventId: effect.eventId, cue: 'Move toward the visible ' + marker.goal + ' target.', holdMs: 220 };
}
