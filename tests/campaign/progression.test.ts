import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gameActionSchema, INPUT_LIMITS } from '../../src/contracts/index.ts';
import { controlList, frameDifference, holdEscapeKey, parseProgression, ProgressWatch } from '../../src/campaign/progression.ts';

test('batches bounded gameplay controls and returns to the model at menus, waits and clicks', () => {
  const parse = (move: string, then = 'observe', state = 'playing') => parseProgression({
    state, move, then, x: 0.5, y: 0.5, seen: 'A road', advance: false,
  }, ['Space', 'ArrowRight', 'Enter']);
  assert.equal(parse('ArrowRight', 'Space').actions.length, 2);
  assert.equal(parse('ArrowRight', 'Space', 'menu').actions.length, 1);
  assert.equal(parse('click').actions.length, 1);
  assert.deepEqual(parse('wait', 'observe', 'loading').actions, [{ type: 'wait', durationMs: 2000 }]);
  assert.deepEqual(parse('wait').actions, [{ type: 'wait', durationMs: 400 }]);
  assert.equal(parse('ArrowRight', 'Enter').actions.length, 1);
  assert.throws(() => parse('ArrowRight', 'click'));
  for (const invalid of ['Control+L', 'Space 5000', 'click 1.5 0', 'wait>wait>wait>wait']) {
    assert.throws(() => parse(invalid));
  }
  assert.deepEqual(parseProgression({ move: 'ArrowRight', then: 'observe', state: 'playing', seen: '', advance: false, x: 500 }, ['ArrowRight']).actions[0],
    { type: 'key', key: 'ArrowRight', holdMs: 220 });
  assert.throws(() => parseProgression({ move: 'click', then: 'observe', state: 'menu', seen: 'Start', advance: false, x: 500, y: 1 }, ['Enter']));
  assert.equal(frameDifference(new Uint8ClampedArray([255, 255, 255, 255]), new Uint8ClampedArray([0, 0, 0, 255])), 1);
});

test('reuses a menu choice only after it led to gameplay and the same screen returns', async () => {
  const { MenuMemory } = await import('../../src/campaign/progression.ts');
  const { RUN_EXAMPLES } = await import('../../src/contracts/examples.ts');
  const run = structuredClone(RUN_EXAMPLES.completed);
  const base = run.attempts.find(a => a.events.some(e => e.result === 'applied'))!;
  const event = base.events.find(e => e.result === 'applied')!;
  event.action = { type: 'key', key: 'Enter' };
  const menu = new MenuMemory(run);
  menu.remember('0000', event);
  menu.resolve(base, 'menu', '0000');
  assert.equal(base.menuRoutes?.length ?? 0, 0);
  menu.remember('0000', event);
  menu.resolve(base, 'playing', 'ffff');
  assert.equal(base.menuRoutes?.[0]?.eventId, event.id);
  const next = new MenuMemory(run);
  assert.equal(next.resolve(base, 'playing', '0000'), undefined);
  assert.equal(next.resolve(base, 'menu', 'ffff'), undefined);
  assert.equal(next.resolve(base, 'menu', '0000')?.eventId, event.id);
  assert.equal(next.resolve(base, 'menu', '0000'), undefined);
});

test('a changing HUD keeps a stalled game running and gives the player chances to escape', () => {
  const key = { type: 'key', key: 'ArrowLeft' } as const;
  assert.equal(gameActionSchema.safeParse(holdEscapeKey(key)).success, true);
  assert.deepEqual(holdEscapeKey(key), { ...key, holdMs: INPUT_LIMITS.holdMs });
  const watch = new ProgressWatch(0);
  const outcomes = Array.from({ length: 40 }, (_, i) => watch.observe(0.001, false, key, 2000 * (i + 1)));
  assert.ok(outcomes.includes('escape'));
  assert.ok(!outcomes.includes('frozen'));
  for (let i = 1; i <= 22; i++) assert.notEqual(watch.observe(0, true, key, 80_000 + i * 2000), 'frozen');
  assert.equal(watch.observe(0, true, key, 126_000), 'frozen');
});

test('a stationary travel redirect cannot hide a changed frame or delay a real freeze', () => {
  const key = { type: 'key', key: 'ArrowLeft' } as const;
  for (const movingHud of [true, false]) {
    const watch = new ProgressWatch(0);
    for (let i = 1; i <= 32; i++) {
      const changed = movingHud && i % 2 === 0;
      const status = watch.observe(changed ? 0.001 : 0, !changed, key, i * 3000, key.key);
      if (i === 2) assert.equal(status, 'redirect');
      if (movingHud) assert.notEqual(status, 'frozen');
      else if (i === 16) assert.equal(status, 'frozen');
    }
  }
});

test('progression honors known pointer-only games and remapped bindings', async () => {
  const { RUN_EXAMPLES } = await import('../../src/contracts/examples.ts');
  const run = structuredClone(RUN_EXAMPLES.completed);
  run.knowledge!.keys = [];
  assert.deepEqual(controlList(run), []);
  run.knowledge!.keys = ['j', ';'];
  assert.deepEqual(controlList(run), ['j', ';']);
});

test('uses visible instructions and supports two taught keys held at once', async () => {
  const { visibleGameKeys, formatGameAction } = await import('../../src/game-controls.ts');
  const keys = visibleGameKeys(['00:45', 'Q', 'Score 1', 'Use J/L to steer. Hold Shift to boost. Press Z to collect.']);
  assert.deepEqual(new Set(keys), new Set(['j', 'l', 'Shift', 'z']));
  assert.deepEqual(visibleGameKeys(['Press a button to play.', 'T=]', '0:3', '0:37']), []);
  assert.deepEqual(visibleGameKeys(['1: Objet suivant', 'Q — 行動', 'J = ←']), ['1', 'q', 'j']);
  assert.deepEqual(visibleGameKeys(['J/L or ←/→ Move · Shift Dash · Space Pulse · E Inspect']),
    ['j', 'l', 'ArrowLeft', 'ArrowRight', 'Shift', 'Space', 'e']);
  assert.deepEqual(visibleGameKeys(['J/L or +/+ Move - Shift Dash - Space Pulse -E Inspect']), ['j', 'l', 'Shift', 'Space', 'e']);
  assert.deepEqual(visibleGameKeys(['2/6 · 7 stars', 'A bridge · I see lights', 'Q · X', 'E Street']), []);
  assert.deepEqual(visibleGameKeys(['Hold J and K together.']), ['j', 'k']);
  const scroll = parseProgression({ state: 'playing', seen: 'An inventory', move: 'scroll', x: .5, y: .4, deltaY: 180, then: 'observe', advance: false }, []);
  assert.deepEqual(scroll.actions, [{ type: 'scroll', x: .5, y: .4, deltaX: 0, deltaY: 180 }]);
  const decision = { state: 'playing', seen: 'A collectible beside the fork', move: 'j', withKey: 'Shift', holdMs: 400, then: 'observe', advance: false };
  const { actions } = parseProgression(decision, keys);
  assert.deepEqual(actions, [{ type: 'key', key: 'j', withKey: 'Shift', holdMs: 400 }]);
  assert.equal(formatGameAction(actions[0]!), 'Key j + Shift (hold 400 ms)');
  assert.deepEqual(parseProgression({ ...decision, withKey: 'j' }, keys).actions,
    [{ type: 'key', key: 'j', holdMs: 400 }]);
  for (const changes of [{ move: 'click' }, { holdMs: 1 }, { withKey: 'k' }, { then: 'l' }, { state: 'menu' }]) {
    assert.throws(() => parseProgression({ ...decision, ...changes }, keys));
  }
});

test('the next planner retains rare landmarks and advertised untried bindings beyond the recent play window', async () => {
  const { planContext } = await import('../../src/campaign/playthrough.ts');
  const { RUN_EXAMPLES, PROGRESSION_EXAMPLE } = await import('../../src/contracts/examples.ts');
  const run = structuredClone(RUN_EXAMPLES.completed);
  run.knowledge!.keys = ['j', 'k'];
  run.attempts = Array.from({ length: 15 }, (_, index) => {
    const a = structuredClone(PROGRESSION_EXAMPLE);
    a.id = `attempt_visit_${index}`;
    for (const file of a.evidence) file.attemptId = a.id;
    a.outcome!.endedAt = new Date(index * 1000).toISOString();
    a.checkpoint!.scene = index ? 'Starting room' : 'Hidden library';
    a.milestones = [a.checkpoint!];
    a.events[0]!.action = { type: 'key', key: 'j' };
    a.events[0]!.playState = 'gameplay';
    return a;
  });
  const { context } = planContext(run, 2);
  assert.equal(context.recent.length, 8);
  assert.ok(context.recent.every(play => play.milestone === 'Starting room'));
  assert.deepEqual(context.coverage, { uniqueMilestones: 2, leastVisited: [
    { scene: 'Hidden library', sessions: 1 }, { scene: 'Starting room', sessions: 14 },
  ], appliedKeys: [{ key: 'j', sessions: 15 }], untriedKeys: ['k'] });
});

test('adaptive objectives preserve directional variants and reject cosmetic rewrites', async () => {
  const { repeatsObjective } = await import('../../src/campaign/playthrough.ts');
  const known = [{ description: 'Try the tunnel on the left', observableOutcome: 'Reach the campsite.' }];
  assert.equal(repeatsObjective({ description: 'Player uses tunnel on left', observableOutcome: 'Reach campsite' }, known), true);
  assert.equal(repeatsObjective({ description: 'Player uses tunnel on right', observableOutcome: 'Reach campsite' }, known), false);
});

test('screen evidence rejects incidental text and combines visible HTML and canvas bindings', async () => {
  const { readBindings, recordVisibleObjectives } = await import('../../src/campaign/playthrough.ts');
  const { PROGRESSION_EXAMPLE } = await import('../../src/contracts/examples.ts');
  const attempt = structuredClone(PROGRESSION_EXAMPLE);
  const observation = attempt.observations[0]!;
  const evidence = attempt.evidence.find(e => e.kind === 'frame')!;
  const frame = { observation, evidence, image: { mimeType: 'image/png' as const, base64: 'AA==' },
    renderedText: ['Hold L to scan.'], visibleText: ['Hold L to scan.', 'Press J to launch.', '+1200 Near miss', 'I went left at the cafe.'] };
  const keys = readBindings(attempt, frame).map(b => b.key);
  assert.ok(keys.includes('j') && keys.includes('l'));
  for (const text of frame.visibleText.slice(-2)) recordVisibleObjectives(attempt, frame, text);
  assert.equal(attempt.observedObjectives?.length ?? 0, 0);
  recordVisibleObjectives(attempt, { ...frame, visibleText: ['Objectif : Trouver la sortie.'] });
  assert.equal(attempt.observedObjectives?.[0]?.text, 'Trouver la sortie.');
});
