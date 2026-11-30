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

test('progression honors known pointer-only games and remapped bindings', async () => {
  const { RUN_EXAMPLES } = await import('../../src/contracts/examples.ts');
  const run = structuredClone(RUN_EXAMPLES.completed);
  run.knowledge!.keys = [];
  assert.deepEqual(controlList(run), []);
  run.knowledge!.keys = ['j', ';'];
  assert.deepEqual(controlList(run), ['j', ';']);
});
