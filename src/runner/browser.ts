import { openGameAudioTab } from './game-audio.ts';
import { PNG } from 'pngjs';
import { sampleLuminance } from '../scene-sample.ts';
import { gameSurface, gameViewport, restrictGamePage, type GamePolicy, type GameSurface } from './game-page.ts';
import { describeControlSurfaces, locateMarkers } from './control-appearance.ts';
import { ScreenTextReader } from './screen-text.ts';
import { findStartControl, isCanvasMenuCaption, isClockCaption, timedKeyPrompt } from '../game-controls.ts';
import { readGameInterface, readVisibleResult, resultFromCanvas } from './visible-result.ts';
import { classifyVisibleFailure } from '../contracts/visible-failure.ts';
import { viewportTargetChanged } from './stale-input.ts';
import { appendFile, mkdir, stat, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser, BrowserContext, Frame, Page, Request } from 'playwright';
import {
  createId, gameActionSchema, gameUrlSchema, isRecordId, viewportSchema,
} from '../contracts/index.ts';
import type {
  ActionExecution, ActionId, AttemptId, BrowserRunner, CapturedObservation, EvidenceFile,
  ExecuteAction, GameAction, ObservationId, OpenAttempt, RunId, StartupDiagnostics,
} from '../contracts/index.ts';

const CRITICAL_RESOURCE_TYPES = new Set(['document', 'script', 'fetch', 'xhr', 'other']);
type VideoEvidence = Extract<EvidenceFile, { kind: 'video' }>;

class Attempt {
  readonly id: AttemptId;
  readonly runId: RunId;
  readonly initiallyMuted: boolean;
  setMuted?: (muted: boolean) => Promise<void>;
  readonly media: string;
  readonly journal: string;
  readonly stop = new AbortController();
  readonly viewport: typeof gameViewport;
  scene = new AbortController();
  watchingFocus = false;
  readonly actions = new Set<ActionId>();
  readonly inflightRequests = new Set<Request>();
  readonly video: VideoEvidence;
  readonly origin: string;
  readonly readResultScreen: boolean;
  opening: Promise<void> = Promise.resolve();
  pending?: Promise<unknown>;
  closing?: Promise<VideoEvidence | null>;
  context?: BrowserContext;
  page?: Page;
  surface?: GameSurface;
  journalCreated = false;
  recording = false;
  ready = false;
  firstCapture = true;
  retriedFontLoad = false;
  openedAt = 0;
  gameVersion?: string;
  failedAssetCount = 0;
  pageErrorCount = 0;
  webglAvailable?: boolean;
  visibleLabels = '';
  nextTextRead = 0;
  confirmCanvasResult = false;
  recoveryFrame = false;
  /** Chrome’s first recorded frame on the same monotonic clock as input timing. */
  firstFrameTime?: number;
  latest?: { id: ObservationId; time: number; viewport: typeof gameViewport; png: Buffer; pixels?: PNG };
  prompt?: { key: string; label: string; expires: number; rendered: boolean };
  afterAction?: ActionId;

  constructor(input: OpenAttempt, root: string) {
    this.viewport = viewportSchema.parse(input.viewport ?? gameViewport);
    this.id = input.attemptId;
    this.runId = input.runId;
    this.initiallyMuted = input.sound === false;
    this.readResultScreen = input.readResultScreen === true;
    this.origin = new URL(input.gameUrl).origin;
    this.media = join(root, input.runId, 'media');
    this.journal = join(root, input.runId, this.id + '.jsonl');
    this.video = { id: createId('evidence'), attemptId: this.id, kind: 'video', mimeType: 'video/webm' };
  }

  videoOffset(time: number) {
    return this.firstFrameTime === undefined ? 0 : Math.max(0, Math.round(time - this.firstFrameTime));
  }

  log(entry: object) {
    return appendFile(this.journal, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  }
}

/** Let Stop flush the recording while Chrome is still loading the game. */
function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function assertGamePage(attempt: Attempt): Page {
  const page = attempt.page;
  attempt.stop.signal.throwIfAborted();
  if (!page || page.isClosed() || URL.parse(page.url())?.origin !== attempt.origin) {
    throw new Error('The game left its original origin or closed.');
  }
  return page;
}

async function movePointer(page: Page, action: Extract<GameAction, { type: 'move' | 'drag' }>,
  viewport: typeof gameViewport, signal: AbortSignal, surface?: GameSurface) {
  const start = performance.now();
  for (let i = 1; i <= action.samples; i++) {
    const fraction = i / action.samples;
    const remaining = start + fraction * action.durationMs - performance.now();
    if (remaining > 0) await delay(remaining, undefined, { signal });
    signal.throwIfAborted();
    const current = page.viewportSize();
    if (current && (current.width !== viewport.width || current.height !== viewport.height)) {
      throw new Error('Game resized during pointer movement.');
    }
    // Skip missed samples instead of dispatching a burst after a slow Chrome acknowledgement.
    if (i < action.samples && performance.now() - start >= (i + 1) * action.durationMs / action.samples) continue;
    const x = action.x + fraction * (action.toX - action.x);
    const y = action.y + fraction * (action.toY - action.y);
    const point = { x: Math.round(x * (viewport.width - 1)), y: Math.round(y * (viewport.height - 1)) };
    if (surface) await surface.verify(point);
    signal.throwIfAborted();
    await page.mouse.move(point.x, point.y);
  }
}

async function apply(page: Page, action: GameAction, viewport: typeof gameViewport, signal: AbortSignal, surface?: GameSurface) {
  signal.throwIfAborted();
  switch (action.type) {
    case 'wait':
      await delay(action.durationMs, undefined, { signal });
      return;
    case 'key': {
      const keys = action.withKey ? [action.withKey, action.key] : [action.key];
      const held: string[] = [];
      try {
        for (const key of keys) {
          if (surface) await surface.verify();
          signal.throwIfAborted();
          held.push(key);
          await page.keyboard.down(key);
        }
        if (action.holdMs) await delay(action.holdMs, undefined, { signal });
      } finally {
        if (surface && held.length) await surface.verify();
        const released = await Promise.allSettled(held.reverse().map(key => page.keyboard.up(key)));
        const failure = released.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
      }
      return;
    }
    case 'move':
    case 'drag':
    case 'click':
    case 'scroll': {
      const x = Math.round(action.x * (viewport.width - 1));
      const y = Math.round(action.y * (viewport.height - 1));
      if (surface) await surface.verify({ x, y });
      signal.throwIfAborted();
      await page.mouse.move(x, y);
      if (surface) await surface.verify({ x, y });
      signal.throwIfAborted();
      if (action.type === 'move') {
        await movePointer(page, action, viewport, signal, surface);
      } else if (action.type === 'scroll') {
        await page.mouse.wheel(action.deltaX, action.deltaY);
      } else {
        const button = action.button ?? 'left';
        try {
          await page.mouse.down({ button });
          if (action.type === 'drag') await movePointer(page, action, viewport, signal, surface);
          else if (action.holdMs) await delay(action.holdMs, undefined, { signal });
        } finally {
          if (surface) await surface.verify(action.type === 'drag'
            ? { x: Math.round(action.toX * (viewport.width - 1)), y: Math.round(action.toY * (viewport.height - 1)) }
            : { x, y });
          await page.mouse.up({ button });
        }
      }
    }
  }
}

export class ChromeRunner implements BrowserRunner {
  private readonly browser: Browser;
  private readonly root: string;
  private readonly active = new Map<AttemptId, Attempt>();
  private shuttingDown = false;
  private readonly screenText = new ScreenTextReader();
  private readonly finished = new Map<AttemptId, VideoEvidence | null>();

  private readonly gamePolicy?: GamePolicy;
  private readonly audioExtension?: string;
  private readonly mutedRuns = new Map<RunId, boolean>();
  private audioChange = Promise.resolve();

  constructor(browser: Browser, root: string, audioExtension?: string, gamePolicy?: GamePolicy) {
    this.gamePolicy = gamePolicy;
    this.audioExtension = audioExtension;
    this.browser = browser;
    this.root = root;
  }

  async availableBytes() {
    const { bavail, bsize } = await statfs(this.root);
    return bavail * bsize;
  }

  async setGameMuted(runId: RunId, muted: boolean): Promise<void> {
    if (!this.audioExtension) throw new Error('Live game audio is unavailable in this runner.');
    const apply = () => Promise.all([...this.active.values()]
      .filter(attempt => attempt.runId === runId && !attempt.stop.signal.aborted)
      .map(async attempt => {
        try { await attempt.setMuted?.(this.mutedRuns.get(runId) ?? attempt.initiallyMuted); }
        catch (error) { if (!attempt.stop.signal.aborted) throw error; }
      }));
    const change = this.audioChange.then(async () => {
      const previous = this.mutedRuns.get(runId);
      this.mutedRuns.set(runId, muted);
      try { await apply(); }
      catch (error) {
        if (previous === undefined) this.mutedRuns.delete(runId);
        else this.mutedRuns.set(runId, previous);
        await apply();
        throw error;
      }
    });
    this.audioChange = change.catch(() => {});
    return change;
  }

  async openAttempt(input: OpenAttempt): Promise<void> {
    if (!isRecordId('run', input.runId) || !isRecordId('attempt', input.attemptId)) {
      throw new Error('Invalid run or attempt ID.');
    }
    const url = gameUrlSchema.parse(input.gameUrl);
    if (this.shuttingDown) throw new Error('The runner is shutting down.');
    if (this.active.has(input.attemptId) || this.finished.has(input.attemptId)) throw new Error('Attempt ID already used.');
    const attempt = new Attempt({ ...input, gameUrl: url }, this.root);
    this.active.set(attempt.id, attempt);
    attempt.opening = this.open(attempt, url);
    try {
      await attempt.opening;
    } catch (error) {
      await this.closeAttempt(attempt.id);
      throw error;
    }
  }

  private async open(attempt: Attempt, url: string) {
    const signal = attempt.stop.signal;
    const { viewport } = attempt;
    await mkdir(attempt.media, { recursive: true, mode: 0o700 });
    await writeFile(attempt.journal, JSON.stringify({
      at: new Date().toISOString(), type: 'open', attemptId: attempt.id, gameUrl: url,
    }) + '\n', { flag: 'wx', mode: 0o600 });
    attempt.journalCreated = true;
    signal.throwIfAborted();
    const context = await this.browser.newContext({
      viewport, deviceScaleFactor: 1, acceptDownloads: false, serviceWorkers: this.gamePolicy ? 'block' : undefined,
    });
    attempt.context = context;
    if (this.gamePolicy) await this.gamePolicy.install(context, url);
    signal.throwIfAborted();
    const tab = this.audioExtension ? await openGameAudioTab(context, this.audioExtension) : undefined;
    const page = tab?.page ?? await context.newPage();
    if (tab) {
      attempt.setMuted = tab.setMuted;
      await tab.setMuted(this.mutedRuns.get(attempt.runId) ?? attempt.initiallyMuted);
    }
    attempt.page = page;
    signal.throwIfAborted();
    const leaveGame = (message = 'The game tried to navigate outside its original origin.') => {
      if (!signal.aborted) {
        attempt.stop.abort(new Error(message));
        void this.closeAttempt(attempt.id).catch(() => {});
      }
    };
    await restrictGamePage(page, attempt.origin, leaveGame);
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame() || attempt.surface?.contains(frame)) attempt.scene.abort(new Error('The game navigated.'));
    });
    const prepare = this.gamePolicy?.prepareFrame?.bind(this.gamePolicy);
    const loaded = new Map<Frame, { failures: number; version?: string }>();
    function owner(request: Request) {
      // Chrome can issue a document request before it creates the owning frame.
      try { return request.frame(); } catch { return undefined; }
    }
    function failed(request: Request) {
      if (!prepare) { attempt.failedAssetCount++; return; }
      const frame = owner(request);
      if (!frame) return;
      if (attempt.surface) {
        if (frame === attempt.surface.frame) attempt.failedAssetCount++;
      } else {
        const item = loaded.get(frame) ?? { failures: 0 };
        loaded.set(frame, { ...item, failures: item.failures + 1 });
      }
    }
    page.on('pageerror', () => {
      if (!signal.aborted && (!prepare || attempt.surface)) attempt.pageErrorCount++;
    });
    page.on('request', request => {
      if (CRITICAL_RESOURCE_TYPES.has(request.resourceType()) &&
          (!attempt.surface || owner(request) === attempt.surface.frame)) {
        attempt.inflightRequests.add(request);
      }
    });
    page.on('requestfinished', request => {
      attempt.inflightRequests.delete(request);
    });
    page.on('requestfailed', request => {
      attempt.inflightRequests.delete(request);
      if (signal.aborted || !CRITICAL_RESOURCE_TYPES.has(request.resourceType())) return;
      const errorText = request.failure()?.errorText ?? '';
      if (/ERR_ABORTED|NS_BINDING_ABORTED/i.test(errorText)) return;
      failed(request);
    });
    page.on('response', response => {
      if (prepare && !attempt.surface && response.ok() && response.request().isNavigationRequest()) {
        const version = response.headers()['x-game-version'] ?? response.headers()['x-build-id'];
        const frame = owner(response.request());
        if (frame && version) loaded.set(frame, { failures: loaded.get(frame)?.failures ?? 0, version });
      }
      if (signal.aborted || response.status() < 400) return;
      const request = response.request();
      if (!CRITICAL_RESOURCE_TYPES.has(request.resourceType())) return;
      if (URL.parse(response.url())?.pathname === '/favicon.ico') return;
      failed(request);
    });
    const navigate = () => untilStopped(page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }), signal);
    let declared: string | undefined;
    if (prepare) {
      await navigate();
      assertGamePage(attempt);
      const preparing = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
      const surface = await untilStopped(prepare(page, url).then(frame => {
        preparing.throwIfAborted();
        assertGamePage(attempt);
        return gameSurface(page, frame, viewport, () => leaveGame('The approved game frame lost focus, coverage or origin.'));
      }), preparing);
      assertGamePage(attempt);
      attempt.surface = surface;
      declared = loaded.get(surface.frame)?.version;
      attempt.failedAssetCount = loaded.get(surface.frame)?.failures ?? 0;
      loaded.clear();
      for (const request of attempt.inflightRequests) {
        if (owner(request) !== surface.frame) attempt.inflightRequests.delete(request);
      }
    }
    const recordingRequestedAt = performance.now();
    await page.screencast.start({
      onFrame: ({ timestamp }) => {
        attempt.firstFrameTime ??= Math.max(recordingRequestedAt, performance.now() + (timestamp - Date.now()));
      },
      size: viewport,
      path: join(attempt.media, attempt.video.id + '.webm'),
    });
    attempt.recording = true;
    // Encourage an opening frame. Chrome can first emit one after navigation, or emit
    // one well before this screenshot returns. Its frame timestamp anchors the recording.
    await page.screenshot({ type: 'png', timeout: 3_000 });
    attempt.openedAt = performance.now();
    signal.throwIfAborted();
    if (!prepare) {
      const entry = await navigate();
      if (entry?.ok()) {
        const headers = entry.headers();
        declared = headers['x-game-version'] ?? headers['x-build-id'];
      }
    }
    if (declared && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(declared)) attempt.gameVersion = declared;
    assertGamePage(attempt);
    attempt.ready = true;
  }

  private withPage<T>(id: AttemptId, work: (attempt: Attempt, page: Page) => Promise<T>): Promise<T> {
    const attempt = this.active.get(id);
    if (!attempt || !attempt.ready || attempt.closing) throw new Error('No active attempt for this ID.');
    if (attempt.pending) throw new Error('An attempt operation is in progress.');
    const page = assertGamePage(attempt);
    const pending = work(attempt, page).finally(() => { attempt.pending = undefined; });
    attempt.pending = pending;
    return pending;
  }

  async capture(attemptId: AttemptId): Promise<CapturedObservation> {
    return this.withPage(attemptId, (attempt, page) => this.frame(attempt, page));
  }

  private async frame(attempt: Attempt, page: Page): Promise<CapturedObservation> {
    if (attempt.surface) await attempt.surface.verify();
    const game = attempt.surface?.frame ?? page;
    attempt.scene = new AbortController();
    // One passive listener for this document. No runner or controller bindings in the game.
    if (!attempt.watchingFocus) {
      attempt.watchingFocus = true;
      void game.evaluate(function watchFocus() {
        return new Promise<boolean>(resolve => {
          window.addEventListener('blur', () => resolve(true), { once: true });
        });
      }).then(changed => {
        if (changed) attempt.scene.abort(new Error('The game lost focus.'));
      }, () => { /* Navigation cancels the old document's listener. */ })
        .finally(() => { attempt.watchingFocus = false; });
    }
    const viewport = page.viewportSize() ?? attempt.viewport;
    let time = performance.now();
    let capturedAt = new Date().toISOString();
    // Chrome waits for fonts before painting. Give startup one longer wait.
    // Keep action-target checks on the short deadline, including during loads.
    const startup = attempt.firstCapture;
    attempt.firstCapture = false;
    const shot = page.screenshot({ type: 'png', timeout: startup ? 15_000 : 3_000 });
    let buffer: Buffer;
    try {
      buffer = await (startup ? untilStopped(shot, attempt.stop.signal) : shot);
    } catch (error) {
      // Some builds load the level's fonts only after the menu. Retry
      // observation once per attempt, never the preceding input.
      if (startup || attempt.retriedFontLoad || !(error instanceof Error) ||
          error.name !== 'TimeoutError' || !/waiting for fonts to load/i.test(error.message)) throw error;
      attempt.stop.signal.throwIfAborted();
      attempt.retriedFontLoad = true;
      await attempt.surface?.verify();
      assertGamePage(attempt);
      time = performance.now();
      capturedAt = new Date().toISOString();
      buffer = await untilStopped(page.screenshot({ type: 'png', timeout: 10_000 }), attempt.stop.signal);
    }
    const captureMs = performance.now() - time;
    let ocrMs: number | undefined;
    if (URL.parse(page.url())?.origin !== attempt.origin) throw new Error('The game left its original origin.');
    if (attempt.webglAvailable === undefined && typeof game.evaluate === 'function') {
      attempt.webglAvailable = await game.evaluate(() => {
        try {
          const canvas = document.createElement('canvas');
          return Boolean(canvas.getContext('webgl2') ?? canvas.getContext('webgl'));
        } catch {
          return false;
        }
      }).catch(() => undefined);
    }
    const diagnostics: StartupDiagnostics = {
      elapsedMs: Math.max(0, Math.round(time - attempt.openedAt)),
      pendingAssets: attempt.inflightRequests.size,
      failedAssetCount: attempt.failedAssetCount,
      pageErrorCount: attempt.pageErrorCount,
      ...(attempt.webglAvailable !== undefined ? { webglAvailable: attempt.webglAvailable } : {}),
    };
    const evidence = { id: createId('evidence'), kind: 'frame', attemptId: attempt.id, mimeType: 'image/png', bytes: buffer.length } as const;
    const [domResult, ui] = await Promise.all([
      attempt.readResultScreen ? game.evaluate(readVisibleResult).catch(() => undefined) : undefined,
      game.evaluate(readGameInterface).catch(() => ({ controls: [], hasCanvas: false, text: [], renderedAtMs: undefined })),
    ]);
    const targets = [...ui.controls];
    const visibleText = [...(ui.text ?? [])];
    const scanCanvas = ui.hasCanvas;
    let captionsComplete = !scanCanvas;
    let result = domResult;
    const priority = attempt.confirmCanvasResult || attempt.recoveryFrame;
    const readText = !attempt.stop.signal.aborted && scanCanvas && (time >= attempt.nextTextRead || priority);
    const pixels = targets.length || attempt.readResultScreen || readText ? PNG.sync.read(buffer) : undefined;
    if (readText) {
      attempt.nextTextRead = time + 1_000;
      const recognition = performance.now();
      const captions = await this.screenText.read(buffer, viewport.width, viewport.height, pixels, priority);
      if (captions) ocrMs = performance.now() - recognition;
      captionsComplete = captions !== undefined;
      // A confirmation capture may arrive inside the usual OCR throttle. Read the new pixels
      // before confirming a canvas result or score; never carry a score forward to a different frame.
      const canvasResult = !domResult && attempt.readResultScreen && captions ? resultFromCanvas(captions) : undefined;
      attempt.confirmCanvasResult = !!canvasResult || (priority && !captionsComplete);
      result ??= canvasResult;
      visibleText.push(...(captions ?? []).map(c => c.label));
      targets.push(...(captions ?? []).filter(c => isCanvasMenuCaption(c.label) && !ui.controls.some(other => other.label === c.label &&
        Math.abs(other.x - c.x) < 0.03 && Math.abs(other.y - c.y) < 0.03)));
    }
    const visibleControls = pixels ? describeControlSurfaces(targets, pixels) : [];
    const sceneSample = attempt.readResultScreen && pixels
      ? Buffer.from(sampleLuminance(pixels.data, pixels.width, pixels.height)).toString('base64') : undefined;
    const startControl = findStartControl(visibleControls);
    const visibleFailure = classifyVisibleFailure(visibleText);
    const labels = JSON.stringify(visibleControls.map(c => [
      ...(isClockCaption(c.label) ? ['clock'] : [c.label, c.color]), Math.round(c.x * 64), Math.round(c.y * 64),
    ]));
    const controlsChanged = captionsComplete && attempt.visibleLabels !== labels;
    if (captionsComplete) attempt.visibleLabels = labels;
    // Closing an attempt deliberately captures one last frame after Stop.
    if (attempt.surface) await attempt.surface.verify();
    if (URL.parse(page.url())?.origin !== attempt.origin) throw new Error('The game left its original origin.');
    const observation = { id: createId('observation'), frameId: evidence.id, capturedAt, ...viewport,
      ...(!attempt.latest && attempt.gameVersion ? { gameVersion: attempt.gameVersion } : {}), ...(visibleFailure ? { visibleFailure } : {}), ...(result ? { result } : {}) };
    await writeFile(join(attempt.media, evidence.id + '.png'), buffer, { flag: 'wx', mode: 0o600 });
    await attempt.log({ type: 'frame', observation, evidence, afterActionId: attempt.afterAction, diagnostics });
    attempt.recoveryFrame = !!visibleFailure;
    const cue = timedKeyPrompt(visibleText);
    const rendered = !!cue && ui.text.some(line => line === cue.text);
    // Canvas text has no DOM node to recheck. Give it a short lifetime even on a long countdown.
    attempt.prompt = cue && { key: cue.key, label: cue.label, rendered,
      expires: time + Math.min(cue.durationMs, rendered ? Infinity : 1_500) };
    attempt.latest = { id: observation.id, time, viewport, png: buffer, pixels };
    attempt.afterAction = undefined;
    return {
      evidence, timing: { captureMs, ocrMs, renderedAtMs: ui.renderedAtMs },
      observation,
      ...(sceneSample && pixels ? { sceneSample, markers: locateMarkers(pixels, visibleText) } : {}),
      image: { mimeType: 'image/png', base64: buffer.toString('base64') },
      ...(ui.text?.length ? { renderedText: ui.text } : {}),
      ...(visibleText.length ? { visibleText: [...new Set(visibleText)] } : {}),
      ...(visibleControls.length ? { visibleControls, controlsChanged } : {}),
      ...(startControl ? { startControl: { x: startControl.x, y: startControl.y } } : {}),
      diagnostics,
    };
  }

  async execute(input: ExecuteAction): Promise<ActionExecution> {
    if (!isRecordId('action', input.actionId)) throw new Error('Invalid action ID.');
    const action = gameActionSchema.parse(input.action);
    return this.withPage(input.attemptId, async (attempt, page) => {
      if (!attempt.latest || input.beforeObservationId !== attempt.latest.id || attempt.afterAction) {
        throw new Error('The action needs a fresh observation from this attempt.');
      }
      if (attempt.actions.has(input.actionId)) throw new Error('Duplicate action ID.');
      attempt.actions.add(input.actionId);
      const started = performance.now();
      const execution: ActionExecution = {
        actionId: input.actionId,
        startedAt: new Date().toISOString(),
        videoOffsetMs: attempt.videoOffset(started),
        observationToInputMs: Math.max(0, Math.round(started - attempt.latest.time)),
        result: 'applied',
      };
      attempt.afterAction = input.actionId;
      try {
        if (attempt.surface) await attempt.surface.verify();
        const { viewport } = attempt.latest;
        const current = page.viewportSize() ?? attempt.viewport;
        const cue = attempt.prompt && action.type === 'key' &&
          (action.key === attempt.prompt.key || action.withKey === attempt.prompt.key) ? attempt.prompt : undefined;
        const checkTarget = action.type !== 'wait' && (action.type !== 'key' || execution.observationToInputMs >= 400);
        // A small countdown can vanish without changing enough pixels for the scene check.
        const stale = current.width !== viewport.width || current.height !== viewport.height ||
          (cue && performance.now() >= cue.expires) ||
          (checkTarget && viewportTargetChanged(attempt.latest.png,
            await page.screenshot({ type: 'png', timeout: 3_000 }), action, attempt.latest.pixels)) ||
          (cue?.rendered && !await (attempt.surface?.frame ?? page).evaluate(readGameInterface).then(ui => {
            const fresh = timedKeyPrompt(ui.text);
            return fresh && fresh.durationMs > 0 && fresh.key === cue.key && fresh.label === cue.label;
          }, () => false)) || (cue && performance.now() >= cue.expires) || attempt.scene.signal.aborted;
        attempt.stop.signal.throwIfAborted();
        if (checkTarget || cue) execution.targetCheckMs = performance.now() - started;
        if (stale) {
          attempt.recoveryFrame = true;
          execution.result = 'stale';
          execution.detail = 'The target or scene changed while deciding. Observe it again before acting.';
        } else {
          execution.observationToInputMs = Math.max(0, Math.round(performance.now() - attempt.latest.time));
          execution.videoOffsetMs = attempt.videoOffset(performance.now());
          execution.startedAt = new Date().toISOString();
          const dispatch = performance.now();
          const signal = AbortSignal.any([attempt.stop.signal, attempt.scene.signal]);
          await apply(page, action, viewport, signal, attempt.surface);
          signal.throwIfAborted();
          if (action.type !== 'wait') execution.dispatchMs = performance.now() - dispatch;
        }
        attempt.stop.signal.throwIfAborted();
      } catch (error) {
        execution.result = attempt.stop.signal.aborted || attempt.scene.signal.aborted ? 'cancelled' : 'failed';
        execution.detail = error instanceof Error ? error.message : String(error);
      }
      await attempt.log({ type: 'action', beforeObservationId: input.beforeObservationId, action, ...execution });
      return execution;
    });
  }

  async closeAttempt(id: AttemptId): Promise<VideoEvidence | null> {
    const attempt = this.active.get(id);
    if (!attempt) return this.finished.get(id) ?? null;
    if (!attempt.closing) {
      attempt.stop.abort(new Error('Attempt stopped.'));
      attempt.closing = this.finish(attempt).finally(() => { this.active.delete(id); });
    }
    return attempt.closing;
  }

  private async finish(attempt: Attempt): Promise<VideoEvidence | null> {
    await attempt.opening.catch(() => {});
    await attempt.pending?.catch(() => {});
    const page = attempt.page;
    let video: VideoEvidence | null = null;
    try {
      if (page && attempt.afterAction && URL.parse(page.url())?.origin === attempt.origin) {
        // Stop between input and observation still leaves a paired frame on disk.
        await this.frame(attempt, page).catch(error => attempt.log({ type: 'frame-error', detail: String(error) }));
      }
      if (page && attempt.recording) {
        await page.screencast.stop();
        const { size } = await stat(join(attempt.media, attempt.video.id + '.webm'));
        if (!size) throw new Error('Empty attempt video.');
        video = { ...attempt.video, bytes: size };
      }
    } finally {
      await attempt.context?.close();
    }
    if (attempt.journalCreated) await attempt.log({ type: 'close', video });
    this.finished.set(attempt.id, video);
    return video;
  }

  /** Stop the attempts owned by the departing controller document. */
  async closeActiveAttempts(): Promise<void> {
    const results = await Promise.allSettled([...this.active.keys()].map(id => this.closeAttempt(id)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    try {
      await this.closeActiveAttempts();
    } finally { await this.screenText.close(); }
  }
}
