import { playerInstructions } from '../contracts/index.ts';
import {
  createId, parseModelOutput, requiresDeviceOnly,
} from '../contracts/index.ts';
import type {
  ActionEvent, AttemptOutcome, AttemptRecord, AttemptStopReason, BrowserRunner, EvidenceFile,
  EvidenceId, GameAction, InferenceAdapter, InferenceRequest, InferenceTrace, ModelImage, Observation,
} from '../contracts/index.ts';
import { isModelDecodeError } from '../campaign/model.ts';
import { priorPlays } from '../campaign/lessons.ts';
import { createStartupTracker, isStartupWaitDecision } from '../campaign/startup.ts';
import type { FollowUpPlayer, PlayFollowUpInput } from './types.ts';

const MAX_INVALID_DECISIONS = 2;

export interface BrowserFollowUpPlayerOptions {
  runner: BrowserRunner;
  inference: InferenceAdapter;
  onFrameCaptured?: (evidenceId: EvidenceId, image: ModelImage) => void;
  now?: () => Date;
  monotonicNow?: () => number;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : String(error);
}

function validatePlayInferenceTrace(
  request: InferenceRequest,
  trace: InferenceTrace,
): InferenceTrace {
  if (
    !trace ||
    trace.route !== 'device-preferred' ||
    (trace.source !== 'device' && trace.source !== 'cloud') ||
    typeof trace.durationMs !== 'number' ||
    !Number.isFinite(trace.durationMs) ||
    trace.durationMs < 0
  ) {
    throw new Error('Play inference reply reported an invalid trace.');
  }
  if (requiresDeviceOnly(request) && trace.source !== 'device') {
    throw new Error('Cloud fallback is not permitted for frames when cloud frame sharing is disabled.');
  }
  return trace;
}

/**
 * Default follow-up scenario player backed by the shared BrowserRunner and InferenceAdapter ports.
 * Opens a fresh context, executes bounded inputs with frame-by-frame recovery, and flushes evidence.
 */
export function createBrowserFollowUpPlayer(config: BrowserFollowUpPlayerOptions): FollowUpPlayer {
  const {
    runner,
    inference,
    onFrameCaptured,
    now = () => new Date(),
    monotonicNow = () => performance.now(),
  } = config;

  return async ({ run, scenario, attemptId, options }: PlayFollowUpInput): Promise<AttemptRecord> => {
    const startedAt = now().toISOString();
    const lessons = priorPlays(run, scenario);
    const attemptStartMs = monotonicNow();
    const observations: Observation[] = [];
    const events: ActionEvent[] = [];
    const evidence: EvidenceFile[] = [];
    let decisions = 0;
    let lastInference: InferenceTrace | undefined;
    let stopReason: AttemptStopReason = 'completed';
    let observedOutcome = '';
    let attemptOpened = false;

    const recordCapture = (captured: Awaited<ReturnType<BrowserRunner['capture']>>) => {
      observations.push(captured.observation);
      evidence.push(captured.evidence);
      onFrameCaptured?.(captured.evidence.id, captured.image);
      options.onProgress?.({ latestFrame: captured });
    };

    try {
      if (options.signal.aborted) {
        stopReason = 'cancelled';
        observedOutcome = 'Stopped before opening the follow-up game context.';
      } else {
        attemptOpened = true;
        await runner.openAttempt({
          runId: run.id,
          attemptId,
          gameUrl: run.input.gameUrl, ...(run.input.sound !== undefined ? { sound: run.input.sound } : {}),
        });

        if (options.signal.aborted) {
          stopReason = 'cancelled';
          observedOutcome = 'Stopped while opening the follow-up game context.';
        } else {
          const startup = createStartupTracker();
          let beforeFixedMove: ModelImage | undefined;
          let currentCapture = await runner.capture(attemptId);
          recordCapture(currentCapture);
          startup.observeInitial(currentCapture.diagnostics);
          let invalidDecisions = 0;

          while (true) {
            if (options.signal.aborted) {
              stopReason = 'cancelled';
              observedOutcome = 'Stopped during follow-up play.';
              break;
            }
            if (monotonicNow() - attemptStartMs >= run.limits.maxAttemptMs) {
              const startupExhausted = startup.resolveBudgetExhaustion(events);
              if (startupExhausted) {
                stopReason = startupExhausted.stopReason;
                observedOutcome = startupExhausted.observedOutcome;
              } else {
                stopReason = 'time-limit';
                observedOutcome = `Reached the ${run.limits.maxAttemptMs}ms attempt time limit.`;
              }
              break;
            }
            if (decisions >= run.limits.maxDecisionsPerAttempt) {
              const startupExhausted = startup.resolveBudgetExhaustion(events);
              if (startupExhausted) {
                stopReason = startupExhausted.stopReason;
                observedOutcome = startupExhausted.observedOutcome;
              } else {
                stopReason = 'decision-limit';
                observedOutcome = `Reached the ${run.limits.maxDecisionsPerAttempt}-decision attempt limit.`;
              }
              break;
            }

            const playRequest: InferenceRequest = {
              purpose: 'play',
              route: 'device-preferred',
              allowCloudFrames: run.input.allowCloudFrames,
              input: {
                instructions: playerInstructions(run.input.instructions, run.knowledge),
                ...(invalidDecisions ? { correction: 'Use the requested play decision format on this fresh screenshot.' } : {}),
                ...(run.knowledge ? { knowledge: run.knowledge } : {}),
                ...(lessons.length ? { priorPlays: lessons } : {}),
                ...(run.moves?.length ? { moves: run.moves } : {}),
                scenario: {
                  description: scenario.description,
                  observableOutcome: scenario.observableOutcome,
                },
                image: currentCapture.image,
                visibleControls: currentCapture.visibleControls, visibleText: currentCapture.visibleText, controlsChanged: currentCapture.controlsChanged,
                ...(beforeFixedMove ? { beforeFixedMove } : {}),
                history: events.map((event) => ({
                  id: event.id,
                  action: event.action,
                  expectedChange: event.expectedChange,
                  ...(event.observedChange ? { observedChange: event.observedChange } : {}),
                  result: event.result,
                  inference: event.inference,
                })),
              },
            };

            let reply;
            try {
              reply = await inference.generate(playRequest, options.signal);
            } catch (error) {
              if (options.signal.aborted) {
                stopReason = 'cancelled';
                observedOutcome = 'Stopped while awaiting follow-up player inference.';
              } else if (isModelDecodeError(error)) {
                decisions++;
                invalidDecisions++;
                if (invalidDecisions < MAX_INVALID_DECISIONS && decisions < run.limits.maxDecisionsPerAttempt) {
                  continue;
                }
                stopReason = 'model-error';
                observedOutcome = `Follow-up player inference failed: ${toErrorMessage(error)}`;
              } else {
                stopReason = 'model-error';
                observedOutcome = `Follow-up player inference failed: ${toErrorMessage(error)}`;
              }
              break;
            }

            if (options.signal.aborted) {
              stopReason = 'cancelled';
              observedOutcome = 'Stopped during follow-up play; discarded late model reply.';
              break;
            }

            decisions++;

            let trace: InferenceTrace;
            try {
              trace = validatePlayInferenceTrace(playRequest, reply.trace);
              lastInference = trace;
              options.onProgress?.({ inference: trace });
            } catch (error) {
              stopReason = 'model-error';
              observedOutcome = `Rejected follow-up player decision: ${toErrorMessage(error)}`;
              break;
            }

            let decision;
            try {
              decision = parseModelOutput('play', reply.output);
            } catch (error) {
              invalidDecisions++;
              if (invalidDecisions < MAX_INVALID_DECISIONS && decisions < run.limits.maxDecisionsPerAttempt) {
                continue;
              }
              stopReason = 'model-error';
              observedOutcome = `Rejected follow-up player decision: ${toErrorMessage(error)}`;
              break;
            }
            invalidDecisions = 0;

            if (decision.previousObservedChange && events.length > 0) {
              const previousEvent = events[events.length - 1];
              if (previousEvent) {
                previousEvent.observedChange = decision.previousObservedChange;
              }
            }

            const remainingAttemptMs = Math.max(
              0,
              run.limits.maxAttemptMs - (monotonicNow() - attemptStartMs),
            );
            const startupResolution = startup.resolveDecision({
              decision,
              events,
              decisionsUsed: decisions,
              maxDecisions: run.limits.maxDecisionsPerAttempt,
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

            const actionId = createId('action');
            const eventId = createId('event');
            const beforeCapture = currentCapture;
            const beforeObservationId = beforeCapture.observation.id;

            const execution = await runner.execute({
              attemptId,
              actionId,
              beforeObservationId,
              action: actionToRun,
            });

            if (execution.result === 'cancelled' || options.signal.aborted) {
              events.push({
                ...execution,
                result: 'cancelled',
                id: eventId,
                action: actionToRun,
                beforeObservationId,
                expectedChange,
                inference: trace,
              });
              stopReason = 'cancelled';
              observedOutcome = 'Stopped while executing follow-up action.';
              break;
            }

            const nextCapture = await runner.capture(attemptId);
            recordCapture(nextCapture);

            events.push({
              ...execution,
              id: eventId,
              action: actionToRun,
              beforeObservationId,
              afterObservationId: nextCapture.observation.id,
              expectedChange,
              ...(execution.result === 'stale' ? { observedChange: execution.detail ?? 'The scene changed before this input could be applied.' } : execution.result === 'failed'
                ? {
                    observedChange: execution.detail
                      ? `Action failed: ${execution.detail}`
                      : 'Action failed without changing the game state.',
                  }
                : {
                    observedChange: beforeCapture.image.base64 === nextCapture.image.base64
                      ? 'The captured image matched the previous frame.'
                      : 'The captured image differed from the previous frame.',
                  }),
              inference: trace,
            });

            const afterWait = startup.recordAfterWait({
              beforeBase64: beforeCapture.image.base64,
              afterBase64: nextCapture.image.base64,
              afterDiagnostics: nextCapture.diagnostics,
              isStartupWait,
              events,
            });
            beforeFixedMove = execution.result === 'applied' && trace.playMode === 'fixed-move' ? beforeCapture.image : undefined;
            currentCapture = nextCapture;
            if (afterWait.stopBlockedOutcome) {
              stopReason = 'blocked';
              observedOutcome = afterWait.stopBlockedOutcome;
              break;
            }
          }
        }
      }
    } catch (error) {
      if (options.signal.aborted) {
        stopReason = 'cancelled';
        observedOutcome = 'Stopped during follow-up browser execution.';
      } else {
        stopReason = 'browser-error';
        observedOutcome = `Follow-up browser execution failed: ${toErrorMessage(error)}`;
      }
    } finally {
      if (attemptOpened) {
        try {
          const video = await runner.closeAttempt(attemptId);
          if (video) evidence.push(video);
        } catch (closeError) {
          if (stopReason !== 'cancelled' && stopReason !== 'browser-error') {
            stopReason = 'browser-error';
            observedOutcome = `Failed to close follow-up game context: ${toErrorMessage(closeError)}`;
          }
        }
      }
    }

    const outcome: AttemptOutcome = {
      stopReason,
      observedOutcome: observedOutcome || 'Follow-up attempt finished.',
      endedAt: now().toISOString(),
    };

    return {
      id: attemptId,
      ...(lessons.length ? { learnedFrom: lessons.map(hint => hint.attemptId) } : {}),
      scenarioId: scenario.id,
      startedAt,
      observations,
      events,
      evidence,
      decisions,
      ...(lastInference ? { lastInference } : {}),
      outcome,
    };
  };
}
