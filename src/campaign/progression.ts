import { z } from 'zod';
import { moveCandidates } from './moves.ts';
import { untilAborted } from './model.ts';
import { gameActionSchema, INPUT_LIMITS } from '../contracts/index.ts';
import type { AttemptRecord, CapturedObservation, GameAction, ModelImage, ObservationId, RunRecord } from '../contracts/index.ts';

// A single required choice also works on small models that otherwise return an empty action list.
export const progressionSchema = (controls: readonly string[], discovery = false) => ({
  type: 'object', additionalProperties: false,
  properties: {
    state: { type: 'string', enum: ['loading', 'menu', 'playing', 'won', 'lost', 'blocked'] },
    move: { type: 'string', enum: [...controls, 'click', 'wait'] },
    then: { type: 'string', enum: discovery ? ['observe'] : [...controls, 'observe'] },
    seen: { type: 'string' }, advance: { type: 'boolean' },
    x: { type: 'number' }, y: { type: 'number' },
  },
  required: ['state', 'move', 'then', 'seen', 'advance'],
});

const replySchema = z.strictObject({
  state: z.enum(['loading', 'menu', 'playing', 'won', 'lost', 'blocked']),
  seen: z.string().trim().max(240), advance: z.boolean(), move: z.string(), then: z.string(),
  x: z.number().optional(), y: z.number().optional(),
});

export function controlList(run: RunRecord): string[] {
  const controls = [...(run.knowledge?.controls ?? [])];
  if (run.input.instructions) controls.unshift(run.input.instructions);
  const candidates = moveCandidates({ controls, keys: run.knowledge?.keys }, []);
  const keys = candidates.flatMap(move => move.action.type === 'key' ? [move.action.key] : []);
  if (run.knowledge?.keys !== undefined) return keys;
  // Preserve ordinary menu/navigation inputs while discovery is incomplete.
  return [...new Set(['Enter', 'Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Shift', ...keys])];
}

export function parseProgression(value: unknown, controls: readonly string[]) {
  const reply = replySchema.parse(value);
  if (reply.then !== 'observe' && !controls.includes(reply.then)) throw new Error('Choose a listed follow-up key.');
  const keys = reply.state === 'playing' && controls.includes(reply.move) && reply.move !== 'Enter' && reply.then !== 'observe' && reply.then !== 'Enter'
    ? [reply.move, reply.then] : [reply.move];
  const actions = keys.map((name): GameAction => {
    if (name === 'click') return gameActionSchema.parse({ type: 'click', x: reply.x, y: reply.y });
    if (name === 'wait') return { type: 'wait', durationMs: 400 };
    if (!controls.includes(name)) throw new Error('Choose a listed key.');
    return gameActionSchema.parse({ type: 'key', key: name, holdMs: name === 'Enter' ? 70 : 220 });
  });
  const batch = reply.state === 'playing' ? actions : actions.slice(0, 1);
  return { ...reply, actions: batch };
}

export function holdEscapeKey(action: Extract<GameAction, { type: 'key' }>): GameAction {
  return { ...action, holdMs: INPUT_LIMITS.holdMs };
}

export function actionLabel(a: GameAction): string {
  if (a.type === 'key') return a.key;
  if (a.type === 'click') return `click ${a.x.toFixed(2)} ${a.y.toFixed(2)}`;
  return a.type;
}

/** Let animated totals settle before attaching a result and score to a frame. */
export async function confirmResult(
  first: CapturedObservation, capture: () => Promise<CapturedObservation>, signal: AbortSignal,
) {
  let previous = first.observation.result!;
  let frame = first;
  for (let sample = 0; sample < 8; sample++) {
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
  if (route.length) attempt.checkpoint = { scene: plan.seen, observationId, route };
}

function finishedInOrder(run: RunRecord) {
  return run.attempts.filter(a => a.outcome).sort((a, b) => a.outcome!.endedAt.localeCompare(b.outcome!.endedAt));
}

export function lessons(run: RunRecord) {
  const completed = finishedInOrder(run);
  const scored = completed.filter(a => a.checkpoint?.score !== undefined);
  const best = scored.reduce<AttemptRecord | undefined>((top, a) =>
    !top || a.checkpoint!.score! >= top.checkpoint!.score! ? a : top, undefined) ?? completed.findLast(a => a.checkpoint);
  const selected = [...new Set([best, ...completed.slice(-2)])].filter((a): a is AttemptRecord => !!a);
  return {
    ids: selected.map(a => a.id),
    best: best?.checkpoint?.scene ?? '',
    memory: selected.map(a => {
      const checkpoint = a.checkpoint;
      const route = checkpoint ? `Reached: ${checkpoint.scene}. Inputs: ${checkpoint.route.join(' → ')}.` : '';
      const lastInputs = a.events.slice(-4).map(e => actionLabel(e.action)).join(', ');
      return `${route} Last inputs: ${lastInputs || 'none'}. End: ${a.outcome!.stopReason}. ${a.outcome!.observedOutcome.slice(0, 180)}`;
    }).join('\n'),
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
  private quietSince: number;
  private frozenSince: number;
  private inputs = 0;
  private frozenInputs = 0;
  constructor(now: number) { this.quietSince = this.frozenSince = now; }
  observe(change: number, identical: boolean, action: GameAction, now: number) {
    if (!identical) { this.frozenInputs = 0; this.frozenSince = now; }
    if (change > 0.012) { this.inputs = 0; this.quietSince = now; }
    if (action.type !== 'wait') { this.inputs++; this.frozenInputs++; }
    if (this.frozenInputs >= 16 && now - this.frozenSince >= 45_000) return 'frozen';
    if (this.inputs >= 8 && now - this.quietSince >= 12_000) {
      this.inputs = 0; this.quietSince = now;
      return 'escape';
    }
    return 'continue';
  }
}
