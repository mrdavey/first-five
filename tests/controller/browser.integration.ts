import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import type { Browser, Page } from 'playwright';
import { createServer as createViteServer } from 'vite';
import type { ViteDevServer } from 'vite';
import { DEMONSTRATION_EXAMPLE, RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { launchController } from '../../src/runner/launcher.ts';
import { LocalRunStore } from '../../src/runner/storage.ts';
import type { FakeInferenceState } from '../e2e/fake-inference.ts';
import {
  summarizeEvidence, verifyEvidenceBundle,
  type AttemptRecord, type EvidenceBundle, type RunRecord, type ScenarioId,
} from '../../src/contracts/index.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Distinct valid 64x36 SVG-rendered PNGs synthesized in Chrome during setup.
let beforePngBuffer: Buffer = Buffer.alloc(0);
let afterPngBuffer: Buffer = Buffer.alloc(0);
let liveFrameBase64 = '';
let viteServer: ViteDevServer;
let controllerBaseUrl = '';
let browser: Browser;
let tempDir = '';
let recordedWebmBuffer: Buffer = Buffer.alloc(0);

async function demonstrateAndStart(page: Page) {
  await page.evaluate(({ lesson, jpeg }) => {
    window.__firstFiveController!.service!.teaching = {
      async openDemo() {}, async closeDemo() {}, async demoInput() {},
      async demoFrame(_id, sequence) { return sequence ? null : { sequence: 1, jpeg }; },
      async finishDemo() { return { actions: lesson.actions, examples: [] }; },
      async learn(_capture, input) { return { ...lesson, gameUrl: input.gameUrl }; },
    };
  }, { lesson: DEMONSTRATION_EXAMPLE, jpeg: liveFrameBase64 });
  await page.getByRole('button', { name: 'Demonstrate play' }).press('Enter');
  await page.getByAltText('Playable game').press('ArrowRight');
  await page.getByRole('button', { name: 'Finished demonstrating', exact: true }).click();
  await page.getByRole('button', { name: 'Start playtest' }).press('Enter');
}

/**
 * Synthesize real visual PNG frames and a real 2.2-second WebM clip inside installed
 * Chrome so HTMLVideoElement Range seeking and image rendering are genuinely exercised.
 */
async function synthesizeRealMedia(activeBrowser: Browser): Promise<{
  webm: Buffer;
  beforePng: Buffer;
  afterPng: Buffer;
  liveBase64: string;
}> {
  const ctx = await activeBrowser.newContext();
  try {
    const page = await ctx.newPage();
    await page.setContent('<!doctype html><canvas id="c" width="480" height="270"></canvas>');
    const payload = await page.evaluate(async () => {
      const canvas = document.getElementById('c') as HTMLCanvasElement;
      const g = canvas.getContext('2d')!;

      function drawBoard(bg: string, label: string, tileX: number, helpOpen: boolean): string {
        g.fillStyle = bg;
        g.fillRect(0, 0, canvas.width, canvas.height);
        g.strokeStyle = '#334155';
        g.lineWidth = 2;
        for (let x = 40; x < 440; x += 60) {
          g.strokeRect(x, 50, 54, 54);
        }
        g.fillStyle = '#38bdf8';
        g.fillRect(tileX, 56, 42, 42);
        if (helpOpen) {
          g.fillStyle = 'rgba(15, 23, 42, 0.92)';
          g.fillRect(90, 40, 300, 180);
          g.strokeStyle = '#f87171';
          g.strokeRect(90, 40, 300, 180);
          g.fillStyle = '#f8fafc';
          g.font = 'bold 18px sans-serif';
          g.fillText('HELP OVERLAY (Close [X])', 115, 85);
        }
        g.fillStyle = '#e2e8f0';
        g.font = '15px monospace';
        g.fillText(label, 24, 248);
        const dataUrl = canvas.toDataURL('image/png');
        return dataUrl.slice(dataUrl.indexOf(',') + 1);
      }

      const beforeB64 = drawBoard('#0f172a', 'BEFORE: Click Close (85%, 20%)', 106, true);
      const afterB64 = drawBoard('#172554', 'AFTER: Help stayed open!', 106, true);
      const liveB64 = drawBoard('#0f172a', 'LIVE GAME VIEWPORT — Tile (3, 1)', 166, false);

      const stream = canvas.captureStream(30);
      const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
        ? 'video/webm;codecs=vp8'
        : 'video/webm';
      const recorder = new MediaRecorder(stream, { mimeType });
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      const stopped = new Promise<Blob>((resolve) => {
        recorder.onstop = () => resolve(new Blob(chunks, { type: 'video/webm' }));
      });
      recorder.start(100);
      const start = performance.now();
      while (performance.now() - start < 2_200) {
        const elapsed = Math.round(performance.now() - start);
        drawBoard(
          elapsed < 1_000 ? '#0f172a' : '#1e1b4b',
          `RECORDING t=${elapsed}ms`,
          elapsed < 1_000 ? 106 : 166,
          elapsed >= 700,
        );
        await new Promise((r) => setTimeout(r, 33));
      }
      recorder.stop();
      stream.getTracks().forEach((t) => t.stop());
      const blob = await stopped;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (const b of bytes) binary += String.fromCharCode(b);
      return {
        webmB64: btoa(binary),
        beforeB64,
        afterB64,
        liveB64,
      };
    });

    return {
      webm: Buffer.from(payload.webmB64, 'base64'),
      beforePng: Buffer.from(payload.beforeB64, 'base64'),
      afterPng: Buffer.from(payload.afterB64, 'base64'),
      liveBase64: payload.liveB64,
    };
  } finally {
    await ctx.close();
  }
}

before(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'first-five-controller-test-'));

  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
  });

  const media = await synthesizeRealMedia(browser);
  recordedWebmBuffer = media.webm;
  beforePngBuffer = media.beforePng;
  afterPngBuffer = media.afterPng;
  liveFrameBase64 = media.liveBase64;
  assert.ok(recordedWebmBuffer.byteLength > 500, 'Expected real recorded WebM bytes');

  viteServer = await createViteServer({
    configFile: path.join(repoRoot, 'vite.config.ts'),
    root: repoRoot,
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    plugins: [
      {
        name: 'first-five-test-media',
        configureServer(server) {
          // Register before Vite's SPA HTML fallback so same-origin `/media/...`
          // serves real PNG frames and HTTP 206 Range-seekable WebM video.
          server.middlewares.use('/beacon', (_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html', 'X-Game-Version': 'beacon-v1' });
            res.end(`<!doctype html><p>The beacon panel is visible.</p>
              <button style="position:absolute;left:55%;top:40%;width:20%;height:10%">Activate</button>
              <script>document.querySelector('button').onclick = () => {
                document.querySelector('p').textContent = 'The panel changes from inactive to active after an applied input.';
              }</script>`);
          });
          server.middlewares.use('/decision-game', (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(`<!doctype html><body>Press ArrowLeft to move left. Press ArrowRight to move right.
              <script>onkeydown = e => document.body.style.background = e.key === 'ArrowLeft' ? '#eee' : '#ccc'</script>`);
          });
          server.middlewares.use('/media/', (req, res) => {
            const urlPath = req.url ?? '/';
            if (urlPath.includes('_before')) {
              res.writeHead(200, {
                'Content-Type': 'image/png',
                'Content-Length': String(beforePngBuffer.byteLength),
              });
              res.end(beforePngBuffer);
              return;
            }
            if (urlPath.includes('_after') || urlPath.includes('frame')) {
              res.writeHead(200, {
                'Content-Type': 'image/png',
                'Content-Length': String(afterPngBuffer.byteLength),
              });
              res.end(afterPngBuffer);
              return;
            }
            if (urlPath.includes('video')) {
              const total = recordedWebmBuffer.byteLength;
              const range = req.headers.range;
              if (range) {
                const match = /^bytes=(\d+)-(\d*)$/.exec(range);
                if (match) {
                  const start = Number(match[1]);
                  const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
                  const chunk = recordedWebmBuffer.subarray(start, end + 1);
                  res.writeHead(206, {
                    'Content-Type': 'video/webm',
                    'Accept-Ranges': 'bytes',
                    'Content-Range': `bytes ${start}-${end}/${total}`,
                    'Content-Length': String(chunk.byteLength),
                  });
                  res.end(chunk);
                  return;
                }
              }
              res.writeHead(200, {
                'Content-Type': 'video/webm',
                'Accept-Ranges': 'bytes',
                'Content-Length': String(total),
              });
              res.end(recordedWebmBuffer);
              return;
            }
            res.writeHead(404);
            res.end('Not found');
          });
        },
      },
    ],
  });

  await viteServer.listen();
  const viteAddr = viteServer.httpServer?.address();
  const vitePort = viteAddr && typeof viteAddr === 'object' ? viteAddr.port : 5173;
  controllerBaseUrl = `http://127.0.0.1:${vitePort}/`;
});

after(async () => {
  if (browser) await browser.close().catch(() => {});
  if (viteServer) await viteServer.close().catch(() => {});
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

test('Firebase rejects unavailable private play, recovers on retry and never sends a private frame after losing Chrome AI', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const sent: string[] = [];
  await page.route('**/*', route => {
    const request = route.request();
    if (request.url().startsWith(controllerBaseUrl)) return route.continue();
    sent.push(request.postData() ?? request.url());
    return route.fulfill({ json: { candidates: [{ content: { role: 'model', parts: [{ text: '{"ok":true}' }] } }] } });
  });
  await page.goto(controllerBaseUrl);
  const result = await page.evaluate(async (url) => {
    const { FirebaseInferenceAdapter } = await import(url) as typeof import('../../src/inference/index.ts');
    const adapter = new FirebaseInferenceAdapter({
      config: { apiKey: 'placeholder', projectId: 'demo', appId: 'demo', authDomain: 'demo.firebaseapp.com' },
    });
    const native = (value: unknown) => Object.defineProperty(window, 'LanguageModel', { configurable: true, value });
    const prepare = async () => (await adapter.prepareDevice(() => {})).state;
    const play = (allowCloudFrames: boolean) => adapter.generate({
      purpose: 'play', route: 'device-preferred', allowCloudFrames,
      input: {
        scenario: { description: 'Move right', observableOutcome: 'Tile moves right.' },
        image: { mimeType: 'image/png', base64: btoa(allowCloudFrames ? 'shared-frame' : 'private-frame') },
        history: [],
      },
    }).then(reply => reply.trace.source, () => 'blocked');
    native(undefined);
    const missing = await prepare();
    let available = false;
    native({
      availability: async () => available ? 'available' : 'unavailable',
      create: async () => { throw Error('No download expected'); },
    });
    const unavailable = await prepare();
    const privateStart = await play(false);
    available = true;
    const recovered = await prepare();
    native(undefined);
    const interrupted = await play(false);
    const shared = await play(true);
    return { missing, unavailable, privateStart, recovered, interrupted, shared };
  }, '/src/inference/index.ts');
  assert.deepEqual(result, {
    missing: 'failed', unavailable: 'failed', privateStart: 'blocked', recovered: 'ready', interrupted: 'blocked', shared: 'cloud',
  });
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.includes(Buffer.from('shared-frame').toString('base64')));
  assert.ok(!sent[0]!.includes(Buffer.from('private-frame').toString('base64')));
});

test('Stop cancels the native Chrome download and retry releases the setup session', { timeout: 20_000 }, async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(controllerBaseUrl);
  const result = await page.evaluate(async url => {
    const { FirebaseInferenceAdapter } = await import(url) as typeof import('../../src/inference/index.ts');
    const adapter = new FirebaseInferenceAdapter({
      config: { apiKey: 'placeholder', projectId: 'demo', appId: 'demo', authDomain: 'demo.firebaseapp.com' },
    });
    const stop = new AbortController();
    let nativeStopped = false;
    let released = false;
    Object.defineProperty(window, 'LanguageModel', { configurable: true, value: {
      availability: async () => 'downloadable',
      async create({ signal }: { signal: AbortSignal }) {
        if (!stop.signal.aborted) {
          stop.abort();
          nativeStopped = signal?.aborted;
        }
        signal.throwIfAborted();
        return { destroy() { released = true; } };
      },
    } });
    const cancelled = await adapter.prepareDevice(() => {}, stop.signal);
    const retry = await adapter.prepareDevice(() => {}, new AbortController().signal);
    return { nativeStopped, stopped: cancelled.state, retry: retry.state, released };
  }, '/src/inference/index.ts');
  assert.deepEqual(result, { nativeStopped: true, stopped: 'failed', retry: 'ready', released: true });
});

test('overlapping Firebase prompts keep independent Chrome model sessions', { timeout: 20_000 }, async () => {
  const page = await browser.newPage();
  try {
    await page.goto(controllerBaseUrl);
    const results = await page.evaluate(async (bindingUrl) => {
      const bothStarted = Promise.withResolvers<void>();
      const cancelledStarted = Promise.withResolvers<void>();
      let active = 0;
      Object.defineProperty(window, 'LanguageModel', { configurable: true, value: {
        availability: async () => 'available',
        async create(creation: { signal: AbortSignal }) {
          let destroyed = false;
          return {
            destroy() { destroyed = true; },
            async prompt(contents: unknown, options: { signal?: AbortSignal }) {
              if (JSON.stringify(contents).includes('Hold until cancelled')) {
                if (creation.signal !== options.signal) throw Error('Native signal mismatch');
                cancelledStarted.resolve();
                await new Promise((_, reject) => creation.signal.addEventListener('abort', () => reject(creation.signal.reason), { once: true }));
              }
              if (++active === 2) bothStarted.resolve();
              await bothStarted.promise;
              if (destroyed) throw new Error('Sibling destroyed my session');
              return 'ready';
            },
          };
        },
      } });
      const { firebaseAIBinding: binding } = await import(bindingUrl) as typeof import('../../src/inference/binding.ts');
      const app = binding.initializeApp({
        apiKey: 'placeholder', projectId: 'demo', appId: 'demo', authDomain: 'demo.firebaseapp.com',
      }, 'parallel-sdk-test');
      const ai = binding.createAI(app);
      const model = binding.createModel(ai, { mode: binding.modes.ONLY_ON_DEVICE });
      const overlapping = await Promise.all([1, 2].map(async () => {
        const { response } = await model.generateContent([{ text: 'Ready?' }]);
        return [response.text(), response.inferenceSource];
      }));
      const stop = new AbortController();
      const cancelled = model.generateContent([{ text: 'Hold until cancelled' }], { signal: stop.signal })
        .then(() => 'unexpected success', (error: Error) => error.name);
      await cancelledStarted.promise;
      stop.abort();
      const following = await model.generateContent([{ text: 'Ready again?' }]);
      return { overlapping, cancelled: await cancelled, following: following.response.inferenceSource };
    }, '/src/inference/binding.ts');
    assert.deepEqual(results, { overlapping: [['ready', 'on_device'], ['ready', 'on_device']], cancelled: 'AbortError', following: 'on_device' });
  } finally {
    await page.close();
  }
});

function buildMultiFindingCompletedRun(): RunRecord {
  const cloned = structuredClone(RUN_EXAMPLES.completed);
  const firstAttempt = cloned.attempts.find((a) => a.id === 'attempt_help');
  if (firstAttempt?.events[0]) {
    firstAttempt.events[0].videoOffsetMs = 700;
    const scenario = cloned.scenarios.find(s => s.id === firstAttempt.scenarioId)!;
    const earlier = cloned.attempts.find(a => a.id !== firstAttempt.id && a.observations.length)!;
    scenario.goalEvidence = { text: 'Open Help', observationId: earlier.observations[0]!.id };
    firstAttempt.observations[1]!.result = { kind: 'game-ended', summary: 'Final score: 0.0001', score: 0.0001 };
    firstAttempt.checkpoint = { scene: 'Final score: 0.0001', observationId: firstAttempt.observations[1]!.id, route: ['click'], score: 0.0001 };
  }
  const repeatAttempt = cloned.attempts.find((a) => a.id === 'attempt_help_repeat');
  if (repeatAttempt?.events[0]) {
    repeatAttempt.events[0].videoOffsetMs = 1_600;
  }
  cloned.report = {
    ...cloned.report!,
    findings: [
      {
        title: 'Help stays open after Close on initial board',
        description: 'Clicking Close at (85%, 20%) leaves the Help overlay covering the board.',
        eventIds: ['event_help_close'],
      },
      {
        title: 'Help remains stuck open on fresh follow-up board',
        description: 'Repeating Close in a fresh browser context leaves Help open at 1.60s.',
        eventIds: ['event_help_repeat_close'],
      },
    ],
  };
  return cloned;
}

async function assertNoPageErrors(page: Page, fn: () => Promise<void>): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await fn();
  assert.deepEqual(errors, []);
}

test('desktop and narrow layouts render cleanly and support keyboard Playtest, finding-to-video seeking, and media/JSON downloads', async () => {
  const completedSample = buildMultiFindingCompletedRun();
  completedSample.metrics = {
    partial: false, requests: { play: { device: 3, cloud: 1, failed: 1, cancelled: 0, durationMs: 400 } },
    computeSamples: 2, peakCpuPercent: 40, peakRunnerRss: 40 * 1024 ** 2,
    recentCompute: [{ at: completedSample.updatedAt, cpuPercent: 40, totalMemory: 8 * 1024 ** 3,
      usedMemory: 3 * 1024 ** 3, runnerRss: 40 * 1024 ** 2 }],
  };
  const screenshotDir = process.env.FIRST_FIVE_CAPTURE_SCREENSHOTS_DIR ?? '';
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 840 },
    acceptDownloads: true,
    hasTouch: true,
  });

  try {
    await context.addInitScript(
      ({ sample, frameBase64 }) => {
        const state = {
          userActivationOnStart: false,
          receivedInputs: [] as unknown[],
          muteCalls: [] as [string, boolean][],
        };
        (window as unknown as { __testState: typeof state }).__testState = state;

        window.__firstFiveController = {
          evidence: {
            async evidenceUrl(runId, evidenceId) {
              return `/media/${runId}/${evidenceId}`;
            },
          },
          service: {
            async setGameMuted(runId, muted) {
              state.muteCalls.push([runId, muted]);
              if (state.muteCalls.length === 1) throw Error('Game browser unavailable.');
            },
            async start(input, options) {
              if (options.demonstration) throw new Error('Unexpected demonstration in direct start.');
              state.userActivationOnStart = Boolean(navigator.userActivation?.isActive);
              state.receivedInputs.push(input);

              options.onProgress?.({
                device: { state: 'downloading', progress: 0.55 },
              });
              await new Promise((r) => setTimeout(r, 40));
              options.onProgress?.({
                device: { state: 'ready' },
                latestFrame: {
                  observation: {
                    id: 'observation_live_1',
                    frameId: 'evidence_live_1',
                    capturedAt: '2026-11-29T10:00:05.000Z',
                    width: 480,
                    height: 270,
                  },
                  evidence: {
                    id: 'evidence_live_1',
                    attemptId: 'attempt_help',
                    kind: 'frame',
                    mimeType: 'image/png',
                  },
                  image: { mimeType: 'image/png', base64: frameBase64 },
                },
                inference: {
                  route: 'device-preferred',
                  source: 'device',
                  durationMs: 410,
                },
              });

              const inFlight: RunRecord = {
                ...sample,
                phase: 'scored',
                report: undefined,
                input: {
                  gameUrl: input.gameUrl,
                  ...(input.instructions ? { instructions: input.instructions } : {}),
                  allowCloudFrames: Boolean(input.allowCloudFrames),
                },
              };
              const scored = sample.scenarios.filter(s => s.kind === 'scored');
              const more = Array.from({ length: 5 }, (_, i) => ({
                ...scored[0]!, id: ('scenario_extra_' + i) as ScenarioId, description: 'Explore another path ' + i,
              }));
              inFlight.scenarios = [...scored, ...more];
              inFlight.limits = { ...sample.limits, scoredAttempts: 9 };
              inFlight.attempts = inFlight.scenarios.map((s, index) => ({
                id: index === 1 ? 'attempt_help' : ('attempt_live_' + index) as AttemptRecord['id'],
                scenarioId: s.id, startedAt: inFlight.createdAt,
                observations: [], events: [], evidence: [], decisions: 0,
              }));
              options.onCheckpoint?.(inFlight);
              Reflect.set(window, '__completeHelp', () => options.onCheckpoint?.({
                ...inFlight, attempts: inFlight.attempts.map(a => a.id === 'attempt_help'
                  ? sample.attempts.find(finished => finished.id === a.id)!
                  : a),
              }));
              await new Promise<void>(resolve => { Reflect.set(window, '__finishPlaytest', resolve); });

              const finalRun: RunRecord = {
                ...sample,
                input: {
                  gameUrl: input.gameUrl,
                  ...(input.instructions ? { instructions: input.instructions } : {}),
                  allowCloudFrames: Boolean(input.allowCloudFrames),
                },
              };
              options.onCheckpoint?.(finalRun);
              return finalRun;
            },
            async retryReport() {
              return sample;
            },
          },
        };
      },
      { sample: completedSample, frameBase64: liveFrameBase64 },
    );

    const page = await context.newPage();
    await assertNoPageErrors(page, async () => {
      await page.goto(controllerBaseUrl, { waitUntil: 'networkidle' });

      assert.equal(await page.getByTestId('stop-button').count(), 0);
      assert.equal(await page.getByTestId('progress-panel').count(), 0);
      assert.equal(await page.getByTestId('attempts-section').count(), 0);
      assert.equal(await page.getByLabel('Scenarios', { exact: true }).isVisible(), false);
      assert.match(await page.locator('summary').first().innerText(), /20 scenarios/);
      // The white setup heading needs the dark hero behind it, even when artwork fails to load.
      const hero = await page.locator('main').boundingBox();
      assert.ok(hero);
      const setupImage = PNG.sync.read(await page.screenshot());
      const heroPixel = (Math.floor(hero.y + 24) * setupImage.width + Math.floor(hero.x + 24)) * 4;
      assert.ok((setupImage.data[heroPixel] ?? 255) < 100 && (setupImage.data[heroPixel + 1] ?? 255) < 120,
        'Setup hero has a dark backdrop for its light heading');
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, 'setup.png') });
      await page.setViewportSize({ width: 375, height: 812 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Setup fits a narrow screen');
      const mobileHeader = await page.locator('header').evaluate(el => {
        const mark = el.querySelector('.ff-mark')!.getBoundingClientRect();
        const actions = el.querySelector('.ff-actions')!.getBoundingClientRect();
        return Math.min(mark.left, innerWidth - actions.right);
      });
      assert.ok(mobileHeader >= 12, 'Narrow header keeps the mark and controls clear of the viewport edges');
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, 'setup-mobile.png') });
      await page.setViewportSize({ width: 1280, height: 840 });

      // Verify invalid URL validation rejects bad input before calling PlaytestService.
      const urlInput = page.getByLabel('Game URL');
      await urlInput.fill('ftp://invalid-game-url');
      await page.getByTestId('playtest-button').click();
      await page.getByTestId('form-error').waitFor({ state: 'visible' });
      assert.match(await page.getByTestId('form-error').innerText(), /HTTP or HTTPS game URL/i);
      assert.equal(await urlInput.getAttribute('aria-invalid'), 'true');
      assert.equal(await urlInput.getAttribute('aria-describedby'), await page.getByTestId('form-error').getAttribute('id'));
      await urlInput.fill('https://example.org/');
      assert.equal(await urlInput.getAttribute('aria-invalid'), 'false');
      assert.equal(await urlInput.getAttribute('aria-describedby'), null, 'Correcting the URL clears the stale error association');

      // Verify default cloud frame privacy disclosure BEFORE Playtest.
      const disclosureText = await page.getByTestId('cloud-frame-disclosure').innerText();
      assert.match(disclosureText, /live screenshots for fallback play and selected frames for analysis/);
      assert.match(await page.getByTestId('playtest-button').getAttribute('aria-describedby') ?? '', /privacy/);
      await urlInput.fill('http://localhost:4173/tap-b');
      await urlInput.press('Tab');
      assert.equal(await page.getByTestId('playtest-button').evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Tab');
      assert.equal(await page.getByRole('button', { name: 'Demonstrate play' }).evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      const scenarios = page.getByLabel('Scenarios', { exact: true });
      await scenarios.fill('4');
      await scenarios.press('Tab');
      const followUps = page.getByLabel('Maximum follow-ups', { exact: true });
      assert.equal(await followUps.evaluate(el => el === document.activeElement), true);
      assert.equal(await followUps.inputValue(), '3');
      await page.setViewportSize({ width: 375, height: 812 });
      await followUps.fill('21');
      await page.getByTestId('playtest-button').tap();
      assert.match(await page.getByRole('alert').first().innerText(), /Maximum follow-ups must be a whole number between 0 and 20/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await followUps.fill('0');
      await page.setViewportSize({ width: 1280, height: 840 });
      const concurrency = page.getByLabel('Concurrent plays', { exact: true });
      assert.equal(await concurrency.inputValue(), 'auto');
      await concurrency.selectOption('manual');
      const limit = page.getByLabel('Maximum concurrent plays');
      assert.equal(await limit.inputValue(), '5');
      await limit.fill('0');
      await page.getByTestId('playtest-button').click();
      assert.match(await page.getByRole('alert').first().innerText(), /positive whole number/);
      await limit.fill('7');
      await concurrency.selectOption('auto');
      assert.equal(await limit.count(), 0);
      const hints = page.getByLabel('Control hints (optional)');
      await hints.fill('Arrow keys move tile.');
      await hints.press('Tab');
      const sound = page.getByLabel('Play game sound');
      assert.equal(await sound.evaluate(el => el === document.activeElement), true);
      await sound.press('Space');
      assert.equal(await sound.isChecked(), false);
      await sound.press('Tab');
      const progression = page.getByLabel('Play for progression across attempts');
      assert.equal(await progression.evaluate(el => el === document.activeElement), true);
      assert.equal(await progression.isChecked(), true);
      await progression.press('Space');
      assert.equal(await progression.isChecked(), false);
      await progression.press('Space');
      await page.locator('summary').filter({ hasText: 'Frame sharing' }).press('Enter');
      const share = page.getByLabel('Share selected game frames with Cloud Gemini');
      assert.equal(await share.isChecked(), true);
      await share.press('Space');
      assert.match(await page.getByTestId('cloud-frame-disclosure').innerText(), /Game frames and videos stay on this device/);
      await page.getByTestId('playtest-button').press('Enter');
      await page.getByRole('button', { name: 'Metrics', exact: true }).press('Enter');
      await page.getByRole('heading', { name: 'Run metrics' }).waitFor();
      assert.match(await page.locator('.ff-metrics').innerText(), /40 MiB/);
      assert.equal(await page.getByTestId('stop-button').isVisible(), true);
      const unmute = page.getByRole('button', { name: 'Unmute all games' });
      await unmute.press('Enter');
      await page.getByText('Could not change game sound. Try again.').waitFor();
      await unmute.press('Enter');
      await page.getByRole('button', { name: 'Mute all games', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Live play', exact: true }).press('Enter');
      const sessions = page.getByRole('region', { name: 'Live sessions' });
      const help = sessions.getByRole('button', { name: /View scenario 2:/ });
      await help.locator('img').waitFor();
      assert.match(await page.getByTestId('progress-panel').innerText(), /7 active · 2 queued/);
      assert.equal(await sessions.getByRole('button', { name: /View scenario/ }).count(), 6);
      await sessions.getByRole('button', { name: 'Next sessions' }).click();
      await sessions.getByRole('button', { name: /View scenario 7:/ }).waitFor();
      await sessions.getByRole('button', { name: 'Previous sessions' }).click();
      await help.press('Enter');
      assert.equal(await page.getByRole('dialog').getByRole('img').getAttribute('src'),
        await help.locator('img').getAttribute('src'));
      await page.keyboard.press('Escape');
      assert.equal(await help.evaluate(el => el === document.activeElement), true);
      await page.setViewportSize({ width: 375, height: 812 });
      assert.match(await page.getByRole('region', { name: 'Scored round results' }).innerText(), /Waiting for a finished scored round/);
      await help.tap();
      assert.equal(await page.getByRole('dialog').isVisible(), true);
      await page.getByRole('dialog').getByRole('button', { name: 'Mute all games', exact: true }).tap();
      await page.getByRole('dialog').getByRole('button', { name: 'Unmute all games', exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, 'session-mobile.png') });
      await page.evaluate(() => Reflect.get(window, '__completeHelp')());
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      assert.equal(await unmute.isVisible(), true);
      assert.deepEqual(await page.evaluate(() => Reflect.get(window, '__testState').muteCalls),
        [[completedSample.id, false], [completedSample.id, false], [completedSample.id, true]]);
      assert.equal(await help.count(), 0);
      const liveResults = page.getByRole('region', { name: 'Scored round results' });
      assert.match(await liveResults.innerText(), /Final score distribution · 1 of 1 rounds/);
      assert.match(await liveResults.innerText(), /Unknown outcome\s+1/);
      await page.setViewportSize({ width: 1280, height: 840 });
      assert.equal(await urlInput.count(), 0);
      assert.equal(await page.getByTestId('stop-button').isVisible(), true);
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, 'live.png') });
      await page.evaluate(() => Reflect.get(window, '__finishPlaytest')());
      await page.getByTestId('consolidated-report-section').waitFor();
      assert.equal(await page.getByTestId('stop-button').count(), 0);
      assert.equal(await page.getByTestId('replay-video').count(), 0);
      await page.setViewportSize({ width: 375, height: 812 });
      const rounds = page.getByRole('region', { name: 'Scored round results' });
      assert.equal(await page.getByText('Report synthesis · Cloud Gemini', { exact: true }).isVisible(), true);
      assert.match(await rounds.innerText(), /Highest final score\s+0\.0001\b/);
      assert.match(await rounds.innerText(), /Final score distribution · 1 of 2 rounds/);
      await rounds.locator('summary').press('Enter');
      await rounds.getByRole('button', { name: 'Result frame 2' }).press('Enter');
      await rounds.getByRole('img', { name: 'Final game screen for scored round 2' }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.getByRole('button', { name: 'Metrics', exact: true }).tap();
      await page.getByRole('heading', { name: 'Compute' }).waitFor();
      assert.equal(await page.getByRole('table', { name: 'Model requests by purpose' }).isVisible(), true);
      await page.getByText('Input timing by source', { exact: true }).press('Enter');
      const sources = page.getByRole('table', { name: /Scored play, from screenshot/ });
      assert.ok(await sources.locator('tbody tr').count() > 0, 'Saved scored inputs populate the timing table');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.setViewportSize({ width: 1280, height: 840 });
      assert.equal(await sources.evaluate(el => el.scrollWidth <= el.parentElement!.clientWidth), true);
      await page.setViewportSize({ width: 375, height: 812 });
      await page.getByRole('button', { name: 'Overview', exact: true }).tap();
      await page.setViewportSize({ width: 1280, height: 840 });
      const lead = await page.getByTestId('select-finding-1').boundingBox();
      assert.ok(lead && lead.y + lead.height < 840, 'First finding action is in the desktop viewport');
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, 'report.png') });
      await page.locator('summary').filter({ hasText: 'Run details' }).click();
      const activationCheck = await page.evaluate(
        () => (window as unknown as { __testState: { userActivationOnStart: boolean } }).__testState
          .userActivationOnStart,
      );
      assert.equal(await page.evaluate(() => Reflect.get(window, '__testState').receivedInputs[0].mode), 'progression');
      assert.equal(await page.evaluate(() => Reflect.get(window, '__testState').receivedInputs[0].limits.maxFollowUps), 0);
      assert.equal(activationCheck, true, 'Playtest activation must preserve userActivation');

      assert.match(
        await page.getByTestId('learned-controls-list').innerText(),
        /Arrow keys move the player tile/,
      );

      await page.getByTestId('select-finding-1').click();
      // Verify <video> sought to 0.70s (700ms) and paired frames loaded!
      await page.waitForFunction(() => {
        const video = document.querySelector('[data-testid="replay-video"]') as HTMLVideoElement | null;
        return Boolean(video && video.readyState >= 1 && Math.abs(video.currentTime - 0.7) < 0.2);
      });

      const framesLoaded = await page.evaluate(() => {
        const before = document.querySelector('[data-testid="replay-before-img"]') as HTMLImageElement | null;
        const after = document.querySelector('[data-testid="replay-after-img"]') as HTMLImageElement | null;
        return Boolean(before?.complete && before.naturalWidth > 0 && after?.complete && after.naturalWidth > 0);
      });
      assert.equal(framesLoaded, true, 'Before and after cited frames must load visibly');

      // Keyboard-select Finding #2 -> verify <video> seeks to 1.60s (1600ms)!
      const finding2Btn = page.getByTestId('select-finding-2');
      await finding2Btn.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => {
        const video = document.querySelector('[data-testid="replay-video"]') as HTMLVideoElement | null;
        return Boolean(video && video.readyState >= 1 && Math.abs(video.currentTime - 1.6) < 0.25);
      });

      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, 'desktop.png'), fullPage: true });
      }

      // Verify attempts are rendered beneath the consolidated report in real DOM geometry.
      await page.locator('summary').filter({ hasText: 'Recorded attempts' }).click();
      await page.getByRole('button', { name: /Move one tile right/ }).click();
      const geometry = await page.evaluate(() => {
        const reportRect = document
          .querySelector('[data-testid="consolidated-report-section"]')!
          .getBoundingClientRect();
        const attemptsRect = document
          .querySelector('[data-testid="attempts-section"]')!
          .getBoundingClientRect();
        return { reportBottom: reportRect.bottom, attemptsTop: attemptsRect.top };
      });
      assert.ok(
        geometry.attemptsTop >= geometry.reportBottom,
        'Individual attempt descriptions & outcomes must sit beneath the consolidated report',
      );
      const attemptsText = await page.getByTestId('attempts-section').innerText();
      assert.match(attemptsText, /Move one tile right/);
      assert.match(attemptsText, /hazard and the loss screen appeared/);
      await page.getByRole('group', { name: 'Filter attempts by kind' }).getByRole('button', { name: /Discovery/ }).click();
      assert.equal(await page.getByRole('button', { name: /Move one tile right/ }).count(), 0);
      await page.locator('summary').filter({ hasText: 'Evidence details and downloads' }).click();

      // Verify real browser downloads of Replay Video, Before Frame, and Run JSON!
      const [videoDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('download-replay-video').click(),
      ]);
      const videoPath = path.join(tempDir, videoDownload.suggestedFilename());
      await videoDownload.saveAs(videoPath);
      assert.equal(readFileSync(videoPath).byteLength, recordedWebmBuffer.byteLength);

      const [frameDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('download-before-frame').click(),
      ]);
      const framePath = path.join(tempDir, frameDownload.suggestedFilename());
      await frameDownload.saveAs(framePath);
      assert.equal(readFileSync(framePath).byteLength, beforePngBuffer.byteLength);

      const [jsonDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('download-run-json').click(),
      ]);
      const jsonPath = path.join(tempDir, jsonDownload.suggestedFilename());
      await jsonDownload.saveAs(jsonPath);
      const savedJson = JSON.parse(readFileSync(jsonPath, 'utf8')) as RunRecord;
      assert.equal(savedJson.id, 'run_example');

      // Open an individual attempt directly, without a selected report finding.
      await finding2Btn.click();
      const filters = page.getByRole('group', { name: 'Filter attempts by kind' });
      await filters.getByRole('button', { name: /Scored/ }).click();
      const attempt = page.getByTestId('attempt-row-attempt_help');
      await attempt.getByRole('button').first().click();
      await attempt.getByRole('button', { name: 'Goal source' }).press('Enter');
      await attempt.getByRole('img', { name: 'Game screen that supplied the goal' }).waitFor();
      assert.equal(await attempt.locator('q').innerText(), 'Open Help');
      await attempt.getByRole('button', { name: 'Checkpoint frame' }).press('Enter');
      await attempt.getByRole('img', { name: 'Game screen at the recorded checkpoint' }).waitFor();
      await attempt.getByTestId('inspect-attempt-event-event_help_close').click();
      await attempt.getByTestId('replay-video').waitFor();
      assert.equal(await page.getByTestId('consolidated-report-section').locator('video').count(), 0);
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, 'narrow.png'), fullPage: true });
      }
    });
  } finally {
    await context.close();
  }
});

test('exercises Stop cancellation, strict local-only unavailability, cloud fallback, empty findings, and reopening a failed run to Retry Report', async () => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 820 }, hasTouch: true });

  try {
    await context.addInitScript(
      ({ examples, frameBase64 }) => {
        const savedMap = new Map<string, RunRecord>([
          [examples.failed.id, structuredClone(examples.failed)],
        ]);
        let startCount = 0;
        let retryCalls = 0;
        (window as unknown as { __retryCount: () => number }).__retryCount = () => retryCalls;

        window.__firstFiveController = {
          store: {
            async listRuns() {
              return [...savedMap.values()];
            },
            async loadRun(runId) {
              return savedMap.get(runId) ?? null;
            },
            async saveRun(run) {
              savedMap.set(run.id, structuredClone(run));
            },
          },
          evidence: {
            async evidenceUrl(runId, evidenceId) {
              return `/media/${runId}/${evidenceId}`;
            },
          },
          service: {
            async start(input, options) {
              startCount += 1;

              // Run #1: Cloud Frames OFF + local Nano unavailable -> fail-closed privacy state.
              if (startCount === 1) {
                options.onProgress?.({
                  device: { state: 'failed', message: 'On-device Gemini Nano unavailable.' },
                });
                const failedLocal: RunRecord = {
                  ...examples.setup,
                  id: 'run_local_blocked',
                  phase: 'failed',
                  metrics: { partial: false, requests: {}, computeSamples: 1, recentCompute: [], availableBytes: 850_000_000 },
                  input: {
                    gameUrl: input.gameUrl,
                    allowCloudFrames: false,
                  },
                  failure: {
                    stage: 'setup',
                    message: 'On-device model is unavailable. The screenshot was not sent to the cloud.',
                    retryable: false,
                  },
                };
                savedMap.set(failedLocal.id, failedLocal);
                options.onCheckpoint?.(failedLocal);
                return failedLocal;
              }

              // Run #2: Cloud Frames ON + cloud fallback + Stop cancellation.
              if (startCount === 2) {
                options.onProgress?.({
                  device: { state: 'unavailable' },
                  latestFrame: {
                    observation: {
                      id: 'observation_cancel_1',
                      frameId: 'evidence_cancel_1',
                      capturedAt: '2026-11-29T10:01:00.000Z',
                      width: 480,
                      height: 270,
                    },
                    evidence: {
                      id: 'evidence_cancel_1',
                      attemptId: 'attempt_move',
                      kind: 'frame',
                      mimeType: 'image/png',
                    },
                    image: { mimeType: 'image/png', base64: frameBase64 },
                  },
                  inference: {
                    route: 'device-preferred',
                    source: 'cloud',
                    durationMs: 530,
                    model: 'gemini-3.5-flash-lite',
                  },
                });
                options.onCheckpoint?.({
                  ...examples.scored,
                  id: 'run_cancel_case',
                  input: {
                    gameUrl: input.gameUrl,
                    allowCloudFrames: Boolean(input.allowCloudFrames),
                  },
                });

                await new Promise<void>((_resolve, reject) => {
                  options.signal.addEventListener(
                    'abort',
                    () => reject(new DOMException('Stopped by user', 'AbortError')),
                    { once: true },
                  );
                }).catch(() => {});

                const stoppedRun: RunRecord = {
                  ...examples.stopped,
                  id: 'run_cancel_case',
                  input: {
                    gameUrl: input.gameUrl,
                    allowCloudFrames: Boolean(input.allowCloudFrames),
                  },
                };
                savedMap.set(stoppedRun.id, stoppedRun);
                options.onCheckpoint?.(stoppedRun);
                return stoppedRun;
              }

              // Run #3: clean completed run with empty findings (`findings: []`) and ordinary loss.
              const cleanRun: RunRecord = {
                ...examples.completed,
                id: 'run_clean_case',
                input: {
                  gameUrl: input.gameUrl,
                  allowCloudFrames: Boolean(input.allowCloudFrames),
                },
                report: {
                  ...examples.completed.report!,
                  summary: 'Played all scenarios cleanly. Only ordinary hazard losses occurred.',
                  findings: [],
                  leads: [],
                },
              };
              savedMap.set(cleanRun.id, cleanRun);
              options.onCheckpoint?.(cleanRun);
              return cleanRun;
            },
            async regenerateBrief(runId, options) {
              const existing = savedMap.get(runId)!;
              const updated: RunRecord = { ...existing, revision: existing.revision + 1,
                report: { ...existing.report!, brief: {
                  tested: 'Used the movement keys.', issues: 'Help stayed open.', nextAction: 'Review the replay.',
                  source: 'device', inference: { source: 'device', route: 'device-preferred', durationMs: 120 },
                } } };
              savedMap.set(runId, updated);
              options.onCheckpoint?.(updated);
              return updated;
            },
            async retryReport(runId, options) {
              retryCalls += 1;
              const existing = savedMap.get(runId)!;
              const recovered: RunRecord = {
                ...examples.completed,
                id: existing.id,
                revision: existing.revision + 1,
              };
              savedMap.set(runId, recovered);
              options.onCheckpoint?.(recovered);
              return recovered;
            },
          },
        };
      },
      { examples: RUN_EXAMPLES, frameBase64: liveFrameBase64 },
    );

    const page = await context.newPage();
    await assertNoPageErrors(page, async () => {
      await page.goto(controllerBaseUrl, { waitUntil: 'networkidle' });

      // 1. Run #1: Cloud Frames OFF by explicit choice -> verify strict privacy unavailability notice & no retry on setup failure.
      await page.setViewportSize({ width: 375, height: 812 });
      await page.getByLabel('Game URL').fill('http://localhost:4173/tap-a');
      for (const name of ['Start playtest', 'Demonstrate play']) {
        const box = await page.getByRole('button', { name, exact: true }).boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= 375);
      }
      await page.locator('summary').filter({ hasText: 'Frame sharing' }).tap();
      await page.getByLabel('Share selected game frames with Cloud Gemini').uncheck();
      await page.getByRole('button', { name: 'Start playtest' }).tap();
      const setupAlert = page.getByTestId('failure-retry-banner');
      await setupAlert.waitFor({ state: 'visible' });
      assert.match(await setupAlert.innerText(), /screenshot was not sent to the cloud/i);
      assert.match(await setupAlert.innerText(), /22 GB/);
      assert.ok(await setupAlert.evaluate(el => el.scrollWidth <= el.clientWidth));
      assert.equal(await page.getByLabel('Game URL').inputValue(), 'http://localhost:4173/tap-a');
      assert.equal(await page.getByLabel('Share selected game frames with Cloud Gemini').isChecked(), false);
      assert.ok(await page.getByRole('button', { name: 'Start playtest' }).isEnabled());
      assert.equal(await page.getByTestId('retry-report-button').count(), 0);

      await page.getByRole('button', { name: 'New playtest' }).click();
      await page.locator('summary').filter({ hasText: 'Frame sharing' }).click();
      // 2. Run #2: Cloud Frames ON -> verify SDK-reported cloud fallback + Stop cancellation via keyboard!
      assert.equal(await page.getByLabel('Share selected game frames with Cloud Gemini').isChecked(), true);
      await demonstrateAndStart(page);
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="actual-inference-source"]')
          ?.textContent?.includes('Cloud (gemini-3.5-flash-lite)'),
      );

      const stopBtn = page.getByTestId('stop-button');
      await stopBtn.focus();
      await page.keyboard.press('Space');
      await page.getByTestId('stopped-banner').waitFor({ state: 'visible' });
      assert.match(await page.getByTestId('run-phase-badge').innerText(), /Stopped/);
      await page.locator('summary').filter({ hasText: 'Recorded attempts' }).click();
      await page.getByRole('button', { name: /Move one tile right/ }).click();
      assert.match(await page.getByTestId('attempts-section').innerText(), /Stopped after the first input/);
      await page.getByRole('button', { name: 'New playtest' }).click();

      // 3. Run #3: Clean completed run -> verify Empty Findings state (`findings: []`).
      await demonstrateAndStart(page);
      await page.getByTestId('empty-findings').waitFor({ state: 'visible' });
      assert.match(await page.getByTestId('empty-findings').innerText(), /No reproducible defects found/);

      const brief = page.getByTestId('report-brief');
      assert.match(await brief.innerText(), /What was tested[\s\S]+Bugs and unusual results[\s\S]+Next action/);
      const summarize = brief.getByRole('button', { name: 'Summarize on device' });
      await summarize.focus();
      await page.keyboard.press('Enter');
      await brief.getByText('Summarized on device', { exact: true }).waitFor();
      assert.match(await brief.innerText(), /Review the replay/);

      const playCoverage = page.locator('summary').filter({ hasText: 'Gameplay coverage' });
      await playCoverage.focus();
      await page.keyboard.press('Enter');
      await page.getByText(/2 of 3 sessions with a recorded outcome/).waitFor();
      await page.locator('summary').filter({ hasText: 'Questions answered' }).press('Enter');
      const unplayed = page.getByRole('listitem').filter({ hasText: 'Move one tile right.' });
      assert.match(await unplayed.innerText(), /untested/i);
      assert.equal(await unplayed.getByRole('button').count(), 0, 'a missing input cannot have a verified replay');
      const inconclusive = page.getByRole('listitem').filter({ hasText: 'Open Help and click Close.' });
      assert.match(await inconclusive.innerText(), /inconclusive/i);

      // 4. Reopen saved failed run (`run_example`) and click Retry Report!
      const savedSelect = page.getByLabel('Recent runs');
      await savedSelect.selectOption('run_example');
      await page.getByTestId('failure-retry-banner').waitFor({ state: 'visible' });
      assert.match(
        await page.getByTestId('failure-retry-banner').innerText(),
        /Cloud request timed out/,
      );

      await page.getByTestId('retry-report-button').click();
      await page.waitForFunction(() => {
        const badge = document.querySelector('[data-testid="run-phase-badge"]');
        return badge?.textContent?.includes('Completed');
      });
      const retryCount = await page.evaluate(
        () => (window as unknown as { __retryCount: () => number }).__retryCount(),
      );
      assert.equal(retryCount, 1);

      await page.getByTestId('select-finding-1').click();
      // Verify retried report sought replay video to cited offset (1.0s)!
      await page.waitForFunction(() => {
        const video = document.querySelector('[data-testid="replay-video"]') as HTMLVideoElement | null;
        return Boolean(video && video.readyState >= 1 && Math.abs(video.currentTime - 1.0) < 0.2);
      });
    });
  } finally {
    await context.close();
  }
});

test('Retry Report prepares the reopened player from the click and plays the reserved follow-up once', {
  timeout: 120_000,
}, async () => {
  const checkpoint = structuredClone(RUN_EXAMPLES['follow-up']);
  checkpoint.revision = 0;
  checkpoint.input.gameUrl = new URL('tests/fixtures/mouse-working/index.html?seed=1', controllerBaseUrl).href;
  // Historical snapshots may have no frame-sharing field.
  Reflect.deleteProperty(checkpoint.input, 'allowCloudFrames');
  assert.equal(checkpoint.followUp.status, 'requested');
  const { attemptId } = checkpoint.followUp.request;
  const root = path.join(tempDir, 'reopened');
  const runs = path.join(root, 'runs');
  const store = new LocalRunStore(runs);
  try {
    await store.saveRun(checkpoint, null);
    const url = new URL('tests/e2e/boot.html', controllerBaseUrl);
    url.searchParams.set('runId', checkpoint.id);
    url.searchParams.set('actionDelayMs', '140');
    const session = await launchController({ controllerUrl: url.href, root, headless: true });
    try {
      const { page } = session;
      const retry = page.getByTestId('retry-report-button');
      await retry.waitFor();
      // Only the inference adapter is doubled. Each successful preparation needs
      // a user gesture, as Chrome requires when creating a new local session.
      await page.evaluate(() => {
        const inference = window.__firstFiveController!.inference!;
        const prepare = inference.prepareDevice.bind(inference);
        let calls = 0;
        inference.prepareDevice = (publish, signal) => {
          if (!navigator.userActivation.isActive) throw new Error('Missing user activation.');
          if (++calls === 1) throw new Error('Local model download interrupted.');
          return prepare(publish, signal);
        };
      });
      await retry.click();
      await page.getByTestId('failure-retry-banner').getByText(/Local model download interrupted/).first().waitFor();
      const afterFailure = await store.loadRun(checkpoint.id);
      assert.deepEqual(afterFailure?.followUp, checkpoint.followUp);
      assert.deepEqual(afterFailure?.attempts, checkpoint.attempts);
      assert.ok(!readdirSync(runs).includes(checkpoint.id), 'setup failure opened no game context');

      await retry.focus();
      await page.keyboard.press('Enter');
      await page.getByTestId('consolidated-report-section').waitFor();
      const played = await store.loadRun(checkpoint.id);
      assert.equal(played?.phase, 'completed');
      assert.equal(played.input.allowCloudFrames, false);
      assert.equal(played.followUp.status, 'completed');
      assert.deepEqual(played.attempts.map(a => a.id), [...checkpoint.attempts.map(a => a.id), attemptId]);
      const attempt = played.attempts.at(-1)!;
      const firstClick = attempt.events[0];
      assert.equal(firstClick?.result, 'applied');
      assert.equal(firstClick.action.type, 'click');
      assert.equal(firstClick.inference.source, 'device');
      assert.match(firstClick.observedChange ?? '', /Help dialog closed and the tiles became visible/i);
      assert.deepEqual(readdirSync(path.join(runs, checkpoint.id)).filter(name => name.endsWith('.jsonl')),
        [attemptId + '.jsonl']);
      const state = await page.evaluate(() => Reflect.get(window, '__fakeInferenceState') as FakeInferenceState);
      assert.equal(state.cloudFrameRequests, 0);
      assert.equal(state.cloudOnlyCalls, 1, 'only synthesis calls the cloud on this saved request');
    } finally {
      await session.close();
    }
  } finally {
    store.close();
  }
});

test('Retry report preserves an interrupted follow-up and synthesizes without opening the game again', async () => {
  const run = structuredClone(RUN_EXAMPLES['follow-up']);
  run.revision = 0;
  run.input.allowCloudFrames = false;
  const partial = structuredClone(RUN_EXAMPLES.reporting.attempts.at(-1)!);
  delete partial.outcome;
  run.attempts.push(partial);
  const root = path.join(tempDir, 'interrupted-follow-up');
  const store = new LocalRunStore(path.join(root, 'runs'));
  try {
    await store.saveRun(run, null);
    const url = new URL('tests/e2e/boot.html', controllerBaseUrl);
    url.searchParams.set('runId', run.id);
    const session = await launchController({ controllerUrl: url.href, root, headless: true });
    try {
      const { page } = session;
      await page.getByTestId('retry-report-button').press('Enter');
      await page.getByTestId('consolidated-report-section').waitFor();
      const saved = await store.loadRun(run.id);
      assert.equal(saved?.phase, 'completed');
      assert.deepEqual(saved.attempts.slice(0, -1), run.attempts.slice(0, -1));
      const { outcome, ...retained } = saved.attempts.at(-1)!;
      assert.deepEqual(retained, partial);
      assert.equal(outcome?.stopReason, 'cancelled');
      assert.equal(saved.report?.coverage.followUpAttempts, 1);
      assert.ok(saved.report?.limitations.some(line => /interrupted.*unverified/.test(line)));
      assert.ok(!readdirSync(path.join(root, 'runs')).includes(run.id), 'report recovery opened no game');
    } finally { await session.close(); }
  } finally { store.close(); }
});

test('desktop controls keep labels and disclosure icons clear of their edges', async () => {
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
  try {
    await page.addInitScript(run => { window.__firstFiveController = { initialRun: run }; }, RUN_EXAMPLES.completed);
    await page.goto(controllerBaseUrl);
    const evidence = page.getByTestId('select-finding-1');
    await evidence.waitFor();

    for (const fontSize of [16, 24]) {
      await page.evaluate(size => { document.documentElement.style.fontSize = size + 'px'; }, fontSize);
      const select = page.getByRole('combobox', { name: 'Recent runs' });
      const insets = await select.evaluate(el => {
        const box = el.getBoundingClientRect();
        const arrow = el.parentElement!.querySelector('.ff-select-arrow')!.getBoundingClientRect();
        const textEnd = box.right - parseFloat(getComputedStyle(el).paddingRight);
        return [box.right - arrow.right, arrow.top - box.top, box.bottom - arrow.bottom, arrow.left - textEnd];
      });
      assert.ok(insets.every(gap => gap >= 8), 'Saved run arrow clears the label and select border');
      const labelInset = await evidence.evaluate(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const text = range.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return Math.min(text.left - box.left, box.right - text.right, text.top - box.top, box.bottom - text.bottom);
      });
      assert.ok(labelInset >= 6, 'Evidence label has breathing room inside its focusable area');
      const summary = page.locator('summary').filter({ hasText: 'Recorded attempts' });
      await summary.focus();
      const row = await summary.evaluate(el => {
        const style = getComputedStyle(el);
        const count = el.querySelector('span')!.getBoundingClientRect();
        return [parseFloat(style.paddingInlineStart), el.getBoundingClientRect().right - count.right];
      });
      assert.ok(row.every(gap => gap >= 10), 'The disclosure marker and trailing count have inset space');
      await summary.press('Enter');
      await page.getByTestId('attempts-section').waitFor({ state: 'visible' });
      await summary.press('Enter');
      await page.getByTestId('attempts-section').waitFor({ state: 'hidden' });
    }
  } finally {
    await page.close();
  }
});

test('manage history selects, confirms and permanently deletes runs on desktop and mobile', async () => {
  for (const width of [1100, 375]) {
    const root = path.join(tempDir, 'history-' + width);
    const store = new LocalRunStore(path.join(root, 'runs'));
    try {
      const ids = ['run_first', 'run_second', 'run_keep'] as const;
      for (const id of ids) {
        const run = structuredClone(RUN_EXAMPLES.completed);
        run.input.gameUrl = `https://games.test/${id}`;
        await store.saveRun({ ...run, id, revision: 0 }, null);
      }
      const url = new URL(controllerBaseUrl);
      url.searchParams.set('runId', width === 375 ? ids[2] : ids[0]);
      const session = await launchController({ controllerUrl: url.href, root, headless: true });
      try {
        const page = session.page;
        await page.setViewportSize({ width, height: 720 });
        await page.getByRole('heading', { name: 'Playtest report' }).waitFor();
        const manage = page.getByRole('button', { name: 'Manage history' });
        await manage.press('Enter');
        const history = page.getByRole('dialog', { name: 'Run history', exact: true });
        const all = history.getByRole('checkbox', { name: 'Select all' });
        const remove = history.getByRole('button', { name: 'Delete selected' });
        assert.ok(await remove.isDisabled());
        await all.press('Space');
        await history.getByRole('checkbox', { name: /run_keep/ }).press('Space');
        assert.equal(await all.evaluate(el => (el as HTMLInputElement).indeterminate), true);
        await remove.press('Enter');
        const confirmation = page.getByRole('dialog', { name: 'Delete 2 runs?' });
        assert.ok(await confirmation.getByRole('button', { name: 'Cancel' }).evaluate(el => el === document.activeElement));
        await page.keyboard.press('Escape');
        await history.getByText('2 selected').waitFor();
        assert.ok(await remove.evaluate(el => el === document.activeElement));
        assert.equal((await store.listRuns()).length, 3);
        assert.ok(await history.evaluate(el => el.scrollWidth <= el.clientWidth));
        await remove.click();
        await confirmation.getByRole('button', { name: 'Delete 2 runs' }).click();
        await history.getByText('Deleted 2 runs.').waitFor();
        await page.keyboard.press('Escape');
        await page.getByRole('heading', { name: width === 375 ? 'Playtest report' : 'New playtest' }).waitFor();
        await page.reload();
        await page.getByLabel('Recent runs').selectOption(ids[2]);
        await manage.click();
        await all.check();
        await remove.click();
        await page.getByRole('button', { name: 'Delete 1 run', exact: true }).click();
        await history.getByText('No saved runs.').waitFor();
        await history.getByRole('button', { name: 'Close' }).click();
        assert.deepEqual(await store.listRuns(), []);
        assert.ok(await manage.evaluate(el => el === document.activeElement));
      } finally { await session.close(); }
    } finally { store.close(); }
  }
});

test('run history shows loading, retries an unavailable store, and keeps selection after a failed delete', async () => {
  const page = await browser.newPage();
  try {
    await page.addInitScript(run => {
      let listed = false;
      window.__firstFiveController = { store: {
        async listRuns() { throw new Error('History requested whole checkpoints'); },
        async listRunSummaries() {
          if (listed) return [{ id: run.id, revision: run.revision, phase: run.phase, updatedAt: run.updatedAt,
            gameUrl: run.input.gameUrl, hasReport: true, endedEarly: false }];
          // StrictMode can start more than one initial read.
          await new Promise<void>(resolve => window.addEventListener('release-history', () => resolve(), { once: true }));
          listed = true;
          throw new Error('Store unavailable');
        },
        async saveRun() {}, async loadRun() { return run; },
        async deleteRuns() { throw new Error('Could not write to the run store.'); },
      } };
    }, RUN_EXAMPLES.completed);
    await page.goto(controllerBaseUrl);
    await page.getByRole('button', { name: 'Manage history' }).click();
    await page.getByText('Loading runs…').waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('release-history')));
    await page.getByText('Could not load run history.').waitFor();
    await page.getByRole('button', { name: 'Retry' }).click();
    const all = page.getByRole('checkbox', { name: 'Select all' });
    await all.check();
    await page.getByRole('button', { name: 'Delete selected' }).click();
    await page.getByRole('button', { name: 'Delete 1 run', exact: true }).click();
    await page.getByText('Could not write to the run store.').waitFor();
    assert.ok(await all.isChecked());
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByLabel('Recent runs').selectOption(RUN_EXAMPLES.completed.id);
    await page.getByRole('heading', { name: 'Playtest report' }).waitFor();
  } finally { await page.close(); }
});

test('Decision 2 settings disclose the selected rate and private play removes the cloud selector', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, hasTouch: true });
  try {
    const sample = structuredClone(RUN_EXAMPLES.completed);
    sample.metrics = { partial: false, computeSamples: 0, recentCompute: [], requests: {},
      decisions: { selected: 2, review: 1, unavailable: 1, inputTokens: 12345, metered: 3 } };
    await page.addInitScript(run => {
      window.__firstFiveController = { service: {
        decisionsEnabled: true,
        async start(input) {
          return { ...run, input: { ...run.input, decisionIntervalMs: input.decisionIntervalMs } };
        },
        async retryReport() { throw Error('Unexpected retry'); },
      } };
    }, sample);
    await page.goto(controllerBaseUrl);
    const disclosure = page.getByTestId('cloud-frame-disclosure');
    await disclosure.waitFor();
    assert.match(await disclosure.innerText(), /two screenshots/);
    await page.locator('summary').filter({ hasText: 'Frame sharing' }).press('Enter');
    const interval = page.getByRole('combobox', { name: 'Gemini Decision 2' });
    assert.equal(await interval.inputValue(), '500');
    await page.getByLabel('Share selected game frames with Cloud Gemini').press('Tab');
    assert.ok(await interval.evaluate(el => el === document.activeElement));
    await interval.selectOption('off');
    assert.match(await disclosure.innerText(), /fallback play/);
    await page.setViewportSize({ width: 375, height: 812 });
    await interval.selectOption('1000');
    assert.match(await disclosure.innerText(), /one screenshot/);
    const sharing = page.getByLabel('Share selected game frames with Cloud Gemini');
    await sharing.tap();
    assert.equal(await interval.count(), 0);
    assert.match(await disclosure.innerText(), /stay on this device/);
    await sharing.tap();
    assert.equal(await interval.inputValue(), '1000');
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    await page.getByLabel('Game URL').fill('https://example.org/game');
    await page.getByTestId('playtest-button').press('Enter');
    await page.getByRole('button', { name: 'Metrics', exact: true }).tap();
    await page.locator('summary').filter({ hasText: 'Gemini Decision 2' }).press('Enter');
    await page.getByText('US$0.0012').waitFor();
    assert.ok(await page.getByText(/3 of 4 requests/).isVisible());
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
  } finally { await page.close(); }
});

test('Decision 2 steers a Chrome game from successive frames through the trusted bridge', async t => {
  const frames: string[] = [];
  const fake = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    const { input, questions } = JSON.parse(String(init.body));
    frames.push(input[1].data);
    const direction = frames.length === 1 ? 'ArrowLeft' : 'ArrowRight';
    const choice = Object.keys(questions.next_action.criteria).find(key => questions.next_action.criteria[key] === 'Press ' + direction);
    return Response.json({ answers: {
      next_action: { type: 'choice', choice, confidence: 0.9 },
      scene: { type: 'choice', choice: 'playing', confidence: 0.95 },
    }, usage: { total_input_tokens: 800 } });
  });
  const session = await launchController({ controllerUrl: controllerBaseUrl, root: path.join(tempDir, 'decisions'),
    headless: true, decisionsApiKey: 'test-credential' });
  fake.mock.restore();
  try {
    const saved = await session.page.evaluate(async ({ root, run }) => {
      const { playAttempt } = await import(root + 'src/campaign/attempt.ts') as typeof import('../../src/campaign/attempt.ts');
      const { getDefaultBridgeClient } = await import(root + 'src/controller/bridge.ts') as typeof import('../../src/controller/bridge.ts');
      const { withRunMetrics } = await import(root + 'src/controller/metrics.ts') as typeof import('../../src/controller/metrics.ts');
      const { FirebaseInferenceAdapter } = await import(root + 'src/inference/adapter.ts') as typeof import('../../src/inference/adapter.ts');
      const bridge = getDefaultBridgeClient()!;
      const adapter = new FirebaseInferenceAdapter({ config: { apiKey: '', appId: '', projectId: '', authDomain: '' }, decisions: bridge });
      const scenario = { id: 'scenario_keys', kind: 'discovery', description: 'Follow the directions', observableOutcome: 'The display changes' } as const;
      run.scenarios = [scenario];
      run.input = { mode: 'progression', allowCloudFrames: true, decisionIntervalMs: 500, gameUrl: root + 'decision-game' };
      run.limits.maxDecisionsPerAttempt = 2;
      return withRunMetrics(bridge, adapter, { signal: new AbortController().signal }, async (runner, inference, options) => {
        const attempt = await playAttempt(runner, inference, run, scenario, {
          id: 'attempt_keys', scenarioId: scenario.id, startedAt: new Date().toISOString(),
          events: [], observations: [], evidence: [], decisions: 0,
        }, run.limits, options);
        const result = { ...run, attempts: [attempt] };
        await runner.saveRun(result, null);
        return result;
      }, 'start');
    }, { root: controllerBaseUrl, run: RUN_EXAMPLES.setup });
    const attempt = saved.attempts[0]!;
    assert.equal(attempt.outcome?.stopReason, 'decision-limit', attempt.outcome?.observedOutcome);
    assert.deepEqual(attempt.events.map(e => e.action.type === 'key' && e.action.key), ['ArrowLeft', 'ArrowRight']);
    assert.ok(attempt.events.every(e => e.result === 'applied' && e.afterObservationId && e.inference.playMode === 'decision'));
    assert.equal(frames.length, 2);
    assert.notEqual(frames[0], frames[1]);
    assert.ok(Date.parse(attempt.observations[1]!.capturedAt) - Date.parse(attempt.observations[0]!.capturedAt) >= 475);
    assert.equal(saved.metrics?.requests.play?.cloud, 2);
    assert.deepEqual(saved.metrics?.decisions, { selected: 2, review: 0, unavailable: 0, metered: 2, inputTokens: 1600 });
    assert.doesNotMatch(JSON.stringify(saved), /test-credential/);
  } finally { await session.close(); }
});

test('portable tests reject invalid imports, isolate consent and retain evidence across conditions and retests', { timeout: 40_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 }, hasTouch: true, reducedMotion: 'reduce' });
  page.setDefaultTimeout(5_000);
  const spec = { schema: 'TestSpec', version: 1, testId: 'overlay', revision: 1,
    question: 'Can a player open Help?', milestones: [
      { id: 'help', evidence: 'input-effect', condition: 'Help is open', visibleText: 'Help' },
    ], hint: { conditionId: 'guided', afterMs: 0, text: 'Try the menu.' } };
  const sample = structuredClone(RUN_EXAMPLES.setup);
  sample.phase = 'completed';
  sample.attempts = structuredClone(RUN_EXAMPLES.completed.attempts.filter(a => a.events.length));
  for (const [i, attempt] of sample.attempts.entries()) {
    const scenario = RUN_EXAMPLES.completed.scenarios.find(s => s.id === attempt.scenarioId)!;
    sample.scenarios.push({ ...scenario, kind: 'scored', conditionId: i ? 'guided' : 'unaided' });
    const [before, after] = attempt.observations;
    Object.assign(before!, { playMs: 0, captions: ['Game screen'] });
    Object.assign(after!, { playMs: 700, captions: ['Help', 'PRIVATE CAPTION'] });
    attempt.trial = { startupMs: 250, elapsedMs: 950, startObservationId: before!.id, inputs: 1, milestones: [],
      ...(i && { hint: { eligibleMs: 0, deliveredMs: 0 } }) };
    attempt.events[0]!.videoOffsetMs = i ? 1600 : 700;
  }
  try {
    await page.addInitScript(run => {
      window.__firstFiveController = {
        service: {
          async start(input) {
            if (!navigator.userActivation.isActive) throw Error('Lost user activation');
            const { limits, ...settings } = input;
            return { ...run, id: `run_${input.portable!.request.requestId}`,
              input: { ...settings, allowCloudFrames: !!input.allowCloudFrames }, limits: { ...run.limits, ...limits } };
          },
          async retryReport() { throw Error('Unexpected retry'); },
        },
        evidence: { async evidenceUrl(_run, id) {
          if (id.endsWith('repeat_video')) throw Error('Missing clip');
          return '/media/' + id;
        } },
      };
    }, sample);
    await page.goto(controllerBaseUrl);
    await page.getByRole('button', { name: 'Portable test' }).press('Enter');
    const url = page.getByLabel('Game URL');
    await url.fill('https://example.org/game?private=secret');
    const upload = page.getByLabel('Import test');
    const file = (content: string) => ({ name: 'test.json', mimeType: 'application/json', buffer: Buffer.from(content) });
    await upload.setInputFiles(file('{"schema":1,"schema":2}'));
    await page.getByRole('alert').filter({ hasText: 'Duplicate' }).waitFor();
    assert.ok(await page.getByTestId('playtest-button').isDisabled());
    await upload.setInputFiles(file(JSON.stringify(spec)));
    await page.getByText(spec.question, { exact: true }).waitFor();
    await page.locator('summary').filter({ hasText: 'Preview test' }).press('Enter');
    const [testDownload] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download test' }).press('Enter')]);
    assert.deepEqual(JSON.parse(readFileSync(await testDownload.path(), 'utf8')), spec);
    await page.locator('summary').filter({ hasText: 'Preview test' }).press('Enter');
    await page.getByRole('combobox', { name: 'Condition', exact: true }).selectOption('both');
    await page.locator('summary').filter({ hasText: 'Play limits' }).press('Enter');
    const plays = page.getByLabel('Plays per condition');
    assert.equal(await plays.inputValue(), '5');
    await plays.fill('1');
    assert.match(await page.locator('summary').filter({ hasText: 'Play limits' }).innerText(), /2 plays/);
    await page.setViewportSize({ width: 360, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByTestId('playtest-button').press('Enter');
    await page.getByRole('region', { name: 'Study results' }).waitFor();
    for (const condition of ['unaided', 'guided']) {
      const group = page.getByRole('region', { name: condition, exact: true });
      await group.locator('summary').press('Enter');
      await group.getByRole('button', { name: /Play 1/ }).press('Enter');
      const replay = group.getByTestId('evidence-replay-panel');
      const first = replay.getByTestId('replay-before-img');
      await first.waitFor();
      assert.equal(await first.getAttribute('src'), '/media/evidence_help' + (condition === 'guided' ? '_repeat' : '') + '_before');
      if (condition === 'guided') {
        await replay.getByText('Recording unavailable.').waitFor();
        assert.equal(await page.getByTestId('replay-video').count(), 0);
        assert.ok(await replay.getByTestId('replay-after-img').isVisible());
      } else {
        await replay.getByRole('button', { name: 'Go to input' }).press('Enter');
        await page.waitForFunction(() => Math.abs((document.querySelector('video')?.currentTime ?? 0) - 0.7) < 0.1);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await page.locator('summary').filter({ hasText: 'Preview results' }).tap();
    const [results] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download results' }).tap()]);
    const json = readFileSync(await results.path(), 'utf8');
    assert.doesNotMatch(json, /example\.org|private=secret|PRIVATE CAPTION/);
    const bundle = JSON.parse(json);
    assert.deepEqual(bundle.request.permissions, { cloudFrames: false, cloudText: false });
    assert.equal(bundle.attempts.length, 2);
    await page.getByRole('button', { name: 'Retest' }).tap();
    await url.waitFor();
    assert.ok(await url.evaluate(el => el === document.activeElement));
    await url.fill('https://example.org/changed');
    await page.getByLabel('Build label').fill('second');
    await page.getByTestId('playtest-button').tap();
    await page.locator('summary').filter({ hasText: 'Preview results' }).tap();
    await page.getByRole('button', { name: 'Download results' }).waitFor();
    const next = JSON.parse(await page.locator('pre:visible').innerText());
    assert.equal(next.request.testDigest, bundle.request.testDigest);
    assert.notEqual(next.request.requestId, bundle.request.requestId);
    assert.equal(next.request.build.id, 'second');
    await page.getByRole('button', { name: 'Retest' }).tap();
    await page.locator('summary').filter({ hasText: 'Edit test' }).tap();
    await page.getByLabel('Test JSON').fill(JSON.stringify({ ...spec, playerBrief: 'Try the controls.' }));
    await page.getByText(/Revision 2/).waitFor();
    await page.getByText('Directed play · Try the controls.', { exact: true }).waitFor();
  } finally { await page.close(); }
});

test('disabling text prevents Decision 2 and follow-ups even when frame permission stays checked', async () => {
  const page = await browser.newPage();
  try {
    await page.addInitScript(() => {
      window.__firstFiveController = { service: {
        decisionsEnabled: true,
        async start(input) {
          sessionStorage.setItem('submitted', JSON.stringify(input));
          throw Error('No local model');
        },
        async retryReport() { throw Error('Unexpected retry'); },
      } };
    });
    await page.goto(controllerBaseUrl);
    await page.getByLabel('Game URL').fill('https://example.org/game');
    await page.locator('summary').filter({ hasText: 'Frame sharing' }).press('Enter');
    await page.getByLabel('Share gameplay text with Cloud Gemini').press('Space');
    assert.equal(await page.getByLabel('Gemini Decision 2').count(), 0);
    assert.match(await page.getByTestId('cloud-frame-disclosure').innerText(), /On-device play only/);
    await page.getByTestId('playtest-button').press('Enter');
    await page.getByText('No local model').waitFor();
    const submitted = await page.evaluate(() => JSON.parse(sessionStorage.getItem('submitted')!));
    assert.equal(submitted.allowCloudText, false);
    assert.equal(submitted.allowCloudFrames, true);
    assert.equal(submitted.decisionIntervalMs, undefined);
    assert.equal(submitted.limits.maxFollowUps, 0);
  } finally { await page.close(); }
});

/** Replace fresh record IDs with their positions, preserving each citation's
 * relationship to the applied input and both of its owned observations. */
function portableOutcome(bundle: EvidenceBundle) {
  return {
    testDigest: bundle.request.testDigest, limits: bundle.request.limits, permissions: bundle.request.permissions,
    results: summarizeEvidence(bundle),
    trials: bundle.attempts.map(a => {
      const frame = (id?: string) => a.observations.findIndex(o => o.id === id);
      return {
        conditionId: a.conditionId, stop: a.stopReason, decisions: a.decisions, inputs: a.inputs,
        observations: a.observations.map(o => ({ captions: o.captions, build: o.gameVersion })),
        actions: a.events.map(e => ({ action: e.action, result: e.result, source: e.source, decision: e.decisionNumber,
          before: frame(e.beforeObservationId), after: frame(e.afterObservationId) })),
        milestones: a.milestones.map(m => ({ id: m.id, quote: m.quote, observation: frame(m.observationId),
          event: a.events.findIndex(e => e.id === m.eventId) })),
      };
    }),
  };
}

test('private controller and CLI trials agree on effects, citations and input budgets in fresh stores', { timeout: 90_000 }, async () => {
  const root = path.join(tempDir, 'portable-run');
  const url = new URL('tests/e2e/boot.html', controllerBaseUrl);
  const session = await launchController({ controllerUrl: url.href, root, headless: true });
  try {
    const { page } = session;
    await page.getByRole('button', { name: 'Portable test' }).press('Enter');
    await page.getByLabel('Game URL').fill(new URL('/beacon', controllerBaseUrl).href);
    await page.locator('summary').filter({ hasText: 'Play limits' }).press('Enter');
    await page.getByLabel('Plays per condition').fill('1');
    await page.getByLabel('Inputs', { exact: true }).fill('1');
    await page.getByTestId('playtest-button').press('Enter');
    await page.getByRole('region', { name: 'Study results' }).waitFor();
    await page.locator('summary').filter({ hasText: 'Preview results' }).press('Enter');
    await page.getByRole('button', { name: 'Download results' }).waitFor();
    const exported = JSON.parse(await page.locator('pre:visible').innerText());
    const store = new LocalRunStore(path.join(root, 'runs'));
    try {
      const saved = await store.loadRun(exported.runId);
      assert.equal(saved?.phase, 'completed');
      assert.equal(saved.limits.maxInputsPerAttempt, 1);
      assert.equal(saved.attempts.length, 1);
      assert.equal(saved.attempts[0]?.outcome?.stopReason, 'input-limit', saved.attempts[0]?.outcome?.observedOutcome);
      assert.equal(saved.attempts[0]?.events[0]?.result, 'applied');
      assert.equal(exported.attempts[0].events[0].id, saved.attempts[0].events[0].id);
      const state = await page.evaluate(() => Reflect.get(window, '__fakeInferenceState') as FakeInferenceState);
      assert.equal(state.cloudFrameRequests + state.cloudOnlyCalls + state.reportCalls, 0);
      const interactive = await verifyEvidenceBundle(exported);
      assert.equal(summarizeEvidence(interactive)[0]?.successes, 1);
      assert.equal(interactive.attempts[0]!.milestones[1]!.eventId, saved.attempts[0]!.events[0]!.id);

      const assignment = saved.input.portable!;
      const adapter = path.join(tempDir, 'paired-player.mjs');
      const testFile = path.join(tempDir, 'paired-test.json');
      const requestFile = path.join(tempDir, 'paired-request.json');
      const fake = new URL('../e2e/fake-inference.ts', import.meta.url).href;
      await writeFile(adapter, `import { createFakeInference } from ${JSON.stringify(fake)};
        export default createFakeInference({ actionDelayMs: 180 }).inference;`);
      await writeFile(testFile, JSON.stringify(assignment.test));
      await writeFile(requestFile, JSON.stringify({ ...assignment.request,
        player: { ...assignment.request.player, route: 'adapter' } }));
      const cli = (...args: string[]) => promisify(execFile)(process.execPath, ['bin/first-five.ts', ...args], {
        cwd: repoRoot, env: { ...process.env, FIRST_FIVE_HOME: path.join(tempDir, 'portable-cli') },
      });
      await cli('run', testFile, requestFile, '--adapter', adapter);
      const { stdout } = await cli('export', saved.id);
      const unattended = await verifyEvidenceBundle(JSON.parse(stdout));
      assert.notEqual(unattended.attempts[0]!.id, interactive.attempts[0]!.id);
      assert.deepEqual(portableOutcome(unattended), portableOutcome(interactive));
    } finally { store.close(); }
  } finally { await session.close(); }
});
