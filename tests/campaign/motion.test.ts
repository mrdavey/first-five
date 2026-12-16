import assert from 'node:assert/strict';
import test from 'node:test';
import { gameActionSchema, parseModelOutput, type InferenceRequest } from '../../src/contracts/index.ts';
import { DRAG_EXAMPLE } from '../../src/contracts/examples.ts';
import { parseProgression } from '../../src/campaign/progression.ts';
import { visibleMotion, formatGameAction, actionHint } from '../../src/game-controls.ts';
import { selectDecision } from '../../src/inference/decisions.ts';
import { recoverPlayDecision } from '../../src/inference/compact-play.ts';

test('motion actions reject unsupported devices, malformed paths and unbounded holds before dispatch', () => {
  for (const type of ['move', 'drag']) {
    const path = { ...DRAG_EXAMPLE, type };
    assert.deepEqual(gameActionSchema.parse(path), path);
    for (const invalid of [
      { x: Infinity }, { y: -1 }, { toX: 1.01 }, { toY: undefined }, { toX: path.x, toY: path.y },
      { samples: 0 }, { samples: 1.5 }, { samples: 61 }, { durationMs: 0 }, { durationMs: 2001 },
      { button: 'back' }, { device: 'touch' }, { type: 'gamepad' },
    ]) assert.throws(() => gameActionSchema.parse({ ...path, ...invalid }));
  }
  assert.throws(() => gameActionSchema.parse({ ...DRAG_EXAMPLE, type: 'move', button: 'left' }));
  const action = gameActionSchema.parse({ ...DRAG_EXAMPLE, button: 'right' });
  assert.match(formatGameAction(action), /right.*20%.*40%.*80%.*60%.*300 ms/);
  assert.doesNotMatch(actionHint(action), /%/);
});

test('current captions bind both ends of a model-selected gesture, including local recovery', async () => {
  const gate = 'Drag Token to Gate.';
  const controls = [{ label: 'Token', x: .78, y: .3 }, { label: 'Gate', x: .3, y: .72 }];
  assert.equal(visibleMotion([gate], [...controls, controls[0]!]), undefined, 'ambiguous start');
  assert.equal(visibleMotion([gate], controls.slice(0, 1)), undefined, 'missing end');
  const request: Extract<InferenceRequest, { purpose: 'play' }> = {
    purpose: 'play', route: 'decision-preferred', allowCloudFrames: true, input: {
      scenario: { description: 'Deliver', observableOutcome: 'Delivered' }, history: [],
      visibleControls: controls, visibleText: [gate], image: { mimeType: 'image/png', base64: 'AAAA' },
      moves: [{ label: 'Deliver', action: { ...DRAG_EXAMPLE, durationMs: 580 }, expectedChange: 'Delivered' }],
    },
  };
  const output = await selectDecision({
    async decideMove({ choices }) {
      const choice = Object.keys(choices).find(key => choices[key] === gate)!;
      return { choice, confidence: 1, scene: 'playing', sceneConfidence: 1 };
    },
    async cancelDecision() {},
  }, request, controls);
  const result = parseModelOutput('play', output);
  const fresh = { ...DRAG_EXAMPLE, x: .78, y: .3, toX: .3, toY: .72 };
  assert.deepEqual(result.type === 'act' && result.action, { ...fresh, durationMs: 580 });
  request.input.progression = { controls: [], objective: 'Deliver', memory: '', best: '' };
  const reply = await recoverPlayDecision(request, controls, { text: 'frame' }, () => ({
    async initializeDeviceModel() {},
    async generateContent() {
      return { response: { inferenceSource: 'on_device', text: () => JSON.stringify({ state: 'playing', choice: gate }) } };
    },
  }));
  assert.deepEqual(parseProgression(reply.output, []).actions, [fresh]);
  assert.throws(() => parseProgression({ ...reply.output, samples: -1 }, []));
});

test('an unchanged paired frame allows a timing variation only after the player selects the same path', async () => {
  const { timedGameplayMotion } = await import('../../src/campaign/player-style.ts');
  const { PROGRESSION_EXAMPLE } = await import('../../src/contracts/examples.ts');
  const observation = PROGRESSION_EXAMPLE.observations[0]!;
  const frame = { observation, evidence: PROGRESSION_EXAMPLE.evidence.find(file => file.kind === 'frame')!, image: { mimeType: 'image/png', base64: 'AAAA' } } as const;
  const prior = { ...PROGRESSION_EXAMPLE.events[0]!, action: DRAG_EXAMPLE, afterObservationId: observation.id,
    dispatchMs: 320, observedChange: 'The captured image matched the previous frame.' };
  const apply = (action: typeof DRAG_EXAMPLE, notes?: string) => timedGameplayMotion(action, 'explorer', prior, frame, [], notes);
  assert.equal(apply(DRAG_EXAMPLE).durationMs, 480);
  assert.equal(apply(DRAG_EXAMPLE, 'Drag for 300 ms').durationMs, 300);
  const moved = { ...DRAG_EXAMPLE, x: .5 };
  assert.equal(timedGameplayMotion(moved, 'explorer', prior, frame, []), moved);
  assert.deepEqual(timedGameplayMotion(moved, 'practiced', prior, frame, [{ ...DRAG_EXAMPLE, durationMs: 620 }]),
    { ...moved, durationMs: 620 });
});
