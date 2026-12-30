import { parseProgression, progressionSchema } from '../../src/campaign/progression.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeChangedPixels } from '../../src/inference/frame-change.ts';
import { moveCandidates, resolveMoveDefinitions } from '../../src/campaign/moves.ts';
import { parseModelOutput } from '../../src/contracts/index.ts';
import type { FirebaseApp } from 'firebase/app';
import {
  FirebaseInferenceAdapter, appCheckFromEnv, buildInferencePrompt, decodeModelOutput,
  firebaseConfigFromEnv, mapInferenceSource,
} from '../../src/inference/index.ts';
import type {
  AppCheckConfig, FirebaseAIBinding, FirebaseWebConfig, GenerativeModelLike, HybridParamsLike, ModelPart,
} from '../../src/inference/index.ts';
import type { DeviceStatus, InferenceRequest } from '../../src/contracts/index.ts';

const config: FirebaseWebConfig = {
  apiKey: 'placeholder-key',
  authDomain: 'demo-first-five.firebaseapp.com',
  projectId: 'demo-first-five',
  appId: '1:123:web:abc',
};
const appCheck: AppCheckConfig = { siteKey: 'placeholder-site-key', debugToken: 'placeholder-debug-token' };

interface Call {
  parts: ModelPart[];
  options?: { signal?: AbortSignal };
}

function fakeModel(options: {
  reply?: unknown;
  text?: string;
  source?: string;
  fail?: Error;
  delayMs?: number;
  progress?: number[];
  progressError?: Error;
  inputTokens?: number;
} = {}) {
  const model = {
    calls: [] as Call[],
    progressSeen: [] as number[],
    initCalls: 0,
    async initializeDeviceModel(onProgress?: (value: number) => void) {
      model.initCalls++;
      for (const value of options.progress ?? []) {
        model.progressSeen.push(value);
        onProgress?.(value);
      }
      if (options.progressError) throw options.progressError;
    },
    async generateContent(parts: ModelPart[], requestOptions?: { signal?: AbortSignal }) {
      model.calls.push({ parts, options: requestOptions });
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      if (options.fail) throw options.fail;
      const text = options.text ?? JSON.stringify(options.reply ?? { ok: true });
      return {
        response: {
          text: () => text,
          usageMetadata: { promptTokenCount: options.inputTokens },
          ...(options.source === undefined ? {} : { inferenceSource: options.source }),
        },
      };
    },
  };
  return model;
}

type Fake = ReturnType<typeof fakeModel>;

function fakeBinding(
  models: { prefer?: Fake; onDevice?: Fake; selector?: Fake; reviewer?: Fake; cloud?: Fake },
  log: { apps: unknown[]; appChecks: string[]; modelParams: HybridParamsLike[]; aiCalls: number },
): FirebaseAIBinding {
  return {
    initializeApp(value, name) {
      log.apps.push({ value, name });
      return {} as FirebaseApp;
    },
    initializeAppCheck(_app, siteKey) {
      log.appChecks.push(siteKey);
    },
    createAI() {
      log.aiCalls++;
      return { ai: true };
    },
    createModel(_ai, params) {
      log.modelParams.push(params);
      const schema = (params.onDeviceParams as { promptOptions?: { responseConstraint?: { oneOf?: unknown } } } | undefined)
        ?.promptOptions?.responseConstraint;
      const local = schema?.oneOf ? models.reviewer : params.onDeviceParams ? models.selector : models.onDevice;
      const model = params.mode === 'prefer_on_device' ? models.prefer
        : params.mode === 'only_on_device' ? local
          : params.mode === 'only_in_cloud' ? models.cloud : undefined;
      if (!model) throw new Error(`Unexpected mode: ${params.mode}`);
      return model as unknown as GenerativeModelLike;
    },
    modes: {
      PREFER_ON_DEVICE: 'prefer_on_device',
      ONLY_ON_DEVICE: 'only_on_device',
      ONLY_IN_CLOUD: 'only_in_cloud',
    },
  };
}

function newLog() {
  return { apps: [] as unknown[], appChecks: [] as string[], modelParams: [] as HybridParamsLike[], aiCalls: 0 };
}

function playRequest(allowCloudFrames: boolean): Extract<InferenceRequest, { purpose: 'play' }> {
  return {
    purpose: 'play',
    route: 'device-preferred',
    allowCloudFrames,
    input: {
      scenario: { description: 'Move right', observableOutcome: 'The tile moves right.' },
      image: { mimeType: 'image/jpeg', base64: 'AAAA' },
      history: [],
    },
  };
}

function reportRequest(allowCloudFrames: boolean): InferenceRequest {
  return {
    purpose: 'report',
    route: 'cloud-only',
    allowCloudFrames,
    input: {
      knowledge: { controls: [], objectives: [], triedPaths: [], limitations: [] },
      coverage: { discoveryAttempts: 0, scoredAttempts: 0, followUpAttempts: 0, stopReasons: {} },
      attempts: [],
      frames: [{ eventId: 'event_a', when: 'before', image: { mimeType: 'image/png', base64: 'AQ==' } }],
    },
  };
}

test('prepareDevice reports checking, clamped progress and ready; App Check is initialized once', async () => {
  const prefer = fakeModel({ progress: [-0.3, 0.4, 1.7] });
  const log = newLog();
  const adapter = new FirebaseInferenceAdapter({
    config, appCheck, binding: fakeBinding({ prefer }, log),
  });
  const statuses: DeviceStatus[] = [];
  const result = await adapter.prepareDevice((status) => statuses.push(status));
  assert.deepEqual(result, { state: 'ready' });
  assert.deepEqual(statuses, [
    { state: 'checking' },
    { state: 'downloading', progress: 0 },
    { state: 'downloading', progress: 0.4 },
    { state: 'downloading', progress: 1 },
    { state: 'ready' },
  ]);
  assert.equal(prefer.initCalls, 1);
  assert.equal(log.aiCalls, 1);
  assert.deepEqual(log.appChecks, ['placeholder-site-key']);
  assert.equal((globalThis as { FIREBASE_APPCHECK_DEBUG_TOKEN?: string }).FIREBASE_APPCHECK_DEBUG_TOKEN,
    'placeholder-debug-token');
  assert.equal(log.modelParams[0]?.mode, 'prefer_on_device');
  assert.deepEqual(log.modelParams[0]?.inCloudParams, { model: 'gemini-3.5-flash-lite' });
  assert.equal(adapter.deviceStatus.state, 'ready');
});

test('prepareDevice reports failure without throwing and cancellation stops preparation', async () => {
  const failed = new FirebaseInferenceAdapter({
    config,
    binding: fakeBinding({ prefer: fakeModel({ progressError: new Error('model missing') }) }, newLog()),
  });
  const statuses: DeviceStatus[] = [];
  assert.deepEqual(await failed.prepareDevice((status) => statuses.push(status)),
    { state: 'failed', message: 'model missing' });
  assert.equal(statuses.at(-1)?.state, 'failed');

  let onProgress: ((value: number) => void) | undefined;
  const slow = fakeModel({ progress: [0.1] });
  const original = slow.initializeDeviceModel.bind(slow);
  slow.initializeDeviceModel = async (callback) => {
    onProgress = callback;
    await original(callback);
    await new Promise((resolve) => setTimeout(resolve, 30));
  };
  const controller = new AbortController();
  const cancelling = new FirebaseInferenceAdapter({
    config, binding: fakeBinding({ prefer: slow }, newLog()),
  });
  const pending = cancelling.prepareDevice(() => {}, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(onProgress, 'download progress callback should have been invoked');
  controller.abort();
  const status = await pending;
  assert.deepEqual(status, { state: 'failed', message: 'Device preparation was cancelled.' });
  onProgress(0.9);
  assert.deepEqual(cancelling.deviceStatus, status, 'late Chrome progress must not undo Stop');
});

test('screenshots stay on device when cloud frame sharing is off', async () => {
  const prefer = fakeModel({ progress: [1] });
  const onDevice = fakeModel({ reply: {
    type: 'act', action: { type: 'key', key: 'ArrowRight' }, expectedChange: 'The tile moves right.',
  }, source: 'on_device' });
  const cloud = fakeModel({ reply: { ok: true }, source: 'in_cloud' });
  const log = newLog();
  let tick = 0;
  const adapter = new FirebaseInferenceAdapter({
    config, cloudModel: 'gemini-4-test', binding: fakeBinding({ prefer, onDevice, cloud }, log),
    now: () => (tick += 5),
  });
  await adapter.prepareDevice(() => {});
  const reply = await adapter.generate(playRequest(false));
  assert.deepEqual(reply.trace, { route: 'device-preferred', source: 'device', durationMs: 5 });
  assert.equal(onDevice.calls.length, 1);
  assert.equal(prefer.calls.length, 0, 'the prefer-on-device model must not be used for a restricted frame');
  assert.equal(cloud.calls.length, 0, 'the screenshot must never reach the cloud model');
  assert.deepEqual(log.modelParams.at(-1), {
    mode: 'only_on_device',
  });
  const [text, image] = onDevice.calls[0]!.parts;
  assert.match(text?.text ?? '', /current visible game frame/);
  assert.deepEqual(image?.inlineData, { mimeType: 'image/jpeg', data: 'AAAA' });
});

test('restricted screenshots fail closed when local inference is unavailable', async () => {
  const adapter = new FirebaseInferenceAdapter({
    config, binding: fakeBinding({ cloud: fakeModel() }, newLog()),
  });
  await assert.rejects(() => adapter.generate(playRequest(false)), /screenshot was not sent to the cloud/);
  await adapter.prepareDevice(() => {});
  const statuses: DeviceStatus[] = [];
  await adapter.prepareDevice((status) => statuses.push(status));
  assert.equal(statuses.at(-1)?.state, 'failed');
});

test('cloud-only report uses ONLY_IN_CLOUD and records the SDK-reported source', async () => {
  const cloud = fakeModel({ reply: { summary: 'ok', findings: [], leads: [], limitations: [] }, source: 'in_cloud' });
  const log = newLog();
  const adapter = new FirebaseInferenceAdapter({
    config, appCheck, binding: fakeBinding({ cloud }, log),
  });
  const reply = await adapter.generate(reportRequest(true));
  assert.deepEqual(reply.output, { summary: 'ok', findings: [], leads: [], limitations: [] });
  assert.deepEqual(reply.trace, {
    route: 'cloud-only', source: 'cloud', durationMs: reply.trace.durationMs, model: 'gemini-3.5-flash-lite',
  });
  assert.equal(cloud.calls.length, 1);
  assert.equal(log.modelParams[0]?.mode, 'only_in_cloud');
  assert.deepEqual(log.appChecks, ['placeholder-site-key']);
  assert.equal(cloud.calls[0]!.parts.filter((part) => part.inlineData).length, 1);
});

test('cloud frame policy is enforced before any model call', async () => {
  const cloud = fakeModel();
  const adapter = new FirebaseInferenceAdapter({
    config, binding: fakeBinding({ cloud }, newLog()),
  });
  await assert.rejects(() => adapter.generate(reportRequest(false)), /Cloud frame sharing was not authorized/);
  assert.equal(cloud.calls.length, 0);
});

test('source provenance comes from the SDK, not from a guessed route', async () => {
  assert.equal(mapInferenceSource('on_device', 'device-preferred', false), 'device');
  assert.equal(mapInferenceSource('in_cloud', 'device-preferred', true), 'cloud');
  assert.equal(mapInferenceSource(undefined, 'cloud-only', false), 'cloud');
  assert.equal(mapInferenceSource(undefined, 'device-preferred', true), 'device');
  assert.throws(() => mapInferenceSource(undefined, 'device-preferred', false), /did not report/);

  const prefer = fakeModel({ progress: [1], reply: { ok: true } });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer }, newLog()) });
  await adapter.prepareDevice(() => {});
  await assert.rejects(() => adapter.generate({
    purpose: 'discovery', route: 'device-preferred', allowCloudFrames: true,
    input: { attempts: [] },
  }), /did not report the inference source/);
});

test('decoding accepts fenced JSON and rejects prose', () => {
  assert.deepEqual(decodeModelOutput('```json\n{"ok":true}\n```'), { ok: true });
  assert.deepEqual(decodeModelOutput(' [1, 2] '), [1, 2]);
  assert.throws(() => decodeModelOutput('I think so'), /invalid JSON/);
});

test('cancellation aborts before a model call and propagates SDK aborts', async () => {
  const prefer = fakeModel({ progress: [1], reply: { ok: true }, fail: new DOMException('aborted', 'AbortError') });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer }, newLog()) });
  await adapter.prepareDevice(() => {});
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => adapter.generate({
    purpose: 'discovery', route: 'device-preferred', allowCloudFrames: true, input: { attempts: [] },
  }, controller.signal), { name: 'AbortError' });
  assert.equal(prefer.calls.length, 0);
});

test('prompts include the image once, cap selected frames, and reject invalid screenshots', () => {
  const play = buildInferencePrompt(playRequest(false));
  assert.equal(play.filter((part) => part.inlineData).length, 1);
  assert.match(play[0]?.text ?? '', /"type":"wait","durationMs":2000/);
  assert.match(play[0]?.text ?? '', /"outcome":"completed"\|"loss"\|"blocked"/);
  assert.match(play[0]?.text ?? '', /loading bar, loading\/splash screen/i);
  assert.match(play[0]?.text ?? '', /menus and gameplay, choose the input indicated by the current screen/i);
  assert.doesNotMatch(play[0]?.text ?? '', /do NOT (?:use click|click or press Enter)|steering or sprint|"x":0\.25/i);
  const discoveryPrompt = buildInferencePrompt({
    purpose: 'discovery',
    route: 'device-preferred',
    allowCloudFrames: false,
    input: { attempts: [] },
  });
  assert.match(discoveryPrompt[0]?.text ?? '', /persistent startup or loading failure in limitations/i);
  const reportPrompt = buildInferencePrompt({
    purpose: 'report',
    route: 'cloud-only',
    allowCloudFrames: false,
    input: {
      knowledge: { controls: [], objectives: [], triedPaths: [], limitations: [] },
      coverage: { discoveryAttempts: 0, scoredAttempts: 0, followUpAttempts: 0, stopReasons: {} },
      attempts: [],
      frames: [],
    },
  });
  assert.match(reportPrompt[0]?.text ?? '', /visible loading failure as an observed symptom/i);
  const request: InferenceRequest = {
    purpose: 'follow-up', route: 'cloud-only', allowCloudFrames: true,
    input: {
      knowledge: { controls: [], objectives: [], triedPaths: [], limitations: [] },
      coverage: { discoveryAttempts: 0, scoredAttempts: 0, followUpAttempts: 0, stopReasons: {} },
      attempts: [],
      frames: Array.from({ length: 7 }, (_, index) => ({
        eventId: `event_${index}` as const,
        when: 'before' as const,
        image: { mimeType: 'image/png' as const, base64: 'AQ==' },
      })),
    },
  };
  assert.equal(buildInferencePrompt(request).filter((part) => part.inlineData).length, 4);
  const badImage: InferenceRequest = {
    purpose: 'play', route: 'device-preferred', allowCloudFrames: false,
    input: {
      scenario: { description: 'Move right', observableOutcome: 'The tile moves right.' },
      image: { mimeType: 'image/gif' as never, base64: 'AAAA' }, history: [],
    },
  };
  assert.throws(() => buildInferencePrompt(badImage), /Invalid game screenshot/);
});

test('public config helpers require the four Firebase web fields', () => {
  const source: Record<string, string | undefined> = {
    FIRST_FIVE_FIREBASE_API_KEY: 'key', FIRST_FIVE_FIREBASE_AUTH_DOMAIN: 'domain',
    FIRST_FIVE_FIREBASE_PROJECT_ID: 'project', FIRST_FIVE_FIREBASE_APP_ID: 'app',
  };
  assert.deepEqual(firebaseConfigFromEnv(source), {
    apiKey: 'key', authDomain: 'domain', projectId: 'project', appId: 'app',
  });
  delete source.FIRST_FIVE_FIREBASE_API_KEY;
  assert.equal(firebaseConfigFromEnv(source), null);
  source.FIRST_FIVE_FIREBASE_API_KEY = 'key';
  source.FIRST_FIVE_FIREBASE_STORAGE_BUCKET = 'bucket';
  assert.deepEqual(firebaseConfigFromEnv(source), {
    apiKey: 'key', authDomain: 'domain', projectId: 'project', appId: 'app', storageBucket: 'bucket',
  });
  assert.equal(appCheckFromEnv(source), null);
  source.FIRST_FIVE_APP_CHECK_SITE_KEY = 'site';
  assert.deepEqual(appCheckFromEnv(source), { siteKey: 'site' });
});

test('v4 directional shorthand resolves only to learned arrow controls', async () => {
  for (const [action, expected] of [
    [{ type: 'right' }, { type: 'key', key: 'ArrowRight' }],
    [{ type: 'key', key: 'Right', holdMs: 100 }, { type: 'key', key: 'ArrowRight', holdMs: 100 }],
    [{ type: 'left' }, { type: 'left' }],
    [{ type: 'click', key: 'Right' }, { type: 'click', key: 'Right' }],
  ]) {
    const reply = { type: 'act', action, expectedChange: 'Move one cell.' };
    const prefer = fakeModel({ reply, source: 'on_device' });
    const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer }, newLog()) });
    const request = playRequest(true);
    assert.ok(request.purpose === 'play');
    request.input.knowledge = { controls: ['ArrowRight'], objectives: [], limitations: [], triedPaths: [] };
    const result = await adapter.generate(request);
    assert.deepEqual(result.output, { ...reply, action: expected });
  }
});

const learnedRight = {
  label: 'Move right', action: { type: 'key', key: 'ArrowRight' }, expectedChange: 'The tile moves right.',
} as const;

test('Nano selects only from the learned labels on-device and reuses the enum model', async () => {
  const log = newLog();
  const selector = fakeModel({ reply: 'Move right', source: 'on_device' });
  const adapter = new FirebaseInferenceAdapter({
    config, binding: fakeBinding({ prefer: fakeModel(), onDevice: fakeModel(), selector }, log),
  });
  await adapter.prepareDevice(() => {});
  for (const allowCloudFrames of [true, false]) {
    const request = playRequest(allowCloudFrames);
    request.input.moves = [learnedRight];
    const reply = await adapter.generate(request);
    assert.equal(reply.trace.source, 'device');
    assert.equal(reply.trace.playMode, 'fixed-move');
    assert.deepEqual(reply.output, { type: 'act', action: learnedRight.action, expectedChange: learnedRight.expectedChange });
  }
  const selectors = log.modelParams.filter(params => params.onDeviceParams);
  assert.deepEqual(selectors, [{
    mode: 'only_on_device',
    onDeviceParams: { promptOptions: { responseConstraint: { type: 'string', enum: ['Move right', 'review'] } } },
  }]);
  assert.equal(selector.calls[0]?.parts.filter(part => part.inlineData).length, 1);
});

test('review, invalid labels and unsupported enum inference run full play on the same private frame', async () => {
  for (const response of [{ text: 'review' }, { text: 'invented' }, { fail: new Error('unsupported') }]) {
    const selector = fakeModel({ ...response, source: 'on_device', inputTokens: 17 });
    const finish = { type: 'finish', outcome: 'completed', detail: 'The goal is visible.' };
    const onDevice = fakeModel({ reply: finish, source: 'on_device' });
    const adapter = new FirebaseInferenceAdapter({
      config, binding: fakeBinding({ prefer: fakeModel(), onDevice, selector }, newLog()),
    });
    await adapter.prepareDevice(() => {});
    const request = playRequest(false);
    request.input.moves = [learnedRight];
    const calls: Array<{ status: string; inputTokens?: number }> = [];
    const reply = await adapter.generate(request, undefined, undefined, event => calls.push(event));
    assert.deepEqual(calls.map(c => c.status), ['started', response.fail ? 'failed' : 'returned', 'started', 'returned']);
    assert.equal(calls[1]?.inputTokens, response.fail ? undefined : 17);
    assert.equal(calls[3]?.inputTokens, undefined);
    assert.deepEqual(reply.output, finish);
    assert.equal(reply.trace.playMode, 'review');
    assert.deepEqual(selector.calls[0]?.parts.at(-1), onDevice.calls[0]?.parts.at(-1));
  }
});

test('Stop during move selection cannot apply a move or start full review', async () => {
  const onDevice = fakeModel();
  const selector = fakeModel({ delayMs: 10, source: 'on_device', text: 'review' });
  const adapter = new FirebaseInferenceAdapter({
    config, binding: fakeBinding({ prefer: fakeModel(), onDevice, selector }, newLog()),
  });
  await adapter.prepareDevice(() => {});
  const request = playRequest(false);
  request.input.moves = [learnedRight];
  const controller = new AbortController();
  const pending = adapter.generate(request, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(selector.calls.length, 1);
  assert.equal(onDevice.calls.length, 0);
});

test('Nano builds its own move set from discovered inputs, preserving holds and fixed pointer targets', async () => {
  const log = newLog();
  const compiler = fakeModel({ source: 'on_device', reply: [
    { input: 'd hold 400', label: 'Steer right', expectedChange: 'The car turns.' },
    { input: 'click 2', label: 'Dismiss help', expectedChange: 'The overlay closes.' },
    { input: 'ArrowLeft', label: 'Move left', expectedChange: 'The car turns left.' },
    { input: 'Invented', label: 'Cheat', expectedChange: 'Skip the level.' },
  ] });
  const adapter = new FirebaseInferenceAdapter({
    config, binding: fakeBinding({ prefer: fakeModel(), onDevice: fakeModel(), selector: compiler }, log),
  });
  await adapter.prepareDevice(() => {});
  const traceInput = { type: 'key', key: 'd', holdMs: 400 } as const;
  const close = { type: 'click', x: 0.875, y: 0.125 } as const;
  const controls = ['Arrow keys and WASD steer.', 'Close Help with a click.'];
  const candidates = moveCandidates({ controls }, [
    { action: traceInput, expectedChange: 'The car turns.' }, { action: close, expectedChange: 'Help closes.' },
  ]);
  const reply = await adapter.generate({
    purpose: 'learn-moves', route: 'device-preferred', allowCloudFrames: true, input: { controls, candidates },
  });
  assert.equal(reply.trace.source, 'device');
  assert.deepEqual(resolveMoveDefinitions(parseModelOutput('learn-moves', reply.output), candidates), [
    { label: 'Steer right', action: traceInput, expectedChange: 'The car turns.' },
    { label: 'Dismiss help', action: close, expectedChange: 'The overlay closes.' },
    { label: 'Move left', action: { type: 'key', key: 'ArrowLeft' }, expectedChange: 'The car turns left.' },
  ]);
  assert.equal(compiler.calls.length, 1);
  assert.ok(compiler.calls[0]?.parts.every(part => !part.inlineData));
});

test('the full player inspects the outcome of a fixed click even when the frame changed', async () => {
  const finish = { type: 'finish', outcome: 'completed', detail: 'Help stayed open.' };
  const full = fakeModel({ reply: finish, source: 'on_device' });
  const selector = fakeModel({ source: 'on_device', text: 'Move right' });
  const adapter = new FirebaseInferenceAdapter({
    config, binding: fakeBinding({ prefer: fakeModel(), onDevice: fakeModel(), reviewer: full, selector }, newLog()),
  });
  await adapter.prepareDevice(() => {});
  const request = playRequest(false);
  request.input.moves = [learnedRight];
  request.input.history.push({
    id: 'event_click', action: { type: 'click', x: 0.5, y: 0.5 }, result: 'applied',
    expectedChange: 'Help closes.', observedChange: 'The captured image differed from the previous frame.',
    inference: { route: 'device-preferred', source: 'device', durationMs: 9, playMode: 'fixed-move' },
  });
  request.input.beforeFixedMove = { mimeType: 'image/png', base64: 'BQ==' };
  const reply = await adapter.generate(request);
  assert.deepEqual(reply.output, finish);
  assert.equal(reply.trace.playMode, 'review');
  assert.deepEqual(full.calls[0]?.parts.flatMap(part => part.inlineData ? [part.inlineData.data] : []),
    [request.input.beforeFixedMove.base64, request.input.image.base64]);
  assert.equal(selector.calls.length, 0);

  request.input.beforeFixedMove = request.input.image;
  const unchanged = (await adapter.generate(request)).output;
  assert.deepEqual(unchanged, {
    type: 'finish', outcome: 'completed', detail: 'After the click: The before and after frames are identical.',
    previousObservedChange: 'The before and after frames are identical.',
  });
});

test('a constrained answer without SDK-confirmed local provenance cannot select an input', async () => {
  const selector = fakeModel({ source: 'in_cloud', text: 'Move right' });
  const adapter = new FirebaseInferenceAdapter({
    config, binding: fakeBinding({ prefer: fakeModel(), selector }, newLog()),
  });
  await adapter.prepareDevice(() => {});
  const request = playRequest(true);
  request.input.moves = [learnedRight];
  await assert.rejects(adapter.generate(request), /confirmed on-device inference/);
});

test('click evidence distinguishes a local highlight from changes elsewhere in the frame', () => {
  const before = new Uint8ClampedArray(10 * 10 * 4);
  const after = before.slice();
  const compare = () => describeChangedPixels(before, after, 10, 10, { x: 7 / 9, y: 5 / 9 });
  assert.match(compare().description, /identical/);
  after[(5 * 10 + 7) * 4] = 255;
  assert.equal(compare().confinedToPointer, true);
  assert.match(compare().description, /1 of 100 pixels changed, within a 1 by 1 pixel rectangle at \(7, 5\)/);
  after[0] = 255;
  assert.equal(compare().confinedToPointer, false);
  assert.match(compare().description, /2 of 100 pixels changed, within a 8 by 6 pixel rectangle at \(0, 0\)/);
});

test('private progression decisions use the constrained on-device model and include route and correction feedback', async () => {
  const log = newLog();
  const onDevice = fakeModel({ reply: { state: 'playing', seen: 'Bridge', advance: false, then: 'observe', move: 'ArrowRight' }, source: 'on_device' });
  const binding = fakeBinding({ selector: onDevice, prefer: fakeModel() }, log);
  const adapter = new FirebaseInferenceAdapter({ config, binding });
  await adapter.prepareDevice(() => {});
  const request = playRequest(false);
  assert.ok(request.purpose === 'play');
  request.input.progression = { controls: ['ArrowRight'], objective: 'Go further', memory: 'Take the red bridge', best: 'Bridge', };
  request.input.correction = 'Use a listed move.';
  request.input.moves = [{ label: 'Jump', action: { type: 'key', key: 'Space' }, expectedChange: 'Jump.' }];
  const result = await adapter.generate(request);
  assert.equal(result.trace.source, 'device');
  assert.equal(log.modelParams.at(-1)?.mode, 'only_on_device');
  const params = log.modelParams.at(-1)?.onDeviceParams;
  assert.deepEqual(params, { promptOptions: { responseConstraint: progressionSchema(['ArrowRight']) } });
  assert.equal(onDevice.calls.length, 1);
  const prompt = onDevice.calls.at(-1)!.parts;
  assert.match(prompt[0]?.text ?? '', /Take the red bridge/);
  assert.match(prompt[0]?.text ?? '', /Use a listed move/);
  assert.ok(prompt[1]?.inlineData);
  request.input.progression.discovery = true;
  await adapter.generate(request);
  const discoverySchema = progressionSchema(['ArrowRight'], true);
  assert.deepEqual(discoverySchema.properties.then.enum, ['observe']);
  assert.deepEqual(log.modelParams.at(-1)?.onDeviceParams, { promptOptions: { responseConstraint: discoverySchema } });
  assert.match(onDevice.calls.at(-1)!.parts[0]?.text ?? '', /single most useful next move/);
});

test('a tracked route review can change to a menu action and leaves normal multi-key play available', async () => {
  const log = newLog();
  const player = fakeModel({ source: 'on_device', reply: { state: 'menu', seen: 'Continue', advance: false, move: 'click', x: 0.45, y: 0.65 } });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: fakeModel(), selector: player }, log) });
  await adapter.prepareDevice(() => {});
  const request = playRequest(false);
  const controls = ['ArrowRight', 'ArrowUp'];
  request.input.progression = { controls, objective: 'Reach the bridge', memory: '', best: '', travelReview: true };
  const decision = parseProgression((await adapter.generate(request)).output, controls);
  assert.equal(decision.state, 'menu');
  assert.deepEqual(decision.actions, [{ type: 'click', x: 0.45, y: 0.65 }]);
  assert.ok(player.calls[0]!.parts.some(p => p.inlineData?.data === request.input.image.base64));
  const review = log.modelParams.at(-1)!.onDeviceParams!.promptOptions!.responseConstraint;
  assert.ok(review && typeof review === 'object' && 'properties' in review);
  assert.ok(!Object.hasOwn(review.properties as object, 'then'));
  delete request.input.progression.travelReview;
  await adapter.generate(request);
  assert.deepEqual(log.modelParams.at(-1)?.onDeviceParams?.promptOptions?.responseConstraint, progressionSchema(controls));
});

test('a remapped rhythm game keeps its discovered keys and filters unsupported inputs', () => {
  const observed = { type: 'key', key: 'j', holdMs: 180 } as const;
  const candidates = moveCandidates({
    controls: ['Hit the left and right notes on the beat.'],
    keys: ['j', ';', '[', 'Control+L'],
  }, [{ action: observed, expectedChange: 'The sustained note lights up.' }]);
  assert.deepEqual(candidates.map(candidate => candidate.action), [
    observed, { type: 'key', key: 'j' }, { type: 'key', key: ';' }, { type: 'key', key: '[' },
  ]);
});

test('a pointer-only game can click and scroll without inheriting keyboard bindings from its UI text', () => {
  const click = { type: 'click', x: 0.22, y: 0.67 } as const;
  const scroll = { type: 'scroll', x: 0.42, y: 0.67, deltaX: 0, deltaY: 320 } as const;
  const candidates = moveCandidates({
    controls: ['A click selects a card. Scroll to the end of the Space deck.'], keys: [],
  }, [
    { action: { type: 'key', key: 'Enter' }, expectedChange: 'The card flips.' },
    { action: click, expectedChange: 'The card flips.' },
    { action: scroll, expectedChange: 'The next row appears.' },
  ]);
  assert.deepEqual(candidates.map(candidate => candidate.action), [click, scroll]);
});

test('a fresh-frame retry uses a constrained decision even for a follow-up with learned moves', async () => {
  const log = newLog();
  const reply = { type: 'finish', outcome: 'loss', detail: 'Game over.' };
  const reviewer = fakeModel({ reply, source: 'on_device' });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({
    onDevice: fakeModel(), prefer: fakeModel(), reviewer,
  }, log) });
  await adapter.prepareDevice(() => {});
  const request = playRequest(false);
  assert.ok(request.purpose === 'play');
  request.input.moves = [{ label: 'Tap', action: { type: 'click', x: 0.4, y: 0.5 }, expectedChange: 'Open.' }];
  request.input.correction = 'Use the requested play decision format on this fresh screenshot.';
  const answer = await adapter.generate(request);
  assert.deepEqual(answer.output, reply);
  assert.equal(answer.trace.source, 'device');
  assert.equal(reviewer.calls.length, 1);
  assert.match(reviewer.calls[0]!.parts[0]!.text ?? '', /fresh screenshot/);
});

test('demonstration analysis pairs the recorded input with its two frames and keeps private analysis on-device', async () => {
  const log = newLog();
  const analyzer = fakeModel({ reply: { observed: true, effect: 'The tile moved right.' }, source: 'on_device' });
  const adapter = new FirebaseInferenceAdapter({
    config, binding: fakeBinding({ prefer: fakeModel(), selector: analyzer }, log),
  });
  const request: InferenceRequest = {
    purpose: 'demonstration', route: 'device-preferred', allowCloudFrames: false,
    input: { action: { type: 'key', key: 'k' }, frames: {
      before: { mimeType: 'image/jpeg', base64: 'AQ==' }, after: { mimeType: 'image/jpeg', base64: 'Ag==' },
    } },
  };
  await assert.rejects(adapter.generate(request), /not sent to the cloud/);
  await adapter.prepareDevice(() => {});
  const reply = await adapter.generate(request);
  assert.equal(reply.trace.source, 'device');
  assert.equal(log.modelParams.at(-1)?.mode, 'only_on_device');
  assert.deepEqual(analyzer.calls[0]?.parts.flatMap(p => p.inlineData ? [p.inlineData.data] : []), ['AQ==', 'Ag==']);
  assert.match(analyzer.calls[0]?.parts[0]?.text ?? '', /"key":"k"/);
});

test('demonstration motion measures a compact translated region and ignores unchanged screens and full-screen transitions', async () => {
  const { describeRegionMotion } = await import('../../src/inference/frame-change.ts');
  function screen(x: number, y: number) {
    const data = new Uint8ClampedArray(32 * 24 * 4);
    for (let row = y; row < y + 4; row++) {
      for (let col = x; col < x + 4; col++) data[(row * 32 + col) * 4] = 255;
    }
    return data;
  }
  assert.match(describeRegionMotion(screen(2, 12), screen(12, 4), 32, 24) ?? '', /right and up/);
  assert.equal(describeRegionMotion(screen(2, 12), screen(2, 12), 32, 24), undefined);
  assert.equal(describeRegionMotion(screen(2, 12), new Uint8ClampedArray(32 * 24 * 4).fill(255), 32, 24), undefined);
});

test('a menu decision follows the final player notes and clicks the selected caption on this frame', async () => {
  const selector = fakeModel({ text: '"2"', source: 'on_device' });
  const log = newLog();
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: fakeModel(), selector }, log) });
  await adapter.prepareDevice(() => {});
  const req = playRequest(false);
  req.input.discovery = true;
  req.input.instructions = 'Open Controls first.';
  req.input.visibleControls = [
    { label: 'Start game', x: .77, y: .45 }, { label: 'Controls', x: .15, y: .21, source: 'image' },
  ];
  const answer = await adapter.generate(req);
  assert.deepEqual((answer.output as { action: unknown }).action, { type: 'click', x: .15, y: .21 });
  assert.equal(answer.trace.source, 'device');
  assert.equal(log.modelParams.at(-1)?.mode, 'only_on_device');
  assert.ok(selector.calls[0]?.parts.some(p => p.text?.includes('Open Controls first.')));
  assert.ok(selector.calls[0]?.parts.some(p => p.inlineData?.data === req.input.image.base64));
  req.input.progression = { objective: 'Discover the controls', controls: [], memory: '', best: '', discovery: true };
  req.input.visibleControls[1]!.x = .64;
  const next = await adapter.generate(req);
  assert.deepEqual(next.output, { state: 'menu', seen: 'Controls', advance: false, move: 'click', then: 'observe', x: .64, y: .21 });
});

test('numbered choices resolve against the current screenshot and reject out-of-range or partial replies', async () => {
  for (const answer of ['1', '2', '1 extra', '01', '0']) {
    const selector = fakeModel({ text: answer, source: 'on_device' });
    const fallback = { state: 'playing', move: 'wait', then: 'observe', seen: 'Moving target', advance: false };
    const model = fakeModel({ reply: fallback, source: 'on_device' });
    const binding = fakeBinding({ prefer: model, selector }, newLog());
    const adapter = new FirebaseInferenceAdapter({ config, binding });
    await adapter.prepareDevice(() => {});
    const request = playRequest(true);
    request.input.progression = { objective: 'Choose the moving beacon.', controls: [], best: '', memory: '' };
    request.input.visibleControls = [{ label: 'Beacon', x: .3, y: .7 }];
    const create = binding.createModel;
    binding.createModel = (ai, params) => {
      const schema = params.onDeviceParams?.promptOptions?.responseConstraint as { type?: string } | undefined;
      return schema?.type === 'string' ? selector : create(ai, params);
    };
    const first = await adapter.generate(request);
    request.input.visibleControls = [{ label: 'Gem', x: .6, y: .2 }];
    const second = await adapter.generate(request);
    if (answer === '1') {
      assert.equal((first.output as { x: number }).x, .3);
      assert.deepEqual(second.output, { state: 'interaction', seen: 'Gem', move: 'click', advance: false, then: 'observe', x: .6, y: .2 });
    } else {
      assert.deepEqual(first.output, fallback);
      assert.deepEqual(second.output, fallback);
    }
  }
});

test('an ambiguous compact choice falls back to the full screenshot before applying a conflicting click', async () => {
  const selected = fakeModel({ reply: '2', source: 'on_device' });
  const full = fakeModel({ reply: { state: 'menu', seen: 'Overlapping controls', move: 'wait', then: 'observe', advance: false }, source: 'on_device' });
  const binding = fakeBinding({ prefer: full }, newLog());
  const create = binding.createModel;
  binding.createModel = (ai, params) => {
    const schema = params.onDeviceParams?.promptOptions?.responseConstraint as { type?: string } | undefined;
    return schema?.type === 'string' ? selected : create(ai, params);
  };
  const adapter = new FirebaseInferenceAdapter({ config, binding });
  await adapter.prepareDevice(() => {});
  const request = playRequest(true);
  request.input.instructions = undefined;
  request.input.progression = { objective: 'Light the lamp', memory: '', best: '', controls: [] };
  const target = { label: 'Lamp A', color: 'blue', x: .2, y: .5 };
  request.input.visibleControls = [target, { label: 'Lamp B', color: 'gray', x: .6, y: .5 }];
  request.input.screenCue = { instruction: 'Tap the blue lamp on each path.', target };
  const answer = await adapter.generate(request);
  assert.equal((answer.output as { move: string }).move, 'wait');
  assert.ok(selected.calls[0]?.parts.every(p => !p.inlineData));
  assert.ok(full.calls[0]?.parts.some(p => p.inlineData?.data === request.input.image.base64));
});

test('discovery proposes the visible entry first and permits keyboard play or a completed goal', async () => {
  const selector = fakeModel({ text: '"0"', source: 'on_device' });
  const reply = { type: 'act', action: { type: 'key', key: 'Enter' }, expectedChange: 'Enter the selected level.' };
  const reviewer = fakeModel({ reply, source: 'on_device' });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: fakeModel(), selector, reviewer, onDevice: reviewer }, newLog()) });
  await adapter.prepareDevice(() => {});
  const req = playRequest(false);
  req.input.discovery = true;
  req.input.visibleControls = [{ label: 'Options', x: .1, y: .2 }, { label: 'Play now', x: .7, y: .3 }];
  const answer = await adapter.generate(req);
  assert.deepEqual(answer.output, reply);
  const prompt = selector.calls[0]?.parts[0];
  assert.ok(prompt?.text?.includes('Play now') && !prompt.text.includes('Options'));
  assert.equal(reviewer.calls.length, 1);
});

test('control review keeps credible unusual bindings and asks about incidental movement', async () => {
  const { reviewControls } = await import('../../src/campaign/review-controls.ts');
  const reviewer = fakeModel({ reply: {
    bindings: [{ observation: 0, supported: true, effect: 'Moves left.' }, { observation: 1, supported: true, effect: 'Moves the clouds.' }],
    objectives: [], questions: ['What happens when you press X?'],
  }, source: 'on_device' });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: reviewer }, newLog()) });
  const reviewed = await reviewControls(adapter, { gameUrl: 'https://game.test' }, [
    { input: 'Key J', effect: 'The character moved left on each press.' },
    { input: 'Key X', effect: 'Clouds continued drifting as before the press.' },
  ], []);
  assert.deepEqual(reviewed.controls, ['Key J — Moves left.']);
  assert.deepEqual(reviewed.questions, ['What happens when you press X?']);
  assert.deepEqual(reviewed.limitations, ['Key X — gameplay effect unconfirmed.']);
});

test('a HUD clock, loading message and pause button cannot preempt an ordinary gameplay decision', async () => {
  const selector = fakeModel({ text: '"1"', source: 'on_device' });
  const move = { type: 'act', action: { type: 'key', key: 'j' }, expectedChange: 'Avatar jumps.' };
  const player = fakeModel({ reply: move, source: 'on_device' });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: player, selector, onDevice: player, reviewer: player }, newLog()) });
  await adapter.prepareDevice(() => {});
  const req = playRequest(false);
  req.input.scenario = { description: 'Reach the exit.', observableOutcome: 'Door opens.' };
  req.input.visibleControls = [{ label: '00:07', x: .5, y: .05 }, { label: 'Loading...', x: .4, y: .5, source: 'image' }, { label: 'Pause', x: .95, y: .05 }];
  req.input.visibleText = ['Press J to jump.'];
  assert.deepEqual((await adapter.generate(req)).output, move);
  assert.equal(selector.calls.length, 0);
  const prompt = player.calls.at(-1)?.parts[0]?.text ?? '';
  assert.match(prompt, /Press J to jump/);
  assert.doesNotMatch(prompt, /"x":0.5,"y":0.05/);
  req.input.scenario = { description: 'Select the clock to pause gameplay.', observableOutcome: 'Pause menu appears.' };
  assert.deepEqual((await adapter.generate(req)).output, { type: 'act', action: { type: 'click', x: .5, y: .05 },
    expectedChange: 'Activate the visible “00:07” option and inspect the next screen.' });
});

test('discovery leaves the current board running and an assigned reset can still target its visible control', async () => {
  const selector = fakeModel({ reply: '1', source: 'on_device' });
  const playing = { state: 'playing', move: 'j', then: 'observe', seen: 'Lit pad', advance: false };
  const full = fakeModel({ reply: playing, source: 'on_device' });
  const binding = fakeBinding({ prefer: full }, newLog());
  const create = binding.createModel;
  binding.createModel = (ai, params) => {
    const schema = params.onDeviceParams?.promptOptions?.responseConstraint as { type?: string } | undefined;
    return schema?.type === 'string' ? selector : create(ai, params);
  };
  const adapter = new FirebaseInferenceAdapter({ config, binding });
  await adapter.prepareDevice(() => {});
  const req = playRequest(true);
  req.input.discovery = true;
  req.input.progression = { discovery: true, controls: ['j'], memory: '', best: '', objective: 'Reach the lit pad.' };
  req.input.visibleControls = [{ label: 'Reset', x: 0.3, y: 0.9 }];
  assert.deepEqual((await adapter.generate(req)).output, playing);
  assert.equal(selector.calls.length, 0);
  req.input.scenario.description = 'Reset the board and check the new layout.';
  assert.equal(((await adapter.generate(req)).output as { move: string }).move, 'click');
  assert.equal(selector.calls.length, 1);
});

test('the adaptive planner requests the wave size from the device-preferred model and sends finished play evidence', async () => {
  const output = [{ description: 'Revisit the gate using the newly shown switch.', observableOutcome: 'The exit opens.' }];
  const local = fakeModel({ reply: output, source: 'on_device' });
  const log = newLog();
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: local }, log) });
  const response = await adapter.generate({ purpose: 'plan', route: 'device-preferred', allowCloudFrames: false,
    input: { knowledge: { controls: [], keys: [], objectives: ['Reach the exit.'], limitations: [], triedPaths: [] },
      instructions: 'Reach the exit.', count: 1, existing: [], playthrough: { completed: 1, focus: 'Explore the gate',
        coverage: { uniqueMilestones: 1, leastVisited: [{ scene: 'Cave entrance', sessions: 1 }], appliedKeys: [], untriedKeys: [] },
        openGoals: [], recent: [{ objective: 'Search the cave', observed: 'Gate is shut', milestone: 'Cave entrance', inputs: [], stopped: 'blocked' }] } } });
  assert.equal(response.trace.source, 'device');
  assert.deepEqual(response.output, output);
  assert.equal(log.modelParams.at(-1)?.mode, 'prefer_on_device');
  const params = log.modelParams.at(-1)?.onDeviceParams as {promptOptions: {responseConstraint: {minItems: number; maxItems: number}}};
  assert.equal(params.promptOptions.responseConstraint.minItems, 1);
  assert.equal(params.promptOptions.responseConstraint.maxItems, 1);
  assert.match(local.calls[0]?.parts[0]?.text ?? '', /Gate is shut/);
});

test('long play prompts reserve room for the current scene and bounded output', () => {
  const request = playRequest(false);
  const noise = 'old observation '.repeat(2000);
  request.input.progression = { controls: ['j'], objective: 'Collect a crystal', memory: noise, best: noise };
  request.input.instructions = 'Try the teal path. ' + noise;
  request.input.knowledge = { controls: [noise], keys: ['j'], objectives: [], triedPaths: [], limitations: [] };
  request.input.visibleText = ['Press J for a crystal', noise];
  request.input.correction = noise;
  const parts = buildInferencePrompt(request);
  assert.ok(parts[0]!.text!.length < 5800);
  assert.match(parts[0]!.text!, /Press J for a crystal/);
  assert.match(parts[0]!.text!, /Collect a crystal/);
  assert.equal(parts[1]!.inlineData?.data, request.input.image.base64);
  const fields = progressionSchema(['j']).properties;
  assert.ok(fields.expect.maxLength <= 200 && fields.seen.maxLength <= 240 && fields.objectiveQuote.maxLength <= 200);
});

test('context failures recover with a fresh bounded local choice and subsequent turns still inspect their frames', async () => {
  const overflow = new Error('The response size exceeded the remaining available context.');
  for (const errors of [1, 2]) {
    const models = Array.from({ length: errors + 1 }, (_, index) => index === errors
      ? fakeModel({ source: 'on_device', reply: { state: 'playing', choice: 'key j' } }) : fakeModel({ fail: overflow }));
    const binding = fakeBinding({ prefer: fakeModel() }, newLog());
    const original = binding.createModel;
    const modes: string[] = [];
    binding.createModel = (ai, params) => {
      if (!params.onDeviceParams) return original(ai, params);
      modes.push(params.mode);
      return models[modes.length - 1]!;
    };
    const adapter = new FirebaseInferenceAdapter({ config, binding });
    await adapter.prepareDevice(() => {});
    const request = playRequest(false);
    request.input.progression = { controls: ['j'], objective: 'Collect a crystal', memory: 'PRIOR MEMORY', best: '' };
    request.input.visibleText = ['Press J to collect a crystal'];
    const result = await adapter.generate(request);
    assert.equal(result.trace.source, 'device');
    assert.equal(result.trace.contextRecovery, errors === 1 ? 'visual' : 'text');
    assert.deepEqual(modes, Array(errors + 1).fill('only_on_device'));
    const last = models.at(-1)!.calls[0]!.parts;
    assert.equal(last.filter(p => p.inlineData).length, errors === 1 ? 1 : 0);
    assert.match(last[0]!.text!, /Press J to collect a crystal/);
    assert.doesNotMatch(last[0]!.text!, /PRIOR MEMORY/);
    assert.deepEqual(result.output, { state: 'playing', move: 'j', then: 'observe', advance: false, seen: '', expect: '' });
    models[0]!.generateContent = fakeModel({ source: 'on_device', reply: { move: 'j' } }).generateContent;
    const next = await adapter.generate(request);
    assert.equal(next.trace.contextRecovery, undefined);
  }
});

test('compact decisions honor cancellation, require an actual on-device reply and propagate unrelated failures', async () => {
  for (const mode of ['abort', 'provenance', 'other']) {
    const controller = new AbortController();
    const regular = fakeModel({ fail: new Error(mode === 'other' ? 'User permission denied' : 'The response size exceeded the remaining available context.') });
    const recovery = fakeModel({ source: 'in_cloud', reply: { state: 'playing', choice: 'wait' } });
    const binding = fakeBinding({ prefer: fakeModel() }, newLog());
    const original = binding.createModel;
    let attempts = 0;
    binding.createModel = (ai, params) => {
      if (!params.onDeviceParams) return original(ai, params);
      if (++attempts === 1) return regular;
      if (mode === 'abort') controller.abort();
      return recovery;
    };
    const adapter = new FirebaseInferenceAdapter({ config, binding });
    await adapter.prepareDevice(() => {});
    const request = playRequest(false);
    request.input.progression = { controls: ['j'], objective: 'Collect a crystal', memory: '', best: '' };
    await assert.rejects(adapter.generate(request, controller.signal),
      mode === 'abort' ? { name: 'AbortError' } : mode === 'other' ? /permission denied/ : /confirmed on-device/);
    assert.equal(attempts, mode === 'other' ? 1 : 2);
  }
});

test('report briefs use only the local SDK model and require explicit on-device provenance', async () => {
  const request = { purpose: 'report-brief', route: 'device-preferred', allowCloudFrames: false,
    input: { tested: ['Selected Help.'], issues: ['Help stayed open.'], nextAction: ['Review its replay.'] } } as const;
  for (const source of ['on_device', 'in_cloud', undefined]) {
    const log = newLog();
    const selector = fakeModel({ reply: { tested: 0, issues: 0, nextAction: 0 }, source });
    const binding = fakeBinding({ prefer: fakeModel(), selector }, log);
    const adapter = new FirebaseInferenceAdapter({ config, binding });
    const input: InferenceRequest = { ...request, input: structuredClone({ tested: [...request.input.tested], issues: [...request.input.issues], nextAction: [...request.input.nextAction] }) };
    await assert.rejects(adapter.generate(input), /unavailable/);
    await adapter.prepareDevice(() => {});
    if (source === 'on_device') assert.equal((await adapter.generate(input)).trace.source, 'device');
    else await assert.rejects(adapter.generate(input), /confirmed on-device/);
    assert.equal(log.modelParams.at(-1)?.mode, binding.modes.ONLY_ON_DEVICE);
    assert.equal(log.modelParams.at(-1)?.inCloudParams, undefined);
    assert.ok(selector.calls[0]?.parts.every(p => !p.inlineData));
  }
});

test('adaptive goal selection constrains each simultaneous play to its own screen-grounded routes', async () => {
  const choice = { description: 'At the visible beacon, hold J.', observableOutcome: 'Observe the beacon after J.' };
  const second = { description: 'Follow the blue path.', observableOutcome: 'Observe the route beyond the turn.' };
  const request: InferenceRequest = { purpose: 'plan', route: 'device-preferred', allowCloudFrames: false,
    input: { count: 2, existing: [], knowledge: { controls: [], objectives: [], limitations: [], triedPaths: [] },
      playthrough: { goalOptions: [[choice, second], [choice]], completed: 1, focus: 'Explore', openGoals: [],
        recent: [{objective: 'Invented car', stopped: 'loss', observed: 'Invented street', inputs: []}],
        coverage: { uniqueMilestones: 0, leastVisited: [], appliedKeys: [], untriedKeys: ['j'] } } } };
  const local = fakeModel({ reply: [1, 0], source: 'on_device' });
  const log = newLog();
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: local }, log) });
  const response = await adapter.generate(request);
  assert.deepEqual(response.output, [second, choice]);
  assert.deepEqual(log.modelParams.at(-1)?.onDeviceParams?.promptOptions?.responseConstraint, {
    type: 'array', minItems: 2, maxItems: 2, items: false,
    prefixItems: [{ type: 'integer', enum: [0, 1] }, { type: 'integer', enum: [0] }],
  });
  assert.doesNotMatch(local.calls[0]!.parts[0]!.text!, /Invented/);
  const invalid = fakeModel({ reply: [1, 1], source: 'in_cloud' });
  const fallback = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: invalid }, newLog()) });
  await assert.rejects(fallback.generate(request), /Unknown goal selection/);
});

test('latency recovery sends the fresh frame to the compact local player without recording a context overflow', async () => {
  const log = newLog();
  const recovery = fakeModel({ source: 'on_device', reply: { state: 'playing', choice: 'key j' } });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ selector: recovery, prefer: fakeModel() }, log) });
  await adapter.prepareDevice(() => {});
  const request = playRequest(false);
  request.input.afterDecisionTimeout = true;
  request.input.progression = { controls: ['j'], objective: 'Collect', memory: '', best: '' };
  const result = await adapter.generate(request);
  assert.equal(result.trace.source, 'device');
  assert.equal(result.trace.contextRecovery, undefined);
  assert.equal(recovery.calls.length, 1);
  assert.equal(recovery.calls[0]!.parts.at(-1)?.inlineData?.data, request.input.image.base64);
  assert.equal((result.output as { move: string }).move, 'j');
});

test('a malformed progression reply retries on the device with a bounded fresh-frame choice', async () => {
  const selector = fakeModel({ source: 'on_device', reply: { state: 'playing', choice: 'key j' } });
  const prefer = fakeModel();
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ selector, prefer }, newLog()) });
  await adapter.prepareDevice(() => {});
  const request = playRequest(true);
  request.input.afterInvalidDecision = true;
  request.input.progression = { controls: ['j'], discovery: true, memory: '', best: '', objective: 'Reach the gate.' };
  const reply = await adapter.generate(request);
  assert.equal(prefer.calls.length, 0);
  assert.equal(reply.trace.contextRecovery, undefined);
  assert.equal(selector.calls[0]!.parts.at(-1)?.inlineData?.data, request.input.image.base64);
  assert.equal((reply.output as { move: string }).move, 'j');
});

test('familiar progression uses a short device-only movement decision and review returns to the full visual player', async () => {
  for (const answer of ['j', 'review']) {
    const full = { state: 'menu', seen: 'A new gate choice.', move: 'wait', advance: false, then: 'observe' };
    const prefer = fakeModel({ reply: full, source: 'on_device' });
    const selector = fakeModel({ reply: answer, source: 'on_device' });
    const adapter = new FirebaseInferenceAdapter({ config, appCheck, binding: fakeBinding({ prefer, selector }, newLog()) });
    await adapter.prepareDevice(() => {});
    const request = playRequest(true);
    request.input.progression = { style: 'practiced', objective: 'Reach the gate.', controls: ['j'], memory: '', best: '',
      familiarMoves: [{ label: 'j', action: { type: 'key', key: 'j' }, expectedChange: 'Walk toward the gate.' }] };
    const result = await adapter.generate(request);
    assert.equal(selector.calls.length, 1);
    assert.ok(selector.calls[0]!.parts.some(part => 'inlineData' in part));
    assert.equal(prefer.calls.length, answer === 'review' ? 1 : 0);
    assert.equal(result.trace.playMode, answer === 'review' ? 'review' : 'quick-move');
    assert.equal(result.trace.source, 'device');
    if (answer === 'review') {
      assert.deepEqual(result.output, full);
      assert.match(JSON.stringify(prefer.calls[0]!.parts), /Player style: practiced/);
    } else assert.equal((result.output as { move: string }).move, 'j');
  }
});

function decisionsPlay(): ReturnType<typeof playRequest> {
  const request = playRequest(true);
  request.route = 'decision-preferred';
  request.input.progression = { controls: ['j', 'k'], objective: 'Collect the token', memory: '', best: '' };
  request.input.instructions = 'j moves left, k moves right';
  return request;
}

const chosen = { choice: 'move1', confidence: 0.89, scene: 'playing', sceneConfidence: 0.96, inputTokens: 801 } as const;

test('adaptive decisions and timeout recovery can select a displayed timed chord without borrowing other keys or timers', async () => {
  const gesture = 'Hold j + k for 450 ms';
  const selector = fakeModel({ source: 'on_device', reply: { state: 'playing', choice: gesture } });
  const sent: import('../../src/contracts/index.ts').DecisionRequest[] = [];
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ selector, prefer: fakeModel() }, newLog()),
    decisions: {
      async decideMove(request) {
        sent.push(request);
        if (sent.length === 2) return { reason: 'timeout', sent: true, inputTokens: 22 };
        return { ...chosen, choice: Object.keys(request.choices).find(id => request.choices[id] === gesture) ?? 'missing' };
      },
      async cancelDecision() {},
    } });
  await adapter.prepareDevice(() => {});
  const request = decisionsPlay();
  request.input.visibleText = ['Hold J + K together for 0.45 seconds. Hold J for 350 ms.', 'Press K to start. Timer: 500 ms.',
    'Hold J + X for 300 ms.', 'Hold K for 900 ms.', 'Hold J or K for 200 ms.'];
  const expected = [{ type: 'key', key: 'j', withKey: 'k', holdMs: 450 }];
  const first = await adapter.generate(request);
  assert.deepEqual(Object.values(sent[0]!.choices).filter(choice => choice.startsWith('Hold ')), [gesture, 'Hold j for 350 ms']);
  assert.deepEqual(parseProgression(first.output, ['j', 'k']).actions, expected);
  const observations: unknown[] = [];
  await assert.rejects(adapter.generate(request, undefined, (...args) => observations.push(args)), /Decision frame expired/);
  assert.deepEqual(observations, [['unavailable', 22, { reason: 'timeout', sent: true, inputTokens: 22 }]]);
  assert.equal(selector.calls.length, 0);
  request.input.afterDecisionTimeout = true;
  request.input.image = { ...request.input.image, base64: 'AQID' };
  const recovered = await adapter.generate(request);
  assert.equal(sent.length, 2);
  assert.equal(recovered.trace.source, 'device');
  assert.deepEqual(parseProgression(recovered.output, ['j', 'k']).actions, expected);
  assert.equal(selector.calls[0]!.parts.at(-1)?.inlineData?.data, 'AQID');
});

test('Decision 2 maps ordinary game-specific keys and fresh targets without starting local inference', async () => {
  const sent: import('../../src/contracts/index.ts').DecisionRequest[] = [];
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({}, newLog()), decisions: {
    async decideMove(request) { sent.push(request); return chosen; }, async cancelDecision() {},
  } });
  const request = decisionsPlay();
  const result = await adapter.generate(request);
  assert.deepEqual(parseProgression(result.output, ['j', 'k']).actions, [{ type: 'key', key: 'k', holdMs: 220 }]);
  assert.equal(result.trace.source, 'cloud');
  assert.equal(result.trace.model, 'gemini-decision-2');
  assert.equal(result.trace.route, 'decision-preferred');
  assert.deepEqual(sent[0]?.image, request.input.image);
  assert.match(sent[0]!.context, /j moves left/);
  assert.match(sent[0]!.context, /Collect the token/);
  assert.equal(sent[0]?.choices.move1, 'Press k');
  assert.ok(!JSON.stringify(sent[0]?.choices).includes('ArrowRight'));
  delete request.input.progression;
  request.input.moves = [{ action: { type: 'click', x: .1, y: .2 }, label: 'Old layout', expectedChange: 'Toggle' }];
  for (const x of [.34, .76]) {
    request.input.visibleControls = [{ label: '00:01', x: .2, y: .01 }, { label: 'Red', x: .1, y: .2 }, { label: 'Blue', x, y: .5 }];
    const output = parseModelOutput('play', (await adapter.generate(request)).output);
    assert.deepEqual(output.type === 'act' && output.action, { type: 'click', x, y: .5 });
    assert.doesNotMatch(JSON.stringify(sent.at(-1)?.choices), /00:01|Old layout/);
  }
});

test('unavailable or uncertain decisions hand the same frame to full device review and preserve token counts', async () => {
  const prefer = fakeModel({ source: 'on_device', reply: { state: 'playing', move: 'j', then: 'observe', seen: '', advance: false } });
  for (const answer of [null, { ...chosen, choice: 'review' }, { ...chosen, choice: 'invented' },
    { ...chosen, confidence: .3 }, { ...chosen, sceneConfidence: .39 }, { ...chosen, scene: 'review' as const }]) {
    const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer }, newLog()), decisions: {
      async decideMove() { return answer; }, async cancelDecision() {},
    } });
    const observations: unknown[] = [];
    const reply = await adapter.generate(decisionsPlay(), undefined, (...args) => observations.push(args));
    assert.equal(reply.trace.source, 'device');
    assert.equal(reply.trace.playMode, 'review');
    assert.equal(parseProgression(reply.output, ['j', 'k']).move, 'j');
    assert.deepEqual(prefer.calls.at(-1)?.parts.at(-1)?.inlineData?.data, 'AAAA');
    const reason = !answer ? 'unavailable' : answer.choice === 'review' || answer.scene === 'review' ? 'requested-review'
      : answer.choice === 'invented' ? 'invalid-reply' : 'low-confidence';
    assert.deepEqual(observations, [[answer ? 'review' : 'unavailable', answer?.inputTokens, { reason, sent: true }]]);
  }
});

test('private, legacy, correction and ungrounded requests cannot reach the Decisions bridge', async () => {
  let calls = 0;
  const model = fakeModel({ source: 'on_device' });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: model, selector: model }, newLog()),
    decisions: { async decideMove() { calls++; return chosen; }, async cancelDecision() {} } });
  await adapter.prepareDevice(() => {});
  const request = decisionsPlay();
  await adapter.generate({ ...request, allowCloudFrames: false });
  await adapter.generate({ ...request, route: 'device-preferred' });
  await adapter.generate({ ...request, input: { ...request.input, correction: 'Recheck an ending' } });
  request.input.progression!.controls = [];
  await adapter.generate(request);
  assert.equal(calls, 0);
});

test('Stop cancels just the in-flight decision and never runs the backup on a late reply', async () => {
  const stop = new AbortController();
  const pending = Promise.withResolvers<typeof chosen>();
  let requestId = '', cancelled = '';
  const prefer = fakeModel({ source: 'on_device' });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer }, newLog()), decisions: {
    async decideMove(request) { requestId = request.id; return pending.promise; },
    async cancelDecision(id) { cancelled = id; },
  } });
  const reply = adapter.generate(decisionsPlay(), stop.signal);
  stop.abort();
  await assert.rejects(reply, { name: 'AbortError' });
  pending.resolve(chosen);
  assert.ok(requestId);
  assert.equal(cancelled, requestId);
  assert.equal(prefer.calls.length, 0);
});

test('text opt-out forces local planning and prevents Decision 2 and cloud investigation', async () => {
  const local = fakeModel({ source: 'on_device', reply: [] });
  const log = newLog();
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: local, onDevice: local, selector: local }, log),
    decisions: { async decideMove() { assert.fail('Unexpected remote decision'); }, async cancelDecision() {} } });
  await adapter.prepareDevice(() => {});
  const request = decisionsPlay();
  await adapter.generate({ ...request, allowCloudText: false });
  await adapter.generate({ purpose: 'plan', route: 'device-preferred', allowCloudFrames: true, allowCloudText: false,
    input: { knowledge: { controls: [], objectives: [], limitations: [], triedPaths: [] }, count: 1, existing: [] } });
  await assert.rejects(adapter.generate({ purpose: 'review-progress', route: 'cloud-only', allowCloudFrames: true,
    allowCloudText: false, input: { frames: [] } }), /text sharing/);
  assert.ok(log.modelParams.every(p => p.mode === 'only_on_device' || !p.onDeviceParams));
});

test('adaptive cloud review resolves model-selected canvas IDs on the current frame and bounds free clicks', async () => {
  const log = newLog();
  const model = fakeModel({ source: 'in_cloud', reply: {
    state: 'menu', move: 'target 2', seen: 'Choose a path', advance: false, then: 'observe', x: 0, y: 0,
  } });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: model }, log) });
  const request = playRequest(true);
  request.route = 'decision-preferred';
  request.input.progression = { controls: [], objective: 'Begin', memory: '', best: '' };
  for (const x of [.2505, .81]) {
    request.input.visibleControls = [
      { source: 'image', label: '00:08', x: .1, y: .2 }, { source: 'image', label: 'Skip tutorial', x: .7, y: .6 },
      { source: 'image', label: 'Play', x, y: .78 },
    ];
    const result = await adapter.generate(request);
    assert.deepEqual(parseProgression(result.output, []).actions, [{ type: 'click', x, y: .78 }]);
  }
  const schema = progressionSchema([], false, 2);
  assert.deepEqual(log.modelParams.at(-1)?.inCloudParams?.generationConfig,
    { responseMimeType: 'application/json', responseJsonSchema: schema });
  for (const axis of ['x', 'y'] as const) {
    assert.ok(schema.required.includes(axis));
    assert.deepEqual(schema.properties[axis], { type: 'number', minimum: 0, maximum: 1 });
  }
  request.input.visibleControls = request.input.visibleControls!.slice(1, 2);
  const invalid = await adapter.generate(request);
  assert.throws(() => parseProgression(invalid.output, []), /listed key/);
  assert.deepEqual(log.modelParams.at(-1)?.inCloudParams?.generationConfig?.responseJsonSchema, progressionSchema([], false, 1));
});

test('missing y with no local model recovers from a fresh screenshot without dispatching a partial click', async () => {
  const { playAttempt } = await import('../../src/campaign/attempt.ts');
  const { RUN_EXAMPLES } = await import('../../src/contracts/examples.ts');
  const log = newLog();
  const malformed = fakeModel({ source: 'in_cloud', reply: {
    state: 'menu', move: 'click', x: .12, then: 'observe', seen: 'Menu', advance: false,
  } });
  const retry = fakeModel({ source: 'in_cloud', reply: { state: 'menu', choice: 'target 2 Play' } });
  const binding = fakeBinding({ prefer: malformed }, log);
  const create = binding.createModel;
  binding.createModel = (ai, params) => {
    const model = create(ai, params);
    const schema = params.inCloudParams?.generationConfig?.responseJsonSchema;
    return schema?.properties && typeof schema.properties === 'object' && 'choice' in schema.properties ? retry : model;
  };
  const adapter = new FirebaseInferenceAdapter({ config, binding });
  const run = structuredClone(RUN_EXAMPLES.setup);
  run.input = { gameUrl: 'https://game.example', allowCloudFrames: true, allowCloudText: true,
    mode: 'progression', decisionIntervalMs: 500 };
  const scenario = { id: 'scenario_canvas', kind: 'discovery', description: 'Begin', observableOutcome: 'Enter play.' } as const;
  run.scenarios = [scenario];
  let capture = 0;
  const result = await playAttempt({
    async openAttempt() {},
    async capture(attemptId) {
      capture++;
      return {
        observation: { id: `observation_${capture}`, frameId: `evidence_${capture}`, width: 640, height: 480, capturedAt: new Date().toISOString() },
        evidence: { id: `evidence_${capture}`, kind: 'frame', attemptId, mimeType: 'image/png' },
        visibleControls: [{ source: 'image', label: 'Skip tutorial', x: .3, y: .9 },
          { source: 'image', label: 'Play', x: capture === 1 ? .12 : .71, y: capture === 1 ? .8 : .43 }],
        image: { mimeType: 'image/png', base64: capture === 1 ? 'AAAA' : 'AABB' },
      };
    },
    async execute({ actionId }) {
      return { actionId, result: 'applied', startedAt: new Date().toISOString(), videoOffsetMs: 15, observationToInputMs: 15 };
    },
    async closeAttempt() { return null; },
  }, adapter, run, scenario, { id: 'attempt_canvas', scenarioId: scenario.id, startedAt: new Date().toISOString(),
    observations: [], events: [], evidence: [], decisions: 0 }, { ...run.limits, maxDecisionsPerAttempt: 2 },
  { signal: new AbortController().signal });
  assert.equal(result.lastInvalidDecision?.reason, 'Invalid or missing field: y.');
  assert.equal(result.recoveredReplies, 1);
  assert.deepEqual(result.events.map(event => event.action), [{ type: 'click', x: .71, y: .43 }]);
  assert.equal(result.events[0]?.beforeObservationId, 'observation_2');
  assert.equal(result.events[0]?.inference.source, 'cloud');
  assert.equal(retry.calls[0]?.parts.at(-1)?.inlineData?.data, 'AABB');
  assert.doesNotMatch(JSON.stringify(log.modelParams.at(-1)?.inCloudParams?.generationConfig), /"point"/);
});

test('a canvas without measured targets requires both whole-percent axes on shared recovery and respects opt-out', async () => {
  const log = newLog();
  const visual = fakeModel({ source: 'in_cloud', reply: { state: 'playing', choice: 'point', x: 72, y: 28 } });
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({ prefer: visual }, log) });
  const request = playRequest(true);
  request.input.progression = { controls: [], objective: 'Reach the flag', memory: '', best: '' };
  request.input.afterInvalidDecision = true;
  await assert.rejects(adapter.generate({ ...request, allowCloudFrames: false }), /unavailable/);
  await assert.rejects(adapter.generate({ ...request, allowCloudText: false }), /unavailable/);
  assert.equal(visual.calls.length, 0);
  const output = await adapter.generate(request);
  assert.deepEqual(parseProgression(output.output, []).actions, [{ type: 'click', x: .72, y: .28 }]);
  assert.deepEqual(log.modelParams[0]?.inCloudParams?.generationConfig?.responseJsonSchema.required, ['state', 'choice', 'x', 'y']);
  visual.generateContent = fakeModel({ source: 'in_cloud', reply: { state: 'playing', choice: 'point', x: 71 } }).generateContent;
  await assert.rejects(adapter.generate(request), /Invalid compact play input/);
});

function pointerPlay() {
  const request = playRequest(true);
  request.allowCloudText = true;
  request.route = 'decision-preferred';
  request.input.progression = { controls: [], style: 'novice', objective: 'Deliver the parcel', memory: '', best: '' };
  request.input.knowledge = { controls: [], keys: [], objectives: [], triedPaths: [], limitations: [], videoLessons: [{
    attemptId: 'attempt_recording', atMs: 560, objective: 'reach-target', perspective: 'pointer', instructions: [], effects: [],
  }] };
  return request;
}

function pointerModels(objects: Fake) {
  const full = fakeModel({ source: 'in_cloud', reply: { state: 'menu', move: 'wait', then: 'observe', seen: 'Menu', advance: false } });
  const binding = fakeBinding({ prefer: full, selector: full }, newLog());
  const create = binding.createModel;
  binding.createModel = (ai, params) => {
    const schema = params.inCloudParams?.generationConfig?.responseJsonSchema;
    if (schema?.properties && typeof schema.properties === 'object' && 'points' in schema.properties) return objects;
    return create(ai, params);
  };
  return { binding, full };
}

test('equivalent directions share a choice without adding keys or hiding requested inputs', async () => {
  const request = pointerPlay();
  const i = request.input;
  i.progression!.controls = ['j', 'k', 'ArrowRight', 'ArrowLeft'];
  i.knowledge!.videoLessons = [{ attemptId: 'attempt_directions', perspective: 'direct', objective: 'collect',
    atMs: 120, effects: [], instructions: [
      { key: 'j', effect: 'left', atMs: 120 }, { key: 'ArrowLeft', effect: 'left', atMs: 120 },
      { key: 'k', effect: 'right', atMs: 120 }, { key: 'ArrowRight', effect: 'right', atMs: 120 },
      { key: 'u', effect: 'jump', atMs: 120 },
    ] }];
  const sent: string[][] = [];
  const adapter = new FirebaseInferenceAdapter({ config, binding: fakeBinding({}, newLog()), decisions: {
    async decideMove(r) { sent.push(Object.values(r.choices).filter(c => c.startsWith('Press '))); return chosen; },
    async cancelDecision() {},
  } });
  const reply = await adapter.generate(request);
  assert.deepEqual(sent[0], ['Press j for left', 'Press k for right']);
  assert.equal(parseProgression(reply.output, i.progression!.controls).move, 'k');
  i.instructions = 'Try each displayed binding.';
  await adapter.generate(request);
  assert.deepEqual(sent[1], ['Press j', 'Press k', 'Press ArrowRight', 'Press ArrowLeft']);
  delete i.instructions;
  i.knowledge!.videoLessons[0]!.instructions[1]!.effect = 'jump';
  await adapter.generate(request);
  assert.deepEqual(sent[2], ['Press j for left', 'Press k for right', 'Press ArrowLeft for jump']);
});

test('Decision 2 selects live clicks and directed pointer paths from one visual measurement per frame', async () => {
  const a = { name: 'yellow box', x: .212, y: .44 }, b = { name: 'round dock', x: .81, y: .63 };
  const objects = fakeModel({ source: 'in_cloud', inputTokens: 1100, reply: { points: [a, b] } });
  const { binding, full } = pointerModels(objects);
  const request = pointerPlay();
  const sent: import('../../src/contracts/index.ts').DecisionRequest[] = [];
  let choice = '';
  const adapter = new FirebaseInferenceAdapter({ config, binding, decisions: {
    async decideMove(payload) {
      sent.push(payload);
      const selected = Object.entries(payload.choices).find(([, label]) => label.startsWith(choice) &&
        label.includes('yellow box') && (['Click', 'Hold'].includes(choice) || label.indexOf('yellow box') < label.indexOf('round dock')));
      return { ...chosen, choice: selected?.[0] ?? 'missing' };
    },
    async cancelDecision() {},
  } });
  for (const [i, type] of (['click', 'move', 'drag'] as const).entries()) {
    choice = ['Click', 'Move', 'Drag'][i]!;
    a.x += .1;
    request.input.image = { mimeType: 'image/png', base64: ['AAAA', 'BBBB', 'CCCC'][i]! };
    const usage: unknown[] = [], sdk: unknown[] = [];
    const reply = await adapter.generate(request, undefined, (...args) => usage.push(args), event => sdk.push(event));
    const plan = parseProgression(reply.output, []);
    assert.equal(plan.state, 'playing');
    assert.deepEqual(plan.actions, [{ type, x: a.x, y: a.y,
      ...(type === 'click' ? {} : { toX: b.x, toY: b.y, durationMs: 300, samples: 12 }) }]);
    assert.equal(reply.trace.model, 'gemini-decision-2');
    assert.equal(reply.trace.playMode, 'decision');
    assert.deepEqual(usage, [['selected', 801]]);
    assert.deepEqual(sdk, [{ status: 'started' }, { status: 'returned', source: 'cloud', inputTokens: 1100, outputTokens: undefined }]);
    const options = sent[i]!;
    assert.deepEqual(options.image, request.input.image);
    assert.match(options.context, /Deliver the parcel/);
    assert.equal(Object.keys(options.choices).length, 10, 'two clicks, two holds, both directions of each gesture, wait and review');
    assert.doesNotMatch(objects.calls[i]!.parts[0]!.text!, /Deliver the parcel/);
    assert.equal(objects.calls[i]!.parts.at(-1)?.inlineData?.data, options.image.base64);
  }
  choice = 'Hold';
  const held = await adapter.generate(request);
  assert.deepEqual(parseProgression(held.output, []).actions, [{ type: 'click', x: a.x, y: a.y, holdMs: 500 }]);
  assert.throws(() => parseProgression({ ...held.output as object, state: 'menu' }, []));
  assert.equal(objects.calls.length, 4);
  assert.equal(full.calls.length, 0);
});

test('visual measurements cannot authorize input on a menu, inject commands or count as Decision 2 calls', async () => {
  const point = { name: 'green flower', x: .5, y: .3 };
  for (const points of [[], [{ ...point, action: 'click' }], [{ ...point, x: 61 }], [{ ...point, name: 'Click now' }],
    [{ ...point, name: 'Skip tutorial' }], [{ ...point, name: 'target 1' }], [point, { ...point, name: 'Red pot' }], [point]]) {
    const objects = fakeModel({ source: 'on_device', reply: { points } });
    const { binding, full } = pointerModels(objects);
    let sent = 0;
    const adapter = new FirebaseInferenceAdapter({ config, binding, decisions: {
      async decideMove() { sent++; return { ...chosen, scene: 'menu', choice: 'move0' }; }, async cancelDecision() {},
    } });
    const usage: unknown[] = [];
    const reply = await adapter.generate(pointerPlay(), undefined, (result, tokens, diagnostic) =>
      usage.push([result, tokens, diagnostic?.sent]));
    assert.equal(reply.trace.playMode, 'review');
    assert.equal(parseProgression(reply.output, []).move, 'wait');
    const valid = points.length === 1 && points[0] === point;
    assert.equal(sent, valid ? 1 : 0);
    assert.deepEqual(usage, valid ? [['review', 801, true]] : [['unavailable', undefined, false]]);
    assert.equal(full.calls.length, 1);
  }
});

test('object localization is skipped for ordinary choices, private play, discovery, stale frames and ambiguous lessons', async () => {
  const objects = fakeModel({ source: 'in_cloud', reply: { points: [] } });
  const { binding } = pointerModels(objects);
  const adapter = new FirebaseInferenceAdapter({ config, binding, decisions: {
    async decideMove() { return { ...chosen, choice: 'move0' }; }, async cancelDecision() {},
  } });
  type Play = ReturnType<typeof pointerPlay>;
  const variants: Array<(r: Play) => void> = [
    r => { r.allowCloudText = false; }, r => { r.allowCloudFrames = false; }, r => { delete r.allowCloudText; },
    r => { r.route = 'device-preferred'; }, r => { r.input.discovery = true; },
    r => { r.input.progression!.followUpTarget = 'Inspect an obstruction'; },
    r => { r.input.correction = 'Recheck the last decision'; }, r => { r.input.progression!.travelReview = true; },
    r => { r.input.progression!.controls = ['j']; }, r => { r.input.visibleControls = [{ label: 'Play', x: .3, y: .4 }]; },
    r => { r.input.visibleText = ['Game over']; }, r => { r.input.knowledge!.videoLessons = []; },
    r => { const lessons = r.input.knowledge!.videoLessons!; lessons.push({ ...lessons[0]!, perspective: 'direct' }); },
    r => { r.input.history = [{ id: 'event_missed', action: { type: 'click', x: .2, y: .3 },
      result: 'stale', expectedChange: 'Open the door', inference: { source: 'cloud', route: 'decision-preferred', durationMs: 20 } }]; },
  ];
  for (const vary of variants) {
    const request = pointerPlay();
    vary(request);
    if (request.allowCloudFrames === false || request.allowCloudText === false) {
      await assert.rejects(adapter.generate(request), /unavailable/);
    } else await adapter.generate(request);
  }
  const withoutBridge = new FirebaseInferenceAdapter({ config, binding });
  await withoutBridge.generate(pointerPlay());
  assert.equal(objects.calls.length, 0);
});

test('Stop during object localization prevents a late decision and a fallback model call', async () => {
  const objects = fakeModel({ source: 'in_cloud', delayMs: 10, reply: { points: [{ name: 'coin', x: .5, y: .5 }] } });
  const { binding, full } = pointerModels(objects);
  let decisions = 0;
  const adapter = new FirebaseInferenceAdapter({ config, binding, decisions: {
    async decideMove() { decisions++; return chosen; }, async cancelDecision() {},
  } });
  const stop = new AbortController();
  const pending = adapter.generate(pointerPlay(), stop.signal);
  assert.equal(objects.calls[0]?.options?.signal, stop.signal);
  stop.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(decisions, 0);
  assert.equal(full.calls.length, 0);
});
