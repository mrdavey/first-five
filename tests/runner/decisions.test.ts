import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { DecisionRequest } from '../../src/contracts/index.ts';
import { createDecisionTransport } from '../../src/runner/decisions.ts';

function decision(): DecisionRequest {
  return {
    id: randomUUID(), allowCloudFrames: true,
    image: { mimeType: 'image/png', base64: 'iVBORw0KGgo=' },
    context: 'Objective: move toward the exit.',
    choices: { move_right: 'Press ArrowRight.', review: 'Review the current state.' },
  };
}

const nextAction = { type: 'choice', choice: 'move_right', confidence: 0.93 };
const scene = { type: 'choice', choice: 'playing', confidence: 0.88 };

test('Decisions sends a bounded screenshot and choice questions to the fixed Gemini endpoint', async () => {
  const request = decision();
  const transport = createDecisionTransport('test-key', async (url, init) => {
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'test-key');
    const payload = JSON.parse(String(init?.body));
    assert.deepEqual(Object.keys(payload), ['model', 'input', 'questions']);
    assert.equal(payload.model, 'gemini-decision-2');
    assert.deepEqual(payload.input, [
      { type: 'text', text: request.context },
      { type: 'image', data: request.image.base64, mime_type: 'image/png', resolution: 'low' },
    ]);
    assert.equal(payload.questions.next_action.type, 'choice');
    assert.match(payload.questions.next_action.instructions, /Select review/);
    assert.deepEqual(payload.questions.next_action.criteria, request.choices);
    assert.equal(payload.questions.scene.type, 'choice');
    assert.deepEqual(Object.keys(payload.questions.scene.criteria), ['playing', 'menu', 'review']);
    return Response.json({ answers: { next_action: nextAction, scene }, usage: { total_input_tokens: 276 } });
  });
  assert.deepEqual(await transport.decideMove(request), {
    choice: 'move_right', confidence: 0.93, scene: 'playing', sceneConfidence: 0.88, inputTokens: 276,
  });
});

test('Decisions sends nothing without an API key, explicit consent, and valid bounded input', async () => {
  let calls = 0;
  const fetchDecision: typeof fetch = async () => { calls++; return Response.json({}); };
  const request = decision();
  assert.equal(await createDecisionTransport(undefined, fetchDecision).decideMove(request), null);
  const transport = createDecisionTransport('test-key', fetchDecision);
  for (const invalid of [
    { ...request, allowCloudFrames: undefined },
    { ...request, allowCloudFrames: false },
    { ...request, allowCloudFrames: 'true' },
    { ...request, id: '../request' },
    { ...request, context: 'a'.repeat(6_001) },
    { ...request, image: { ...request.image, base64: 'A'.repeat(4 * 1024 * 1024 + 4) } },
    { ...request, image: { ...request.image, base64: 'not base64' } },
    { ...request, image: { ...request.image, mimeType: 'text/html' } },
    { ...request, image: { ...request.image, uri: 'https://example.test/image' } },
    { ...request, choices: { ...request.choices, extra: 'a'.repeat(301) } },
    { ...request, choices: { ...request.choices, 'invalid key': 'Press A.' } },
    { ...request, choices: { move_right: 'Right', move_left: 'Left' } },
    { ...request, choices: Object.fromEntries([['review', 'Review'],
      ...Array.from({ length: 32 }, (_, i) => [`action_${i}`, `Action ${i}`])]) },
  ]) assert.equal(await transport.decideMove(invalid), null);
  assert.equal(calls, 0);
});

test('Decisions rejects invalid results and keeps upstream error details private', async () => {
  const request = decision();
  for (const response of [
    new Response('private upstream error', { status: 429 }),
    new Response('malformed JSON'),
    new Response('x'.repeat(32 * 1024 + 1)),
    Response.json({ answers: { next_action: { ...nextAction, choice: 'unlisted' }, scene } }),
    Response.json({ answers: { next_action: { ...nextAction, confidence: 1.1 }, scene } }),
    Response.json({ answers: { next_action: nextAction } }),
    Response.json({ answers: { next_action: nextAction, scene: { ...scene, choice: 'cutscene' } } }),
    Response.json({ answers: { next_action: nextAction, scene: { ...scene, confidence: '0.88' } } }),
  ]) {
    assert.equal(await createDecisionTransport('test-key', async () => response).decideMove(request), null);
  }
  const networkFailure = createDecisionTransport('test-key', async () => { throw Error('private network error'); });
  assert.equal(await networkFailure.decideMove(request), null);
});

test('cancellation aborts only the identified Decisions request and ignores duplicate active IDs', async () => {
  const signals: AbortSignal[] = [];
  const transport = createDecisionTransport('test-key', async (_url, init) => {
    const signal = init!.signal!;
    signals.push(signal);
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const first = decision();
  const second = decision();
  const pending = transport.decideMove(first);
  const other = transport.decideMove(second);
  assert.equal(await transport.decideMove(first), null);
  assert.equal(signals.length, 2);
  await transport.cancelDecision(first.id);
  assert.equal(await pending, null);
  assert.equal(signals[0]!.aborted, true);
  assert.equal(signals[1]!.aborted, false);
  transport.cancelAll();
  assert.equal(await other, null);
  assert.equal(signals[1]!.aborted, true);
});

test('Decisions aborts a stalled response after its 1,200 ms deadline', { timeout: 2_500 }, async () => {
  let signal: AbortSignal | null | undefined;
  const transport = createDecisionTransport('test-key', async (_url, init) => {
    signal = init?.signal;
    return new Response(new ReadableStream({ start(controller) {
      signal!.addEventListener('abort', () => controller.error(signal!.reason), { once: true });
    } }));
  });
  const pending = transport.decideMove(decision());
  assert.equal(await pending, null);
  assert.equal(signal?.aborted, true);
});

test('a longer deadline admits a slow answer and still cancels an outstanding fetch at the limit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reply = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  const transport = createDecisionTransport('test-key', async (_url, init) => {
    const signal = init!.signal!;
    signals.push(signal);
    if (signals.length === 1) return reply.promise;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, 5_000);
  const slow = transport.decideMove(decision());
  const stalled = transport.decideMove(decision());
  t.mock.timers.tick(3_600);
  assert.equal(signals[0]!.aborted, false);
  reply.resolve(Response.json({ answers: { next_action: nextAction, scene } }));
  assert.equal((await slow)?.choice, 'move_right');
  t.mock.timers.tick(1_399);
  assert.equal(signals[1]!.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signals[1]!.aborted, true);
  assert.equal(await stalled, null);
});

test('throttled calls pause for 30 seconds and resume after cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let calls = 0;
  const transport = createDecisionTransport('key', async () => {
    calls++;
    return new Response('', { status: 429 });
  });
  for (let i = 0; i < 3; i++) assert.deepEqual(await transport.decideDetailed(decision()), { reason: 'throttled', sent: true });
  assert.deepEqual(await transport.decideDetailed(decision()), { reason: 'paused', sent: false });
  assert.equal(calls, 3);
  t.mock.timers.tick(30_000);
  assert.deepEqual(await transport.decideDetailed(decision()), { reason: 'throttled', sent: true });
  assert.equal(calls, 4);
});

test('malformed answers preserve reported provider usage without accepting an input', async () => {
  const transport = createDecisionTransport('key', async () => Response.json({
    answers: { next_action: nextAction }, usage: { total_input_tokens: 16 },
  }));
  assert.deepEqual(await transport.decideDetailed(decision()), { reason: 'invalid-reply', sent: true, inputTokens: 16 });
});

test('a late provider reply cannot revive an expired frame or replace cancellation with throttling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const cancel of [false, true]) {
    for (const throttled of [false, true]) {
      const response = Promise.withResolvers<Response>();
      const transport = createDecisionTransport('key', () => response.promise);
      const request = decision();
      const pending = transport.decideDetailed(request);
      if (cancel) await transport.cancelDecision(request.id);
      t.mock.timers.tick(1200);
      response.resolve(throttled ? new Response('', { status: 429 }) :
        Response.json({ answers: { next_action: nextAction, scene }, usage: { total_input_tokens: 17 } }));
      assert.deepEqual(await pending, { reason: cancel ? 'cancelled' : 'timeout', sent: true,
        ...(!throttled && { inputTokens: 17 }) });
    }
  }
});
