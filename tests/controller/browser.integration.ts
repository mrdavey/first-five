import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { createServer as createViteServer } from 'vite';
import type { ViteDevServer } from 'vite';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { launchController } from '../../src/runner/launcher.ts';
import { LocalRunStore } from '../../src/runner/storage.ts';
import type { FakeInferenceState } from '../e2e/fake-inference.ts';
import type { RunRecord } from '../../src/contracts/index.ts';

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

function buildMultiFindingCompletedRun(): RunRecord {
  const cloned = structuredClone(RUN_EXAMPLES.completed);
  const firstAttempt = cloned.attempts.find((a) => a.id === 'attempt_help');
  if (firstAttempt?.events[0]) {
    firstAttempt.events[0].videoOffsetMs = 700;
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
  const screenshotDir = process.env.FIRST_FIVE_CAPTURE_SCREENSHOTS_DIR ?? '';
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 840 },
    acceptDownloads: true,
  });

  try {
    await context.addInitScript(
      ({ sample, frameBase64 }) => {
        const state = {
          userActivationOnStart: false,
          receivedInputs: [] as unknown[],
        };
        (window as unknown as { __testState: typeof state }).__testState = state;

        window.__firstFiveController = {
          evidence: {
            async evidenceUrl(runId, evidenceId) {
              return `/media/${runId}/${evidenceId}`;
            },
          },
          service: {
            async start(input, options) {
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
              options.onCheckpoint?.(inFlight);
              await new Promise((r) => setTimeout(r, 80));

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

      // Check desktop two-column layout & zero horizontal overflow.
      const desktopMetrics = await page.evaluate(() => {
        const workspace = document.querySelector('.ff-workspace')!;
        const cols = getComputedStyle(workspace).gridTemplateColumns.split(' ').length;
        return {
          cols,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.equal(desktopMetrics.cols, 2, 'Desktop layout should render 2 workspace columns');
      assert.equal(desktopMetrics.overflow, false, 'Desktop layout must not overflow horizontally');

      // Verify invalid URL validation rejects bad input before calling PlaytestService.
      const urlInput = page.getByLabel('Game URL');
      await urlInput.fill('ftp://invalid-game-url');
      await page.getByTestId('playtest-button').click();
      await page.getByTestId('form-error').waitFor({ state: 'visible' });
      assert.match(await page.getByTestId('form-error').innerText(), /HTTP or HTTPS game URL/i);

      // Verify default cloud frame privacy disclosure BEFORE Playtest.
      const disclosureText = await page.getByTestId('cloud-frame-disclosure').innerText();
      assert.match(disclosureText, /Zero game frames will be sent to Cloud Gemini/);

      // Full keyboard flow: focus URL, enter valid URL, Tab through instructions, budget, cloud toggle, Playtest!
      await urlInput.fill('');
      await urlInput.focus();
      await page.keyboard.type('http://localhost:4173/tap-b');
      await page.keyboard.press('Tab'); // -> Controls & instructions
      await page.keyboard.type('Arrow keys move tile; click Help then Close.');
      await page.keyboard.press('Tab'); // -> Scored playtest scenarios
      await page.keyboard.press('Tab'); // -> Cloud frame sharing checkbox
      await page.keyboard.press('Space'); // Toggle ON
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="cloud-frame-disclosure"]')
          ?.textContent?.includes('Selected game frames may go to Cloud Gemini'),
      );
      await page.keyboard.press('Space'); // Toggle back OFF
      await page.keyboard.press('Tab'); // -> Playtest button

      const playtestFocused = await page.evaluate(
        () => document.activeElement?.getAttribute('data-testid') === 'playtest-button',
      );
      assert.equal(playtestFocused, true, 'Tab order must reach Playtest button cleanly');

      await page.keyboard.press('Enter');

      // Verify live frame, learned controls, current scenario, and SDK source appear.
      await page.getByTestId('latest-game-frame-img').waitFor({ state: 'visible' });
      await page.getByTestId('consolidated-report-section').waitFor({ state: 'visible' });

      const activationCheck = await page.evaluate(
        () => (window as unknown as { __testState: { userActivationOnStart: boolean } }).__testState
          .userActivationOnStart,
      );
      assert.equal(activationCheck, true, 'Playtest activation must preserve userActivation');

      assert.match(
        await page.getByTestId('learned-controls-list').innerText(),
        /Arrow keys move the player tile/,
      );

      // Finding #1 auto-selected -> verify <video> sought to 0.70s (700ms) and paired frames loaded!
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

      // Check narrow/mobile viewport (390x844): single column, zero horizontal overflow.
      await page.setViewportSize({ width: 390, height: 844 });
      const mobileMetrics = await page.evaluate(() => {
        const workspace = document.querySelector('.ff-workspace')!;
        const reportGrid = document.querySelector('.ff-report-grid')!;
        return {
          workspaceCols: getComputedStyle(workspace).gridTemplateColumns.split(' ').length,
          reportCols: getComputedStyle(reportGrid).gridTemplateColumns.split(' ').length,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.equal(mobileMetrics.workspaceCols, 1, 'Narrow workspace should collapse to 1 column');
      assert.equal(mobileMetrics.reportCols, 1, 'Narrow report grid should collapse to 1 column');
      assert.equal(mobileMetrics.overflow, false, 'Narrow layout must not overflow horizontally');

      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, 'narrow.png'), fullPage: true });
      }
    });
  } finally {
    await context.close();
  }
});

test('exercises Stop cancellation, strict local-only unavailability, cloud fallback, empty findings, and reopening a failed run to Retry Report', async () => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 820 } });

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

      // 1. Run #1: Cloud Frames OFF (default) -> verify strict privacy unavailability notice & no retry on setup failure.
      await page.getByLabel('Game URL').fill('http://localhost:4173/tap-a');
      await page.getByTestId('playtest-button').click();
      await page.getByTestId('fallback-notice').waitFor({ state: 'visible' });
      assert.match(
        await page.getByTestId('fallback-notice').innerText(),
        /never sent to Cloud Gemini/,
      );

      // 2. Run #2: Cloud Frames ON -> verify SDK-reported cloud fallback + Stop cancellation via keyboard!
      await page.getByLabel('Share selected game frames with Cloud Gemini').check();
      await page.getByTestId('playtest-button').click();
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
      assert.match(
        await page.getByTestId('attempts-section').innerText(),
        /Stopped after the first input/,
      );

      // 3. Run #3: Clean completed run -> verify Empty Findings state (`findings: []`).
      await page.getByTestId('playtest-button').click();
      await page.getByTestId('empty-findings').waitFor({ state: 'visible' });
      assert.match(await page.getByTestId('empty-findings').innerText(), /No reproducible defects found/);

      // 4. Reopen saved failed run (`run_example`) and click Retry Report!
      const savedSelect = page.getByLabel('Saved runs');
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
  checkpoint.input.allowCloudFrames = false;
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
