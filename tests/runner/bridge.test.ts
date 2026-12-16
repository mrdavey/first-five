import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Page, Frame } from 'playwright';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import type { BrowserRunner, ControllerBridge, EvidenceReader, RunHistoryStore } from '../../src/contracts/index.ts';
import { dispatchCommand, installControllerBinding } from '../../src/runner/bridge.ts';
import { createDecisionTransport } from '../../src/runner/decisions.ts';

const runner: BrowserRunner & Pick<ControllerBridge, 'setGameMuted'> = {
  setGameMuted: async () => {},
  openAttempt: async () => {},
  capture: async () => { throw Error('unused'); },
  execute: async () => { throw Error('unused'); },
  closeAttempt: async () => null,
};
const store: RunHistoryStore & EvidenceReader = {
  listRuns: async () => [RUN_EXAMPLES.setup],
  deleteRuns: async () => 0,
  loadRun: async () => null,
  saveRun: async () => {},
  evidenceUrl: async () => '/evidence',
};
const list = { version: 1, method: 'listRuns', args: [] };

test('the bridge dispatches the shared command format and rejects malformed commands before calling the runner', async () => {
  assert.deepEqual(await dispatchCommand(list, runner, store), [RUN_EXAMPLES.setup]);
  const open = { runId: 'run_01', attemptId: 'attempt_a', gameUrl: 'https://example.com/game' };
  let calls = 0;
  const browser = { ...runner, openAttempt: async (input: unknown) => { assert.deepEqual(input, open); calls++; } };
  await dispatchCommand({ ...list, method: 'openAttempt', args: [open] }, browser, store);
  for (const command of [
    { ...list, method: 'openAttempt', args: [{ ...open, gameUrl: 'file:///game' }] },
    { ...list, method: 'openAttempt', args: [{ ...open, attemptId: 'run_01' }] },
    { ...list, method: 'openAttempt', args: [open, open] },
    { ...list, version: 2 },
    { ...list, method: 'shutdown' },
    { ...list, method: 'setGameMuted', args: ['../other', true] },
    { ...list, method: 'setGameMuted', args: ['run_01', 1] },
    { ...list, method: 'deleteRuns', args: [['run_first', '../other']] },
    { ...list, method: 'execute', args: [{
      attemptId: 'attempt_a', actionId: 'action_a', beforeObservationId: 'observation_a',
      action: { type: 'click', x: 2, y: 0 },
    }] },
  ]) assert.throws(() => dispatchCommand(command, browser, store));
  assert.equal(calls, 1);
});

test('the bridge checks the current controller document and the calling frame for every command', async () => {
  const url = new URL('http://127.0.0.1:4173/');
  let documentUrl = url.href;
  const main = { url: () => documentUrl } as Frame;
  let binding!: (source: { page: Page; frame: Frame }, raw: unknown) => unknown;
  const page = {
    mainFrame: () => main,
    exposeBinding: async (name: string, fn: typeof binding) => {
      assert.equal(name, '__firstFiveBridge');
      binding = fn;
    },
  } as unknown as Page;
  const flushing = Promise.withResolvers<void>();
  let cleanup = flushing.promise;
  const choice = { type: 'choice', choice: 'review', confidence: 0.92 };
  let decisionCalls = 0;
  const decisions = createDecisionTransport('test-key', async () => {
    decisionCalls++;
    return Response.json({ answers: { next_action: choice, scene: choice } });
  });
  const request = { id: randomUUID(), allowCloudFrames: true, context: 'Begin playing.',
    image: { mimeType: 'image/png', base64: 'iVBORw0KGgo=' }, choices: { start: 'Press Enter.', review: 'Review.' } };
  const decide = { ...list, method: 'decideMove', args: [request] };
  await installControllerBinding(page, url, runner, store, undefined, () => cleanup, decisions);
  const oldCommand = binding({ page, frame: main }, list);
  cleanup = Promise.resolve();
  flushing.resolve();
  await assert.rejects(Promise.resolve(oldCommand), /document changed/);
  assert.deepEqual(await binding({ page, frame: main }, list), [RUN_EXAMPLES.setup]);
  const child = { url: () => url.href } as Frame;
  assert.throws(() => binding({ page, frame: child }, list));
  assert.throws(() => binding({ page, frame: child }, decide));
  assert.throws(() => binding({ page: {} as Page, frame: main }, list));
  for (const address of ['http://localhost:5000/game', url.href + 'other', 'about:blank']) {
    documentUrl = address;
    assert.throws(() => binding({ page, frame: main }, list));
    assert.throws(() => binding({ page, frame: main }, decide));
  }
  documentUrl = url.href;
  assert.equal(await binding({ page, frame: main }, { ...decide, args: [{ ...request, allowCloudFrames: false }] }), null);
  assert.equal(decisionCalls, 0);
  assert.deepEqual(await binding({ page, frame: main }, decide), {
    choice: 'review', confidence: 0.92, scene: 'review', sceneConfidence: 0.92,
  });
  assert.equal(decisionCalls, 1);
  assert.equal(dispatchCommand(decide, runner, store), null);
});

test('checkpoint references reuse only acknowledged finished plays from this run and revision', async () => {
  const { checkpointEncoder } = await import('../../src/contracts/index.ts');
  const encode = checkpointEncoder();
  const run = structuredClone(RUN_EXAMPLES.reporting);
  run.revision = 0;
  let saved = structuredClone(run);
  const storage = { ...store, async loadRun() { return saved; }, async saveRun(value: typeof run) { saved = structuredClone(value); } };
  const send = async (payload: string, prior: number | null) =>
    dispatchCommand({ ...list, method: 'saveRun', args: [payload, prior] }, runner, storage);
  const initial = encode(run, null);
  await send(initial.payload, null);
  initial.acknowledge();
  const changed = run.attempts.at(-1)!;
  changed.events[0]!.observedChange = 'Late review';
  run.revision++;
  const next = encode(run, 0);
  const rows = JSON.parse(next.payload).attempts;
  assert.equal(rows[0], run.attempts[0]!.id);
  assert.equal(rows.at(-1).events[0].observedChange, 'Late review');
  await assert.rejects(send(JSON.stringify({ ...run, attempts: ['run_other'] }), 0));
  await send(next.payload, 0);
  assert.deepEqual(saved, JSON.parse(JSON.stringify(run)));
  await assert.rejects(send(next.payload, 0), /revision conflict/);
  await assert.rejects(send(JSON.stringify({ ...run, id: 'run_other', attempts: [rows[0]] }), 1), /revision conflict/);
  await assert.rejects(send(JSON.stringify({ ...run, attempts: ['attempt_unknown'] }), 1), /Missing finished/);
  assert.ok(JSON.parse(encode({ ...run, revision: 2 }, 1).payload).attempts[0].id, 'unacknowledged writes cannot establish a base');
});
