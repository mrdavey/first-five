import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { LocalRunStore } from '../../src/runner/storage.ts';
import { createId } from '../../src/contracts/index.ts';
import type {
  AttemptId, BridgeRequest, CapturedObservation, ControllerBridge, GameAction,
} from '../../src/contracts/index.ts';
import {
  CHROME_MODEL_SERVICE_FEATURE,
  RETAINED_CHROME_DISABLED_FEATURES,
} from '../../src/runner/chrome-args.ts';
import { visibleGameKeys } from '../../src/game-controls.ts';
import { createDemoRunner } from '../../src/runner/demonstration.ts';
import { launchController } from '../../src/runner/launcher.ts';
import { probeLaunchOptions } from '../../tools/hybrid-probe/launch.ts';

async function serve(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

type Method = BridgeRequest['method'];
function call<M extends Method>(
  page: Page, method: M, ...args: Parameters<ControllerBridge[M]>
): Promise<Awaited<ReturnType<ControllerBridge[M]>>> {
  return page.evaluate(({ method, args }) => {
    const bridge = Reflect.get(window, '__firstFiveBridge');
    return bridge({ version: 1, method, args });
  }, { method, args });
}

function waitForGameEvent(event: Promise<void>, name: string) {
  return Promise.race([event, delay(4_000, undefined, { ref: false }).then(() => {
    throw Error('Game did not observe ' + name + '.');
  })]);
}

async function pixel(page: Page, imageUrl: string): Promise<number[]> {
  return page.evaluate(async url => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, 1, 1);
    return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
  }, imageUrl);
}

const colors = {
  fresh: [224, 16, 16],
  key: [16, 224, 16],
  click: [16, 16, 224],
  wheel: [224, 224, 16],
  released: [16, 224, 224],
};

// A previously used origin or a controller binding in the game changes its initial color.
const game = `<!doctype html><html><body><script>
const paint = rgb => document.documentElement.style.backgroundColor = 'rgb(' + rgb + ')';
const used = localStorage.visited || document.cookie || typeof window.__firstFiveBridge !== 'undefined';
paint(used ? '0,0,0' : '224,16,16');
localStorage.visited = '1';
document.cookie = 'visited=1; SameSite=Strict';
addEventListener('keydown', event => {
  if (event.key === 'ArrowRight') paint('16,224,16');
  if (event.key === 'ArrowLeft') navigator.sendBeacon('/held');
});
addEventListener('keyup', event => { if (event.key === 'ArrowLeft') paint('16,224,224'); });
addEventListener('click', event => {
  if (Math.abs(event.clientX / innerWidth - .8) < .02 &&
      Math.abs(event.clientY / innerHeight - .75) < .02) paint('16,16,224');
});
addEventListener('wheel', event => { if (event.deltaY > 0) { paint('224,224,16'); navigator.sendBeacon('/wheel'); } });
</script></body></html>`;

function looksLike(actual: number[], expected: number[]) {
  // VP9/RGB-YUV conversion on installed Chrome shifts saturated channels by up to
  // about 32 values while preserving each color's normalized channel signature.
  // Compare signatures: the measured codec drift stays under 0.2 L1, while two
  // different fixture colors are at least 0.8 apart.
  const signature = (rgb: number[]) => {
    const total = rgb.reduce((sum, channel) => sum + channel, 0);
    assert.ok(total > 120, 'expected a visible frame, got RGB ' + rgb);
    return rgb.map(channel => channel / total);
  };
  const actualSignature = signature(actual);
  const expectedSignature = signature(expected);
  const distance = actualSignature.reduce((sum, share, index) =>
    sum + Math.abs(share - expectedSignature[index]!), 0);
  assert.ok(distance <= 0.22,
    'expected RGB ' + expected + ', got ' + actual + ' (signature distance ' + distance.toFixed(3) + ')');
}

async function seekPixel(page: Page, url: string, seconds: number): Promise<number[]> {
  return page.evaluate(async ({ url, seconds }) => {
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    const waitFor = (event: string) => new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(Error('Video timed out waiting for ' + event)), 5_000);
      video.addEventListener(event, () => {
        clearTimeout(timeout);
        resolve();
      }, { once: true });
      video.addEventListener('error', () => {
        clearTimeout(timeout);
        reject(Error(video.error?.message));
      }, { once: true });
    });
    const loaded = waitFor('loadeddata');
    video.src = url;
    document.body.append(video);
    try {
      await loaded;
      const seeked = waitFor('seeked');
      video.currentTime = seconds;
      await seeked;
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(video, 0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
    } finally {
      video.removeAttribute('src');
      video.load();
      video.remove();
    }
  }, { url, seconds });
}

test('installed Chrome isolates attempts, applies inputs and seeks stopped evidence', {
  timeout: 60_000,
}, async t => {
  const held = Promise.withResolvers<void>();
  const scrolled = Promise.withResolvers<void>();
  const gameUrl = await serve(t, (request, response) => {
    if (request.url === '/held' || request.url === '/wheel') {
      (request.url === '/held' ? held : scrolled).resolve();
      response.writeHead(204).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' }).end(game);
  });
  const controllerUrl = await serve(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(request.url === '/' ? '<iframe src="/child"></iframe>' : '<title>Child</title>');
  });
  const root = await mkdtemp(join(tmpdir(), 'first-five-chrome-'));
  try {
    const session = await launchController({ controllerUrl, root, headless: true });
    try {
      const { page } = session;
      await page.waitForLoadState('load');
      const child = page.frame({ url: controllerUrl + '/child' });
      assert.ok(child, 'controller subframe loaded');
      assert.equal(await child.evaluate(async () => {
        try {
          await Reflect.get(window, '__firstFiveBridge')({ version: 1, method: 'listRuns', args: [] });
          return true;
        } catch { return false; }
      }), false, 'only the top-level controller can call the bridge');
      assert.deepEqual(await call(page, 'listRuns'), []);
      const runId = createId('run');
      const first = createId('attempt');
      await call(page, 'openAttempt', { runId, attemptId: first, gameUrl });
      const capture = async (id: AttemptId, expected: number[]) => {
        const frame = await call(page, 'capture', id);
        const url = await call(page, 'evidenceUrl', runId, frame.evidence.id);
        looksLike(await pixel(page, url), expected);
        return frame;
      };
      const execute = (frame: CapturedObservation, action: GameAction) => call(page, 'execute', {
        attemptId: frame.evidence.attemptId, actionId: createId('action'),
        beforeObservationId: frame.observation.id, action,
      });
      const initial = await capture(first, colors.fresh);
      assert.equal(typeof initial.diagnostics?.elapsedMs, 'number');
      assert.equal(initial.diagnostics?.failedAssetCount, 0);
      assert.equal(initial.diagnostics?.pageErrorCount, 0);
      assert.equal(typeof initial.diagnostics?.webglAvailable, 'boolean');
      await assert.rejects(execute(initial, { type: 'click', x: 1.01, y: .75 }));
      // Keep several encoded frames on either side of each cited input.
      await delay(400);
      const key = await execute(initial, { type: 'key', key: 'ArrowRight' });
      assert.equal(key.result, 'applied');
      assert.ok(key.observationToInputMs >= 350);
      const green = await capture(first, colors.key);
      const wait = await execute(green, { type: 'wait', durationMs: 450 });
      assert.equal(wait.result, 'applied');
      const afterWait = await capture(first, colors.key);
      const click = await execute(afterWait, { type: 'click', x: .8, y: .75, holdMs: 450 });
      assert.equal(click.result, 'applied');
      assert.ok(click.videoOffsetMs > key.videoOffsetMs);
      const blue = await capture(first, colors.click);
      // A wait action gives us a saved replay offset after the click's effect was observed.
      const blueWait = await execute(blue, { type: 'wait', durationMs: 450 });
      assert.equal(blueWait.result, 'applied');
      const beforeWheel = await capture(first, colors.click);
      const wheel = await execute(beforeWheel, { type: 'scroll', x: .8, y: .75, deltaX: 0, deltaY: 120 });
      assert.equal(wheel.result, 'applied');
      await waitForGameEvent(scrolled.promise, 'wheel input');
      const yellow = await capture(first, colors.wheel);
      const pending = execute(yellow, { type: 'key', key: 'ArrowLeft', holdMs: 750 });
      await waitForGameEvent(held.promise, 'ArrowLeft keydown');
      const [cancelled, video] = await Promise.all([pending, call(page, 'closeAttempt', first)]);
      assert.equal(cancelled.result, 'cancelled');
      assert.ok(video);
      await call(page, 'closeAttempt', first);
      await assert.rejects(call(page, 'capture', first));
      const url = await call(page, 'evidenceUrl', runId, video.id);
      const journal = (await readFile(join(root, 'runs', runId, first + '.jsonl'), 'utf8'))
        .trimEnd().split('\n').map(line => JSON.parse(line));
      const stopped = journal.find(event => event.type === 'action' && event.actionId === cancelled.actionId);
      assert.equal(stopped?.result, 'cancelled');
      assert.equal(stopped?.beforeObservationId, yellow.observation.id);
      const released = journal.find(event => event.type === 'frame' && event.afterActionId === cancelled.actionId);
      assert.ok(released, 'Stop saved the frame following key release');
      const afterUrl = await call(page, 'evidenceUrl', runId, released.evidence.id);
      looksLike(await pixel(page, afterUrl), colors.released);
      assert.equal(await child.evaluate(async url => (await fetch(url)).status, afterUrl), 403);
      const range = await page.evaluate(async (url: string) => {
        const response = await fetch(url, { headers: { Range: 'bytes=0-3' } });
        return [response.status, ...new Uint8Array(await response.arrayBuffer())];
      }, url);
      assert.deepEqual(range, [206, 0x1a, 0x45, 0xdf, 0xa3]); // WebM header
      // Sample inside verified green and blue intervals. Dispatch, release and paint
      // need not occur within a fixed number of milliseconds of the start of a click.
      assert.ok(wait.videoOffsetMs < click.videoOffsetMs && click.videoOffsetMs < blueWait.videoOffsetMs);
      looksLike(await seekPixel(page, url, click.videoOffsetMs / 1000), colors.key);
      assert.ok(blueWait.videoOffsetMs < wheel.videoOffsetMs);
      const blueMidpointMs = (blueWait.videoOffsetMs + wheel.videoOffsetMs) / 2;
      looksLike(await seekPixel(page, url, blueMidpointMs / 1000), colors.click);
      const second = createId('attempt');
      await call(page, 'openAttempt', { runId, attemptId: second, gameUrl });
      await capture(second, colors.fresh);
      await page.evaluate(() => { location.hash = 'live'; });
      await capture(second, colors.fresh);
      await page.reload();
      await assert.rejects(call(page, 'capture', second), /No active attempt/);
      const interrupted = await call(page, 'closeAttempt', second);
      assert.ok(interrupted, 'reload flushes the interrupted recording');
      const next = createId('attempt');
      await call(page, 'openAttempt', { runId, attemptId: next, gameUrl });
      await capture(next, colors.fresh);
      await call(page, 'closeAttempt', next);
      await page.evaluate(() => localStorage.setItem('profile-marker', 'first-launch'));
    } finally {
      await session.close();
    }
    const reopened = await launchController({ controllerUrl, root, headless: true });
    try {
      assert.equal(await reopened.page.evaluate(() => localStorage.getItem('profile-marker')), 'first-launch');
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function assertModelCommandLine(context: BrowserContext): Promise<void> {
  const versionPage = await context.newPage();
  try {
    await versionPage.goto('chrome://version');
    const commandLine = await versionPage.locator('#command_line').innerText();
    assert.equal(/--disable-component-update(?:\s|$)/.test(commandLine), false,
      'component updates must remain enabled for OptimizationGuideModelsManifest');
    assert.equal(/--disable-background-networking(?:\s|$)/.test(commandLine), false,
      'background networking must remain enabled for model manifest and weight downloads');
    assert.equal(/--no-sandbox(?:\s|$)/.test(commandLine), false,
      'Chrome sandbox must remain enabled');

    assert.match(commandLine, /AIApiFoundationalModel:model_version\/v4\b/,
      'the model-capable profile must request the v4 foundation model');

    const matches = [...commandLine.matchAll(/--disable-features=([^\s]+)/g)];
    assert.equal(matches.length, 1,
      'ignoreDefaultArgs must strip Playwright default --disable-features before adding the filtered list');
    const disabled = matches[0]![1]!.split(',');
    assert.equal(disabled.includes(CHROME_MODEL_SERVICE_FEATURE), false,
      'OptimizationHints must not be disabled on model-capable Chrome profiles');
    for (const feature of RETAINED_CHROME_DISABLED_FEATURES) {
      assert.ok(disabled.includes(feature), `expected "${feature}" to remain disabled`);
    }
  } finally {
    await versionPage.close();
  }
}

test('controller launcher and hybrid probe preserve unrelated disabled features while enabling model startup flags', {
  timeout: 60_000,
}, async t => {
  const controllerUrl = await serve(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<title>Controller</title>');
  });
  const root = await mkdtemp(join(tmpdir(), 'first-five-flags-controller-'));
  const probeProfile = await mkdtemp(join(tmpdir(), 'first-five-flags-probe-'));
  try {
    const session = await launchController({ controllerUrl, root, headless: true });
    try {
      await assertModelCommandLine(session.page.context());
    } finally {
      await session.close();
    }

    const probeContext = await chromium.launchPersistentContext(
      probeProfile,
      probeLaunchOptions({ headless: true }),
    );
    try {
      await assertModelCommandLine(probeContext);
    } finally {
      await probeContext.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(probeProfile, { recursive: true, force: true });
  }
});

const headlessLinuxWithoutDisplay =
  process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

async function nativeGameTabMuted(context: BrowserContext) {
  const helper = context.pages().find(page => page.url().startsWith('chrome-extension://'))!;
  return helper.evaluate(async () => {
    const chrome = (window as unknown as { chrome: { tabs: {
      getCurrent(): Promise<{ id: number }>; query(options: object): Promise<{ id: number; mutedInfo: { muted: boolean } }[]>;
    } } }).chrome;
    const self = await chrome.tabs.getCurrent();
    const games = (await chrome.tabs.query({})).filter(tab => tab.id !== self.id);
    if (games.length !== 1) throw Error('Expected exactly one private game tab.');
    return games[0]!.mutedInfo.muted;
  });
}

test('secondary input reaches the game and both sound modes finish their recordings', { timeout: 30_000 }, async t => {
  const controllerUrl = await serve(t, (_req, res) => res.end('<title>Controller</title>'));
  const received: string[] = [];
  let delivered = Promise.withResolvers<void>();
  const gameUrl = await serve(t, (req, res) => {
    if (req.url?.startsWith('/event/')) {
      received.push(req.url.slice('/event/'.length));
      if (received.length === 3) delivered.resolve();
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html', 'X-Game-Version': 'release.4' }).end(`<body style="min-height:100vh">
      <script>for (const type of ['pointerdown', 'pointerup', 'contextmenu']) {
        addEventListener(type, e => {
          if (e.button === 2 && e.isTrusted && !e.defaultPrevented) {
            if (type === 'pointerdown') window.downAt = performance.now();
            if (type === 'pointerup') window.heldFor = performance.now() - window.downAt;
            navigator.sendBeacon('/event/' + type);
          }
        });
      }</script></body>`);
  });
  const root = await mkdtemp(join(tmpdir(), 'first-five-secondary-input-'));
  const launches = t.mock.method(chromium, 'launch');
  try {
    const session = await launchController({ controllerUrl, root, headless: headlessLinuxWithoutDisplay });
    try {
      for (const sound of [true, false]) {
        const runId = createId('run');
        const attemptId = createId('attempt');
        await call(session.page, 'openAttempt', { attemptId, runId, gameUrl, sound });
        const launch = launches.mock.calls[0]!;
        assert.equal(launch.arguments[0]?.headless, true);
        const browser = await launch.result!;
        assert.equal(await nativeGameTabMuted(browser.contexts()[0]!), !sound);
        const frame = await call(session.page, 'capture', attemptId);
        assert.equal(frame.observation.gameVersion, 'release.4');
        const result = await call(session.page, 'execute', { attemptId, actionId: createId('action'),
          beforeObservationId: frame.observation.id, action: { type: 'click', x: 0.5, y: 0.5, button: 'right', ...(sound ? {} : { holdMs: 260 }) } });
        assert.equal(result.result, 'applied');
        await call(session.page, 'capture', attemptId);
        await delivered.promise;
        if (!sound) {
          const game = browser.contexts()[0]!.pages().find(p => p.url() === new URL(gameUrl).href)!;
          assert.ok(await game.evaluate(() => Reflect.get(window, 'heldFor') >= 220));
        }
        assert.deepEqual(received.splice(0).sort(), ['contextmenu', 'pointerdown', 'pointerup']);
        delivered = Promise.withResolvers<void>();
        const video = await call(session.page, 'closeAttempt', attemptId);
        assert.ok(video);
        assert.ok((await readFile(join(root, 'runs', runId, 'media', video.id + '.webm'))).length);
        assert.equal(browser.contexts().length, 0);
      }
    } finally { await session.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('live mute follows all existing and future game tabs in one run without interrupting Web Audio', { timeout: 40_000 }, async t => {
  const controllerUrl = await serve(t, (_req, res) => res.end('<title>Controller</title>'));
  const gameUrl = await serve(t, (_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<button>Play sound</button><script>
    document.querySelector('button').onclick = async () => {
      const audio = window.audio = new AudioContext();
      const tone = audio.createOscillator(), gain = audio.createGain();
      gain.gain.value = 0.0003;
      tone.connect(gain).connect(audio.destination);
      tone.start(); await audio.resume();
    };
  </script>`));
  const root = await mkdtemp(join(tmpdir(), 'first-five-live-mute-'));
  let session: Awaited<ReturnType<typeof launchController>>;
  t.after(async () => {
    try { await session?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const launches = t.mock.method(chromium, 'launch');
  session = await launchController({ controllerUrl, root, headless: true });
  const browser = await launches.mock.calls[0]!.result!;
  const runId = createId('run');
  const open = async (label: string, sound: boolean, run = runId) => {
    await call(session.page, 'openAttempt', { runId: run, attemptId: createId('attempt'), gameUrl: gameUrl + '/' + label, sound });
    return browser.contexts().find(context => context.pages().some(page => page.url() === gameUrl + '/' + label))!;
  };
  const otherRun = createId('run');
  const [first, second, unrelated] = await Promise.all([
    open('first', true), open('second', true), open('other-run', false, otherRun),
  ]);
  assert.deepEqual(await Promise.all([first, second, unrelated].map(nativeGameTabMuted)), [false, false, true]);
  const game = first.pages().find(page => page.url().startsWith(gameUrl))!;
  await game.getByRole('button').click();
  await game.waitForFunction(() => Reflect.get(window, 'audio')?.state === 'running');
  await call(session.page, 'setGameMuted', runId, true);
  assert.deepEqual(await Promise.all([first, second, unrelated].map(nativeGameTabMuted)), [true, true, true]);
  const later = await open('follow-up', true);
  assert.equal(await nativeGameTabMuted(later), true);
  const started = await game.evaluate(() => (Reflect.get(window, 'audio') as AudioContext).currentTime);
  await game.waitForFunction(t => (Reflect.get(window, 'audio') as AudioContext).currentTime > t, started);
  await call(session.page, 'setGameMuted', runId, false);
  assert.deepEqual(await Promise.all([first, second, later, unrelated].map(nativeGameTabMuted)), [false, false, false, true]);
  assert.equal(await nativeGameTabMuted(await open('initially-silent', false)), false);
  await call(session.page, 'setGameMuted', otherRun, false);
  assert.equal(await nativeGameTabMuted(unrelated), false);
});

test('headed controller launcher respects Chrome availability for text and image input from a user gesture', {
  timeout: 90_000,
  skip: headlessLinuxWithoutDisplay,
}, async t => {
  const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const gameUrl = await serve(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end(game);
  });

  const root = await mkdtemp(join(tmpdir(), 'first-five-headed-model-'));
  let vite: Awaited<ReturnType<typeof createViteServer>> | undefined;
  try {
    // Keep Vite's plugin signature identical to the other browser suites so parallel
    // verification never invalidates node_modules/.vite mid-run.
    vite = await createViteServer({
      configFile: join(repoRoot, 'vite.config.ts'),
      root: repoRoot,
      server: {
        host: '127.0.0.1',
        port: 0,
        strictPort: false,
        watch: { ignored: ['**/.first-five/**'] },
      },
    });
    await vite.listen();
    const vitePort = (vite.httpServer?.address() as AddressInfo).port;
    const controllerUrl = `http://127.0.0.1:${vitePort}/tools/hybrid-probe/probe.html`;

    const session = await launchController({ controllerUrl, root, headless: false });
    try {
      const { page } = session;
      await page.waitForLoadState('load');
      await assertModelCommandLine(page.context());
      const expectedModalities = {
        expectedInputs: [{ type: 'text', languages: ['en'] }, { type: 'image' }],
        expectedOutputs: [{ type: 'text', languages: ['en'] }],
      };
      await page.evaluate(async ({ inferenceUrl, targetGameUrl, runId, attemptId, actionId }) => {
        const { FirebaseInferenceAdapter, buildInferencePrompt } =
          await import(inferenceUrl) as typeof import('../../src/inference/index.ts');
        const lm = Reflect.get(globalThis, 'LanguageModel') as {
          availability(options: Record<string, unknown>): Promise<string>;
          create(options?: Record<string, unknown>): Promise<{ destroy(): void }>;
        } | undefined;
        if (!lm) throw Error('Headed Chrome did not expose LanguageModel.');
        const button = document.createElement('button');
        button.id = 'launcher-gesture-check';
        button.type = 'button';
        button.textContent = 'Check launcher gesture';
        document.body.append(button);

        button.addEventListener('click', async () => {
          const userActivation = navigator.userActivation.isActive;

          const calls: Array<{ method: string; options?: unknown; value?: string; hasMonitor?: boolean }> = [];
          const prepareAbort = new AbortController();
          const origAvail = lm.availability.bind(lm);
          const origCreate = lm.create.bind(lm);
          lm.availability = async (modalities) => {
            const entry: (typeof calls)[number] = { method: 'availability', options: modalities };
            calls.push(entry);
            // A fresh profile may still be fetching its manifest. Exercise Stop
            // during that wait without ever inventing an availability response.
            const stopTimer = setTimeout(() => {
              entry.value = 'cancelled';
              prepareAbort.abort();
            }, 10_000);
            try {
              const value = await origAvail(modalities);
              if (!prepareAbort.signal.aborted) entry.value = value;
              return value;
            } finally {
              clearTimeout(stopTimer);
            }
          };
          lm.create = async (options?: Record<string, unknown>) => {
            const entry: (typeof calls)[number] = {
              method: 'create',
              options: { expectedInputs: options?.expectedInputs, expectedOutputs: options?.expectedOutputs },
              hasMonitor: typeof options?.monitor === 'function',
            };
            calls.push(entry);
            // Exercise Chrome's actual download path without installing a model
            // into a disposable profile. Only our own cancellation is expected.
            const stopTimer = setTimeout(() => prepareAbort.abort(), 400);
            try {
              if (options?.signal !== prepareAbort.signal) throw Error('Chrome did not receive the Stop signal.');
              const session = await origCreate(options);
              entry.value = 'created';
              return session;
            } catch (error) {
              entry.value = prepareAbort.signal.aborted && error instanceof DOMException && error.name === 'AbortError'
                ? 'cancelled' : String(error);
              throw error;
            } finally {
              clearTimeout(stopTimer);
            }
          };

          const adapter = new FirebaseInferenceAdapter({
            config: {
              apiKey: 'placeholder-public-api-key',
              authDomain: 'demo-first-five.firebaseapp.com',
              projectId: 'demo-first-five',
              appId: '1:1234567890:web:abcdef123456',
            },
          });
          const statuses: unknown[] = [];
          const deviceStatus = await adapter.prepareDevice(
            (status) => statuses.push(status),
            prepareAbort.signal,
          );

          const bridge = Reflect.get(window, '__firstFiveBridge');
          await bridge({
            version: 1,
            method: 'openAttempt',
            args: [{ runId, attemptId, gameUrl: targetGameUrl }],
          });
          const initial = await bridge({ version: 1, method: 'capture', args: [attemptId] });
          const parts = buildInferencePrompt({
            purpose: 'play',
            route: 'device-preferred',
            allowCloudFrames: false,
            input: {
              scenario: { description: 'Press ArrowRight', observableOutcome: 'Viewport turns green' },
              image: initial.image,
              history: [],
            },
          });
          const inline = parts[1]?.inlineData;
          if (!inline) throw new Error('Missing inline screenshot part.');
          const blob = await (await fetch(`data:${inline.mimeType};base64,${inline.data}`)).blob();
          const bitmap = await createImageBitmap(blob);
          const bitmapSize = { width: bitmap.width, height: bitmap.height };
          bitmap.close();

          await bridge({
            version: 1,
            method: 'execute',
            args: [{
              attemptId,
              actionId,
              beforeObservationId: initial.observation.id,
              action: { type: 'key', key: 'ArrowRight' },
            }],
          });
          const after = await bridge({ version: 1, method: 'capture', args: [attemptId] });
          const video = await bridge({ version: 1, method: 'closeAttempt', args: [attemptId] });

          Reflect.set(window, '__gestureCheck', {
            userActivation,
            deviceStatus,
            statuses,
            calls,
            partCount: parts.length,
            bitmapSize,
            runId,
            initialEvidenceId: initial.evidence.id,
            afterEvidenceId: after.evidence.id,
            videoId: video?.id ?? null,
          });
        });
      }, {
        inferenceUrl: '/src/inference/index.ts',
        targetGameUrl: gameUrl,
        runId: createId('run'),
        attemptId: createId('attempt'),
        actionId: createId('action'),
      });

      await page.click('#launcher-gesture-check');
      await page.waitForFunction(() => Reflect.get(window, '__gestureCheck') !== undefined, null, {
        timeout: 30_000,
      });
      const check = await page.evaluate(() => Reflect.get(window, '__gestureCheck') as {
        userActivation: boolean;
        deviceStatus: { state: string; message?: string };
        statuses: { state: string }[];
        calls: Array<{ method: string; options?: unknown; value?: string; hasMonitor?: boolean }>;
        partCount: number;
        bitmapSize: { width: number; height: number };
        runId: `run_${string}`;
        initialEvidenceId: `evidence_${string}`;
        afterEvidenceId: `evidence_${string}`;
        videoId: `evidence_${string}` | null;
      });

      assert.equal(check.userActivation, true, 'click carries transient user activation');
      assert.equal(check.partCount, 2);
      assert.deepEqual(check.bitmapSize, { width: 960, height: 640 });
      assert.ok(check.videoId, 'attempt recording flushed while model startup flags were active');

      const initialUrl = await call(page, 'evidenceUrl', check.runId, check.initialEvidenceId);
      const afterUrl = await call(page, 'evidenceUrl', check.runId, check.afterEvidenceId);
      const videoUrl = await call(page, 'evidenceUrl', check.runId, check.videoId);
      looksLike(await pixel(page, initialUrl), colors.fresh);
      looksLike(await pixel(page, afterUrl), colors.key);
      const header = await page.evaluate(async (url: string) => {
        const response = await fetch(url, { headers: { Range: 'bytes=0-3' } });
        return [response.status, ...new Uint8Array(await response.arrayBuffer())];
      }, videoUrl);
      assert.deepEqual(header, [206, 0x1a, 0x45, 0xdf, 0xa3]);

      const availCall = check.calls.find((entry) => entry.method === 'availability');
      assert.ok(availCall, 'FirebaseInferenceAdapter queried LanguageModel.availability');
      assert.deepEqual(availCall.options, expectedModalities);
      assert.equal(check.statuses[0]?.state, 'checking');
      assert.deepEqual(check.statuses.at(-1), check.deviceStatus);
      const createCall = check.calls.find((entry) => entry.method === 'create');
      t.diagnostic(`Chrome model: ${availCall.value}, setup: ${check.deviceStatus.state}, create: ${createCall?.value ?? 'none'}`);
      if (availCall.value === 'unavailable' || availCall.value === 'cancelled') {
        assert.equal(createCall, undefined);
        assert.equal(check.deviceStatus.state, 'failed');
        assert.ok(!check.statuses.some(s => s.state === 'ready'));
        if (availCall.value === 'cancelled') assert.match(check.deviceStatus.message ?? '', /cancelled/);
      } else if (availCall.value === 'available') {
        assert.equal(createCall, undefined);
        assert.equal(check.deviceStatus.state, 'ready');
      } else {
        assert.ok(availCall.value === 'downloadable' || availCall.value === 'downloading');
        assert.ok(createCall, 'Chrome should start or join the model download');
        assert.deepEqual(createCall.options, expectedModalities);
        assert.equal(createCall.hasMonitor, true);
        if (createCall.value === 'created') assert.equal(check.deviceStatus.state, 'ready');
        else {
          assert.equal(createCall.value, 'cancelled');
          assert.equal(check.deviceStatus.state, 'failed');
          assert.match(check.deviceStatus.message ?? '', /cancelled/);
        }
      }
    } finally {
      await session.close();
    }
  } finally {
    await vite?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('progression reads the score only from a visible results panel with a replay control', async () => {
  const { findStartControl } = await import('../../src/game-controls.ts');
  const { readGameInterface, readVisibleResult } = await import('../../src/runner/visible-result.ts');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    await page.setContent('<main>Pause <button>Restart game</button></main><section hidden><h1>Game over</h1><b>8,525</b> POINTS <button>Run again</button></section>');
    assert.equal(await page.evaluate(readVisibleResult), undefined);
    await page.locator('section').evaluate(panel => { panel.removeAttribute('hidden'); });
    const result = await page.evaluate(readVisibleResult);
    assert.equal(result?.kind, 'loss');
    assert.equal(result?.score, 8525);
    await page.locator('section').evaluate(panel => { panel.style.opacity = '0'; });
    assert.equal(await page.evaluate(readVisibleResult), undefined);
    await page.setContent('<button disabled>Start</button><button hidden>Play</button><button>Start run</button>');
    const point = findStartControl((await page.evaluate(readGameInterface)).controls);
    assert.ok(point);
    assert.equal(await page.evaluate(p => document.elementFromPoint(p.x * innerWidth, p.y * innerHeight)?.textContent, point), 'Start run');
    await page.setContent('<main>Level complete <button>Restart</button><button>Next level</button></main>');
    assert.equal(await page.evaluate(readVisibleResult), undefined);
    await page.setContent('<main>Victory! Final score: 16 <button>Play again</button></main>');
    assert.equal((await page.evaluate(readVisibleResult))?.kind, 'completed');
    await page.setContent('<section><h2>Game complete.</h2><p>Winner: Opponent</p><p>Final score: −1,234.75</p><button>Play again</button></section>');
    assert.equal((await page.evaluate(readVisibleResult))?.score, -1234.75);
    await page.setContent('<section role="status">Victory!</section><p>Your score: 9.75</p>');
    assert.equal((await page.evaluate(readVisibleResult))?.score, 9.75);
    await page.setContent('<section><h2>You lost!</h2><p>1.5 points</p><button>Play again</button></section>');
    assert.equal((await page.evaluate(readVisibleResult))?.score, 1.5);
    await page.setContent('<section><h2>Game over</h2><b>2,800</b> <span>−120</span> Points <button>Retry</button></section>');
    const ambiguous = await page.evaluate(readVisibleResult);
    assert.equal(ambiguous?.kind, 'loss');
    assert.equal(ambiguous?.score, undefined);
    await page.locator('b').evaluate(el => el.remove());
    assert.equal((await page.evaluate(readVisibleResult))?.score, -120);
  } finally { await browser.close(); }
});

async function chromeCommandLine(browser: Browser) {
  const version = await browser.newPage();
  try {
    await version.goto('chrome://version', { waitUntil: 'domcontentloaded' });
    return await version.locator('#command_line').innerText();
  } finally { await version.close(); }
}

test('a human demonstration plays local game audio after a forwarded gesture', { timeout: 30_000 }, async t => {
  const gameUrl = await serve(t, (_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<button>Play</button><output>Ready</output><script>
      const status = document.querySelector('output');
      document.querySelector('button').onclick = async () => {
        status.textContent = 'Gesture received';
        try {
          const audio = new AudioContext();
          await audio.resume();
          const tone = audio.createOscillator();
          const gain = audio.createGain();
          gain.gain.value = 0.01;
          tone.connect(gain).connect(audio.destination);
          tone.onended = () => { status.textContent = 'Tone ended'; audio.close(); };
          tone.start();
          tone.stop(audio.currentTime + 0.1);
          status.textContent = 'Playing';
        } catch (error) { status.textContent = 'Audio error: ' + error.message; }
      };
    </script>`);
  });
  const demo = createDemoRunner();
  t.after(() => demo.shutdown());
  const launches = t.mock.method(chromium, 'launch');
  await demo.openDemo('sound', gameUrl);
  const browser = await launches.mock.calls[0]!.result!;
  const gamePage = browser.contexts()[0]!.pages()[0]!;
  const button = gamePage.getByRole('button', { name: 'Play' });
  const point = await button.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return { x: (rect.left + rect.width / 2) / (innerWidth - 1), y: (rect.top + rect.height / 2) / (innerHeight - 1) };
  });
  await demo.demoInput('sound', { type: 'pointer', phase: 'down', ...point, button: 'left' });
  await delay(260); // Exercise the minimum recorded hold duration.
  await demo.demoInput('sound', { type: 'pointer', phase: 'up', ...point, button: 'left' });
  const status = gamePage.locator('output');
  await status.filter({ hasText: /Gesture received|Playing|Tone ended|Audio error/ }).waitFor({ timeout: 5_000 });
  await status.filter({ hasText: /Tone ended|Audio error/ }).waitFor({ timeout: 10_000 });
  assert.equal(await status.textContent(), 'Tone ended');
  const flags = await chromeCommandLine(browser);
  assert.match(flags, /--headless/);
  assert.doesNotMatch(flags, /--mute-audio/);
  const capture = await demo.finishDemo('sound');
  assert.ok(capture.actions.some(a => a.type === 'click' && (a.holdMs ?? 0) >= 220 && a.holdMs! <= 750));
  assert.equal(browser.isConnected(), false);
});

test('a quiet demonstration launches Chrome with audio muted', { timeout: 30_000 }, async t => {
  const gameUrl = await serve(t, (_req, res) => res.end('<title>Quiet game</title>'));
  const demo = createDemoRunner();
  t.after(() => demo.shutdown());
  const launches = t.mock.method(chromium, 'launch');
  await demo.openDemo('quiet', gameUrl, false);
  const browser = await launches.mock.calls[0]!.result!;
  assert.match(await chromeCommandLine(browser), /--mute-audio/);
  await demo.closeDemo('quiet');
  assert.equal(browser.isConnected(), false);
});

test('game controls use visible labels and reachable points in the current viewport', async () => {
  const { readGameInterface } = await import('../../src/runner/visible-result.ts');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    await page.setContent(`<button disabled>Disabled</button><button hidden>Hidden</button>
      <button style="position:absolute;left:-999px">Offscreen</button>
      <button style="position:absolute;top:160px;left:16px">Covered</button>
      <div style="position:absolute;top:140px;left:0;width:200px;height:100px"></div>
      <button onclick="document.title='played'">Jouer<span style="opacity:0">Secret</span></button>
      <a href="#a">Aide</a><input type="button" value="Continuer">`);
    const { controls } = await page.evaluate(readGameInterface);
    assert.deepEqual(controls.map(c => c.label), ['Jouer', 'Aide', 'Continuer']);
    const target = controls[0]!;
    const viewport = page.viewportSize()!;
    await page.mouse.click(target.x * viewport.width, target.y * viewport.height);
    assert.equal(await page.title(), 'played');

    await page.setContent('<button hidden>Start</button>' +
      Array.from({ length: 26 }, (_, i) => '<button>Option ' + i + '</button>').join('') +
      '<button onclick="document.title=\'confirmed\'">Confirm Enter</button>');
    const options = (await page.evaluate(readGameInterface)).controls;
    assert.equal(options.length, 16);
    const confirm = options.slice(0, 12).find(c => c.label === 'Confirm Enter')!;
    assert.ok(confirm);
    await page.mouse.click(confirm.x * viewport.width, confirm.y * viewport.height);
    assert.equal(await page.title(), 'confirmed');
  } finally { await browser.close(); }
});

test('a canvas-only game receives a click at the caption found in its screenshot', async t => {
  const { ChromeRunner } = await import('../../src/runner/browser.ts');
  const selected = Promise.withResolvers<void>();
  const gameUrl = await serve(t, (req, res) => {
    if (req.url === '/entered') {
      selected.resolve();
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<style>body{margin:0}</style><canvas width="960" height="640"></canvas><script>
      const canvas=document.querySelector('canvas'), ctx=canvas.getContext('2d');
      ctx.fillStyle='#172333';ctx.fillRect(0,0,960,640);
      ctx.fillStyle='#345475';ctx.fillRect(535,245,200,56);
      ctx.fillStyle='white'; ctx.font='24px system-ui';ctx.fillText('Start game',555,281);
      ctx.fillStyle='#101621';ctx.fillRect(190,570,600,42);
      ctx.font='17px Arial';ctx.fillStyle='#e0f5dc';ctx.fillText('J Move  ·  Shift Dash  ·  Space Open',235,596);
      canvas.onclick=e=>{if(e.offsetX>=535 && e.offsetX<735 && e.offsetY>=245 && e.offsetY<301){
        navigator.sendBeacon('/entered');canvas.replaceWith('Welcome');
      }};
      </script>`);
  });
  const root = await mkdtemp(join(tmpdir(), 'first-five-canvas-'));
  const browser = await chromium.launch({ channel: 'chrome' });
  const runner = new ChromeRunner(browser, root);
  try {
    const attemptId = createId('attempt');
    await runner.openAttempt({ attemptId, runId: createId('run'), gameUrl });
    const frame = await runner.capture(attemptId);
    const target = frame.visibleControls?.find(c => c.label === 'Start game' && c.source === 'image');
    assert.ok(target);
    assert.ok(visibleGameKeys(frame.visibleText ?? []).includes('Space'), JSON.stringify(frame.visibleText));
    assert.equal(frame.controlsChanged, true);
    const execution = await runner.execute({ attemptId, actionId: createId('action'), beforeObservationId: frame.observation.id,
      action: { type: 'click', x: target.x, y: target.y } });
    assert.equal(execution.result, 'applied');
    await Promise.race([selected.promise, delay(1500).then(() => { throw Error('Canvas did not receive the click'); })]);
    assert.equal((await runner.capture(attemptId)).visibleControls, undefined);
  } finally {
    await runner.shutdown();
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('tutorial hold goes through the real input bridge and advances to the next instruction', async t => {
  const { ChromeRunner } = await import('../../src/runner/browser.ts');
  const { discoveryGuide } = await import('../../src/campaign/playthrough.ts');
  const { dispatchCommand } = await import('../../src/runner/bridge.ts');
  const gameUrl = await serve(t, (_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<main>
    <button>Start</button><button onclick="showGuide()">How to play</button></main>
    <script>
    function showGuide() {
      document.querySelector('main').innerHTML = '<p>Hold Shift to boost.</p><button>Skip tutorial</button>';
      let down;
      onkeydown = e => { if(e.key === 'Shift' && !e.repeat) down = performance.now(); };
      onkeyup = e => { if(e.key === 'Shift' && performance.now() - down >= 400)
        document.querySelector('p').textContent = 'Reach the dock.'; };
    }</script>`));
  const root = await mkdtemp(join(tmpdir(), 'first-five-tutorial-hold-'));
  const browser = await chromium.launch({ channel: 'chrome' });
  const runner = new ChromeRunner(browser, root);
  const store = new LocalRunStore(root);
  try {
    const attemptId = createId('attempt');
    await runner.openAttempt({ attemptId, runId: createId('run'), gameUrl });
    const guide = discoveryGuide();
    for (const expected of ['click', 'key']) {
      const frame = await runner.capture(attemptId);
      const step = guide.next(frame, 8);
      assert.equal(step?.action.type, expected);
      assert.ok(step);
      const result = await dispatchCommand({ version: 1, method: 'execute',
        args: [{ attemptId, actionId: createId('action'), beforeObservationId: frame.observation.id, action: step.action }],
      }, runner, store);
      assert.ok(result && typeof result === 'object' && 'result' in result && result.result === 'applied');
      guide.applied(step);
    }
    assert.ok((await runner.capture(attemptId)).visibleText?.includes('Reach the dock.'));
  } finally {
    await runner.shutdown();
    await browser.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('play reads visible instructions, holds two keys together and re-observes a moved pointer target', async t => {
  const { ChromeRunner } = await import('../../src/runner/browser.ts');
  const gameUrl = await serve(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<p>Hold J and K to activate the beacon.</p>
      <p hidden>Secret objective</p><button style="position:absolute;left:100px;top:80px;background:navy;color:white;padding:30px">Beacon</button>
      <button id="clock" style="position:absolute;top:5px;right:10px">00:06</button>
      <script>
      const down=new Set(); const button=document.querySelector('button');
      onkeydown=e=>{down.add(e.key); if(down.has('j') && down.has('k')) document.querySelector('p').textContent='Beacon activated';};
      onkeyup=e=>{down.delete(e.key); document.querySelector('#clock').textContent='00:07';};
      button.onclick=()=>document.querySelector('p').textContent='Beacon clicked';
      </script>`);
  });
  const root = await mkdtemp(join(tmpdir(), 'first-five-reactive-input-'));
  const browser = await chromium.launch({ channel: 'chrome' });
  const runner = new ChromeRunner(browser, root);
  try {
    const attemptId = createId('attempt');
    await runner.openAttempt({ attemptId, runId: createId('run'), gameUrl, readResultScreen: true });
    const apply = (frame: CapturedObservation, action: GameAction) => runner.execute({
      attemptId, actionId: createId('action'), beforeObservationId: frame.observation.id, action,
    });
    const first = await runner.capture(attemptId);
    assert.equal(Buffer.from(first.sceneSample!, 'base64').length, 32 * 24);
    assert.ok(!('sceneSample' in first.observation), 'transient local samples stay out of saved observations');
    assert.ok(first.visibleText?.includes('Hold J and K to activate the beacon.'));
    assert.ok(!first.visibleText?.includes('Secret objective'));
    assert.equal((await apply(first, { type: 'key', key: 'k', withKey: 'j', holdMs: 100 })).result, 'applied');
    const next = await runner.capture(attemptId);
    assert.ok(next.visibleText?.includes('Beacon activated'));
    assert.ok(next.visibleText?.includes('00:07'));
    assert.equal(next.controlsChanged, false, 'a ticking DOM clock alone does not start a fresh menu decision');
    const old = next.visibleControls!.find(c => c.label === 'Beacon')!;
    assert.equal(old.color, 'blue', 'ground control appearance in actual visible pixels');
    await browser.contexts()[0]!.pages()[0]!.getByRole('button', { name: 'Beacon' }).evaluate((button: HTMLElement) => { button.style.left = '500px'; });
    assert.equal((await apply(next, { type: 'click', x: old.x, y: old.y })).result, 'stale');
    const fresh = await runner.capture(attemptId);
    const target = fresh.visibleControls!.find(c => c.label === 'Beacon')!;
    assert.ok(target.x > old.x);
    assert.equal((await apply(fresh, { type: 'click', x: target.x, y: target.y })).result, 'applied');
    assert.ok((await runner.capture(attemptId)).visibleText?.includes('Beacon clicked'));
  } finally {
    await runner.shutdown();
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('the read-only audit reads legacy JPEG and PNG evidence and flags missing media', async t => {
  const home = await mkdtemp(join(tmpdir(), 'first-five-local-audit-'));
  const root = join(home, 'runs');
  t.after(() => rm(home, { recursive: true, force: true }));
  const run = structuredClone(RUN_EXAMPLES.reporting);
  const attempt = run.attempts.at(-2)!;
  attempt.events[0]!.recovery = 'visible-retry-control';
  const store = new LocalRunStore(root);
  run.revision = 0;
  await store.saveRun(run, null);
  store.close();
  const media = join(root, run.id, 'media');
  await mkdir(media, { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
    await page.setContent('<body style="font:30px Arial;margin:60px"><p>The game could not load.</p><button>Retry</button></body>');
    await page.screenshot({ path: join(media, attempt.observations[0]!.frameId + '.jpeg') });
    await page.screenshot({ path: join(media, attempt.observations[1]!.frameId + '.png') });
    await writeFile(join(media, attempt.evidence.find(f => f.kind === 'video')!.id + '.webm'), 'video fixture');
  } finally { await browser.close(); }
  const db = join(root, 'checkpoints.sqlite');
  const original = await readFile(db);
  const script = fileURLToPath(new URL('../../bin/audit-run.ts', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script, run.id], {
    cwd: tmpdir(), env: { ...process.env, FIRST_FIVE_HOME: home },
  });
  const explicit = await promisify(execFile)(process.execPath, [script, run.id, root, '--stalls'], {
    cwd: tmpdir(), env: { ...process.env, FIRST_FIVE_HOME: join(home, 'unused') },
  });
  assert.equal(JSON.parse(explicit.stdout).runId, run.id);
  const audit = JSON.parse(stdout);
  assert.equal(audit.scannedFrames, 2);
  assert.match(audit.findings[0]?.description ?? '', /after 1 recovery attempt/);
  assert.match(audit.limitations.join(' '), /media items could not be checked/);
  assert.deepEqual(await readFile(db), original);
});

test('a result appearing during model inference is saved when the play budget expires', { timeout: 15_000 }, async t => {
  const reveal = Promise.withResolvers<void>();
  const gameUrl = await serve(t, (req, res) => {
    if (req.url === '/ending') {
      void reveal.promise.then(() => res.writeHead(200).end('finished'));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<main>Moving parcels</main><script>
      fetch('/ending').then(() => document.querySelector('main').innerHTML =
        '<p>Game over</p><p>Final score: 42</p><button>Play again</button>');
      </script>`);
  });
  const { ChromeRunner } = await import('../../src/runner/browser.ts');
  const { playAttempt } = await import('../../src/campaign/attempt.ts');
  const { describePlayCoverage } = await import('../../src/investigator/play-coverage.ts');
  const root = await mkdtemp(join(tmpdir(), 'first-five-final-frame-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const runner = new ChromeRunner(browser, root);
  t.after(() => runner.shutdown());
  const run = structuredClone(RUN_EXAMPLES.completed);
  run.input = { gameUrl, mode: 'progression', allowCloudFrames: false };
  const scenario = run.scenarios.find(s => s.kind === 'scored')!;
  run.attempts = [];
  const attempt = await playAttempt(runner, {
    async prepareDevice() { return { state: 'ready' }; },
    async generate(_request, signal) {
      reveal.resolve();
      return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
    },
  }, run, scenario, { id: createId('attempt'), scenarioId: scenario.id, startedAt: new Date().toISOString(),
    decisions: 0, observations: [], events: [], evidence: [] }, { ...run.limits, maxAttemptMs: 2500 },
  { signal: new AbortController().signal });
  run.attempts = [attempt];
  assert.equal(attempt.events.length, 0);
  assert.equal(attempt.outcome?.stopReason, 'time-limit');
  assert.match(attempt.outcome.observedOutcome, /Final screen:.*Game over/i);
  const last = attempt.observations.at(-1)!;
  assert.equal(last.result?.kind, 'loss');
  assert.equal(attempt.checkpoint?.score, 42);
  assert.equal(attempt.checkpoint.observationId, last.id);
  const frame = attempt.evidence.find(e => e.id === last.frameId)!;
  const video = attempt.evidence.find(e => e.kind === 'video')!;
  for (const [id, ext] of [[frame.id, 'png'], [video.id, 'webm']]) {
    assert.ok((await readFile(join(root, run.id, 'media', id + '.' + ext))).length);
  }
  const coverage = describePlayCoverage(run);
  assert.equal(coverage.visibleEndings, 1);
  assert.equal(coverage.limitStops, 1);
  assert.equal(coverage.observedOutcomes, 1);
});

test('recognizes explicit terminal banners with Reset or without a replay, and ignores instructions and intermediate progress', async () => {
  const { readVisibleResult } = await import('../../src/runner/visible-result.ts');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    await page.goto(new URL('../fixtures/keyboard/index.html?seed=0', import.meta.url).href);
    assert.equal(await page.evaluate(readVisibleResult), undefined);
    for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowUp');
    assert.deepEqual(await page.evaluate(readVisibleResult), { kind: 'loss', summary: 'Game over — no moves left' });
    await page.getByRole('button', { name: 'Reset' }).click();
    assert.equal(await page.evaluate(readVisibleResult), undefined);
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowDown');
    for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowRight');
    assert.deepEqual(await page.evaluate(readVisibleResult), { kind: 'completed', summary: 'Goal reached!', roundWon: true });
    await page.setContent('<section role="status">You won!</section>');
    assert.deepEqual(await page.evaluate(readVisibleResult), { kind: 'completed', summary: 'You won!' });
    await page.setContent('<div>Game over</div>');
    assert.equal((await page.evaluate(readVisibleResult))?.kind, 'loss');
    await page.setContent('<section><span>Harbor</span><strong>You died.</strong><b>3,500</b> points <button>Run again</button></section>');
    const inline = await page.evaluate(readVisibleResult);
    assert.equal(inline?.kind, 'loss');
    assert.equal(inline?.score, 3500);
    for (const html of [
      '<h1>Directions</h1><p>You win if you reach the goal.</p><p>If time expires, the game over screen appears.</p><button>Reset</button>',
      '<p>When you see <b>Game over</b>, reset the round.</p><button>Play again</button>',
      '<div aria-live="polite" hidden>You lost!</div><button>Reset</button>',
      '<div role="status">Goal reached!</div><button>Reset</button><button>Continue</button>',
      '<p>To earn your final score: 15 points per move.</p><button>Play again</button>',
    ]) {
      await page.setContent(html);
      assert.equal(await page.evaluate(readVisibleResult), undefined, html);
    }
  } finally { await browser.close(); }
});

test('canvas result OCR distinguishes instructions and confirms a settled score on a fresh capture', async t => {
  const { ChromeRunner } = await import('../../src/runner/browser.ts');
  const { confirmResult } = await import('../../src/campaign/progression.ts');
  const gameUrl = await serve(t, (_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(
    `<style>body{margin:0}</style><canvas width="960" height="640"></canvas><script>
    const ctx = document.querySelector('canvas').getContext('2d');
    window.draw = lines => {ctx.fillStyle = '#121821'; ctx.fillRect(0,0,960,640);
      ctx.fillStyle = '#fff'; ctx.font = 'bold 36px Arial'; lines.forEach((s,i) => ctx.fillText(s,220,170 + i*82));};
    draw(['You win if time remains', 'Reset']);</script>`));
  const root = await mkdtemp(join(tmpdir(), 'first-five-canvas-result-'));
  const browser = await chromium.launch({ channel: 'chrome' });
  const runner = new ChromeRunner(browser, root);
  try {
    const attemptId = createId('attempt');
    await runner.openAttempt({ attemptId, runId: createId('run'), gameUrl, readResultScreen: true });
    const page = browser.contexts()[0]!.pages()[0]!;
    const capture = () => runner.capture(attemptId);
    const draw = (lines: string[]) => page.evaluate(lines => Reflect.get(window, 'draw')(lines), lines);
    const instructions = await capture();
    assert.ok(instructions.visibleText?.some(line => /time remains/i.test(line)));
    assert.equal(instructions.observation.result, undefined);
    await draw(['Goal reached!', 'Next level', 'Reset']);
    await delay(1050);
    assert.equal((await capture()).observation.result, undefined);
    await draw(['Game over', 'Final score: 12', 'Reset']);
    await delay(1050);
    const first = await capture();
    assert.equal(first.observation.result?.score, 12, JSON.stringify(first.visibleText));
    await draw(['Game over', 'Final score: 25', 'Reset']);
    const settled = await confirmResult(first, capture, new AbortController().signal);
    assert.equal(settled.result?.kind, 'loss');
    assert.equal(settled.result?.score, 25);
    await draw(['You won!', 'Final score: 30']);
    const win = await capture();
    assert.equal(win.observation.result?.kind, 'completed', JSON.stringify(win.visibleText));
    await draw(['Score: 30', 'Reset']);
    assert.equal((await capture()).observation.result, undefined);
  } finally { await runner.shutdown(); await browser.close(); await rm(root, { recursive: true, force: true }); }
});

test('a context policy can supply an offline game to attempts and demonstrations', { timeout: 30_000 }, async t => {
  const controllerUrl = await serve(t, (_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end());
  const root = await mkdtemp(join(tmpdir(), 'first-five-routes-'));
  let session: Awaited<ReturnType<typeof launchController>> | undefined;
  t.after(async () => {
    try { await session?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const gameUrl = 'https://offline.invalid/';
  // A temporary POSIX wrapper marks only browsers it actually launches.
  const executablePath = process.platform === 'win32' ? undefined : join(root, 'game-chrome');
  if (executablePath) {
    const chrome = process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome';
    await writeFile(executablePath, `#!/bin/sh\nexec "${chrome}" "$@" --user-agent=GameWrapperTest\n`, { mode: 0o700 });
  }
  session = await launchController({
    controllerUrl, root, headless: true,
    gamePolicy: {
      executablePath,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND'],
      async install(context, url) {
        if (url !== gameUrl) throw Error('Game unavailable');
        await context.setOffline(true);
        await context.route('**/*', route => route.request().url() === gameUrl
          ? route.fulfill({ contentType: 'text/html', body: '<script src="/paint.js"></script>' })
          : route.fulfill({ contentType: 'text/javascript', body:
            `if (${!executablePath} || navigator.userAgent === 'GameWrapperTest') document.documentElement.style.background = 'rgb(224,16,16)'` }));
      },
    },
  });
  const runId = createId('run');
  const attemptId = createId('attempt');
  const { page } = session;
  assert.notEqual(await page.evaluate(() => navigator.userAgent), 'GameWrapperTest');
  await assert.rejects(call(page, 'openAttempt', { runId, attemptId: createId('attempt'), gameUrl: controllerUrl }), /Game unavailable/);
  await call(page, 'openAttempt', { runId, attemptId, gameUrl });
  const capture = await call(page, 'capture', attemptId);
  looksLike(await pixel(page, 'data:image/png;base64,' + capture.image.base64), colors.fresh);
  await call(page, 'closeAttempt', attemptId);

  const id = crypto.randomUUID();
  await call(page, 'openDemo', id, gameUrl, false);
  const frame = await call(page, 'demoFrame', id, 0);
  assert.ok(frame);
  looksLike(await pixel(page, 'data:image/jpeg;base64,' + frame.jpeg), colors.fresh);
  await call(page, 'closeDemo', id);
});

test('Chrome checks both drag endpoints, scales to resized frames and releases interrupted input', { timeout: 30_000 }, async t => {
  const { ChromeRunner } = await import('../../src/runner/browser.ts');
  const { visibleMotion } = await import('../../src/game-controls.ts');
  const html = await readFile(new URL('../fixtures/drag/index.html', import.meta.url), 'utf8');
  const gameUrl = await serve(t, (_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(html)) + '/?seed=1';
  const root = await mkdtemp(join(tmpdir(), 'first-five-path-'));
  const browser = await chromium.launch({ channel: 'chrome' });
  const runner = new ChromeRunner(browser, root);
  t.after(async () => { await runner.shutdown(); await browser.close(); await rm(root, { recursive: true, force: true }); });
  const attemptId = createId('attempt'), runId = createId('run');
  await runner.openAttempt({ attemptId, runId, gameUrl, viewport: { width: 640, height: 450 } });
  const page = browser.contexts()[0]!.pages()[0]!;
  const capture = () => runner.capture(attemptId);
  const apply = (frame: CapturedObservation, action: GameAction) => runner.execute({
    attemptId, actionId: createId('action'), beforeObservationId: frame.observation.id, action,
  });
  const path = (frame: CapturedObservation) => {
    const motion = visibleMotion(frame.visibleText!, frame.visibleControls!);
    assert.ok(motion?.action.type === 'drag');
    return motion.action;
  };
  const first = await capture();
  assert.equal(first.observation.width, 640);
  await page.locator('#dock').evaluate(node => { node.style.left = '56%'; });
  assert.equal((await apply(first, path(first))).result, 'stale', 'destination moved');
  const second = await capture();
  await page.locator('#tile').evaluate(node => { node.style.top = '80%'; });
  assert.equal((await apply(second, path(second))).result, 'stale', 'source moved');
  const third = await capture();
  await page.setViewportSize({ width: 800, height: 500 });
  assert.equal((await apply(third, path(third))).result, 'stale', 'viewport changed');
  const resized = await capture();
  assert.equal(resized.observation.width, 800);
  assert.equal((await apply(resized, { ...path(resized), type: 'move' })).result, 'applied');
  assert.equal(await page.getByRole('status').textContent(), '', 'movement never presses a button');
  const next = await capture();
  assert.equal((await apply(next, path(next))).result, 'applied');
  assert.ok((await capture()).visibleText?.includes('Goal reached'));
  await page.evaluate(() => {
    const keys = new Set<string>();
    window.onkeydown = e => { keys.add(e.key); document.title = [...keys].join(' '); };
    window.onkeyup = e => { keys.delete(e.key); document.title = [...keys].join(' '); };
  });
  const held = apply(await capture(), { type: 'key', key: 'ArrowRight', withKey: 'Shift', holdMs: 750 });
  await page.waitForFunction(() => document.title === 'Shift ArrowRight');
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  assert.equal((await held).result, 'cancelled');
  assert.equal(await page.title(), '', 'both keys released');
  for (const interruption of ['blur', 'stop']) {
    const frame = await capture();
    const drag = apply(frame, { ...path(frame), durationMs: 2000 });
    await page.getByText('Carrying').waitFor({ timeout: 4_000 });
    if (interruption === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    else await runner.closeAttempt(attemptId);
    assert.equal((await drag).result, 'cancelled');
    if (interruption === 'blur') assert.equal(await page.getByRole('status').textContent(), 'Released');
  }
  const journal = (await readFile(join(root, runId, attemptId + '.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(journal.slice(-3).map(item => item.type), ['action', 'frame', 'close']);
  assert.equal(journal.at(-2).afterActionId, journal.at(-3).actionId);
  assert.ok(journal.at(-1).video.bytes > 0);
});

test('demonstrations retain bounded movement, drags and chords without turning a cancelled path into a click', async t => {
  const html = await readFile(new URL('../fixtures/drag/index.html', import.meta.url), 'utf8');
  const url = await serve(t, (_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(html));
  const demo = createDemoRunner();
  t.after(() => demo.shutdown());
  const id = 'motion';
  await demo.openDemo(id, url + '/?seed=1', false);
  const pointer = (phase: 'move' | 'down' | 'up', x: number, y: number) =>
    demo.demoInput(id, { type: 'pointer', button: 'left', phase, x, y });
  await pointer('move', .1, .1);
  await pointer('move', .2, .52);
  await pointer('down', .2, .52);
  await pointer('move', .5, .55);
  await pointer('up', .8, .58);
  await pointer('down', .2, .52);
  await demo.demoInput(id, { type: 'release' });
  for (const key of ['Shift', 'ArrowRight']) await demo.demoInput(id, { type: 'key', key, down: true });
  const recording = await demo.finishDemo(id);
  assert.ok(!recording.actions.some(a => a.type === 'click'));
  assert.ok(recording.actions.some(a => a.type === 'move' && a.toX === .2));
  assert.ok(recording.actions.some(a => a.type === 'key' && a.withKey === 'Shift' && a.holdMs));
  const drag = recording.examples.find(e => e.action.type === 'drag')?.action;
  assert.ok(drag?.type === 'drag' && drag.x === .2 && drag.toX === .8 && drag.samples === 2 && drag.durationMs > 0);
});

test('seeded drag campaigns preserve reach, input timing and evidence with solo, fixed and Auto workers', { timeout: 300_000 }, async t => {
  const { ChromeRunner } = await import('../../src/runner/browser.ts');
  const { visibleMotion } = await import('../../src/game-controls.ts');
  const { withRunMetrics } = await import('../../src/controller/metrics.ts');
  const { createBridgeClient } = await import('../../src/controller/bridge.ts');
  const { dispatchCommand } = await import('../../src/runner/bridge.ts');
  const { createCampaign } = await import('../../src/campaign/index.ts');
  const { decisionDelays, resolveReplayEvidence } = await import('../../src/contracts/index.ts');
  const { p95 } = await import('../../src/investigator/performance.ts');
  const html = await readFile(new URL('../fixtures/drag/index.html', import.meta.url), 'utf8');
  let seed = 0;
  const gameUrl = await serve(t, (request, response) => {
    if (request.url !== '/') return response.writeHead(404).end();
    response.writeHead(200, { 'content-type': 'text/html' }).end(html.replace('Math.floor(Math.random() * 1000000)', String(++seed)));
  });
  const root = await mkdtemp(join(tmpdir(), 'first-five-profile-'));
  const browser = await chromium.launch({ channel: 'chrome' });
  const runner = new ChromeRunner(browser, root);
  const store = new LocalRunStore(root);
  t.after(async () => { store.close(); await runner.shutdown(); await browser.close(); await rm(root, { recursive: true, force: true }); });
  const bridge = createBridgeClient((async (request: BridgeRequest) => dispatchCommand(request, runner, store)) as
    Parameters<typeof createBridgeClient>[0]);
  const count = process.env.FIRST_FIVE_LONG_PROFILE === '1' ? 30 : 3;
  for (const concurrency of [1, 2, 'auto'] as const) {
    seed = 0;
    const run = await withRunMetrics(bridge, {
      async prepareDevice() { return { state: 'ready' }; },
      async generate(request) {
        assert.equal(request.purpose, 'play');
        const path = visibleMotion(request.input.visibleText!, request.input.visibleControls!);
        assert.ok(path);
        return { output: { type: 'act', action: path.action, expectedChange: 'Deliver the tile.' },
          trace: { route: request.route, source: 'device', durationMs: 0 } };
      },
    }, { signal: new AbortController().signal }, (ports, inference, options) =>
      createCampaign({ runner: ports, inference, store: ports, hasComputeHeadroom: ports.hasComputeHeadroom })
        .start({ mode: 'independent', gameUrl, limits: { concurrency, scoredAttempts: count, maxDecisionsPerAttempt: 2 } }, options), 'start');
    const saved = await store.loadRun(run.id);
    assert.ok(saved && saved.phase === 'completed', saved?.failure?.message);
    const latencies = saved.attempts.flatMap(a => decisionDelays(a).model);
    const reached = saved.attempts.filter(a => a.outcome?.stopReason === 'completed');
    const metrics = saved.metrics!;
    t.diagnostic(JSON.stringify({ concurrency, reached: reached.length, count, p95InputMs: p95(latencies),
      runnerRss: metrics.peakRunnerRss, hostMemory: metrics.peakHostMemory, bytes: metrics.evidenceBytes,
      p95StageMs: Object.fromEntries(Object.entries(metrics.timings!).map(([stage, samples]) => [stage, p95(samples)])) }));
    assert.equal(seed, count);
    assert.equal(reached.length, count);
    assert.equal(latencies.length, count);
    assert.equal(metrics.timings?.recordingFlush?.length, count);
    assert.equal(metrics.timings?.targetCheck?.length, count);
    assert.ok(metrics.peakHostMemory && metrics.peakRunnerRss);
    assert.equal(metrics.evidenceBytes, reached.flatMap(a => a.evidence).reduce((sum, e) => sum + e.bytes!, 0));
    for (const attempt of reached) {
      assert.equal(attempt.events.length, 1);
      const event = attempt.events[0]!;
      assert.equal(event.action.type, 'drag');
      const replay = resolveReplayEvidence(saved, event.id);
      assert.ok(replay?.before.bytes && replay.after.bytes && replay.video.bytes);
      assert.equal(replay.attemptId, attempt.id);
    }
  }
});

test('trusted full-viewport game frames receive ordinary input and reject host overlays and navigation', { timeout: 35_000 }, async t => {
  const { ChromeRunner } = await import('../../src/runner/browser.ts');
  const child = await serve(t, (_, response) => response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8', 'x-game-version': 'child-2',
  }).end(`<!doctype html><body>
    <p id="cue">4s · E Inspect</p>
    <button style="position:absolute;left:20%;top:70%" onclick="document.body.innerHTML='<h1>Victory!</h1><button>Play again</button>'">Start</button>
    <script>onkeydown = e => document.querySelector('#cue').textContent = 'Received ' + e.key;</script>`));
  const host = await serve(t, (_, response) => response.writeHead(200, {
    'content-type': 'text/html', 'x-game-version': 'host-1',
  }).end(`<!doctype html><body><h1>Game over</h1><button>Retry</button>
    <section><iframe style="position:fixed;inset:0;width:100vw;height:100vh;border:0" src="${child}/"></iframe></section>`));
  const root = await mkdtemp(join(tmpdir(), 'first-five-frame-'));
  const browser = await chromium.launch({ channel: 'chrome' });
  let hostPage: Page;
  const entered = Promise.withResolvers<void>();
  const runner = new ChromeRunner(browser, root, undefined, {
    async install() {},
    async prepareFrame(page, url) {
      hostPage = page;
      const frame = page.frame({ url: child + '/' }) ?? await page.waitForEvent('framenavigated', f => f.url() === child + '/');
      await frame.waitForLoadState();
      if (url.endsWith('/fullscreen')) await page.evaluate(async () => {
        document.querySelector('h1')!.style.pointerEvents = 'none';
        await document.querySelector('section')!.requestFullscreen();
      });
      if (url.endsWith('/partial')) await page.locator('iframe').evaluate(node => { node.style.width = '95vw'; });
      if (url.endsWith('/rounded')) await page.locator('iframe').evaluate(node => { node.style.height = 'calc(100vh - 1px)'; });
      if (url.endsWith('/pending')) { entered.resolve(); return new Promise(() => {}); }
      return frame;
    },
  });
  t.after(async () => { await runner.shutdown(); await browser.close(); await rm(root, { recursive: true, force: true }); });
  const runId = createId('run');
  const open = (path: string, attemptId = createId('attempt')) =>
    runner.openAttempt({ runId, attemptId, gameUrl: host + path, readResultScreen: true }).then(() => attemptId);
  const apply = (frame: CapturedObservation, action: GameAction) => runner.execute({
    attemptId: frame.evidence.attemptId, actionId: createId('action'), beforeObservationId: frame.observation.id, action,
  });
  const attemptId = await open('/game');
  const first = await runner.capture(attemptId);
  assert.equal(first.observation.gameVersion, 'child-2');
  assert.equal(first.observation.result, undefined);
  assert.deepEqual(first.visibleText, ['4s · E Inspect', 'Start']);
  assert.equal((await apply(first, { type: 'key', key: 'e' })).result, 'applied');
  const second = await runner.capture(attemptId);
  assert.ok(second.visibleText?.includes('Received e'));
  assert.ok(second.startControl);
  assert.equal((await apply(second, { type: 'click', ...second.startControl })).result, 'applied');
  assert.equal((await runner.capture(attemptId)).observation.result?.kind, 'completed');
  assert.ok((await runner.closeAttempt(attemptId))?.bytes);

  const fullscreen = await open('/fullscreen');
  const initial = await runner.capture(fullscreen);
  assert.equal((await apply(initial, { type: 'key', key: 'e' })).result, 'applied');
  assert.ok((await runner.capture(fullscreen)).visibleText?.includes('Received e'));
  await hostPage!.evaluate(() => {
    const panel = document.createElement('div');
    panel.popover = 'manual';
    panel.style.cssText = 'width:150px;height:80px;background:black;pointer-events:none';
    document.body.append(panel);
    panel.showPopover();
  });
  await assert.rejects(runner.capture(fullscreen), /game frame/);
  await runner.closeAttempt(fullscreen);

  const rounded = await open('/rounded');
  const full = await runner.capture(rounded);
  assert.ok(full.startControl);
  assert.equal((await apply(full, { type: 'key', key: 'e' })).result, 'applied');
  assert.notEqual((await apply(await runner.capture(rounded), { type: 'click', x: .4, y: 1 })).result, 'applied',
    'the one-pixel host margin cannot receive input');
  await runner.closeAttempt(rounded);

  const partial = createId('attempt');
  await assert.rejects(open('/partial', partial), /game frame/);
  assert.equal(await runner.closeAttempt(partial), null, 'recording starts only after a full game surface is ready');

  const obstructed = await open('/overlay');
  const target = await runner.capture(obstructed);
  await hostPage!.evaluate(() => {
    const overlay = document.createElement('button');
    overlay.style.cssText = 'position:fixed;left:19%;top:69%;width:90px;height:45px;opacity:.02';
    document.body.append(overlay);
  });
  assert.notEqual((await apply(target, { type: 'click', ...target.startControl! })).result, 'applied');
  await assert.rejects(runner.capture(obstructed));
  await runner.closeAttempt(obstructed);

  const covered = await open('/covered');
  await hostPage!.evaluate(() => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;background:black';
    document.body.append(overlay);
  });
  await assert.rejects(runner.capture(covered), /game frame/);
  await runner.closeAttempt(covered);

  const unfocused = await open('/unfocused');
  await hostPage!.locator('button').focus();
  await assert.rejects(runner.capture(unfocused), /game frame/);
  await runner.closeAttempt(unfocused);

  const changed = await open('/changed');
  const closed = hostPage!.waitForEvent('close', { timeout: 4_000 });
  await hostPage!.locator('iframe').evaluate(el => { el.setAttribute('src', 'about:blank'); });
  await closed;
  await assert.rejects(runner.capture(changed));
  await runner.closeAttempt(changed);

  const pendingId = createId('attempt');
  const interrupted = assert.rejects(open('/pending', pendingId), /stopped/i);
  await entered.promise;
  assert.equal(await runner.closeAttempt(pendingId), null);
  await interrupted;
});
