import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser } from 'playwright';
import { createId } from '../../src/contracts/index.ts';
import { ChromeRunner } from '../../src/runner/browser.ts';

async function fixture(t: TestContext, holdNavigation = false) {
  const root = await mkdtemp(join(tmpdir(), 'first-five-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = { runId: createId('run'), attemptId: createId('attempt'), gameUrl: 'http://localhost/game' };
  const navigation = Promise.withResolvers<void>();
  const navigating = Promise.withResolvers<void>();
  const mousePressed = Promise.withResolvers<void>();
  const keyPressed = Promise.withResolvers<void>();
  const calls: string[] = [];
  let videoPath = '';
  let firstFrameWallTime = 0;
  let onFrame: ((frame: { timestamp: number }) => void) | undefined;
  let navigated = false;
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  let webglAvailable: boolean | undefined;
  function emitFrame() {
    const timestamp = Date.now();
    if (!firstFrameWallTime) firstFrameWallTime = timestamp;
    onFrame?.({ timestamp });
  }
  const page = {
    context: (): { on(): void } => context,
    route() {},
    on(event: string, listener: (...args: any[]) => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    url: () => input.gameUrl,
    viewportSize: () => null,
    isClosed: () => false,
    async goto() {
      navigated = true;
      navigating.resolve();
      if (holdNavigation) await navigation.promise;
    },
    evaluate: (fn: { name: string }) => Promise.resolve(fn.name === 'readGameInterface' ? { controls: [], hasCanvas: false } : fn.name === 'watchFocus' ? undefined : webglAvailable),
    mouse: {
      move() { calls.push('point'); },
      down({ button }: { button: string }) { calls.push('down ' + button); mousePressed.resolve(); },
      up({ button }: { button: string }) { calls.push('up ' + button); },
    },
    keyboard: {
      down(key: string) { calls.push('down ' + key); keyPressed.resolve(); },
      up(key: string) { calls.push('up ' + key); },
    },
    async screenshot() {
      calls.push(navigated ? 'frame' : 'paint');
      if (!navigated) emitFrame();
      return Buffer.from('test frame');
    },
    screencast: {
      start(options: { path: string; onFrame?: (frame: { timestamp: number }) => void }) {
        videoPath = options.path;
        onFrame = options.onFrame;
      },
      async stop() { calls.push('flush'); await writeFile(videoPath, 'test recording'); },
    },
  };
  const context = {
    newPage: () => page,
    on() {},
    close() { navigation.resolve(); calls.push('close'); },
  };
  const runner = new ChromeRunner({ newContext: () => context } as unknown as Browser, root);
  t.after(() => runner.shutdown());
  const journal = async () => (await readFile(join(root, input.runId, input.attemptId + '.jsonl'), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line));
  return {
    root, input, runner, journal, calls, keyPressed, mousePressed, navigating,
    page, setWebgl: (value: boolean | undefined) => { webglAvailable = value; },
    emitFrame, firstFrameTime: () => firstFrameWallTime,
  };
}

test('Stop during navigation closes the context and preserves the partial recording', async t => {
  const { runner, input, calls, journal, navigating } = await fixture(t, true);
  const opening = runner.openAttempt(input);
  const interrupted = assert.rejects(opening, /stopped/i);
  await navigating.promise;
  await assert.rejects(runner.capture(input.attemptId), /active attempt/);
  const [first, second] = await Promise.all([runner.closeAttempt(input.attemptId), runner.closeAttempt(input.attemptId)]);
  await interrupted;
  assert.ok(first);
  assert.deepEqual(first, second);
  assert.deepEqual(await runner.closeAttempt(input.attemptId), first);
  assert.deepEqual(calls, ['paint', 'flush', 'close']);
  assert.deepEqual((await journal()).map(entry => entry.type), ['open', 'close']);
});

test('a failed opening screenshot still flushes the recording that already started', async t => {
  const { runner, input, calls, journal, page } = await fixture(t);
  page.screenshot = () => { throw new Error('Opening screenshot timed out.'); };
  await assert.rejects(runner.openAttempt(input), /Opening screenshot timed out/);
  const video = await runner.closeAttempt(input.attemptId);
  assert.ok(video);
  assert.deepEqual(calls, ['flush', 'close']);
  assert.deepEqual((await journal()).at(-1).video, video);
});

test('only the first game capture can wait for slow startup fonts', async t => {
  const { runner, input, page } = await fixture(t);
  await runner.openAttempt(input);
  t.mock.method(page, 'screenshot', async ({ timeout }: { timeout: number }) => {
    if (timeout < 4_000) throw Error('Timed out waiting for fonts.');
    return Buffer.from('loaded game');
  });
  const frame = await runner.capture(input.attemptId);
  assert.equal(Buffer.from(frame.image.base64, 'base64').toString(), 'loaded game');
  await assert.rejects(runner.capture(input.attemptId), /waiting for fonts/);
  await runner.closeAttempt(input.attemptId);
});

test('a delayed level font can recover one fresh observation without duplicating the preceding action', async t => {
  const { runner, input, page, journal } = await fixture(t);
  await runner.openAttempt(input);
  const first = await runner.capture(input.attemptId);
  await runner.execute({ attemptId: input.attemptId, actionId: createId('action'),
    beforeObservationId: first.observation.id, action: { type: 'wait', durationMs: 1 } });
  t.mock.method(page, 'screenshot', async ({ timeout }: { timeout: number }) => {
    if (timeout < 4_000) throw Object.assign(Error('page.screenshot: Timeout 3000ms exceeded. waiting for fonts to load...'),
      { name: 'TimeoutError' });
    return Buffer.from('new level');
  });
  const second = await runner.capture(input.attemptId);
  assert.equal(Buffer.from(second.image.base64, 'base64').toString(), 'new level');
  await assert.rejects(runner.capture(input.attemptId), /waiting for fonts/);
  await runner.closeAttempt(input.attemptId);
  assert.deepEqual((await journal()).map(e => e.type), ['open', 'frame', 'action', 'frame', 'close']);
});

test('Stop closes a stalled first game capture and keeps the recording without a late frame', { timeout: 2_000 }, async t => {
  const { runner, input, page, journal } = await fixture(t);
  await runner.openAttempt(input);
  const fonts = Promise.withResolvers<Buffer>();
  t.mock.method(page, 'screenshot', () => fonts.promise);
  const interrupted = assert.rejects(runner.capture(input.attemptId), /stopped/i);
  const video = await runner.closeAttempt(input.attemptId);
  await interrupted;
  fonts.resolve(Buffer.from('too late'));
  assert.ok(video);
  assert.deepEqual((await journal()).map(entry => entry.type), ['open', 'close']);
});

test('a blank opening page can navigate before Chrome supplies the first recording frame', async t => {
  const { runner, input, page, emitFrame, firstFrameTime } = await fixture(t);
  t.mock.method(page, 'screenshot', () => Buffer.from('blank'), { times: 1 });
  await runner.openAttempt(input);
  const wait = async () => {
    const before = await runner.capture(input.attemptId);
    return runner.execute({ attemptId: input.attemptId, actionId: createId('action'),
      beforeObservationId: before.observation.id, action: { type: 'wait', durationMs: 1 } });
  };
  assert.equal((await wait()).videoOffsetMs, 0);
  emitFrame();
  await delay(50);
  emitFrame();
  const action = await wait();
  assert.ok(Math.abs(action.videoOffsetMs - (Date.parse(action.startedAt) - firstFrameTime())) <= 5);
  await runner.closeAttempt(input.attemptId);
});

test('Stop releases a held key and flushes its frame pair, execution and recording in order', async t => {
  const { runner, input, calls, root, journal, keyPressed, firstFrameTime, page } = await fixture(t);
  const screenshot = page.screenshot.bind(page);
  t.mock.method(page, 'screenshot', async () => {
    await delay(60); // Chrome has accepted the recording request but has yet to paint.
    const pixels = screenshot();
    await delay(80); // The first frame was recorded before the screenshot acknowledgement.
    return pixels;
  }, { times: 1 });
  await runner.openAttempt(input);
  await assert.rejects(runner.openAttempt(input), /already used/i);
  const stale = await runner.capture(input.attemptId);
  const before = await runner.capture(input.attemptId);
  const action = {
    attemptId: input.attemptId, actionId: createId('action'),
    beforeObservationId: before.observation.id, action: { type: 'key', key: 'ArrowRight', holdMs: 750 },
  } as const;
  await assert.rejects(runner.execute({ ...action, beforeObservationId: stale.observation.id }), /fresh observation/);
  await assert.rejects(runner.execute({ ...action, action: { ...action.action, holdMs: 751 } }));
  let executionSettled = false;
  const pending = runner.execute(action).then(result => { executionSettled = true; return result; });
  await keyPressed.promise;
  const video = await runner.closeAttempt(input.attemptId);
  assert.ok(executionSettled, 'Stop drained the in-flight execution');
  const execution = await pending;
  assert.equal(execution.result, 'cancelled');
  assert.ok(Math.abs(execution.videoOffsetMs - (Date.parse(execution.startedAt) - firstFrameTime())) <= 5);
  assert.deepEqual(calls, ['paint', 'frame', 'frame', 'down ArrowRight', 'up ArrowRight', 'frame', 'flush', 'close']);
  const entries = await journal();
  assert.deepEqual(entries.map(entry => entry.type), ['open', 'frame', 'frame', 'action', 'frame', 'close']);
  assert.equal(entries[3].beforeObservationId, before.observation.id);
  assert.equal(entries[4].afterActionId, action.actionId);
  assert.equal(entries[3].videoOffsetMs, execution.videoOffsetMs);
  assert.deepEqual(entries[5].video, video);
  assert.ok(video);
  const media = join(root, input.runId, 'media');
  assert.equal(await readFile(join(media, entries[4].evidence.id + '.png'), 'utf8'), 'test frame');
  assert.equal(await readFile(join(media, video.id + '.webm'), 'utf8'), 'test recording');
  await assert.rejects(runner.capture(input.attemptId), /active attempt/);
});

test('capture reports startup diagnostics for pending assets, load failures, page errors, and WebGL without polluting open journal lines', async t => {
  const { runner, input, page, setWebgl, root } = await fixture(t);
  setWebgl(true);
  await runner.openAttempt(input);

  const pendingWasm = { resourceType: () => 'fetch', failure: () => null };
  const abortedMedia = { resourceType: () => 'fetch', failure: () => ({ errorText: 'net::ERR_ABORTED' }) };
  const failedBundle = { resourceType: () => 'script', failure: () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }) };

  page.emit('request', pendingWasm);
  const loadingCapture = await runner.capture(input.attemptId);
  assert.deepEqual(loadingCapture.diagnostics, {
    elapsedMs: loadingCapture.diagnostics!.elapsedMs,
    pendingAssets: 1,
    failedAssetCount: 0,
    pageErrorCount: 0,
    webglAvailable: true,
  });

  page.emit('requestfinished', pendingWasm);
  page.emit('request', abortedMedia);
  page.emit('requestfailed', abortedMedia);
  page.emit('request', failedBundle);
  page.emit('requestfailed', failedBundle);
  page.emit('response', {
    status: () => 404,
    url: () => 'http://localhost/Build/Web.wasm.gz',
    request: () => ({ resourceType: () => 'fetch' }),
  });
  page.emit('response', {
    status: () => 404,
    url: () => 'http://localhost/favicon.ico',
    request: () => ({ resourceType: () => 'other' }),
  });
  page.emit('pageerror', new Error('CompileError: WebAssembly.instantiate failed'));

  const failedCapture = await runner.capture(input.attemptId);
  assert.equal(failedCapture.diagnostics?.pendingAssets, 0);
  assert.equal(failedCapture.diagnostics?.failedAssetCount, 2, 'aborted requests and favicon.ico are ignored');
  assert.equal(failedCapture.diagnostics?.pageErrorCount, 1);
  assert.equal(failedCapture.diagnostics?.webglAvailable, true);

  await runner.closeAttempt(input.attemptId);
  const rawLines = (await readFile(join(root, input.runId, input.attemptId + '.jsonl'), 'utf8'))
    .trim().split('\n');
  assert.equal(rawLines.filter(line => /\bopen\b/.test(line)).length, 1,
    'exactly one open journal line must exist per attempt');
});

test('a pointer hold releases on completion and cancellation, before final evidence is captured', async t => {
  for (const stop of [false, true]) {
    const { runner, input, calls, mousePressed } = await fixture(t);
    await runner.openAttempt(input);
    const before = await runner.capture(input.attemptId);
    const execute = runner.execute({ attemptId: input.attemptId, actionId: createId('action'),
      beforeObservationId: before.observation.id, action: { type: 'click', x: 0.3, y: 0.6, button: 'left', holdMs: stop ? 750 : 20 } });
    await mousePressed.promise;
    if (stop) await runner.closeAttempt(input.attemptId);
    assert.equal((await execute).result, stop ? 'cancelled' : 'applied');
    await runner.closeAttempt(input.attemptId);
    assert.deepEqual(calls, ['paint', 'frame', 'frame', 'point', 'down left', 'up left', 'frame', 'flush', 'close']);
  }
});
