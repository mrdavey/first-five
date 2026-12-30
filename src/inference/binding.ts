import type { SdkCallObserver } from '../contracts/index.ts';
import type { FirebaseApp } from 'firebase/app';
import { getApps, initializeApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaEnterpriseProvider, ReCaptchaV3Provider } from 'firebase/app-check';
import {
  getAI, getGenerativeModel, GoogleAIBackend, InferenceMode,
  type AI, type HybridParams, type LanguageModelCreateOptions,
} from 'firebase/ai';

/** Public web config only. Secrets never belong here; App Check protects the API. */
export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  messagingSenderId?: string;
  storageBucket?: string;
}

export type AppCheckProvider = 'recaptcha-v3' | 'recaptcha-enterprise';

export interface AppCheckConfig {
  /** Public reCAPTCHA site key registered for this web app. */
  siteKey: string;
  /** Matches the provider registered in Firebase. Defaults to classic reCAPTCHA v3. */
  provider?: AppCheckProvider;
  /** Optional local debug token registered in the Firebase console. */
  debugToken?: string;
}

export interface ModelPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
}

export interface ModelResponse {
  text(): string;
  /** SDK-reported value: 'on_device' or 'in_cloud'. */
  inferenceSource?: string;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
}

export interface GenerativeModelLike {
  initializeDeviceModel(onProgress?: (progress: number) => void, signal?: AbortSignal): Promise<void>;
  generateContent(
    parts: ModelPart[],
    options?: { signal?: AbortSignal },
  ): Promise<{ response: ModelResponse }>;
}

export async function callModel(model: GenerativeModelLike, parts: ModelPart[], signal?: AbortSignal, observe?: SdkCallObserver) {
  signal?.throwIfAborted();
  observe?.({ status: 'started' });
  try {
    const reply = await model.generateContent(parts, { signal });
    const { inferenceSource, usageMetadata } = reply.response;
    const count = (n?: number) => n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
    observe?.({ status: 'returned', source: inferenceSource === 'on_device' ? 'device' : inferenceSource === 'in_cloud' ? 'cloud' : undefined,
      inputTokens: count(usageMetadata?.promptTokenCount), outputTokens: count(usageMetadata?.candidatesTokenCount) });
    return reply;
  } catch (error) {
    observe?.({ status: signal?.aborted ? 'cancelled' : 'failed' });
    throw error;
  }
}

export interface HybridParamsLike {
  mode: string;
  onDeviceParams?: { createOptions?: Record<string, unknown>; promptOptions?: Record<string, unknown> };
  inCloudParams?: { model: string; systemInstruction?: string;
    generationConfig?: { responseMimeType: 'application/json'; responseJsonSchema: Record<string, unknown> } };
}

/**
 * The narrow seam the adapter uses. Tests inject fakes so the boundary can be
 * exercised without a Firebase project, network or an installed Chrome.
 */
export interface FirebaseAIBinding {
  initializeApp(config: FirebaseWebConfig, name: string): FirebaseApp;
  initializeAppCheck(app: FirebaseApp, siteKey: string, provider?: AppCheckProvider): void;
  createAI(app: FirebaseApp): unknown;
  createModel(ai: unknown, params: HybridParamsLike): GenerativeModelLike;
  modes: {
    PREFER_ON_DEVICE: string;
    ONLY_ON_DEVICE: string;
    ONLY_IN_CLOUD: string;
  };
}

export const FIREBASE_APP_NAME = 'firstFiveHybridProbe';

const deviceInputs: LanguageModelCreateOptions = {
  expectedInputs: [{ type: 'text', languages: ['en'] }, { type: 'image' }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }],
};

function requireChromeModel() {
  const model = Reflect.get(globalThis, 'LanguageModel') as {
    availability(options: LanguageModelCreateOptions): Promise<string>;
    create(options: LanguageModelCreateOptions): Promise<{ destroy(): void }>;
  } | undefined;
  if (typeof model?.availability !== 'function' || typeof model?.create !== 'function') {
    throw new Error('Chrome’s on-device model is unavailable.');
  }
  return model;
}

/** The real, pinned firebase@12.19.0 SDK. */
export const firebaseAIBinding: FirebaseAIBinding = {
  initializeApp(config, name) {
    return getApps().find((app) => app.name === name) ?? initializeApp(config, name);
  },
  initializeAppCheck(app, siteKey, provider = 'recaptcha-v3') {
    const scope = globalThis as { FIREBASE_APPCHECK_DEBUG_TOKEN?: string | boolean };
    if (provider === 'recaptcha-v3' && scope.FIREBASE_APPCHECK_DEBUG_TOKEN === undefined) {
      // Preserve automatic debug mode for existing classic v3 setups.
      scope.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    }
    initializeAppCheck(app, {
      provider: provider === 'recaptcha-enterprise'
        ? new ReCaptchaEnterpriseProvider(siteKey)
        : new ReCaptchaV3Provider(siteKey),
      isTokenAutoRefreshEnabled: true,
    });
  },
  createAI(app) {
    return getAI(app, { backend: new GoogleAIBackend() });
  },
  createModel(ai, params) {
    const create = (options: HybridParamsLike) => getGenerativeModel(ai as AI, options as unknown as HybridParams) as unknown as GenerativeModelLike;
    if (params.mode === InferenceMode.ONLY_IN_CLOUD) return create(params);
    return {
      async initializeDeviceModel(onProgress, signal) {
        // Firebase's preferred mode can resolve without a device. Check Chrome
        // directly so Stop also works while its manifest or download is pending.
        signal?.throwIfAborted();
        const model = requireChromeModel();
        const inputs = { ...deviceInputs, ...params.onDeviceParams?.createOptions };
        const availability = await model.availability(inputs);
        signal?.throwIfAborted();
        if (availability === 'available') return;
        if (availability !== 'downloadable' && availability !== 'downloading') {
          throw new Error('Chrome’s on-device model is unavailable.');
        }
        const session = await model.create({
          ...inputs, signal,
          monitor: monitor => monitor.addEventListener('downloadprogress', event => onProgress?.(event.loaded)),
        });
        // Firebase creates a separate session for each prompt.
        session.destroy();
      },
      async generateContent(parts, options) {
        options?.signal?.throwIfAborted();
        // Without a native provider Firebase constructs a cloud-only handle.
        if (params.mode === InferenceMode.ONLY_ON_DEVICE) requireChromeModel();
        // The pinned SDK forwards per-request options to cloud only. Each local handle
        // needs its own native options so cancelling one prompt cannot destroy a sibling.
        const lease = new AbortController();
        const signal = options?.signal ? AbortSignal.any([lease.signal, options.signal]) : lease.signal;
        const model = create({ ...params, onDeviceParams: {
          createOptions: { ...deviceInputs, ...params.onDeviceParams?.createOptions, signal },
          promptOptions: { ...params.onDeviceParams?.promptOptions, signal },
        } });
        try {
          const reply = await model.generateContent(parts, options);
          signal.throwIfAborted();
          return reply;
        } finally {
          lease.abort();
        }
      },
    };
  },
  modes: {
    PREFER_ON_DEVICE: InferenceMode.PREFER_ON_DEVICE,
    ONLY_ON_DEVICE: InferenceMode.ONLY_ON_DEVICE,
    ONLY_IN_CLOUD: InferenceMode.ONLY_IN_CLOUD,
  },
};

const required = [
  'FIRST_FIVE_FIREBASE_API_KEY', 'FIRST_FIVE_FIREBASE_AUTH_DOMAIN',
  'FIRST_FIVE_FIREBASE_PROJECT_ID', 'FIRST_FIVE_FIREBASE_APP_ID',
] as const;

/** Read public Firebase web config. Returns null when the live probe is not configured. */
export function firebaseConfigFromEnv(
  source: Record<string, string | undefined>,
): FirebaseWebConfig | null {
  if (required.some((name) => !source[name])) return null;
  const get = (name: string): string => source[name] ?? '';
  return {
    apiKey: get('FIRST_FIVE_FIREBASE_API_KEY'),
    authDomain: get('FIRST_FIVE_FIREBASE_AUTH_DOMAIN'),
    projectId: get('FIRST_FIVE_FIREBASE_PROJECT_ID'),
    appId: get('FIRST_FIVE_FIREBASE_APP_ID'),
    ...(source.FIRST_FIVE_FIREBASE_MESSAGING_SENDER_ID
      ? { messagingSenderId: source.FIRST_FIVE_FIREBASE_MESSAGING_SENDER_ID }
      : {}),
    ...(source.FIRST_FIVE_FIREBASE_STORAGE_BUCKET
      ? { storageBucket: source.FIRST_FIVE_FIREBASE_STORAGE_BUCKET }
      : {}),
  };
}

export function appCheckFromEnv(
  source: Record<string, string | undefined>,
): AppCheckConfig | null {
  const provider = source.FIRST_FIVE_APP_CHECK_PROVIDER || undefined;
  if (provider !== undefined && provider !== 'recaptcha-v3' && provider !== 'recaptcha-enterprise') {
    throw new Error('Set FIRST_FIVE_APP_CHECK_PROVIDER to recaptcha-v3 or recaptcha-enterprise.');
  }
  const siteKey = source.FIRST_FIVE_APP_CHECK_SITE_KEY;
  if (!siteKey) {
    if (provider) throw new Error('Set FIRST_FIVE_APP_CHECK_SITE_KEY to the site key for the selected App Check provider.');
    return null;
  }
  const debugToken = source.FIRST_FIVE_APP_CHECK_DEBUG_TOKEN;
  return { siteKey, ...(provider && { provider }), ...(debugToken && { debugToken }) };
}
