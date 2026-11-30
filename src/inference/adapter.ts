import {
  assertCloudFramePolicy, MAX_CLOUD_FRAMES, parseReportCorrection, requiresDeviceOnly,
  selectCloudEvidenceAttempts,
} from '../contracts/index.ts';
import type {
  AttemptSummary, DeviceStatus, EventId, InferenceAdapter, InferenceReply, InferenceRequest,
  InferenceRoute, InferenceSource, InvestigationInput, ModelImage, ReportCorrectionFeedback,
} from '../contracts/index.ts';
import {
  FIREBASE_APP_NAME, firebaseAIBinding,
} from './binding.ts';
import type {
  AppCheckConfig, FirebaseAIBinding, FirebaseWebConfig, GenerativeModelLike, ModelPart,
} from './binding.ts';

export interface FirebaseAdapterOptions {
  config: FirebaseWebConfig;
  appCheck?: AppCheckConfig | null;
  /** Defaults to the pinned firebase@12.19.0 SDK binding. */
  binding?: FirebaseAIBinding;
  /** Cloud model used for fallback and cloud-only calls. */
  cloudModel?: string;
  /** Monotonic clock for latency measurements. */
  now?: () => number;
}

const SHAPES: Record<InferenceRequest['purpose'], string> = {
  discovery: '{"controls":["..."],"objectives":["..."],"triedPaths":["..."],"limitations":["..."]}',
  plan: '[{"description":"...","observableOutcome":"..."}]',
  play: '{"type":"act","action":{"type":"wait","durationMs":2000},"expectedChange":"..."} or '
    + '{"type":"act","action":{"type":"key","key":"Enter"},"expectedChange":"...","previousObservedChange":"..."} or '
    + '{"type":"act","action":{"type":"key","key":"d","holdMs":400},"expectedChange":"...","previousObservedChange":"..."} or '
    + '{"type":"act","action":{"type":"click","x":0.25,"y":0.58},"expectedChange":"...","previousObservedChange":"..."} or '
    + '{"type":"finish","outcome":"completed"|"loss"|"blocked","detail":"...","previousObservedChange":"..."}',
  'follow-up': '{"description":"...","observableOutcome":"...","rationale":"..."} or null',
  report: '{"summary":"...","findings":[{"title":"...","description":"...","eventIds":[]}],'
    + '"leads":[{"title":"...","description":"...","eventIds":[]}],"limitations":["..."]}',
};

const MAX_PROMPT_CHARS = 14_000;

function compact(value: unknown, max = MAX_PROMPT_CHARS): string {
  const text = JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}... [truncated]` : text;
}

function imagePart(image: ModelImage): ModelPart {
  if (!['image/jpeg', 'image/png'].includes(image.mimeType) ||
      !/^[A-Za-z0-9+/=]+$/.test(image.base64) || image.base64.length === 0 ||
      image.base64.length > 8_000_000) {
    throw new Error('Invalid game screenshot: expected a bounded base64 JPEG or PNG.');
  }
  return { inlineData: { mimeType: image.mimeType, data: image.base64 } };
}

function compactDiscoveryAttempts(attempts: AttemptSummary[]) {
  return attempts.map((attempt) => ({
    id: attempt.attemptId,
    kind: attempt.kind,
    description: attempt.description,
    observableOutcome: attempt.observableOutcome,
    stopReason: attempt.stopReason,
    observedOutcome: attempt.observedOutcome,
    events: attempt.events.slice(-6).map((event) => ({
      action: event.action,
      expectedChange: event.expectedChange,
      observedChange: event.observedChange,
      result: event.result,
      source: event.inference.source,
    })),
  }));
}

/**
 * Build the single-turn prompt. Screenshots only enter as inline parts; the
 * caller selects ONLY_ON_DEVICE when the developer declined cloud frame sharing.
 */
export function buildInferencePrompt(request: InferenceRequest): ModelPart[] {
  const parts: ModelPart[] = [];
  const rules = `You are a careful game playtester. Reply with ONLY valid JSON matching ${SHAPES[request.purpose]}. `
    + 'No prose, no markdown fences. Keep every string short and grounded in what you can observe.';
  if (request.purpose === 'discovery') {
    const { instructions, attempts } = request.input;
    parts.push({ text: `${rules}\nInstructions: ${instructions ?? 'None supplied.'}\n`
      + `Opening attempts: ${compact(compactDiscoveryAttempts(attempts))}\n`
      + 'Report controls, objectives, tried paths and limitations, recording any persistent startup or loading failure in limitations.' });
  } else if (request.purpose === 'plan') {
    const { instructions, knowledge, count, existing } = request.input;
    parts.push({ text: `${rules}\nInstructions: ${instructions ?? 'None supplied.'}\n`
      + `Learned: ${compact(knowledge)}\nAlready selected: ${compact(existing)}\n`
      + `Return a JSON array of length ${count} containing exactly ${count} materially distinct, feasible scenarios with observable outcomes (no more and no fewer than ${count}). `
      + 'Describe different paths, not cosmetic variations.' });
  } else if (request.purpose === 'play') {
    const { instructions, knowledge, scenario, image, history } = request.input;
    parts.push({ text: `${rules}\nInstructions: ${instructions ?? 'None supplied.'}\n`
      + `Scenario: ${compact(scenario)}\nRelevant controls: ${compact(knowledge ?? {})}\n`
      + `Recent actions: ${compact(history.slice(-8))}\n`
      + 'The next part is the current visible game frame. Every action reply MUST have top-level "type":"act" with an "action" object and "expectedChange" string (never put wait/key/click/scroll at the top level, and never output a key named observedChange). '
      + 'For arrow controls, use action.type "key" and put the chosen direction in action.key as ArrowUp, ArrowDown, ArrowLeft or ArrowRight. '
      + 'If the frame shows a loading bar, loading/splash screen, or blank startup frame without an error message, '
      + 'do NOT finish: return {"type":"act","action":{"type":"wait","durationMs":2000},"expectedChange":"The game finishes loading and shows a menu or gameplay."}. '
      + 'If a title panel or visible start/play/skip/continue button is covering gameplay, do NOT use click until key "Enter" appears in Recent actions: '
      + 'first return {"type":"act","action":{"type":"key","key":"Enter"},"expectedChange":"Activate the visible start or skip button."}; '
      + 'only if key "Enter" is already in Recent actions and the same menu stayed open, click the button center at its true position (never repeat a missed click coordinate). '
      + 'Once in live gameplay with HUD or active scene and no menu button covering play, do NOT click or press Enter — use the gameplay controls from Instructions (for example steering or sprint keys with holdMs 400, or action keys). '
      + 'Use finish with "loss" ONLY after gameplay began and reached an ordinary defeat/game-over state; '
      + 'use "blocked" only for an explicit load/runtime error or startup stuck after repeated waits.' });
    parts.push(imagePart(image));
  } else {
    const input: InvestigationInput = request.input;
    const frames = request.allowCloudFrames ? input.frames.slice(0, MAX_CLOUD_FRAMES) : [];
    const validatedCorrection = request.purpose === 'report' && input.correction !== undefined
      ? parseReportCorrection(input.correction)
      : undefined;
    const baseEligible = new Set(input.eligibleEventIds);
    const correctionEligible = validatedCorrection
      ? new Set(validatedCorrection.eligibleEventIds)
      : null;
    const isEligible = (eventId: EventId): boolean =>
      baseEligible.has(eventId) && (correctionEligible === null || correctionEligible.has(eventId));
    const selectedAttempts = selectCloudEvidenceAttempts(input);
    const seenOutgoingEligible = new Set<EventId>();
    const outgoingEligibleEventIds: EventId[] = [];
    for (const attempt of selectedAttempts) {
      for (const event of attempt.events) {
        if (isEligible(event.id) && !seenOutgoingEligible.has(event.id)) {
          seenOutgoingEligible.add(event.id);
          outgoingEligibleEventIds.push(event.id);
        }
      }
    }
    const attempts = selectedAttempts.map((attempt, index) => ({
      attemptId: attempt.attemptId,
      scenarioId: attempt.scenarioId,
      kind: attempt.kind,
      description: attempt.description,
      observableOutcome: attempt.observableOutcome,
      stopReason: attempt.stopReason,
      observedOutcome: attempt.observedOutcome,
      totalEvents: input.attempts[index]!.events.length,
      events: attempt.events.map((event) => ({
        id: event.id,
        eligible: isEligible(event.id),
        action: event.action,
        expectedChange: event.expectedChange,
        observedChange: event.observedChange,
        result: event.result,
        source: event.inference.source,
      })),
    }));
    const instruction = request.purpose === 'follow-up'
      ? 'Propose at most one feasible follow-up scenario with an observable outcome, or null.'
      : 'Write a short report covering the batch and any follow-up. '
        + 'For each finding or lead, copy the exact id of each cited action marked eligible. '
        + 'Record tester failures and persistent startup or loading failures as limitations. Empty findings and leads are valid.';
    const outgoingCorrection: ReportCorrectionFeedback | undefined = validatedCorrection
      ? {
          ...validatedCorrection,
          eligibleEventIds: outgoingEligibleEventIds,
        }
      : undefined;
    const correction = outgoingCorrection
      ? `\nCorrection retry ${outgoingCorrection.attempt} of ${outgoingCorrection.maxAttempts}: `
        + 'The previous citations failed validation or the report reply was rejected. '
        + (outgoingEligibleEventIds.length === 0
          ? 'No outgoing actions have replayable evidence; return empty findings and leads arrays ([]).'
          : 'Check every citation against the supplied actions and cite only exact IDs from eligibleEventIds, or return empty findings and leads arrays ([]).')
        + `\nCorrection: ${JSON.stringify(outgoingCorrection)}`
      : '';
    parts.push(
      { text: `${rules}\n${instruction}${correction}` },
      { text: JSON.stringify({ knowledge: input.knowledge, coverage: input.coverage, attempts }) },
    );
    for (const frame of frames) {
      parts.push({ text: JSON.stringify({ eventId: frame.eventId, when: frame.when }) });
      parts.push(imagePart(frame.image));
    }
  }
  return parts;
}

/** Accept plain JSON, or a single ```json fenced block from a model. */
export function decodeModelOutput(text: string): unknown {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    return JSON.parse(stripped);
  } catch {
    throw new Error(`Model returned invalid JSON: ${text.slice(0, 160)}`);
  }
}

// Nano can spell a learned arrow control as {"type":"right"} or {"type":"key","key":"Right"}.
function normalizeArrowControl(output: unknown, controls: readonly string[]): unknown {
  if (!output || typeof output !== 'object' || !('type' in output) || output.type !== 'act' ||
      !('action' in output) || !output.action || typeof output.action !== 'object') return output;
  const action = output.action;
  if (!('type' in action)) return output;
  const direction = 'key' in action ? (action.type === 'key' && action.key) : action.type;
  if (typeof direction !== 'string' || !/^(up|down|left|right)$/i.test(direction)) return output;
  const key = controls.find(control => control === 'Arrow' + direction[0]!.toUpperCase() + direction.slice(1).toLowerCase());
  return key ? { ...output, action: { ...action, type: 'key', key } } : output;
}

/** Trust the SDK's reported source; only fall back where the mode guarantees it. */
export function mapInferenceSource(
  reported: string | undefined,
  route: InferenceRoute,
  deviceOnly: boolean,
): InferenceSource {
  if (reported === 'on_device') return 'device';
  if (reported === 'in_cloud') return 'cloud';
  if (route === 'cloud-only') return 'cloud';
  if (deviceOnly) return 'device';
  throw new Error('Firebase AI Logic did not report the inference source.');
}

function abortError(): DOMException {
  return new DOMException('Inference was cancelled.', 'AbortError');
}

async function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw abortError();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clampProgress(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** Firebase AI Logic implementation of the committed InferenceAdapter port. */
export class FirebaseInferenceAdapter implements InferenceAdapter {
  private readonly binding: FirebaseAIBinding;
  private readonly config: FirebaseWebConfig;
  private readonly appCheck: AppCheckConfig | null;
  private readonly cloudModelName: string;
  private readonly now: () => number;
  private ai: unknown = null;
  private deviceModel: GenerativeModelLike | null = null;
  private onDeviceModel: GenerativeModelLike | null = null;
  private cloudModel: GenerativeModelLike | null = null;
  private status: DeviceStatus = { state: 'checking' };

  constructor(options: FirebaseAdapterOptions) {
    this.binding = options.binding ?? firebaseAIBinding;
    this.config = options.config;
    this.appCheck = options.appCheck ?? null;
    this.cloudModelName = options.cloudModel ?? 'gemini-3.5-flash-lite';
    this.now = options.now ?? (() => performance.now());
  }

  /** Last status reported through prepareDevice; useful to the controller. */
  get deviceStatus(): DeviceStatus {
    return this.status;
  }

  async prepareDevice(
    onStatus: (status: DeviceStatus) => void,
    signal?: AbortSignal,
  ): Promise<DeviceStatus> {
    this.emit(onStatus, { state: 'checking' });
    if (signal?.aborted) return this.fail(onStatus, 'Device preparation was cancelled.');
    try {
      const model = this.getDeviceModel();
      await withAbort(model.initializeDeviceModel((progress) => {
        this.emit(onStatus, { state: 'downloading', progress: clampProgress(progress) });
      }), signal);
      if (signal?.aborted) return this.fail(onStatus, 'Device preparation was cancelled.');
      this.status = { state: 'ready' };
    } catch (error) {
      if (signal?.aborted) return this.fail(onStatus, 'Device preparation was cancelled.');
      return this.fail(onStatus, describeError(error));
    }
    this.emit(onStatus, this.status);
    return this.status;
  }

  async generate(request: InferenceRequest, signal?: AbortSignal): Promise<InferenceReply> {
    assertCloudFramePolicy(request);
    if (signal?.aborted) throw abortError();
    const deviceOnly = requiresDeviceOnly(request);
    if (deviceOnly && this.status.state !== 'ready') {
      throw new Error('On-device model is unavailable. The screenshot was not sent to the cloud.');
    }
    const model = request.route === 'cloud-only'
      ? this.getCloudModel()
      : deviceOnly ? this.getOnDeviceModel() : this.getDeviceModel();
    const parts = buildInferencePrompt(request);
    const started = this.now();
    let result: Awaited<ReturnType<GenerativeModelLike['generateContent']>>;
    try {
      result = await model.generateContent(parts, { signal });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      throw error;
    }
    const durationMs = Math.max(0, this.now() - started);
    const output = decodeModelOutput(result.response.text());
    const source = mapInferenceSource(result.response.inferenceSource, request.route, deviceOnly);
    return {
      output: request.purpose === 'play' && request.input.knowledge
        ? normalizeArrowControl(output, request.input.knowledge.controls) : output,
      trace: {
        route: request.route,
        source,
        durationMs,
        ...(source === 'cloud' ? { model: this.cloudModelName } : {}),
      },
    };
  }

  private emit(onStatus: (status: DeviceStatus) => void, status: DeviceStatus): void {
    this.status = status;
    onStatus(status);
  }

  private fail(onStatus: (status: DeviceStatus) => void, message: string): DeviceStatus {
    const status: DeviceStatus = { state: 'failed', message };
    this.emit(onStatus, status);
    return status;
  }

  private ensureAI(): unknown {
    if (!this.ai) {
      const app = this.binding.initializeApp(this.config, FIREBASE_APP_NAME);
      if (this.appCheck) {
        if (this.appCheck.debugToken) {
          (globalThis as { FIREBASE_APPCHECK_DEBUG_TOKEN?: string })
            .FIREBASE_APPCHECK_DEBUG_TOKEN = this.appCheck.debugToken;
        }
        this.binding.initializeAppCheck(app, this.appCheck.siteKey, this.appCheck.provider);
      }
      this.ai = this.binding.createAI(app);
    }
    return this.ai;
  }

  private getDeviceModel(): GenerativeModelLike {
    if (!this.deviceModel) {
      this.deviceModel = this.binding.createModel(this.ensureAI(), {
        mode: this.binding.modes.PREFER_ON_DEVICE,
        inCloudParams: { model: this.cloudModelName },
      });
    }
    return this.deviceModel;
  }

  private getOnDeviceModel(): GenerativeModelLike {
    if (!this.onDeviceModel) {
      this.onDeviceModel = this.binding.createModel(this.ensureAI(), {
        mode: this.binding.modes.ONLY_ON_DEVICE,
      });
    }
    return this.onDeviceModel;
  }

  private getCloudModel(): GenerativeModelLike {
    if (!this.cloudModel) {
      this.cloudModel = this.binding.createModel(this.ensureAI(), {
        mode: this.binding.modes.ONLY_IN_CLOUD,
        inCloudParams: { model: this.cloudModelName },
      });
    }
    return this.cloudModel;
  }
}
