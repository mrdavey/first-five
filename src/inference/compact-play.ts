import { callModel } from './binding.ts';
import { adaptiveHolds } from '../campaign/key-holds.ts';
import { visibleMotion } from '../game-controls.ts';
import type { GameAction, InferenceRequest, SdkCallObserver, VisibleControl } from '../contracts/index.ts';
import type { GenerativeModelLike, ModelPart } from './binding.ts';

type PlayRequest = Extract<InferenceRequest, { purpose: 'play' }>;

export function isContextLimit(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /exceed(?:ed|s)?.{0,55}(?:context|token (?:budget|limit))|(?:context (?:window|length|size)|input quota).{0,45}(?:exceed|overflow|full|too (?:large|long))|(?:input|prompt) (?:is |was )?too (?:long|large)/i.test(message);
}

/** Retry the same decision with one bounded choice. No free-form output can consume the new session. */
export async function recoverPlayDecision(
  request: PlayRequest, targets: VisibleControl[], frame: ModelPart,
  createModel: (schema: Record<string, unknown>) => GenerativeModelLike, signal?: AbortSignal, onSdkCall?: SdkCallObserver,
  shared = false,
) {
  const { input } = request;
  const choices = new Map<string, GameAction>([['wait', { type: 'wait', durationMs: 400 }]]);
  const holds = adaptiveHolds(input);
  for (const [description, action] of holds) choices.set(description, action);
  for (const key of input.progression?.controls ?? input.knowledge?.keys ?? []) {
    choices.set('key ' + key, { type: 'key', key, holdMs: 220 });
  }
  for (const [index, target] of targets.slice(0, 12).entries()) {
    choices.set('target ' + (index + 1) + ' ' + target.label.slice(0, 36), { type: 'click', x: target.x, y: target.y });
  }
  const motion = visibleMotion([...(input.visibleText ?? []), input.instructions ?? ''], targets);
  if (motion) choices.set(motion.description, motion.action);
  const goal = (input.progression?.followUpTarget || input.progression?.objective || input.scenario.description).slice(0, 200);
  const evidence = (input.visibleText ?? []).join(' · ').slice(0, 420);
  for (const mode of ['visual', 'text'] as const) {
    signal?.throwIfAborted();
    const moves = [...choices.keys()];
    // A malformed full decision gets a simpler vocabulary on the fresh frame.
    // Use a current target ID where possible. Otherwise require both axes.
    const point = mode === 'visual' && !(input.afterInvalidDecision && targets.length);
    if (point) moves.push('point');
    const schema = {
      type: 'object', additionalProperties: false, required: ['state', 'choice', ...(point ? ['x', 'y'] : [])],
      properties: {
        state: { type: 'string', enum: ['loading', 'menu', 'playing'] },
        choice: { type: 'string', enum: moves },
        ...(point && {
          x: { type: 'integer', minimum: 0, maximum: 100 }, y: { type: 'integer', minimum: 0, maximum: 100 },
        }),
      },
    };
    const prompt = ['Choose the current state and one useful input for the goal.', 'Goal: ' + goal,
      'Game text: ' + evidence, 'Player notes: ' + (input.instructions ?? '').slice(0, 140),
      'Inputs: ' + moves.join(', '), 'Return JSON with state and the exact choice string. Wait if unsure.',
      point ? 'Include both x and y in whole percent from 0 to 100. For point, locate the target center from the left and top. Other inputs ignore x and y.'
        : 'Choose from current target labels and learned keys.'].join('\n');
    const parts = mode === 'visual' ? [{ text: prompt }, frame] : [{ text: prompt }];
    let result;
    try {
      result = await callModel(createModel(schema), parts, signal, onSdkCall);
    } catch (error) {
      signal?.throwIfAborted();
      if (!shared && mode === 'visual' && isContextLimit(error)) continue;
      throw error;
    }
    signal?.throwIfAborted();
    const cloud = shared && result.response.inferenceSource === 'in_cloud';
    if (!cloud && result.response.inferenceSource !== 'on_device') throw new Error('Context recovery requires confirmed on-device inference.');
    let reply;
    try { reply = JSON.parse(result.response.text().trim()); }
    catch { throw new Error('Model returned invalid JSON: compact play.'); }
    if (!reply || !schema.properties.state.enum.includes(reply.state)) throw new Error('Invalid compact play state.');
    let action = choices.get(reply.choice);
    if (point && reply.choice === 'point' && [reply.x, reply.y].every(n => Number.isInteger(n) && n >= 0 && n <= 100)) {
      action = { type: 'click', x: reply.x / 100, y: reply.y / 100 };
    }
    if (!action || (action.type === 'key' && action.withKey && reply.state !== 'playing')) throw new Error('Invalid compact play input.');
    const output = input.progression ? {
      state: reply.state, move: action.type === 'key' ? action.key : action.type, then: 'observe', advance: false, seen: '', expect: '',
      ...(action.type === 'key' && holds.has(reply.choice) && { holdMs: action.holdMs, ...(action.withKey && { withKey: action.withKey }) }),
      ...(action.type === 'click' && { x: action.x, y: action.y }),
      ...((action.type === 'move' || action.type === 'drag') && {
        x: action.x, y: action.y, toX: action.toX, toY: action.toY, durationMs: action.durationMs, samples: action.samples,
      }),
    } : { type: 'act', action, expectedChange: input.scenario.observableOutcome };
    return { output, contextRecovery: mode, source: cloud ? 'cloud' as const : 'device' as const };
  }
  throw new Error('No compact play decision was available.');
}
