import assert from 'node:assert/strict';
import test from 'node:test';
import type { Page, Frame } from 'playwright';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import type { BrowserRunner, ControllerBridge, EvidenceReader, RunHistoryStore } from '../../src/contracts/index.ts';
import { dispatchCommand, installControllerBinding } from '../../src/runner/bridge.ts';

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
  await installControllerBinding(page, url, runner, store, undefined, () => cleanup);
  const oldCommand = binding({ page, frame: main }, list);
  cleanup = Promise.resolve();
  flushing.resolve();
  await assert.rejects(Promise.resolve(oldCommand), /document changed/);
  assert.deepEqual(await binding({ page, frame: main }, list), [RUN_EXAMPLES.setup]);
  const child = { url: () => url.href } as Frame;
  assert.throws(() => binding({ page, frame: child }, list));
  assert.throws(() => binding({ page: {} as Page, frame: main }, list));
  for (const address of ['http://localhost:5000/game', url.href + 'other', 'about:blank']) {
    documentUrl = address;
    assert.throws(() => binding({ page, frame: main }, list));
  }
});
