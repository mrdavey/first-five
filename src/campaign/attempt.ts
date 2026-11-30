import { createId, parseModelOutput } from '../contracts/index.ts';
import type {
  ActionEvent, AttemptRecord, AttemptStopReason, AttemptSummary, BrowserRunner,
  CapturedObservation, GameAction, InferenceAdapter, InferenceRequest, RunLimits, RunOptions, RunRecord, Scenario,
} from '../contracts/index.ts';
import { checkInferenceTrace, errorMessage, isModelDecodeError, untilAborted } from './model.ts';
import { createStartupTracker, isStartupWaitDecision } from './startup.ts';

const RECENT_ACTIONS = 8;
const MAX_INVALID_DECISIONS = 2;

function summarizeEvents(events: ActionEvent[]): AttemptSummary['events'] {
  return events.map(({ id, action, expectedChange, observedChange, result, inference }) => ({
    id, action, expectedChange, observedChange, result, inference,
  }));
}

export function summarizeAttempt(scenario: Scenario, attempt: AttemptRecord): AttemptSummary {
  return {
    attemptId: attempt.id,
    scenarioId: scenario.id,
    kind: scenario.kind,
    description: scenario.description,
    observableOutcome: scenario.observableOutcome,
    stopReason: attempt.outcome?.stopReason,
    observedOutcome: attempt.outcome?.observedOutcome,
    events: summarizeEvents(attempt.events),
  };
}

export async function playAttempt(
  runner: BrowserRunner,
  inference: InferenceAdapter,
  run: RunRecord,
  scenario: Scenario,
  started: AttemptRecord,
  limits: RunLimits,
  options: RunOptions,
): Promise<AttemptRecord> {
  const attempt: AttemptRecord = { ...started, observations: [], events: [], evidence: [] };
  const attemptStartMs = performance.now();
  const deadline = AbortSignal.timeout(limits.maxAttemptMs);
  const signal = AbortSignal.any([options.signal, deadline]);
  const startup = createStartupTracker();
  let openingStarted = false;
  let acceptEvidence = true;
  let failure: AttemptStopReason = 'browser-error';
  let stopReason: AttemptStopReason = 'decision-limit';
  let observedOutcome = 'The decision limit was reached.';

  function capture(event?: ActionEvent, before?: CapturedObservation): Promise<CapturedObservation> {
    return untilAborted(signal, async () => {
      const frame = await runner.capture(attempt.id);
      if (!acceptEvidence) return frame;
      attempt.observations.push(frame.observation);
      attempt.evidence.push(frame.evidence);
      if (event && before) {
        event.afterObservationId = frame.observation.id;
        event.observedChange = before.image.base64 === frame.image.base64
          ? 'The captured image matched the previous frame.'
          : 'The captured image differed from the previous frame.';
      }
      if (!signal.aborted) options.onProgress?.({ latestFrame: frame });
      return frame;
    });
  }

  try {
    await untilAborted(signal, () => {
      openingStarted = true;
      return runner.openAttempt({ runId: run.id, attemptId: attempt.id, gameUrl: run.input.gameUrl });
    });
    let frame = await capture();
    let beforeFixedMove: CapturedObservation['image'] | undefined;
    startup.observeInitial(frame.diagnostics);
    let invalidDecisions = 0;
    while (attempt.decisions < limits.maxDecisionsPerAttempt) {
      failure = 'model-error';
      const request: InferenceRequest = {
        purpose: 'play',
        route: 'device-preferred',
        allowCloudFrames: run.input.allowCloudFrames,
        input: {
          instructions: run.input.instructions,
          knowledge: run.knowledge,
          ...(run.moves?.length ? { moves: run.moves } : {}),
          scenario: { description: scenario.description, observableOutcome: scenario.observableOutcome },
          image: frame.image,
          ...(beforeFixedMove ? { beforeFixedMove } : {}),
          history: summarizeEvents(attempt.events.slice(-RECENT_ACTIONS)),
        },
      };
      let reply;
      try {
        reply = await untilAborted(signal, () => inference.generate(request, signal));
      } catch (error) {
        if (!signal.aborted && isModelDecodeError(error)) {
          attempt.decisions++;
          invalidDecisions++;
          if (invalidDecisions < MAX_INVALID_DECISIONS && attempt.decisions < limits.maxDecisionsPerAttempt) {
            continue;
          }
        }
        throw error;
      }
      attempt.decisions++;
      checkInferenceTrace(request, reply);
      attempt.lastInference = reply.trace;
      options.onProgress?.({ inference: reply.trace });

      let decision;
      try {
        decision = parseModelOutput('play', reply.output);
      } catch {
        invalidDecisions++;
        if (invalidDecisions >= MAX_INVALID_DECISIONS || attempt.decisions === limits.maxDecisionsPerAttempt) {
          throw new Error('The player returned an invalid decision.');
        }
        continue;
      }
      invalidDecisions = 0;

      const previousEvent = attempt.events.at(-1);
      if (previousEvent?.afterObservationId && decision.previousObservedChange) {
        previousEvent.observedChange = decision.previousObservedChange;
      }

      const remainingAttemptMs = Math.max(0, limits.maxAttemptMs - (performance.now() - attemptStartMs));
      const startupResolution = startup.resolveDecision({
        decision,
        events: attempt.events,
        decisionsUsed: attempt.decisions,
        maxDecisions: limits.maxDecisionsPerAttempt,
        remainingAttemptMs,
      });

      if (startupResolution.kind === 'blocked') {
        stopReason = 'blocked';
        observedOutcome = startupResolution.observedOutcome;
        break;
      }

      let actionToRun: GameAction;
      let expectedChange: string;
      let isStartupWait = false;
      if (startupResolution.kind === 'wait') {
        actionToRun = { type: 'wait', durationMs: startupResolution.durationMs };
        expectedChange = startupResolution.expectedChange;
        isStartupWait = true;
      } else if (decision.type === 'finish') {
        stopReason = decision.outcome;
        observedOutcome = decision.detail;
        break;
      } else {
        actionToRun = decision.action;
        expectedChange = decision.expectedChange;
        isStartupWait = isStartupWaitDecision(decision);
      }

      failure = 'browser-error';
      const actionId = createId('action');
      const eventId = createId('event');
      const beforeFrame = frame;
      const beforeObservationId = beforeFrame.observation.id;
      const event = await untilAborted(signal, async () => {
        const execution = await runner.execute({
          attemptId: attempt.id, actionId, beforeObservationId, action: actionToRun,
        });
        if (execution.actionId !== actionId) throw new Error('The browser returned a different action ID.');
        const event: ActionEvent = {
          ...execution,
          id: eventId,
          action: actionToRun,
          beforeObservationId,
          expectedChange,
          inference: reply.trace,
        };
        // Close waits for issued input to settle. Retain its result if Stop arrived mid-action.
        if (acceptEvidence) attempt.events.push(event);
        return event;
      });
      beforeFixedMove = reply.trace.playMode === 'fixed-move' ? beforeFrame.image : undefined;
      frame = await capture(event, beforeFrame);
      const afterWait = startup.recordAfterWait({
        beforeBase64: beforeFrame.image.base64,
        afterBase64: frame.image.base64,
        afterDiagnostics: frame.diagnostics,
        isStartupWait,
        events: attempt.events,
      });
      if (afterWait.stopBlockedOutcome) {
        stopReason = 'blocked';
        observedOutcome = afterWait.stopBlockedOutcome;
        break;
      }
    }
    if (stopReason === 'decision-limit') {
      const startupExhausted = startup.resolveBudgetExhaustion(attempt.events);
      if (startupExhausted) {
        stopReason = startupExhausted.stopReason;
        observedOutcome = startupExhausted.observedOutcome;
      }
    }
  } catch (error) {
    if (deadline.aborted && signal.reason === deadline.reason) {
      const startupExhausted = startup.resolveBudgetExhaustion(attempt.events);
      if (startupExhausted) {
        stopReason = startupExhausted.stopReason;
        observedOutcome = startupExhausted.observedOutcome;
      } else {
        stopReason = 'time-limit';
        observedOutcome = 'The time limit was reached.';
      }
    } else {
      stopReason = failure;
      observedOutcome = errorMessage(error);
    }
  } finally {
    if (openingStarted) {
      try {
        const video = await runner.closeAttempt(attempt.id);
        if (video) attempt.evidence.push(video);
      } catch (error) {
        stopReason = 'browser-error';
        observedOutcome = `Could not close the browser attempt. ${errorMessage(error)}`;
      }
    }
    acceptEvidence = false;
  }

  if (options.signal.aborted) {
    stopReason = 'cancelled';
    observedOutcome = 'The user stopped the attempt.';
  }

  const lastChange = attempt.events.at(-1)?.observedChange;
  if (lastChange && (stopReason === 'decision-limit' || stopReason === 'time-limit' || stopReason === 'cancelled')) {
    observedOutcome = `${observedOutcome} Last observation: ${lastChange}`;
  }
  return { ...attempt, outcome: { stopReason, observedOutcome, endedAt: new Date().toISOString() } };
}
