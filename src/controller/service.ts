import { createCampaign } from '../campaign/index.ts';
import { createCloudInvestigator } from '../investigator/index.ts';
import {
  appCheckFromEnv, FirebaseInferenceAdapter, firebaseConfigFromEnv,
} from '../inference/index.ts';
import { getReportNextStep } from '../contracts/index.ts';
import type {
  ControllerBridge, DeviceStatus, InferenceAdapter, PlaytestService, RunId, RunOptions, RunRecord,
} from '../contracts/index.ts';

export interface ControllerPlaytestService extends PlaytestService {
  /** The displayed checkpoint lets the click prepare the device before the authoritative store read. */
  retryReport(runId: RunId, options: RunOptions, checkpoint?: RunRecord): Promise<RunRecord>;
}

export interface ControllerServiceOptions {
  /**
   * Replace only model responses for repeatable browser checks. Real Chrome, storage,
   * recording and controller UI stay in the path; the production default is Firebase AI Logic.
   */
  inference?: InferenceAdapter | null;
  /** Defaults to Vite's public environment. */
  configSource?: Record<string, string | undefined>;
}

export interface ControllerServiceResult {
  service: ControllerPlaytestService | null;
  error: string | null;
}

/**
 * Compose the campaign and cloud investigator into the single PlaytestService the
 * controller calls. The investigator owns follow-up scheduling; the campaign's
 * player executes the cloud-requested scenario in its own fresh browser context.
 */
export function createPlaytestService(
  bridge: ControllerBridge,
  inference: InferenceAdapter,
): ControllerPlaytestService {
  const campaign = createCampaign({ runner: bridge, inference, store: bridge, hasComputeHeadroom: bridge.hasComputeHeadroom });
  function createInvestigator(prepareForRetry?: () => Promise<DeviceStatus>) {
    return createCloudInvestigator({
      inference,
      store: bridge,
      evidence: bridge,
      player: async ({ run, attemptId, options }) => {
        if (prepareForRetry && !run.input.allowCloudFrames) {
          const status = await prepareForRetry();
          options.signal.throwIfAborted();
          if (status.state !== 'ready') {
            throw new Error(status.state === 'failed' ? status.message :
              `On-device model is ${status.state}. Retry Report to prepare it for the saved follow-up.`);
          }
        }
        const updated = await campaign.playFollowUp(run, options);
        const attempt = updated.attempts.find((item) => item.id === attemptId);
        if (!attempt) throw new Error('The campaign did not save the follow-up attempt.');
        return attempt;
      },
    });
  }

  return {
    async start(input, options) {
      const played = await campaign.start(input, options);
      if (options.signal.aborted || played.phase === 'stopped' || played.phase === 'failed' ||
          played.phase === 'completed') {
        return played;
      }
      return createInvestigator().investigate(played, options);
    },
    retryReport(runId, options, checkpoint) {
      let preparation: Promise<DeviceStatus> | undefined;
      const prepare = () => preparation ??= campaign.prepareDevice(options);
      if (checkpoint?.id === runId && !checkpoint.input.allowCloudFrames) {
        const step = getReportNextStep(checkpoint);
        if (step === 'run-follow-up' || step === 'request-follow-up') prepare();
      }
      // The investigator reloads the run and waits for Nano only if it needs the player.
      return createInvestigator(prepare).retryReport(runId, options);
    },
  };
}

/** Resolve the service from the trusted bridge and public Firebase web configuration. */
export function createControllerService(
  bridge: ControllerBridge | null,
  options: ControllerServiceOptions = {},
): ControllerServiceResult {
  if (!bridge) {
    return {
      service: null,
      error: 'The local Chrome runner bridge is unavailable. Launch First Five with npm start.',
    };
  }
  if (options.inference) {
    return { service: createPlaytestService(bridge, options.inference), error: null };
  }
  const source = options.configSource ??
    ((import.meta as { env?: Record<string, string | undefined> }).env ?? {});
  const config = firebaseConfigFromEnv({
    FIRST_FIVE_FIREBASE_API_KEY: source.VITE_FIREBASE_API_KEY,
    FIRST_FIVE_FIREBASE_AUTH_DOMAIN: source.VITE_FIREBASE_AUTH_DOMAIN,
    FIRST_FIVE_FIREBASE_PROJECT_ID: source.VITE_FIREBASE_PROJECT_ID,
    FIRST_FIVE_FIREBASE_APP_ID: source.VITE_FIREBASE_APP_ID,
    FIRST_FIVE_FIREBASE_MESSAGING_SENDER_ID: source.VITE_FIREBASE_MESSAGING_SENDER_ID,
    FIRST_FIVE_FIREBASE_STORAGE_BUCKET: source.VITE_FIREBASE_STORAGE_BUCKET,
  });
  if (!config) {
    return {
      service: null,
      error: 'Firebase AI Logic web configuration is missing. Set the public VITE_FIREBASE_* values in a local .env and restart npm start.',
    };
  }
  let appCheck: ReturnType<typeof appCheckFromEnv>;
  try {
    appCheck = appCheckFromEnv({
      FIRST_FIVE_APP_CHECK_PROVIDER: source.VITE_APP_CHECK_PROVIDER,
      FIRST_FIVE_APP_CHECK_SITE_KEY: source.VITE_APP_CHECK_SITE_KEY,
      FIRST_FIVE_APP_CHECK_DEBUG_TOKEN: source.VITE_APP_CHECK_DEBUG_TOKEN,
    });
  } catch (error) {
    return { service: null, error: error instanceof Error ? error.message : String(error) };
  }
  const inference = new FirebaseInferenceAdapter({
    config,
    ...(appCheck ? { appCheck } : {}),
  });
  return { service: createPlaytestService(bridge, inference), error: null };
}
