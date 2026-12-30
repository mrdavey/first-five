import {
  createId, matchingCaption, observeMilestones, parseModelOutput, portableDefaults,
  type ActionEvent, type AttemptRecord, type AttemptStopReason, type BrowserRunner, type CapturedObservation,
  type InferenceAdapter, type InferenceRequest, type Observation, type RunOptions, type RunRecord, type Scenario, type TrialRecord,
} from '../contracts/index.ts';
import { checkInferenceTrace, errorMessage, isModelDecodeError, untilAborted } from './model.ts';
import { gameplayFrame } from './playthrough.ts';
import { styleInstruction } from './player-style.ts';

const objective = 'Play the game using the visible instructions. Explore what you can do.';
const outcome = 'Describe what you can see when play ends.';

export function independentSlots({ input, limits }: Pick<RunRecord, 'input' | 'limits'>): Scenario[] {
  const request = input.portable?.request;
  return Array.from({ length: limits.scoredAttempts }, (_, index) => ({
    id: createId('scenario'), kind: 'scored', description: objective, observableOutcome: outcome,
    conditionId: request?.alternate && index % 2 === 1 ? input.portable!.test.hint!.conditionId : request?.conditionId ?? 'unaided',
  }));
}

/** Construct by allowlist. Do not pass the evaluator, scenario ID or the run
 * into a model, including repair and compact fallback paths. */
function playerRequest(frame: CapturedObservation, attempt: AttemptRecord, allowCloudFrames: boolean, decisions: boolean,
  brief: string, hint?: string, retry?: 'expired' | 'invalid'): Extract<InferenceRequest, { purpose: 'play' }> {
  return {
    purpose: 'play', route: decisions ? 'decision-preferred' : 'device-preferred', allowCloudFrames,
    input: {
      scenario: { description: brief, observableOutcome: outcome }, image: frame.image,
      visibleText: frame.visibleText, visibleControls: frame.visibleControls, controlsChanged: frame.controlsChanged,
      ...(hint ? { instructions: hint } : {}),
      ...(retry === 'expired' ? { afterDecisionTimeout: true } : {}),
      ...(retry === 'invalid' ? { afterInvalidDecision: true, correction: 'Choose one valid action from the current screen.' } : {}),
      history: attempt.events.slice(-8).map(({ id, action, result, expectedChange, observedChange, inference }) =>
        ({ id, action, result, expectedChange, observedChange, inference })),
    },
  };
}

function usable(frame: CapturedObservation) {
  if (frame.visibleControls?.length || frame.observation.result) return true;
  if (frame.visibleText?.length) return frame.visibleText.some(line => !/^(loading|initializing|please wait)[. …\d%]*$/i.test(line.trim()));
  return !frame.diagnostics?.pendingAssets && (!frame.sceneSample || new Set(frame.sceneSample.replaceAll('=', '')).size > 2);
}

export async function playIndependent(
  runner: BrowserRunner, inference: InferenceAdapter, run: RunRecord, scenario: Scenario,
  started: AttemptRecord, options: RunOptions, save: (attempt: AttemptRecord) => Promise<void>,
  now = () => performance.now(),
): Promise<AttemptRecord> {
  const { input, limits } = run;
  const { test, request } = input.portable ?? {};
  const scheduled = test?.hint && test.hint.conditionId === scenario.conditionId ? test.hint : undefined;
  const evidence: Required<Pick<TrialRecord, 'milestones' | 'failures'>> = { milestones: [], failures: [] };
  const trial: TrialRecord = { ...evidence, startupMs: 0, elapsedMs: 0, inputs: 0, ...(scheduled ? { hint: {} } : {}) };
  const style = request?.player.style ?? 'novice';
  const attempt: AttemptRecord = { ...started, observations: [], events: [], evidence: [], trial, playerStyle: style };
  const brief = (input.mode === 'directed' ? test!.playerBrief! : objective) + ' ' + styleInstruction[style];
  const allowCloud = input.allowCloudFrames && input.allowCloudText === true && request?.player.route !== 'device-only';
  const startupMs = limits.maxStartupMs ?? portableDefaults.maxStartupMs;
  const maxInputs = limits.maxInputsPerAttempt ?? portableDefaults.maxInputsPerAttempt;
  const began = now();
  let origin: number | undefined;
  let deadline = AbortSignal.timeout(startupMs);
  let signal = AbortSignal.any([options.signal, deadline]);
  let pending: Promise<void> | undefined;
  let failure: AttemptStopReason = 'browser-error';
  let stopReason: AttemptStopReason = 'decision-limit', observedOutcome = 'Decision limit reached.';
  const elapsed = () => origin === undefined ? 0 : Math.max(0, Math.floor(now() - origin));
  const check = () => {
    signal.throwIfAborted();
    if (origin === undefined ? now() - began >= startupMs : elapsed() >= limits.maxAttemptMs) {
      throw Error('Deadline reached.');
    }
  };

  async function capture(event?: ActionEvent): Promise<CapturedObservation> {
    check();
    const frame = await untilAborted(signal, () => runner.capture(attempt.id));
    if (frame.evidence.attemptId !== attempt.id || frame.evidence.id !== frame.observation.frameId) throw Error('Frame owner mismatch.');
    const before = attempt.observations.at(-1);
    const observation: Observation = { ...frame.observation, captions: (frame.visibleText ?? frame.renderedText ?? [])
      .filter(line => line.length <= 500).slice(0, 64) };
    attempt.observations.push(observation);
    attempt.evidence.push(frame.evidence);
    check();
    if (origin === undefined && (test?.startGate ? !!matchingCaption(observation, test.startGate) : usable(frame))) {
      origin = now();
      trial.startupMs = Math.floor(origin - began);
      trial.startObservationId = observation.id;
      deadline = AbortSignal.timeout(limits.maxAttemptMs);
      signal = AbortSignal.any([options.signal, deadline]);
    }
    if (origin !== undefined) {
      const captured = trial.startObservationId === observation.id ? 0 : elapsed();
      if (captured >= limits.maxAttemptMs) throw Error('Deadline reached.');
      observation.playMs = captured;
      trial.elapsedMs = observation.playMs;
      if (event) {
        event.afterObservationId = observation.id;
        event.observedChange = observation.captions?.find(line => !before?.captions?.includes(line));
      }
      if (test) observeMilestones(test, evidence, observation, before, event);
      if (scheduled && trial.hint && trial.hint.eligibleMs === undefined && observation.playMs >= (scheduled.afterMs ?? 0) &&
          (!scheduled.onMilestone || trial.milestones.some(m => m.id === scheduled.onMilestone))) {
        trial.hint.eligibleMs = observation.playMs;
        trial.hint.observationId = observation.id;
      }
    }
    options.onProgress?.({ latestFrame: frame });
    return frame;
  }

  try {
    await untilAborted(signal, () => runner.openAttempt({ runId: run.id, attemptId: attempt.id,
      gameUrl: input.gameUrl, sound: input.sound, viewport: request?.viewport, readResultScreen: true }));
    let frame = await capture();
    while (origin === undefined) {
      await untilAborted(signal, () => new Promise(resolve => setTimeout(resolve, 75)));
      frame = await capture();
    }
    let retry: 'invalid' | 'expired' | undefined;
    let lastSaved = -1;
    while (true) {
      check();
      const result = frame.observation.result;
      if (result) {
        stopReason = result.kind;
        observedOutcome = result.summary;
        break;
      }
      if (attempt.decisions >= limits.maxDecisionsPerAttempt) break;
      if (trial.inputs >= maxInputs) {
        stopReason = 'input-limit';
        observedOutcome = 'Input limit reached.';
        break;
      }
      const deliver = trial.hint?.eligibleMs !== undefined && trial.hint.deliveredMs === undefined &&
        trial.milestones.length !== test?.milestones.length;
      const decisionStart = elapsed();
      const player = playerRequest(frame, attempt, allowCloud, !!input.decisionIntervalMs, brief,
        deliver ? scheduled?.text : undefined, retry);
      check();
      player.allowCloudText = input.allowCloudText;
      const decisionNumber = ++attempt.decisions;
      if (deliver && trial.hint) {
        trial.hint.deliveredMs = elapsed();
        trial.hint.decisionNumber = decisionNumber;
      }
      failure = 'model-error';
      let decision;
      let trace;
      try {
        const reply = await untilAborted(signal, () => inference.generate(player, signal));
        checkInferenceTrace(player, reply);
        trace = attempt.lastInference = reply.trace;
        options.onProgress?.({ inference: trace });
        decision = parseModelOutput('play', reply.output);
        if (deliver && trial.hint && decision.acknowledgedHint) trial.hint.acknowledgedMs = elapsed();
        retry = undefined;
      } catch (error) {
        check();
        if (retry) throw error;
        if (error instanceof Error && error.message === 'Decision frame expired.') {
          retry = 'expired';
          attempt.decisionTimeouts = (attempt.decisionTimeouts ?? 0) + 1;
        } else if (isModelDecodeError(error) || error instanceof Error && error.name === 'ZodError') {
          retry = 'invalid';
          attempt.invalidReplies = (attempt.invalidReplies ?? 0) + 1;
          attempt.lastInvalidDecision = { number: decisionNumber, reason: 'Unexpected player reply structure.' };
        } else throw error;
        failure = 'browser-error';
        frame = await capture();
        continue;
      }
      check();
      if (decision.type === 'finish') {
        stopReason = decision.outcome;
        observedOutcome = decision.detail;
        break;
      }
      const { action, expectedChange } = decision;
      failure = 'browser-error';
      const actionId = createId('action');
      const beforeObservationId = frame.observation.id;
      const playState = gameplayFrame(frame, 'playing') ? 'gameplay' : 'other';
      let event: ActionEvent | undefined;
      await untilAborted(signal, () => {
        check();
        trial.inputs++;
        pending = runner.execute({ attemptId: attempt.id, actionId, action, beforeObservationId }).then(execution => {
          if (execution.actionId !== actionId) throw Error('Input owner mismatch.');
          options.onInputTiming?.(execution);
          event = { ...execution, action, expectedChange, beforeObservationId, playState, id: createId('event'), decisionNumber, inference: trace };
          attempt.events.push(event);
        });
        return pending;
      });
      frame = await capture(event);
      if (deliver || trial.elapsedMs - lastSaved >= 5000 || trial.inputs === 1) {
        lastSaved = trial.elapsedMs;
        await save(structuredClone(attempt));
      }
      const interval = input.decisionIntervalMs;
      if (interval && trial.inputs < maxInputs && attempt.decisions < limits.maxDecisionsPerAttempt && !frame.observation.result) {
        const remaining = interval - (elapsed() - decisionStart);
        if (remaining > 0) {
          await untilAborted(signal, () => new Promise(resolve => setTimeout(resolve, remaining)));
          frame = await capture();
        }
      }
    }
  } catch (error) {
    if (options.signal.aborted && signal.reason === options.signal.reason) {
      stopReason = 'cancelled';
      observedOutcome = 'Play stopped.';
    } else if (deadline.aborted || (origin === undefined ? now() - began >= startupMs : elapsed() >= limits.maxAttemptMs)) {
      stopReason = origin === undefined ? 'startup-limit' : 'time-limit';
      observedOutcome = origin === undefined ? 'The start screen was not reached in time.' : 'Play time expired.';
    } else {
      stopReason = failure;
      observedOutcome = errorMessage(error);
    }
  } finally {
    if (origin === undefined) trial.startupMs = Math.floor(now() - began);
    trial.elapsedMs = elapsed();
    attempt.outcome = { stopReason, observedOutcome, endedAt: new Date().toISOString() };
    // closeAttempt releases held inputs and waits for the runner's in-flight work.
    const video = await runner.closeAttempt(attempt.id).catch(() => null);
    await pending?.catch(() => {});
    if (video?.attemptId === attempt.id) attempt.evidence.push(video);
  }
  return attempt;
}
