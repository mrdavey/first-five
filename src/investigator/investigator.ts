import {
  assertCloudFramePolicy, createId, MAX_CLOUD_FRAMES, getFollowUpBudget, getFollowUpRequests, getReportCoverage, getReportNextStep, isRecordId,
  parseModelOutput, buildReplayIndex, validateReportDraft,
} from '../contracts/index.ts';
import type {
  AttemptRecord, EvidenceId, EventId, FollowUpRequest, InferenceRequest, InferenceTrace,
  ModelImage, ReportDraft, RunFailure, RunId, RunOptions, RunRecord, RunReport,
} from '../contracts/index.ts';
import { briefChoices, createReportBrief } from './report-brief.ts';
import { auditReport, describePlayCoverage, recoveryTarget, unsupportedCitation } from './play-coverage.ts';
import { reviewStallTrial } from '../campaign/review-progress.ts';
import { reviewFollowUp } from './follow-up.ts';
import { createBrowserFollowUpPlayer } from './player.ts';
import {
  ensureReportStartupLimitation, hasInteractiveAction, isPersistentStartupFailureAttempt,
  isStartupOrLoadFailureFinish,
} from '../campaign/startup.ts';
import {
  buildInvestigationInput, buildSynthesisInput, collectEligibleReportEvents, compactSummaryText,
  createEvidenceFrameLoader,
} from './summaries.ts';
import type {
  CloudInvestigator, CloudInvestigatorConfig, EligibleReportEvent, FollowUpPlayResult,
  FollowUpPlayer, ReportCorrectionFeedback, SynthesisInvestigationInput,
} from './types.ts';

export const DEFAULT_MAX_REPORT_CORRECTIONS = 1;
export const MAX_REPORT_CORRECTIONS = 2;

const MAX_REJECTED_ID_COUNT = 20;
const MAX_REJECTED_ID_LENGTH = 120;
const MAX_CORRECTION_ERROR_LENGTH = 320;

type CloudInferenceTrace = InferenceTrace & { source: 'cloud'; route: 'cloud-only' };

function toErrorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : String(error);
}

function isModelJsonDecodeError(error: unknown): boolean {
  return error instanceof Error && /^Model returned invalid JSON:/i.test(error.message);
}

function resolveMaxReportCorrections(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_REPORT_CORRECTIONS;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error('maxReportCorrections must be a non-negative integer.');
  }
  return Math.min(value, MAX_REPORT_CORRECTIONS);
}

function validateCloudTrace(trace: InferenceTrace): CloudInferenceTrace {
  if (
    !trace ||
    trace.route !== 'cloud-only' ||
    trace.source !== 'cloud' ||
    typeof trace.durationMs !== 'number' ||
    !Number.isFinite(trace.durationMs) ||
    trace.durationMs < 0 ||
    (trace.model !== undefined && (typeof trace.model !== 'string' || trace.model.trim().length === 0))
  ) {
    throw new Error('Cloud Gemini reply must report cloud-only route and cloud source provenance.');
  }
  return {
    route: 'cloud-only',
    source: 'cloud',
    durationMs: trace.durationMs,
    ...(trace.model ? { model: trace.model } : {}),
  };
}

/**
 * Validates a synthesized report draft against exact contract schemas, the unambiguous eligible
 * action set supplied to synthesis, and strict per-attempt replay evidence ownership.
 * Never trims, prefixes, or guesses a saved event from a malformed or truncated identifier.
 */
export function validateGroundedReportDraft(
  run: RunRecord,
  value: unknown,
  eligibleEvents: ReadonlyMap<EventId, EligibleReportEvent> = collectEligibleReportEvents(run),
): ReportDraft {
  const draft = validateReportDraft(run, value);
  const items = [...draft.findings, ...draft.leads];
  const replays = buildReplayIndex(run, new Set(items.flatMap(item => item.eventIds)));

  for (const item of items) {
    for (const id of item.eventIds) {
      const eligible = eligibleEvents.get(id);
      if (!eligible) {
        throw new Error(`Report event is not in the eligible synthesis actions: ${id}`);
      }
      const replay = replays.get(id);
      if (
        !replay ||
        replay.attemptId !== eligible.attemptId ||
        replay.event.id !== id ||
        replay.before.attemptId !== eligible.attemptId ||
        replay.after.attemptId !== eligible.attemptId ||
        replay.video.attemptId !== eligible.attemptId
      ) {
        throw new Error(`Report event failed replay ownership verification: ${id}`);
      }
    }
  }

  return draft;
}

function extractRejectedEventIds(
  rawOutput: unknown,
  eligibleEvents: ReadonlyMap<EventId, EligibleReportEvent>,
): string[] {
  if (!rawOutput || typeof rawOutput !== 'object') return [];
  const candidate = rawOutput as { findings?: unknown; leads?: unknown };
  const groups = [
    ...(Array.isArray(candidate.findings) ? candidate.findings : []),
    ...(Array.isArray(candidate.leads) ? candidate.leads : []),
  ];

  const rejected: string[] = [];
  const recorded = new Set<string>();
  const pushRejected = (rawValue: unknown) => {
    if (rejected.length >= MAX_REJECTED_ID_COUNT) return;
    const text = String(rawValue).slice(0, MAX_REJECTED_ID_LENGTH);
    if (!recorded.has(text)) {
      recorded.add(text);
      rejected.push(text);
    }
  };

  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const rawIds = (group as { eventIds?: unknown }).eventIds;
    if (!Array.isArray(rawIds)) {
      if (rawIds !== undefined) pushRejected(rawIds);
      continue;
    }
    const seenInGroup = new Set<string>();
    for (const entry of rawIds) {
      if (typeof entry !== 'string' || !isRecordId('event', entry) || !eligibleEvents.has(entry)) {
        pushRejected(entry);
        continue;
      }
      if (seenInGroup.has(entry)) {
        pushRejected(entry);
        continue;
      }
      seenInGroup.add(entry);
    }
  }

  return rejected;
}

function buildReportCorrectionFeedback(options: {
  attempt: number;
  maxAttempts: number;
  error: unknown;
  rawOutput: unknown;
  eligibleEvents: ReadonlyMap<EventId, EligibleReportEvent>;
  eligibleEventIds: readonly EventId[];
}): ReportCorrectionFeedback {
  const { attempt, maxAttempts, error, rawOutput, eligibleEvents, eligibleEventIds } = options;
  const rejectedEventIds = extractRejectedEventIds(rawOutput, eligibleEvents);
  const reason = compactSummaryText(toErrorMessage(error), MAX_CORRECTION_ERROR_LENGTH);
  const guidance = eligibleEventIds.length === 0
    ? 'No saved actions have replayable evidence in this run; return empty findings and leads arrays ([]).'
    : 'Every findings[].eventIds and leads[].eventIds entry must be an exact event_... ID from eligibleEventIds with no duplicates, or return empty arrays ([]) when no reproducible issue has replayable evidence.';

  return {
    attempt,
    maxAttempts,
    error: `Previous report reply failed validation: ${reason} ${guidance}`,
    rejectedEventIds,
    eligibleEventIds: [...eligibleEventIds],
  };
}

function finalizeReportDraft(run: RunRecord, draft: ReportDraft): ReportDraft {
  const report = ensureReportStartupLimitation(draft, run.attempts);
  const limitations = new Set(report.limitations);
  if (run.endedEarly) limitations.add('The player ended the playtest early. Coverage includes only the recorded attempts.');
  for (const { attemptId, scenario } of getFollowUpRequests(run)) {
    const attempt = run.attempts.find(item => item.id === attemptId && item.scenarioId === scenario.id);
    if (attempt?.outcome?.stopReason === 'cancelled') {
      limitations.add(`The follow-up “${compactSummaryText(scenario.description)}” was interrupted. Its outcome is unverified.`);
    }
    if (!attempt?.outcome || hasInteractiveAction(attempt.events)) continue;
    // Older checkpoints recorded a finish on a loading screen as a loss.
    const { stopReason, observedOutcome } = attempt.outcome;
    const startupLoss = stopReason === 'loss' && isStartupOrLoadFailureFinish({
      type: 'finish', outcome: stopReason, detail: observedOutcome,
    });
    if (startupLoss || isPersistentStartupFailureAttempt(attempt)) {
      const description = compactSummaryText(scenario.description);
      limitations.add(`The requested follow-up “${description}” remained untested because the attempt ended during startup before any interactive input was applied.`);
    }
  }
  return { ...report, limitations: [...limitations] };
}

function stripFailure(run: RunRecord): Omit<RunRecord, 'failure'> {
  const { failure: _omitted, ...rest } = run;
  return rest;
}

function upsertAttempt(attempts: readonly AttemptRecord[], attempt: AttemptRecord): AttemptRecord[] {
  const index = attempts.findIndex(({ id }) => id === attempt.id);
  if (index === -1) return [...attempts, attempt];
  return attempts.map((existing, idx) => (idx === index ? attempt : existing));
}

function unpackFollowUpResult(result: FollowUpPlayResult): {
  attempt: AttemptRecord;
  updatedRun?: RunRecord;
} {
  if ('attempt' in result) {
    return {
      attempt: result.attempt,
      ...(result.run ? { updatedRun: result.run } : {}),
    };
  }
  return { attempt: result };
}

export function createCloudInvestigator(config: CloudInvestigatorConfig): CloudInvestigator {
  const {
    inference,
    store,
    evidence,
    loadFrame: customLoadFrame,
    player: customPlayer,
    runner,
    maxSelectedEventPairs,
    maxSummaryTextLength,
    maxReportCorrections: configuredMaxCorrections,
    now = () => new Date(),
    monotonicNow,
  } = config;

  const maxReportCorrections = resolveMaxReportCorrections(configuredMaxCorrections);
  const loadFrame = customLoadFrame ?? (evidence ? createEvidenceFrameLoader(evidence) : undefined);

  const saveCheckpoint = async (
    previous: RunRecord,
    patch: Partial<Omit<RunRecord, 'id' | 'schemaVersion' | 'revision' | 'updatedAt'>>,
    options: RunOptions,
    clearFailure = true,
  ): Promise<RunRecord> => {
    const base = clearFailure ? stripFailure(previous) : previous;
    const next: RunRecord = {
      ...base,
      ...patch,
      id: previous.id,
      schemaVersion: previous.schemaVersion,
      revision: previous.revision + 1,
      updatedAt: now().toISOString(),
    };
    await store.saveRun(next, previous.revision);
    options.onCheckpoint?.(structuredClone(next));
    return next;
  };

  const syncWithStoreAfterPlayer = async (
    current: RunRecord,
    result: FollowUpPlayResult,
  ): Promise<{ baseRun: RunRecord; attempt: AttemptRecord }> => {
    const { attempt, updatedRun } = unpackFollowUpResult(result);
    const stored = await store.loadRun(current.id);
    let baseRun = current;
    if (updatedRun && updatedRun.revision >= baseRun.revision) {
      baseRun = updatedRun;
    }
    if (stored && stored.revision >= baseRun.revision) {
      baseRun = stored;
    }
    return { baseRun, attempt };
  };

  const saveStopped = async (
    current: RunRecord,
    options: RunOptions,
    partialAttempt?: AttemptRecord,
  ): Promise<RunRecord> => {
    const attempts = partialAttempt ? upsertAttempt(current.attempts, partialAttempt) : current.attempts;
    return saveCheckpoint(current, { phase: 'stopped', attempts }, options, true);
  };

  const saveFailed = async (
    current: RunRecord,
    stage: RunFailure['stage'],
    error: unknown,
    options: RunOptions,
  ): Promise<RunRecord> => {
    const failure: RunFailure = {
      stage,
      message: toErrorMessage(error),
      retryable: true,
    };
    return saveCheckpoint(current, { phase: 'failed', failure }, options, false);
  };

  const resolvePlayer = (cachedFrames: Map<EvidenceId, ModelImage>): FollowUpPlayer => {
    if (customPlayer) return customPlayer;
    if (runner) {
      return createBrowserFollowUpPlayer({
        runner,
        inference,
        onFrameCaptured: (evidenceId, image) => {
          cachedFrames.set(evidenceId, image);
        },
        now,
        ...(monotonicNow ? { monotonicNow } : {}),
      });
    }
    throw new Error('A FollowUpPlayer or BrowserRunner is required to execute a follow-up scenario.');
  };

  const executeLoop = async (
    initialRun: RunRecord,
    options: RunOptions,
    allowScoredTransition: boolean,
  ): Promise<RunRecord> => {
    if (initialRun.input.allowCloudText === false) {
      if (initialRun.phase === 'completed') return initialRun;
      throw new Error('Cloud text sharing is off.');
    }
    let current = structuredClone(initialRun);
    const cachedFrames = new Map<EvidenceId, ModelImage>();

    if (allowScoredTransition && current.phase === 'scored') {
      const candidate: RunRecord = { ...current, phase: 'investigating' };
      if (getReportNextStep(candidate) === null) {
        throw new Error('Run cannot enter cloud investigation until discovery and scored play finish.');
      }
      if (options.signal.aborted) {
        return saveStopped(current, options);
      }
      current = await saveCheckpoint(current, { phase: 'investigating' }, options, true);
    }

    const initialStep = getReportNextStep(current);
    if (initialStep === null) {
      throw new Error(`Run ${current.id} in phase "${current.phase}" cannot start or retry cloud reporting.`);
    }
    if (initialStep === 'done') {
      return current;
    }

    while (true) {
      const step = getReportNextStep(current);
      if (step === 'done') return current;
      if (step === null) {
        throw new Error(`Run ${current.id} entered an unrecoverable investigation state.`);
      }
      if (options.signal.aborted) {
        return saveStopped(current, options);
      }

      if (step === 'recover-follow-up' && current.followUp.status === 'requested') {
        // The game may already have applied inputs under its exclusive runner journal ID.
        // Preserve the saved evidence and the spent reservation instead of replaying it.
        const { request } = current.followUp;
        const attempts = current.attempts.map(a => a.id === request.attemptId ? { ...a, outcome: {
          stopReason: 'cancelled' as const, endedAt: current.updatedAt,
          observedOutcome: 'The follow-up was interrupted before its outcome was saved.',
        } } : a);
        current = await saveCheckpoint(current, { attempts, followUp: { status: 'completed', request }, phase: 'investigating' }, options);
        continue;
      }

      // Campaign playback can finish and save its video before the investigator resumes.
      // Compare that existing recording before archiving the reservation or reporting.
      if ((step === 'request-follow-up' || step === 'synthesize') && current.followUp.status === 'requested' &&
          current.followUp.request.scenario.stallTrial && current.input.allowCloudFrames && loadFrame) {
        const { scenario, attemptId } = current.followUp.request;
        const recorded = current.attempts.find(a => a.id === attemptId && a.scenarioId === scenario.id && a.outcome);
        if (recorded && !recorded.trialReview) {
          const review = await reviewStallTrial(current, scenario, recorded, loadFrame, inference, options);
          if (review) current = await saveCheckpoint(current, { attempts: upsertAttempt(current.attempts, { ...recorded, trialReview: review }) }, options);
          if (options.signal.aborted) return saveStopped(current, options);
        }
      }

      if (step === 'request-follow-up') {
        try {
          if (current.followUp.status === 'requested' || current.followUp.status === 'completed') {
            // A player may have checkpointed its terminal outcome before the controller
            // recorded completion. Archive that reservation before selecting the next.
            const followUpHistory = getFollowUpRequests(current);
            const previousId = current.followUp.request.attemptId;
            const previous = current.attempts.find(a => a.id === previousId);
            if (previous?.outcome && ['browser-error', 'model-error'].includes(previous.outcome.stopReason) &&
                !hasInteractiveAction(previous.events)) {
              current = await saveCheckpoint(current, { phase: 'reporting', followUpHistory, followUp: {
                status: 'skipped', reason: 'Follow-ups stopped because the tester could not interact with the game.',
              } }, options);
              continue;
            }
            current = await saveCheckpoint(current, { phase: 'investigating', followUpHistory, followUp: { status: 'pending' } }, options);
          } else if (current.phase !== 'investigating' || current.failure !== undefined) {
            current = await saveCheckpoint(current, { phase: 'investigating' }, options);
          }

          const target = recoveryTarget(current);
          let draft: ReturnType<typeof parseModelOutput<'follow-up'>> = target ?? null;
          let skipReason = 'Cloud investigation requested no follow-up scenario.';
          let selection: Pick<FollowUpRequest, 'inference' | 'selectedBy'> = { selectedBy: target?.selectedBy ?? 'visible-failure' };
          if (!target) {
            const input = await buildInvestigationInput({
              run: current,
              ...(loadFrame ? { loadFrame } : {}),
              cachedFrames,
              ...(maxSelectedEventPairs !== undefined ? { maxEventPairs: maxSelectedEventPairs } : {}),
              ...(maxSummaryTextLength !== undefined ? { maxSummaryTextLength } : {}),
              signal: options.signal,
            });

            if (options.signal.aborted) {
              return saveStopped(current, options);
            }

            const request: InferenceRequest = {
              purpose: 'follow-up',
              route: 'cloud-only',
              allowCloudFrames: current.input.allowCloudFrames,
              input,
            };
            assertCloudFramePolicy(request);

            const reply = await inference.generate(request, options.signal);
            if (options.signal.aborted) {
              return saveStopped(current, options);
            }

            const cloudTrace = validateCloudTrace(reply.trace);
            options.onProgress?.({ inference: cloudTrace });

            draft = parseModelOutput('follow-up', reply.output);
            selection = { inference: cloudTrace };
            if (draft) {
              const reason = reviewFollowUp(current, draft, input.attempts);
              if (reason) {
                skipReason = reason;
                draft = null;
              }
            }
          }
          if (draft === null) {
            current = await saveCheckpoint(
              current,
              {
                phase: 'reporting',
                followUp: {
                  status: 'skipped',
                  reason: skipReason,
                },
              },
              options,
              true,
            );
          } else {
            const followUpRequest: FollowUpRequest = {
              scenario: {
                id: createId('scenario'),
                kind: 'follow-up',
                ...(target ? { revisitOf: target.revisitOf, requirement: 'reproduction' as const } : {}),
                ...(target && 'stallTrial' in target ? { stallTrial: target.stallTrial } : {}),
                description: draft.description,
                observableOutcome: draft.observableOutcome,
              },
              attemptId: createId('attempt'),
              rationale: draft.rationale,
              ...(draft.basisAttemptId ? { basisAttemptId: draft.basisAttemptId } : {}),
              ...(draft.basisEventId ? { basisEventId: draft.basisEventId } : {}),
              ...(selection.inference ? { inference: selection.inference } : { selectedBy: selection.selectedBy === 'local-stall' ? 'local-stall' : 'visible-failure' }),
            };

            current = await saveCheckpoint(
              current,
              {
                phase: 'follow-up',
                scenarios: [...current.scenarios, followUpRequest.scenario],
                followUp: { status: 'requested', request: followUpRequest },
              },
              options,
              true,
            );
          }
        } catch (error) {
          if (options.signal.aborted) {
            return saveStopped(current, options);
          }
          return saveFailed(current, 'investigation', error, options);
        }
        continue;
      }

      if (step === 'run-follow-up') {
        if (current.followUp.status !== 'requested') {
          throw new Error('Expected a requested follow-up checkpoint before running follow-up.');
        }
        const { request } = current.followUp;

        try {
          if (current.phase !== 'follow-up' || current.failure !== undefined) {
            current = await saveCheckpoint(current, { phase: 'follow-up' }, options, true);
          }

          const playFollowUp = resolvePlayer(cachedFrames);
          const playResult = await playFollowUp({
            run: structuredClone(current),
            scenario: request.scenario,
            attemptId: request.attemptId,
            options,
          });

          const { baseRun, attempt } = await syncWithStoreAfterPlayer(current, playResult);
          current = baseRun;

          if (attempt.id !== request.attemptId || attempt.scenarioId !== request.scenario.id) {
            throw new Error('Follow-up player returned an attempt with mismatched attempt or scenario ID.');
          }

          if (options.signal.aborted || attempt.outcome?.stopReason === 'cancelled') {
            const cancelledAttempt: AttemptRecord = attempt.outcome
              ? attempt
              : {
                  ...attempt,
                  outcome: {
                    stopReason: 'cancelled',
                    observedOutcome: 'Stopped during follow-up play.',
                    endedAt: now().toISOString(),
                  },
                };
            return saveStopped(current, options, cancelledAttempt);
          }

          if (!attempt.outcome) {
            throw new Error('Follow-up player returned an incomplete attempt without a terminal outcome.');
          }

          let reviewedAttempt = attempt;
          if (request.scenario.stallTrial && !attempt.trialReview && loadFrame && current.input.allowCloudFrames) {
            const snapshot = { ...current, attempts: upsertAttempt(current.attempts, attempt) };
            const review = await reviewStallTrial(snapshot, request.scenario, attempt, loadFrame, inference, options);
            if (review) reviewedAttempt = { ...attempt, trialReview: review };
          }
          if (options.signal.aborted) return saveStopped(current, options, reviewedAttempt);
          current = await saveCheckpoint(
            current,
            {
              phase: getFollowUpRequests(current).length < getFollowUpBudget(current) ? 'investigating' : 'reporting',
              attempts: upsertAttempt(current.attempts, reviewedAttempt),
              followUp: { status: 'completed', request },
            },
            options,
            true,
          );
        } catch (error) {
          const latest = await store.loadRun(current.id);
          if (latest && latest.revision >= current.revision) {
            current = latest;
          }
          if (options.signal.aborted) {
            return saveStopped(current, options);
          }
          return saveFailed(current, 'investigation', error, options);
        }
        continue;
      }

      if (step === 'synthesize') {
        try {
          // Commit `completed` before synthesizing if a completed follow-up attempt exists with a
          // `requested` checkpoint, or transition back to `reporting` when resuming from `failed`.
          if (current.followUp.status === 'requested') {
            current = await saveCheckpoint(
              current,
              {
                phase: 'reporting',
                followUp: { status: 'completed', request: current.followUp.request },
              },
              options,
              true,
            );
          } else if (current.followUp.status === 'pending' && getFollowUpBudget(current) === 0) {
            current = await saveCheckpoint(current, { phase: 'reporting', followUp: {
              status: 'skipped', reason: 'The follow-up budget was set to zero.',
            } }, options);
          } else if (current.phase !== 'reporting' || current.failure !== undefined) {
            current = await saveCheckpoint(current, { phase: 'reporting' }, options, true);
          }

          if (current.previousResults === undefined && store.previousResults) {
            // Pin the comparison before inference so report retries use the same reference.
            const previousResults = await store.previousResults(current.id).catch(() => undefined);
            if (previousResults !== undefined) current = await saveCheckpoint(current, { previousResults }, options);
          }
          const { input: baseInput, eligibleEvents } = await buildSynthesisInput({
            run: current,
            ...(loadFrame ? { loadFrame } : {}),
            cachedFrames,
            ...(maxSelectedEventPairs !== undefined ? { maxEventPairs: maxSelectedEventPairs } : {}),
            ...(maxSummaryTextLength !== undefined ? { maxSummaryTextLength } : {}),
            signal: options.signal,
          });

          let correction: ReportCorrectionFeedback | undefined;
          let lastValidationError: unknown;

          for (let correctionAttempt = 0; correctionAttempt <= maxReportCorrections; correctionAttempt++) {
            if (options.signal.aborted) {
              return saveStopped(current, options);
            }

            const synthesisInput: SynthesisInvestigationInput = {
              ...baseInput,
              eligibleEventIds: [...baseInput.eligibleEventIds],
              ...(correction ? { correction } : {}),
            };

            const request: InferenceRequest = {
              purpose: 'report',
              route: 'cloud-only',
              allowCloudFrames: current.input.allowCloudFrames,
              input: synthesisInput,
            };
            assertCloudFramePolicy(request);

            let reply;
            try {
              reply = await inference.generate(request, options.signal);
            } catch (generateError) {
              if (options.signal.aborted) {
                return saveStopped(current, options);
              }
              if (!isModelJsonDecodeError(generateError) || correctionAttempt >= maxReportCorrections) {
                throw generateError;
              }
              lastValidationError = generateError;
              correction = buildReportCorrectionFeedback({
                attempt: correctionAttempt + 1,
                maxAttempts: maxReportCorrections,
                error: generateError,
                rawOutput: undefined,
                eligibleEvents,
                eligibleEventIds: baseInput.eligibleEventIds,
              });
              continue;
            }

            if (options.signal.aborted) {
              return saveStopped(current, options);
            }

            const cloudTrace = validateCloudTrace(reply.trace);
            options.onProgress?.({ inference: cloudTrace });

            const reviewedFrames = new Set(baseInput.frames.slice(0, MAX_CLOUD_FRAMES).map(f => f.eventId));
            let draft: ReportDraft;
            try {
              draft = validateGroundedReportDraft(current, reply.output, eligibleEvents);
              if (correctionAttempt < maxReportCorrections) {
                const id = unsupportedCitation(current, draft, reviewedFrames);
                if (id) throw new Error('The claim does not match ' + id + '. Quote its expected and observed effect exactly or omit the claim.');
              }
            } catch (validationError) {
              lastValidationError = validationError;
              if (correctionAttempt >= maxReportCorrections) {
                throw validationError;
              }
              correction = buildReportCorrectionFeedback({
                attempt: correctionAttempt + 1,
                maxAttempts: maxReportCorrections,
                error: validationError,
                rawOutput: reply.output,
                eligibleEvents,
                eligibleEventIds: baseInput.eligibleEventIds,
              });
              continue;
            }

            const finalizedDraft = finalizeReportDraft(current, auditReport(current, draft, reviewedFrames));
            const playCoverage = describePlayCoverage(current);
            const brief = await createReportBrief(briefChoices(current, finalizedDraft, playCoverage), inference, options);
            const report: RunReport = {
              ...finalizedDraft, brief,
              coverage: getReportCoverage(current),
              playCoverage,
              inference: cloudTrace,
              completedAt: now().toISOString(),
            };

            current = await saveCheckpoint(
              current,
              {
                phase: 'completed',
                report,
              },
              options,
              true,
            );
            return current;
          }

          throw lastValidationError ?? new Error('Cloud report synthesis exhausted bounded retries.');
        } catch (error) {
          if (options.signal.aborted) {
            return saveStopped(current, options);
          }
          return saveFailed(current, 'report', error, options);
        }
      }
    }
  };

  return {
    investigate(run: RunRecord, options: RunOptions): Promise<RunRecord> {
      return executeLoop(run, options, true);
    },

    async retryReport(runId: RunId, options: RunOptions): Promise<RunRecord> {
      const stored = await store.loadRun(runId);
      if (!stored) {
        throw new Error(`Run not found: ${runId}`);
      }
      return executeLoop(stored, options, false);
    },
  };
}

export function investigateRun(
  run: RunRecord,
  config: CloudInvestigatorConfig,
  options: RunOptions,
): Promise<RunRecord> {
  return createCloudInvestigator(config).investigate(run, options);
}

export function retryRunReport(
  runId: RunId,
  config: CloudInvestigatorConfig,
  options: RunOptions,
): Promise<RunRecord> {
  return createCloudInvestigator(config).retryReport(runId, options);
}
