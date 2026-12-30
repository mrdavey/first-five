/**
 * Browser-side probe. Loaded as a Vite module from probe.html; the only entry
 * point is a real click on #start. Everything is reported on __probeResult.
 */
import type {
  AttemptSummary, DeviceStatus, DiscoveryKnowledge, InferenceAdapter,
  InferenceReply, InferenceRequest, InferenceTrace, ModelImage, ScenarioDraft,
} from '../../src/contracts/index.ts';

type ProbeEnv = Record<string, string | undefined>;

interface Tile { col: number; row: number }
interface Frame { image: ModelImage; dataUrl: string }
interface WarmObservation {
  index: number;
  key: string;
  expectedChange: string;
  source: 'device' | 'cloud';
  trace: InferenceTrace;
  observationToInputMs: number;
  inferenceMs: number;
  before: Tile;
  after: Tile;
  changed: boolean;
  base64Chars: number;
  beforeScreenshot: string;
  afterScreenshot: string;
}
interface ProbeResult {
  schemaVersion: 1;
  fake: boolean;
  deviceOnly: boolean;
  mode: 'fake' | 'live' | 'device-only';
  startedAt: string;
  completedAt: string;
  ok: boolean;
  env: {
    firebaseConfigured: boolean;
    appCheckConfigured: boolean;
    debugTokenConfigured: boolean;
  };
  deviceAvailability: string | null;
  coldMs: number;
  prepareDeviceMs: number;
  deviceStatus: DeviceStatus | null;
  statusLog: DeviceStatus[];
  game: {
    columns: number;
    rows: number;
    cellSize: number;
    tileWrap: boolean;
    inputMethod: string;
  };
  warm: WarmObservation[];
  warmObservationToInputMs: number[];
  cloud: {
    output: unknown;
    trace: InferenceTrace;
    appCheckConfigured: boolean;
  } | null;
  errors: string[];
}

declare global {
  interface Window {
    __probeEnv?: ProbeEnv;
    __probeFake?: boolean;
    __probeDeviceOnly?: boolean;
    __probePrepareTimeoutMs?: number;
    __probeResult?: ProbeResult;
  }
}

const COLS = 8;
const ROWS = 8;
const CELL = 40;
const WARM_COUNT = 10;
const ARROWS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'] as const;
type Arrow = typeof ARROWS[number];

const canvas = document.querySelector<HTMLCanvasElement>('#game')!;
const ctx = canvas.getContext('2d')!;
const startButton = document.querySelector<HTMLButtonElement>('#start')!;
const statusEl = document.querySelector<HTMLElement>('#status')!;
const progressEl = document.querySelector<HTMLProgressElement>('#progress')!;
const logEl = document.querySelector<HTMLElement>('#log')!;

let tile: Tile = { col: 3, row: 3 };
let started = false;

function isArrow(value: string): value is Arrow {
  return (ARROWS as readonly string[]).includes(value);
}

function drawGame(): void {
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 1;
  for (let c = 1; c < COLS; c++) {
    ctx.beginPath();
    ctx.moveTo(c * CELL + 0.5, 0);
    ctx.lineTo(c * CELL + 0.5, canvas.height);
    ctx.stroke();
  }
  for (let r = 1; r < ROWS; r++) {
    ctx.beginPath();
    ctx.moveTo(0, r * CELL + 0.5);
    ctx.lineTo(canvas.width, r * CELL + 0.5);
    ctx.stroke();
  }
  ctx.fillStyle = '#ff3b30';
  ctx.fillRect(tile.col * CELL + 5, tile.row * CELL + 5, CELL - 10, CELL - 10);
}

function captureFrame(): Frame {
  const dataUrl = canvas.toDataURL('image/png');
  const comma = dataUrl.indexOf(',');
  return {
    dataUrl,
    image: { mimeType: 'image/png', base64: dataUrl.slice(comma + 1) },
  };
}

function applyArrow(key: Arrow): void {
  if (key === 'ArrowLeft') tile = { ...tile, col: (tile.col - 1 + COLS) % COLS };
  if (key === 'ArrowRight') tile = { ...tile, col: (tile.col + 1) % COLS };
  if (key === 'ArrowUp') tile = { ...tile, row: (tile.row - 1 + ROWS) % ROWS };
  if (key === 'ArrowDown') tile = { ...tile, row: (tile.row + 1) % ROWS };
  drawGame();
}

// Ordinary game input: the canvas game only listens for keydown arrows.
window.addEventListener('keydown', (event) => {
  if (!isArrow(event.key)) return;
  event.preventDefault();
  applyArrow(event.key);
});

function dispatchInput(key: string): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function describeStatus(status: DeviceStatus): string {
  if (status.state === 'downloading') return `downloading ${Math.round(status.progress * 100)}%`;
  if (status.state === 'failed') return `failed: ${status.message}`;
  return status.state;
}

function makeStatusReporter(log: DeviceStatus[]): (status: DeviceStatus) => void {
  return (status) => {
    log.push(status);
    statusEl.textContent = describeStatus(status);
    if (status.state === 'downloading') progressEl.value = status.progress;
    if (status.state === 'ready') progressEl.value = 1;
    logEl.textContent += `${describeStatus(status)}\n`;
  };
}

/** Deterministic, offline adapter that reads the tile out of the sent screenshot. */
async function arrowFromScreenshot(image: ModelImage): Promise<Arrow> {
  const img = new Image();
  img.src = `data:${image.mimeType};base64,${image.base64}`;
  await img.decode();
  const off = document.createElement('canvas');
  off.width = img.naturalWidth;
  off.height = img.naturalHeight;
  const offCtx = off.getContext('2d');
  if (!offCtx) return 'ArrowRight';
  offCtx.drawImage(img, 0, 0);
  const pixels = offCtx.getImageData(0, 0, off.width, off.height).data;
  let sumX = 0;
  let sumY = 0;
  let count = 0;
  for (let y = 0; y < off.height; y++) {
    for (let x = 0; x < off.width; x++) {
      const i = (y * off.width + x) * 4;
      const r = pixels[i] ?? 0;
      const g = pixels[i + 1] ?? 0;
      const b = pixels[i + 2] ?? 0;
      if (r > 200 && g < 120 && b < 120) {
        sumX += x;
        sumY += y;
        count++;
      }
    }
  }
  if (count === 0) return 'ArrowRight';
  void sumY; // column is the only coordinate needed for a safe horizontal move.
  const col = Math.floor((sumX / count) / (off.width / COLS));
  return col >= COLS - 1 ? 'ArrowLeft' : 'ArrowRight';
}

function makeFakeAdapter(): InferenceAdapter {
  return {
    async prepareDevice(onStatus) {
      onStatus({ state: 'checking' });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      onStatus({ state: 'downloading', progress: 0.5 });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      onStatus({ state: 'downloading', progress: 1 });
      const ready: DeviceStatus = { state: 'ready' };
      onStatus(ready);
      return ready;
    },
    async generate(request: InferenceRequest): Promise<InferenceReply> {
      const started = performance.now();
      if (request.purpose === 'play') {
        const key = await arrowFromScreenshot(request.input.image);
        return {
          output: {
            type: 'act',
            action: { type: 'key', key },
            expectedChange: `The red tile moves ${key.replace('Arrow', '').toLowerCase()} one cell and wraps at the edge.`,
          },
          trace: {
            route: 'device-preferred',
            source: 'device',
            durationMs: Math.max(0, performance.now() - started),
          },
        };
      }
      if (request.purpose === 'report') {
        return {
          output: {
            summary: 'Deterministic offline fake cloud report for the hybrid probe.',
            findings: [],
            leads: [],
            limitations: ['Fake adapter: no network call and no App Check token was used.'],
          },
          trace: {
            route: 'cloud-only',
            source: 'cloud',
            durationMs: Math.max(0, performance.now() - started),
            model: 'fake-cloud-model',
          },
        };
      }
      throw new Error(`Fake adapter only supports play and report, got ${request.purpose}.`);
    },
  };
}

const DEVICE_ONLY_FALLBACK_CONFIG = {
  apiKey: 'local-device-only-probe-key',
  authDomain: 'local-device-only.firebaseapp.com',
  projectId: 'local-device-only',
  appId: '1:000000000000:web:000000000000',
};

async function queryMultimodalAvailability(): Promise<string | null> {
  const lm = Reflect.get(globalThis, 'LanguageModel') as {
    availability?: (options: unknown) => Promise<string>;
  } | undefined;
  if (!lm?.availability) return null;
  try {
    return await lm.availability({
      expectedInputs: [{ type: 'text', languages: ['en'] }, { type: 'image' }],
      expectedOutputs: [{ type: 'text', languages: ['en'] }],
    });
  } catch (error) {
    return `error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function makeLiveAdapter(env: ProbeEnv, deviceOnly: boolean): Promise<InferenceAdapter> {
  const { FirebaseInferenceAdapter, firebaseConfigFromEnv, appCheckFromEnv } =
    await import('../../src/inference/index.ts');
  const configured = firebaseConfigFromEnv(env);
  if (!configured && !deviceOnly) {
    throw new Error('Missing Firebase web config: FIRST_FIVE_FIREBASE_API_KEY/AUTH_DOMAIN/PROJECT_ID/APP_ID.');
  }
  const config = configured ?? DEVICE_ONLY_FALLBACK_CONFIG;
  const debugToken = env.FIRST_FIVE_APP_CHECK_DEBUG_TOKEN;
  if (debugToken) {
    (globalThis as unknown as { FIREBASE_APPCHECK_DEBUG_TOKEN: string }).FIREBASE_APPCHECK_DEBUG_TOKEN = debugToken;
  }
  return new FirebaseInferenceAdapter({
    config,
    appCheck: deviceOnly ? null : appCheckFromEnv(env),
  });
}

function assertActReply(reply: InferenceReply): { key: Arrow; expectedChange: string } {
  const output = reply.output as {
    type?: string;
    action?: { type?: string; key?: string };
    expectedChange?: string;
  } | null;
  const key = output?.action?.key ?? '';
  if (output?.type !== 'act' || output.action?.type !== 'key' || !isArrow(key)) {
    throw new Error(`Model did not return a bounded arrow key: ${JSON.stringify(reply.output).slice(0, 200)}`);
  }
  return { key, expectedChange: output.expectedChange ?? 'Tile moves one cell.' };
}

startButton.addEventListener('click', async () => {
  if (started) return;
  started = true;
  startButton.disabled = true;
  drawGame();

  const clickPerf = performance.now();
  const env = window.__probeEnv ?? {};
  const fake = window.__probeFake === true;
  const deviceOnly = window.__probeDeviceOnly === true;
  const prepareTimeoutMs = window.__probePrepareTimeoutMs ?? 0;
  const statusLog: DeviceStatus[] = [];
  const result: ProbeResult = {
    schemaVersion: 1,
    fake,
    deviceOnly,
    mode: fake ? 'fake' : deviceOnly ? 'device-only' : 'live',
    startedAt: new Date().toISOString(),
    completedAt: '',
    ok: false,
    env: {
      firebaseConfigured: Boolean(env.FIRST_FIVE_FIREBASE_API_KEY && env.FIRST_FIVE_FIREBASE_PROJECT_ID),
      appCheckConfigured: Boolean(env.FIRST_FIVE_APP_CHECK_SITE_KEY),
      debugTokenConfigured: Boolean(env.FIRST_FIVE_APP_CHECK_DEBUG_TOKEN),
    },
    deviceAvailability: null,
    coldMs: 0,
    prepareDeviceMs: 0,
    deviceStatus: null,
    statusLog,
    game: {
      columns: COLS,
      rows: ROWS,
      cellSize: CELL,
      tileWrap: true,
      inputMethod: 'keydown-dispatched-in-page',
    },
    warm: [],
    warmObservationToInputMs: [],
    cloud: null,
    errors: [],
  };

  try {
    const adapter = fake ? makeFakeAdapter() : await makeLiveAdapter(env, deviceOnly);
    const prepareController = new AbortController();
    let timedOutPreparing = false;
    const prepareTimer = prepareTimeoutMs > 0
      ? window.setTimeout(() => {
        timedOutPreparing = true;
        prepareController.abort();
      }, prepareTimeoutMs)
      : 0;
    const prepareStarted = performance.now();
    const deviceStatus = await adapter.prepareDevice(
      makeStatusReporter(statusLog),
      prepareController.signal,
    );
    if (prepareTimer) clearTimeout(prepareTimer);
    result.prepareDeviceMs = Math.max(0, performance.now() - prepareStarted);
    result.coldMs = Math.max(0, performance.now() - clickPerf);
    result.deviceStatus = deviceStatus;
    result.deviceAvailability = fake ? 'available' : await queryMultimodalAvailability();
    if (deviceStatus.state !== 'ready') {
      const detail = timedOutPreparing
        ? `timed out after ${prepareTimeoutMs}ms waiting for on-device model installation (availability=${result.deviceAvailability ?? 'unknown'})`
        : describeStatus(deviceStatus);
      throw new Error(`On-device model is not ready: ${detail}`);
    }

    const knowledge: DiscoveryKnowledge = {
      controls: [...ARROWS],
      objectives: ['Move the red tile one cell in the visible grid.'],
      triedPaths: [],
      limitations: ['The tile wraps around at every grid edge.'],
    };
    const scenario: ScenarioDraft = {
      description: 'Move the red tile one cell with a single arrow key.',
      observableOutcome: 'The red tile occupies a different visible grid cell.',
    };

    for (let index = 0; index < WARM_COUNT; index++) {
      const before = { ...tile };
      const observationStarted = performance.now();
      const beforeFrame = captureFrame();
      const request: InferenceRequest = {
        purpose: 'play',
        route: 'device-preferred',
        allowCloudFrames: false,
        input: {
          instructions: 'Move the red tile one cell. All four edges wrap. Pick a key from the supplied controls. '
            + 'Copy its exact spelling, including Arrow, into {"type":"act","action":{"type":"key","key":"<chosen key>"},"expectedChange":"<visible change>"}.',
          knowledge,
          scenario,
          image: beforeFrame.image,
          history: [] as AttemptSummary['events'],
        },
      };
      const reply = await adapter.generate(request);
      if (deviceOnly && reply.trace.source !== 'device') throw new Error('The screenshot decision did not run on device.');
      const decision = assertActReply(reply);
      dispatchInput(decision.key);
      const observationToInputMs = Math.max(0, performance.now() - observationStarted);
      const after = { ...tile };
      const afterFrame = captureFrame();
      result.warm.push({
        index: index + 1,
        key: decision.key,
        expectedChange: decision.expectedChange,
        source: reply.trace.source,
        trace: reply.trace,
        observationToInputMs,
        inferenceMs: reply.trace.durationMs,
        before,
        after,
        changed: before.col !== after.col || before.row !== after.row,
        base64Chars: beforeFrame.image.base64.length,
        beforeScreenshot: beforeFrame.dataUrl,
        afterScreenshot: afterFrame.dataUrl,
      });
      result.warmObservationToInputMs.push(observationToInputMs);
      logEl.textContent += `input ${index + 1}: ${decision.key} -> ${after.col},${after.row}\n`;
    }

    if (!deviceOnly) {
      const reportReply = await adapter.generate({
        purpose: 'report',
        route: 'cloud-only',
        allowCloudFrames: true,
        input: {
          knowledge,
          coverage: {
            discoveryAttempts: 0,
            scoredAttempts: WARM_COUNT,
            followUpAttempts: 0,
            stopReasons: {},
          },
          attempts: [],
          frames: [],
        },
      });
      result.cloud = {
        output: reportReply.output,
        trace: reportReply.trace,
        appCheckConfigured: Boolean(env.FIRST_FIVE_APP_CHECK_SITE_KEY),
      };
    }

    const unchanged = result.warm.filter((observation) => !observation.changed);
    if (unchanged.length > 0) {
      throw new Error(`${unchanged.length} input(s) did not visibly move the tile.`);
    }
    result.ok = true;
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
  } finally {
    result.completedAt = new Date().toISOString();
    window.__probeResult = result;
    statusEl.textContent = result.ok ? 'done' : 'failed';
  }
});

drawGame();
