import { z } from 'zod';
import { groundedKeys } from '../game-controls.ts';
import { relevantLessons, landmarkKey } from './exploration.ts';
import { moveCandidates } from './moves.ts';
import { untilAborted } from './model.ts';
import { gameActionSchema, INPUT_LIMITS } from '../contracts/index.ts';
import type { AttemptRecord, CapturedObservation, GameAction, ModelImage, ObservationId, RunRecord, Scenario } from '../contracts/index.ts';

export const targetId = (index: number) => 'target ' + (index + 1);
const coordinate = { type: 'number', minimum: 0, maximum: 1 };

// Keep one flat schema for both providers. Optional coordinates allowed a model
// to choose a click without locating it. Only free pointer actions use the pair.
export const progressionSchema = (controls: readonly string[], discovery = false, targetCount = 0) => ({
  type: 'object', additionalProperties: false,
  properties: {
    state: { type: 'string', enum: ['loading', 'menu', 'playing', 'won', 'lost', 'blocked'] },
    move: { type: 'string', enum: [...controls, ...Array.from({ length: targetCount }, (_, i) => targetId(i)),
      'click', 'hold', 'scroll', 'move', 'drag', 'wait'] },
    then: { type: 'string', enum: discovery ? ['observe'] : [...controls, 'observe'] },
    ...(controls.length > 1 ? { withKey: { type: 'string', enum: ['none', ...controls] } } : {}),
    holdMs: { type: 'integer', minimum: 70, maximum: INPUT_LIMITS.holdMs },
    objectiveQuote: { type: 'string', maxLength: 160 }, expect: { type: 'string', maxLength: 120 }, seen: { type: 'string', maxLength: 160 }, advance: { type: 'boolean' },
    x: coordinate, y: coordinate, toX: coordinate, toY: coordinate,
    durationMs: { type: 'integer', minimum: 1, maximum: INPUT_LIMITS.motionMs },
    samples: { type: 'integer', minimum: 1, maximum: INPUT_LIMITS.samples },
    deltaX: { type: 'integer', minimum: -INPUT_LIMITS.scrollPx, maximum: INPUT_LIMITS.scrollPx },
    deltaY: { type: 'integer', minimum: -INPUT_LIMITS.scrollPx, maximum: INPUT_LIMITS.scrollPx },
    button: { type: 'string', enum: ['left', 'right', 'middle'] },
  },
  required: ['state', 'move', 'x', 'y', ...(controls.length > 1 ? ['withKey'] : []), 'then', 'seen', 'advance', 'expect'],
});

const replySchema = z.strictObject({
  state: z.enum(['loading', 'menu', 'interaction', 'playing', 'won', 'lost', 'blocked']),
  objectiveQuote: z.string().trim().max(200).optional(), expect: z.string().trim().max(200).optional(), seen: z.string().trim().max(240), advance: z.boolean(), move: z.string(), then: z.string(),
  withKey: z.string().optional(), holdMs: z.number().int().min(70).max(INPUT_LIMITS.holdMs).optional(),
  x: z.number().optional(), y: z.number().optional(), deltaX: z.number().optional(), deltaY: z.number().optional(),
  toX: z.number().optional(), toY: z.number().optional(), durationMs: z.number().optional(), samples: z.number().optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
});

export function controlList(run: RunRecord): string[] {
  const controls = [...(run.knowledge?.controls ?? [])];
  if (run.input.instructions) controls.unshift(run.input.instructions);
  const candidates = moveCandidates({ controls, keys: run.knowledge?.keys, effects: run.knowledge?.effects }, []);
  const keys = candidates.flatMap(move => move.action.type === 'key' ? [move.action.key] : []);
  return groundedKeys({ controls, keys: [...new Set(keys)], effects: run.knowledge?.effects });
}

export function parseProgression(value: unknown, controls: readonly string[]) {
  const reply = replySchema.parse(value);
  const withKey = reply.withKey === 'none' ? undefined : reply.withKey;
  if (reply.then !== 'observe' && !controls.includes(reply.then)) throw new Error('Choose a listed follow-up key.');
  if (withKey && (reply.state !== 'playing' || !controls.includes(reply.move) ||
      !controls.includes(withKey) || reply.then !== 'observe')) throw new Error('Combine listed gameplay keys and then observe.');
  const keys = reply.state === 'playing' && controls.includes(reply.move) && reply.move !== 'Enter' && reply.then !== 'observe' && reply.then !== 'Enter'
    ? [reply.move, reply.then] : [reply.move];
  const actions = keys.map((name): GameAction => {
    if (name === 'drag' || name === 'move') return gameActionSchema.parse({
      type: name, x: reply.x, y: reply.y, toX: reply.toX, toY: reply.toY, durationMs: reply.durationMs, samples: reply.samples,
      ...(reply.button ? { button: reply.button } : {}),
    });
    if (name === 'hold' && reply.state === 'playing') return gameActionSchema.parse({
      type: 'click', x: reply.x, y: reply.y, holdMs: reply.holdMs ?? 500, ...(reply.button ? { button: reply.button } : {}),
    });
    if (name === 'click') return gameActionSchema.parse({ type: 'click', x: reply.x, y: reply.y, ...(reply.button ? { button: reply.button } : {}) });
    if (name === 'scroll') return gameActionSchema.parse({ type: 'scroll', x: reply.x, y: reply.y, deltaX: reply.deltaX ?? 0, deltaY: reply.deltaY });
    // A level may load long after the title menu. Keep quick observations
    // for active play, and conserve decisions during an explicit load.
    if (name === 'wait') return { type: 'wait', durationMs: reply.state === 'loading' ? INPUT_LIMITS.waitMs : 400 };
    if (!controls.includes(name)) throw new Error('Choose a listed key.');
    // Holding a key alongside itself produces a single physical key press.
    return gameActionSchema.parse({ type: 'key', key: name, ...(withKey && withKey !== name ? { withKey } : {}), holdMs: reply.holdMs ?? (name === 'Enter' ? 70 : 220) });
  });
  const batch = reply.state === 'playing' ? actions : actions.slice(0, 1);
  return { ...reply, actions: batch };
}

/** Emit safe validation categories. Model output may include game content. */
export function invalidProgressionReason(error: unknown) {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const field = issue?.path[0];
    const fields = ['state', 'move', 'then', 'seen', 'advance', 'withKey', 'holdMs', 'x', 'y', 'toX', 'toY', 'durationMs', 'samples', 'button', 'deltaX', 'deltaY', 'expect', 'objectiveQuote', 'key'];
    if (typeof field === 'string' && fields.includes(field)) return 'Invalid or missing field: ' + field + '.';
    if (issue?.code === 'custom') return 'Invalid key combination.';
    return 'Unexpected player reply structure.';
  }
  if (error instanceof Error && ['Choose a listed key.', 'Choose a listed follow-up key.',
    'Combine listed gameplay keys and then observe.'].includes(error.message)) return error.message;
  return 'Unrecognized player decision.';
}

export function holdEscapeKey(action: Extract<GameAction, { type: 'key' }>): GameAction {
  return { ...action, holdMs: INPUT_LIMITS.holdMs };
}

export function actionLabel(a: GameAction): string {
  if (a.type === 'key') return a.withKey ? a.key + '+' + a.withKey : a.key;
  if (a.type === 'click') return `click ${a.x.toFixed(2)} ${a.y.toFixed(2)}`;
  return a.type;
}

/** Let animated totals settle before attaching a result and score to a frame. */
export async function confirmResult(
  first: CapturedObservation, capture: () => Promise<CapturedObservation>, signal: AbortSignal, maxSamples = 8,
) {
  let previous = first.observation.result!;
  let frame = first;
  for (let sample = 0; sample < maxSamples; sample++) {
    await untilAborted(signal, () => new Promise<void>(resolve => setTimeout(resolve, 450)));
    frame = await capture();
    const result = frame.observation.result;
    if (result?.kind !== previous.kind) return { frame };
    if (result.summary === previous.summary) return { frame, result };
    previous = result;
  }
  // The ending is clear, but a counter still in motion cannot establish a final score.
  return { frame, result: { kind: previous.kind, summary: 'Game ended. The visible result was still changing.' } };
}

export function compactRoute(events: AttemptRecord['events']) {
  const route = events.filter(e => e.result === 'applied' && e.action.type !== 'wait').map(e => actionLabel(e.action));
  return route.length > 18 ? [...route.slice(0, 6), '…', ...route.slice(-11)] : route;
}

export function recordCheckpoint(
  attempt: AttemptRecord, plan: ReturnType<typeof parseProgression>, observationId: ObservationId, priorBest?: string,
) {
  if (!['playing', 'won'].includes(plan.state) || !plan.seen || /^(none|n\/a|unknown|[-.]+)$/i.test(plan.seen)) return;
  if (/^short landmark and visible score/i.test(plan.seen)) return;
  if (!plan.advance && (priorBest || attempt.checkpoint)) return;
  const route = compactRoute(attempt.events);
  const event = attempt.events.findLast(e => e.result === 'applied' && e.action.type !== 'wait' && e.afterObservationId === observationId);
  if (!route.length || !event) return;
  const checkpoint = { scene: plan.seen, observationId, eventId: event.id, route };
  // A ticking HUD alone does not establish another milestone.
  const key = landmarkKey(plan.seen);
  if (!key || !/\p{L}/u.test(key)) return;
  if (!attempt.milestones?.some(m => landmarkKey(m.scene) === key)) {
    (attempt.milestones ??= []).push(checkpoint);
  }
  attempt.checkpoint = checkpoint;
}

function finishedInOrder(run: RunRecord) {
  return run.attempts.filter(a => a.outcome).sort((a, b) => a.outcome!.endedAt.localeCompare(b.outcome!.endedAt));
}

export function lessons(run: RunRecord, target?: Scenario) {
  const completed = finishedInOrder(run);
  // Scores may count moves, penalties or remaining time. A visible win and
  // observed advances are stronger cross-game evidence than the largest number.
  const best = completed.findLast(a => a.outcome?.stopReason === 'completed' && a.checkpoint) ??
    completed.findLast(a => a.milestones?.length) ?? completed.findLast(a => a.checkpoint);
  const latestReview = completed.findLast(a => a.progressReview);
  const learned = relevantLessons(completed, target);
  const video = run.knowledge?.videoLessons?.findLast(v => completed.some(a => a.id === v.attemptId));
  const hints = video && [
    video.perspective !== 'unclear' && video.perspective,
    video.objective !== 'unclear' && video.objective.replaceAll('-', ' '),
    ...video.instructions.filter(i => !run.knowledge?.effects?.some(e => e.key === i.key))
      .map(i => i.key + ' may mean ' + i.effect),
  ].filter(Boolean).join(', ');
  const selected = [...new Set([latestReview, best, ...completed.slice(-2), ...learned.map(item => item.attempt)])].filter((a): a is AttemptRecord => !!a);
  return {
    ids: selected.map(a => a.id),
    best: best?.checkpoint?.scene ?? '',
    memory: [
      run.knowledge?.effects?.length && 'Compared with no input: ' + run.knowledge.effects.slice(0, 8)
        .map(e => e.key + ' → ' + (e.effect === 'automatic' ? 'motion continued without this key' : e.effect)).join(', '),
      hints && 'Possible game rules from the recording: ' + hints + '. Check against the current screen.',
      latestReview?.progressReview && 'Frame review (' + latestReview.progressReview.state + '): ' +
        latestReview.progressReview.observation.slice(0, 110) + ' Try: ' + latestReview.progressReview.nextExperiment.slice(0, 140),
      ...learned.map(({ lesson }) => 'If you find ' + lesson.landmark.slice(0, 70) + ' here: ' +
        lesson.input + ' was followed by ' + lesson.consequence.slice(0, 90)),
      ...selected.map(a => {
        const checkpoint = a.checkpoint;
        const route = checkpoint ? `Reached: ${checkpoint.scene}.` : '';
        const lastInputs = a.events.filter(e => e.result === 'applied').slice(-4)
          .map(e => e.action.type === 'click' ? 'click a visible target' : actionLabel(e.action)).join(', ');
        return `${route} Last inputs: ${lastInputs || 'none'}. End: ${a.outcome!.stopReason}. ${a.outcome!.observedOutcome.slice(0, 180)}`;
      })].filter(Boolean).join('\n'),
  };
}

// Compare a small spatial sample between inputs. A large scene change returns control to the model.
export async function frameSample(image: ModelImage): Promise<Uint8ClampedArray | undefined> {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return;
  let bitmap: ImageBitmap | undefined;
  try {
    const data = await fetch(`data:${image.mimeType};base64,${image.base64}`);
    bitmap = await createImageBitmap(await data.blob());
    const ctx = new OffscreenCanvas(16, 12).getContext('2d');
    if (!ctx) return;
    ctx.drawImage(bitmap, 0, 0, 16, 12);
    return ctx.getImageData(0, 0, 16, 12).data;
  } catch {
    // A missing sample disables batching and matching, but the player can still inspect the frame.
    return;
  } finally { bitmap?.close(); }
}

export function frameDifference(a?: Uint8ClampedArray, b?: Uint8ClampedArray) {
  if (!a || !b || a.length !== b.length) return 1;
  let difference = 0;
  for (let i = 0; i < a.length; i++) if (i % 4 !== 3) difference += Math.abs(a[i]! - b[i]!);
  return difference / (a.length * 0.75 * 255);
}

export function screenKey(sample?: Uint8ClampedArray): string | undefined {
  if (!sample) return;
  // Store a thumbnail of luminance values only. Each hex digit is one cell.
  let key = '';
  for (let i = 0; i < sample.length; i += 4) {
    const gray = (sample[i]! + 2 * sample[i + 1]! + sample[i + 2]!) / 4;
    key += (Math.floor(gray / 16)).toString(16);
  }
  return key;
}

export function matchingScreen(a: string | undefined, b: string) {
  if (!a || a.length !== b.length || !a.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference += Math.abs(parseInt(a[i]!, 16) - parseInt(b[i]!, 16));
  return difference / a.length < 0.3;
}

export class MenuMemory {
  private readonly prior: NonNullable<AttemptRecord['menuRoutes']>;
  private pending?: NonNullable<AttemptRecord['menuRoutes']>[number];
  private used = new Set<string>();
  constructor(run: RunRecord) {
    this.prior = finishedInOrder(run).slice(-6).flatMap(a => a.menuRoutes ?? []).reverse();
  }
  resolve(attempt: AttemptRecord, state: string, key: string | undefined) {
    if (this.pending && state === 'playing' && key && !matchingScreen(key, this.pending.screen)) {
      (attempt.menuRoutes ??= []).push(this.pending);
    }
    this.pending = undefined;
    if (state !== 'menu') return;
    const match = this.prior.find(r => !this.used.has(r.screen) && matchingScreen(key, r.screen));
    if (match) this.used.add(match.screen);
    return match;
  }
  remember(screen: string | undefined, event: AttemptRecord['events'][number]) {
    if (screen && event.result === 'applied' && (event.action.type === 'key' || event.action.type === 'click')) {
      this.pending = { screen, action: event.action, eventId: event.id };
    }
  }
}

// Small scene changes can hide a ticking game clock. Only an exactly frozen image
// can end an attempt early. For a nearly stationary view, ask for another route.
export class ProgressWatch {
  private stationaryKey?: string;
  private quietSince: number;
  private frozenSince: number;
  private inputs = 0;
  private frozenInputs = 0;
  constructor(now: number) { this.quietSince = this.frozenSince = now; }
  observe(change: number, identical: boolean, action: GameAction, now: number, stationaryKey?: string) {
    const repeated = stationaryKey && this.stationaryKey === stationaryKey;
    this.stationaryKey = repeated ? undefined : stationaryKey;
    if (!identical) { this.frozenInputs = 0; this.frozenSince = now; }
    if (change > 0.012) { this.inputs = 0; this.quietSince = now; }
    if (action.type !== 'wait') {
      this.inputs++;
      if (identical) this.frozenInputs++;
    }
    if (this.frozenInputs >= 16 && now - this.frozenSince >= 45_000) return 'frozen';
    // The playfield can be stationary even as the clock or a prompt changes.
    if (repeated) return 'redirect';
    if (this.inputs >= 8 && now - this.quietSince >= 12_000) {
      this.inputs = 0; this.quietSince = now;
      return 'escape';
    }
    return 'continue';
  }
}
