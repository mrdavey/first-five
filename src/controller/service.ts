import { briefChoices, createReportBrief } from '../investigator/report-brief.ts';
import { describePlayCoverage } from '../investigator/play-coverage.ts';
import { withRunMetrics } from './metrics.ts';
import { moveCandidates } from '../campaign/moves.ts';
import { reviewControls } from '../campaign/review-controls.ts';
import { mergeKnowledge } from '../contracts/index.ts';
import { createCampaign } from '../campaign/index.ts';
import { createCloudInvestigator, createEvidenceFrameLoader } from '../investigator/index.ts';
import {
  appCheckFromEnv, FirebaseInferenceAdapter, firebaseConfigFromEnv,
} from '../inference/index.ts';
import { measureDemoMotion } from '../inference/frame-change.ts';
import { formatGameAction } from '../game-controls.ts';
import { checkInferenceTrace } from '../campaign/model.ts';
import { getReportNextStep, gameUrlSchema, normalizeRunInput, parseModelOutput } from '../contracts/index.ts';
import type {
  ControllerBridge, DemonstrationService, InferenceRequest, DeviceStatus, InferenceAdapter, PlaytestService, RunId, RunOptions, RunRecord,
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
  const teaching = composePlaytestService(bridge, inference).teaching;
  let active = false;
  async function measured(options: RunOptions, mode: 'start' | 'retry' | 'brief', operation: (service: ControllerPlaytestService, runOptions: RunOptions) => Promise<RunRecord>) {
    if (active) throw new Error('A playtest is already active.');
    active = true;
    try {
      return await withRunMetrics(bridge, inference, options,
        (ports, model, runOptions) => operation(composePlaytestService(ports, model), runOptions), mode);
    } finally { active = false; }
  }
  return {
    teaching,
    setGameMuted: bridge.setGameMuted,
    regenerateBrief: (id, options) => measured(options, 'brief', (service, activeOptions) => service.regenerateBrief!(id, activeOptions)),
    start: (input, options) => measured(options, 'start', (service, activeOptions) => service.start(input, activeOptions)),
    retryReport: (id, options, checkpoint) => measured(options, 'retry',
      (service, activeOptions) => service.retryReport(id, activeOptions, checkpoint)),
  };
}

function composePlaytestService(bridge: ControllerBridge, inference: InferenceAdapter): ControllerPlaytestService {
  function permittedModel(allowCloudText?: boolean): InferenceAdapter {
    if (allowCloudText !== false) return inference;
    return {
      prepareDevice: inference.prepareDevice.bind(inference),
      async generate(request, signal, observe) {
        if (request.route === 'cloud-only') throw new Error('Cloud text sharing is off.');
        const restricted = { ...request, allowCloudText: false };
        const reply = await inference.generate(restricted, signal, observe);
        checkInferenceTrace(restricted, reply);
        return reply;
      },
    };
  }
  function makeCampaign(allowCloudText?: boolean) {
    return createCampaign({ runner: bridge, inference: permittedModel(allowCloudText), store: bridge,
      hasComputeHeadroom: bridge.hasComputeHeadroom, loadFrame: createEvidenceFrameLoader(bridge) });
  }
  const campaign = makeCampaign();
  async function finishEvidence(run: RunRecord, options: RunOptions) {
    if (run.phase === 'completed' || options.signal.aborted) return run;
    const next: RunRecord = { ...run, phase: 'completed', failure: undefined, revision: run.revision + 1,
      updatedAt: new Date().toISOString(), followUp: { status: 'skipped', reason: 'Evidence-only finish.' } };
    await bridge.saveRun(next, run.revision);
    options.onCheckpoint?.(next);
    return next;
  }
  function createInvestigator(prepareForRetry?: () => Promise<DeviceStatus>) {
    async function requireDevice(signal?: AbortSignal) {
      if (!prepareForRetry) return;
      const status = await prepareForRetry();
      signal?.throwIfAborted();
      if (status.state !== 'ready') throw new Error(status.state === 'failed' ? status.message :
        `On-device model is ${status.state}. Retry Report to prepare it for the saved run.`);
    }
    return createCloudInvestigator({
      inference: prepareForRetry ? {
        prepareDevice: inference.prepareDevice.bind(inference),
        async generate(request, signal) {
          // Only the local summary waits, within its existing deadline.
          if (request.purpose === 'report-brief') await requireDevice(signal);
          return inference.generate(request, signal);
        },
      } : inference,
      store: bridge,
      evidence: bridge,
      player: async ({ run, attemptId, options }) => {
        if (prepareForRetry && !run.input.allowCloudFrames) await requireDevice(options.signal);
        const updated = await campaign.playFollowUp(run, options);
        const attempt = updated.attempts.find((item) => item.id === attemptId);
        if (!attempt) throw new Error('The campaign did not save the follow-up attempt.');
        return attempt;
      },
    });
  }

  const teaching: DemonstrationService = {
    openDemo: bridge.openDemo, demoFrame: bridge.demoFrame, demoInput: bridge.demoInput,
    closeDemo: bridge.closeDemo, finishDemo: bridge.finishDemo,
    async learn(capturing, draft, previous, options) {
      const { input } = normalizeRunInput(draft);
      const { gameUrl } = input;
      const model = permittedModel(input.allowCloudText);
      if (previous && previous.gameUrl !== gameUrl) throw new Error('The previous demonstration belongs to another game.');
      const preparation = inference.prepareDevice(device => options?.onProgress?.({ device }), options?.signal);
      const [capture, device, prior] = await Promise.all([capturing, preparation, previous?.knowledge ?? bridge.loadGameLessons(gameUrl)]);
      if (!capture.actions.length) throw new Error('Play at least one control in the game, then choose Finished demonstrating.');
      options?.signal.throwIfAborted();
      const examples = device.state === 'ready' || input.allowCloudFrames ? capture.examples : [];
      const actions = [...new Map([...(previous?.actions ?? []), ...capture.actions].map(a => [JSON.stringify(a), a])).values()];
      const knowledge = structuredClone(prior ?? { controls: [], objectives: [], limitations: [], triedPaths: [] });
      const observations: Array<{ input: string; effect: string }> = [];
      const uncertainties: string[] = [];
      // Analyze one action at a time so a visual observation is bound to the actual input.
      for (const example of examples.length ? examples : [{ action: capture.actions[0]! }]) {
        const frames = 'before' in example ? { before: example.before, after: example.after } : undefined;
        const measuredMotion = frames ? await measureDemoMotion(frames.before, frames.after) : undefined;
        const request: InferenceRequest = {
          purpose: 'demonstration', route: 'device-preferred', allowCloudFrames: input.allowCloudFrames,
          input: { action: example.action, instructions: input.instructions?.trim(), frames, measuredMotion },
        };
        const reply = await model.generate(request, options?.signal);
        checkInferenceTrace(request, reply);
        const result = parseModelOutput('demonstration', reply.output);
        const label = formatGameAction(example.action) + ' — ';
        if (frames && frames.before.base64 !== frames.after.base64 && (result.observed || measuredMotion)) {
          observations.push({ input: formatGameAction(example.action), effect: result.observed ? result.effect : measuredMotion! });
        } else if (!knowledge.controls.some(line => line.startsWith(label))) {
          const uncertain = label + 'screen effect unconfirmed.';
          uncertainties.push(uncertain);
        }
      }
      const reviewed = await reviewControls(model, input, observations, uncertainties, prior ?? undefined, options?.signal);
      const confirmedKeys = capture.actions.flatMap(action => action.type === 'key' &&
        reviewed.controls.some(line => line.startsWith(formatGameAction(action) + ' — ')) ? [action.key] : []);
      const previousKeys = knowledge.keys ?? moveCandidates(knowledge, []).flatMap(({ action }) => action.type === 'key' ? [action.key] : []);
      knowledge.keys = [...new Set([...previousKeys, ...confirmedKeys])];
      for (const row of observations) {
        const prefix = row.input + ' — ';
        if (reviewed.controls.some(line => line.startsWith(prefix))) {
          knowledge.controls = knowledge.controls.filter(line => !line.startsWith(prefix));
          knowledge.limitations = knowledge.limitations.filter(line => !line.startsWith(prefix));
        }
      }
      if (!examples.length && !knowledge.limitations.includes('Screen effects were unavailable for this demonstration.')) {
        knowledge.limitations.push('Screen effects were unavailable for this demonstration.');
      }
      if (!examples.length) {
        knowledge.triedPaths = [...new Set([...knowledge.triedPaths, ...capture.actions.map(formatGameAction)])];
      }
      return { gameUrl, rounds: (previous?.rounds ?? 0) + 1, knowledge: mergeKnowledge(knowledge, { ...reviewed, triedPaths: [] }),
        questions: [...new Set(reviewed.questions)].filter(q => !knowledge.clarifications?.some(answer => answer.startsWith(q + ' '))), actions, inference: reviewed.trace };
    },
  };
  async function finishReport(played: RunRecord, options: RunOptions, investigator = createInvestigator()) {
    if (!options.finishEarly?.aborted || options.signal.aborted || played.report || !played.knowledge) return played;
    const reserved = played.followUp.status === 'requested' ? played.followUp.request : undefined;
    const recorded = reserved && played.attempts.some(attempt => attempt.id === reserved.attemptId && attempt.outcome);
    const early: RunRecord = { ...played, revision: played.revision + 1, updatedAt: new Date().toISOString(),
      phase: 'reporting', endedEarly: true, failure: undefined,
      followUp: played.followUp.status === 'completed' || recorded
        ? played.followUp : { status: 'skipped', reason: 'Player requested an early report.' } };
    await bridge.saveRun(early, played.revision);
    options.onCheckpoint?.(early);
    return investigator.investigate(early, options);
  }

  function playOptions(options: RunOptions) {
    return options.finishEarly ? { ...options, signal: AbortSignal.any([options.signal, options.finishEarly]) } : options;
  }
  return {
    teaching,
    async regenerateBrief(runId, options) {
      // Start device preparation inside the button gesture. Only load the saved checkpoint.
      const preparation = campaign.prepareDevice(options);
      const [run, device] = await Promise.all([bridge.loadRun(runId), preparation]);
      options.signal.throwIfAborted();
      if (!run?.report || run.phase !== 'completed') throw new Error('Open a completed playtest to summarize it.');
      if (run.report.brief?.source === 'device') return run;
      if (device.state !== 'ready') throw new Error('The on-device model is unavailable. The recorded summary is still available.');
      const coverage = describePlayCoverage(run);
      const brief = await createReportBrief(briefChoices(run, run.report, coverage), inference, options);
      const next: RunRecord = { ...run, report: { ...run.report, playCoverage: coverage, brief }, updatedAt: new Date().toISOString(), revision: run.revision + 1 };
      await bridge.saveRun(next, run.revision);
      options.onCheckpoint?.(next);
      return next;
    },
    async start(input, options) {
      if (options.demonstration && (!options.demonstration.actions.length || options.demonstration.gameUrl !== gameUrlSchema.parse(input.gameUrl))) {
        throw new Error('The demonstration must include an input from this game.');
      }
      const active = playOptions(options);
      const played = await makeCampaign(normalizeRunInput(input).input.allowCloudText).start(input, active);
      if (played.input.mode === 'independent' || played.input.mode === 'directed') return played;
      if (played.input.allowCloudText === false) {
        if (played.phase === 'failed' || played.phase === 'stopped' && !options.finishEarly?.aborted) return played;
        return finishEvidence(played, options);
      }
      if (options.finishEarly?.aborted) return finishReport(played, options);
      if (options.signal.aborted || played.phase === 'stopped' || played.phase === 'failed' ||
          played.phase === 'completed') {
        return played;
      }
      return finishReport(await createInvestigator().investigate(played, active), options);
    },
    async retryReport(runId, options, checkpoint) {
      const done = new AbortController();
      let preparation: Promise<DeviceStatus> | undefined;
      const prepare = () => preparation ??= campaign.prepareDevice({ ...options, signal: AbortSignal.any([options.signal, done.signal]) });
      const step = checkpoint?.id === runId ? getReportNextStep(checkpoint) : undefined;
      try {
        // Chrome may need the retry click to prepare the model. Start before the first store or runner call.
        if (step !== 'done' && step !== null) void prepare();
        if (checkpoint && (step === 'run-follow-up' || step === 'request-follow-up' || step === 'recover-follow-up')) {
          await bridge.setGameMuted(runId, checkpoint.input.sound === false);
        }
        const stored = await bridge.loadRun(runId);
        if (!stored) throw new Error('Saved run was not found.');
        if (stored.input.mode === 'independent' || stored.input.mode === 'directed') return stored;
        if (stored.input.allowCloudText === false) {
          if (!getReportNextStep(stored)) throw new Error('This checkpoint is not ready for an evidence-only finish.');
          return await finishEvidence(stored, options);
        }
        const investigator = createInvestigator(prepare);
        const result = await investigator.retryReport(runId, playOptions(options));
        return await finishReport(result, options, investigator);
      } finally {
        done.abort();
      }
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
  const decisionsEnabled = source.VITE_DECISIONS_ENABLED === 'true';
  const inference = new FirebaseInferenceAdapter({
    config, decisions: decisionsEnabled ? bridge : undefined,
    ...(appCheck ? { appCheck } : {}),
  });
  return { service: { ...createPlaytestService(bridge, inference), decisionsEnabled }, error: null };
}
