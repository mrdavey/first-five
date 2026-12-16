import { formatGameAction, visibleGameKeys } from '../game-controls.ts';
import { playerInstructions, requirementFor } from '../contracts/index.ts';
import {
  canonicalJson, createId, verifyAssignment, mergeKnowledge, DISCOVERY_ATTEMPT_COUNT, getReportNextStep, normalizeRunInput, parseModelOutput,
  RUN_SCHEMA_VERSION, validateScenarioBatch,
} from '../contracts/index.ts';
import type {
  AttemptId, AttemptRecord, AttemptSummary, BrowserRunner, DeviceStatus, DiscoveryKnowledge, InferenceAdapter,
  InferenceRequest, PlanningDiagnostic, RunInput, RunLimits, RunOptions, RunRecord, RunStore, Scenario, ScenarioDraft,
} from '../contracts/index.ts';
import { includeInstructedKeys, moveCandidates, resolveMoveDefinitions } from './moves.ts';
import { reviewControls } from './review-controls.ts';
import { reviewProgress } from './review-progress.ts';
import type { FrameLoader } from '../investigator/types.ts';
import { groundedGoalOptions, planContext } from './playthrough.ts';
import { planningFailureReason } from './planning-diagnostic.ts';
import { independentSlots, playIndependent } from './independent.ts';
import { playScoredQueue } from './queue.ts';
import { playAttempt, summarizeAttempt } from './attempt.ts';
import { checkInferenceTrace, errorMessage, isModelDecodeError, untilAborted } from './model.ts';
import { ensureDiscoveryStartupLimitation } from './startup.ts';

const DISCOVERY_DECISIONS = 10;
const DISCOVERY_MS = 60_000;
const PLAN_GROUP_SIZE = 10;
const PLAN_CONTEXT_SIZE = 40;
const PLAN_CONTEXT_TEXT_LENGTH = 200;
const MAX_PLAN_REPLIES = 2;
const PROGRESSION_PLAN_MS = 12_000;

const discoveryDrafts: ScenarioDraft[] = [
  {
    description: 'Wait if the game is loading, activate any visible start or skip control to enter gameplay, and try a basic game action.',
    observableOutcome: 'Reach interactive gameplay or opening controls and observe a visible response to an input.',
  },
  {
    description: 'Use the earlier discovery to enter gameplay and try another visible path or verify an uncertain control.',
    observableOutcome: 'Observe a different response or confirm how a previously uncertain control works.',
  },
];

export interface CampaignDependencies {
  loadFrame?: FrameLoader;
  runner: BrowserRunner;
  inference: InferenceAdapter;
  store: RunStore;
  hasComputeHeadroom?: () => Promise<boolean>;
}

export interface Campaign {
  /** Begin device setup while the initiating browser gesture is active. */
  prepareDevice(options: RunOptions): Promise<DeviceStatus>;
  /** Run discovery and scoring, leaving a durable checkpoint for the investigator. */
  start(input: RunInput, options: RunOptions): Promise<RunRecord>;
  /** Reopen only unspent independent slots, preserving interrupted attempts. */
  resume(run: RunRecord, options: RunOptions): Promise<RunRecord>;
  /** Play the investigator's saved scenario in the reserved attempt. */
  playFollowUp(run: RunRecord, options: RunOptions): Promise<RunRecord>;
}

function createJournal(initial: RunRecord, store: RunStore, options: RunOptions) {
  let current = initial;
  let pending = Promise.resolve();
  async function persist(next: RunRecord, previousRevision: number | null) {
    await store.saveRun(next, previousRevision);
    current = next;
    options.onCheckpoint?.(next);
  }
  return {
    get run() { return current; },
    initialize: () => persist(initial, null),
    save(update: Partial<RunRecord> | ((run: RunRecord) => Partial<RunRecord>)) {
      const saved = pending.then(() => {
        const changes = typeof update === 'function' ? update(current) : update;
        return persist({
          ...current, ...changes, revision: current.revision + 1, updatedAt: new Date().toISOString(),
        }, current.revision);
      });
      // Each caller receives its own failure. Siblings can still flush their evidence.
      pending = saved.catch(() => {});
      return saved;
    },
  };
}

type Journal = ReturnType<typeof createJournal>;

export function createCampaign({
  runner, inference, store, loadFrame, hasComputeHeadroom = async () => true,
}: CampaignDependencies): Campaign {
  let active = false;
  let progressReviewsStarted = 0;
  const reservedKeys = new Map<string, Scenario['id']>();

  async function prepareDevice(options: RunOptions): Promise<DeviceStatus> {
    let lastStatus: DeviceStatus | undefined;
    function publish(status: DeviceStatus) {
      if (options.signal.aborted) return;
      lastStatus = status;
      options.onProgress?.({ device: status });
    }
    try {
      const status = await untilAborted(options.signal, () => inference.prepareDevice(publish, options.signal));
      if (status.state !== lastStatus?.state) publish(status);
      return status;
    } catch (error) {
      const failed = { state: 'failed', message: errorMessage(error) } as const;
      publish(failed);
      return failed;
    }
  }

  async function generate(request: InferenceRequest, options: RunOptions) {
    const reply = await untilAborted(options.signal, () => inference.generate(request, options.signal));
    checkInferenceTrace(request, reply);
    options.onProgress?.({ inference: reply.trace });
    return reply.output;
  }

  async function playScenario(
    journal: Journal, scenario: Scenario, limits: RunLimits, options: RunOptions, id: AttemptId = createId('attempt'),
  ): Promise<AttemptRecord> {
    options.signal.throwIfAborted();
    const started: AttemptRecord = {
      id, scenarioId: scenario.id, startedAt: new Date().toISOString(),
      observations: [], events: [], evidence: [], decisions: 0,
    };
    await journal.save(run => ({ attempts: [...run.attempts, started] }));
    const canReview = scenario.kind === 'scored' && journal.run.input.allowCloudFrames && journal.run.input.allowCloudText !== false && loadFrame;
    const result = await playAttempt(runner, inference, journal.run, scenario, started, limits, options,
      canReview ? async (snapshot, episode, signal) => {
        if (progressReviewsStarted >= 3 || signal.aborted) return;
        progressReviewsStarted++;
        return reviewProgress(journal.run, snapshot, canReview, inference, { ...options, signal }, episode);
      } : undefined, reservedKeys).finally(() => {
        for (const [key, owner] of reservedKeys) if (owner === scenario.id) reservedKeys.delete(key);
      });
    await journal.save(run => ({ attempts: run.attempts.map(item => item.id === id ? result : item) }));
    if (scenario.kind !== 'discovery' && result.outcome && !options.signal.aborted && journal.run.knowledge) {
      const { stopReason, observedOutcome } = result.outcome;
      // A paired click lesson already records the visible target and result.
      // Its old coordinates are not a reusable control on another layout.
      const learned = new Set(result.actionLessons?.map(lesson => lesson.eventId));
      const observations = result.events.flatMap(event => event.result === 'applied' && event.afterObservationId &&
        !(journal.run.input.mode === 'progression' && event.action.type === 'click' && (event.recovery || learned.has(event.id))) &&
        event.observedChange && !event.observedChange.startsWith('The captured image ') && event.action.type !== 'wait'
        ? [{ input: formatGameAction(event.action), effect: event.observedChange }] : []).slice(-8);
      const taught = result.taughtControls ?? [];
      const delta: DiscoveryKnowledge = { controls: [...taught], keys: visibleGameKeys(taught),
        objectives: result.observedObjectives?.map(goal => goal.text) ?? [], triedPaths: [], limitations: [] };
      if (result.checkpoint) delta.triedPaths.push(result.checkpoint.scene);
      else if (stopReason === 'completed' || stopReason === 'loss') delta.triedPaths.push(observedOutcome);
      if (stopReason === 'blocked' || stopReason === 'no-progress') delta.limitations.push(observedOutcome);
      if (observations.length) {
        try {
          const reviewSignal = AbortSignal.any([options.signal, AbortSignal.timeout(12_000)]);
          const reviewed = await untilAborted(reviewSignal, () => reviewControls(inference, journal.run.input,
            observations, [], journal.run.knowledge, reviewSignal));
          delta.controls.push(...reviewed.controls);
          if (journal.run.input.mode !== 'progression') delta.objectives.push(...reviewed.objectives);
          delta.limitations.push(...reviewed.limitations);
        } catch {
          // The recorded outcome remains usable when the optional interpretation fails.
        }
      }
      if (Object.values(delta).some(items => items.length)) {
        await journal.save(run => ({ knowledge: mergeKnowledge(run.knowledge, delta) }));
      }
    }
    return result;
  }

  async function learnMoves(run: RunRecord, attempts: AttemptRecord[], options: RunOptions) {
    if (!run.knowledge) return [];
    const { controls } = run.knowledge;
    const observed = attempts.flatMap(attempt => attempt.events
      .filter(event => event.result === 'applied')
      .map(({ action, expectedChange }) => ({ action, expectedChange })));
    const demonstrated = run.demonstration?.actions.map(action => ({ action, expectedChange: 'Demonstrated by the player' })) ?? [];
    const candidates = moveCandidates(run.knowledge, [...observed, ...demonstrated]);
    if (!candidates.length) return [];
    try {
      const output = await generate({
        purpose: 'learn-moves', route: 'device-preferred', allowCloudFrames: false, allowCloudText: run.input.allowCloudText,
        input: { instructions: playerInstructions(run.input.instructions, run.knowledge), controls, candidates },
      }, options);
      return resolveMoveDefinitions(parseModelOutput('learn-moves', output), candidates);
    } catch {
      // Move selection is optional. A failed vocabulary request must not end the campaign.
      options.signal.throwIfAborted();
      return [];
    }
  }

  async function plan(run: RunRecord, options: RunOptions): Promise<Scenario[]> {
    const { input, knowledge, limits } = run;
    if (!knowledge) throw new Error('Discovery knowledge must be saved before planning.');
    const drafts: ScenarioDraft[] = [];
    while (drafts.length < limits.scoredAttempts) {
      const count = Math.min(PLAN_GROUP_SIZE, limits.scoredAttempts - drafts.length);
      const existing = drafts.slice(-PLAN_CONTEXT_SIZE).map(({ description, observableOutcome }) => ({
        description: description.slice(0, PLAN_CONTEXT_TEXT_LENGTH),
        observableOutcome: observableOutcome.slice(0, PLAN_CONTEXT_TEXT_LENGTH),
      }));
      for (let replyNumber = 1; replyNumber <= MAX_PLAN_REPLIES; replyNumber++) {
        try {
          const reply = await generate({
            purpose: 'plan',
            route: 'device-preferred',
            allowCloudFrames: input.allowCloudFrames, allowCloudText: input.allowCloudText,
            input: { instructions: playerInstructions(input.instructions, knowledge), knowledge, count, existing },
          }, options);
          const group = validateScenarioBatch(reply, count);
          validateScenarioBatch([...drafts, ...group], drafts.length + count);
          drafts.push(...group);
          break;
        } catch (error) {
          if (options.signal.aborted || replyNumber === MAX_PLAN_REPLIES) throw error;
          if (!(error instanceof Error)) throw error;
          const retryablePlanError =
            isModelDecodeError(error) ||
            error.name === 'ZodError' ||
            /Expected \d+ scored scenarios|Scored scenario descriptions must be distinct/i.test(error.message);
          if (!retryablePlanError) throw error;
        }
      }
    }
    return drafts.map((draft) => ({ ...draft, id: createId('scenario'), kind: 'scored' }));
  }

  async function assignPlaythrough(journal: Journal, count: number, options: RunOptions): Promise<Scenario[]> {
    const { run } = journal;
    const { context, slots } = planContext(run, count);
    const assigned = run.scenarios.filter(s => s.kind === 'scored');
    const existing = assigned.slice(-PLAN_CONTEXT_SIZE).map(s => ({
      description: s.description.slice(0, PLAN_CONTEXT_TEXT_LENGTH),
      observableOutcome: s.observableOutcome.slice(0, PLAN_CONTEXT_TEXT_LENGTH),
    }));
    const optionsBySlot = groundedGoalOptions(run, slots, reservedKeys);
    context.goalOptions = optionsBySlot.map(choices => choices.map(({ description, observableOutcome }) => ({ description, observableOutcome })));
    let drafts = optionsBySlot.map(choices => choices[0]!);
    async function admit(goals: typeof drafts, diagnostic?: PlanningDiagnostic) {
      const batch = goals.map((draft, index) => ({
        ...draft, requirement: requirementFor({ ...draft, revisitOf: slots[index]!.revisitOf }),
        id: createId('scenario'), kind: 'scored' as const, intent: slots[index]!.intent,
        ...(slots[index]!.revisitOf ? { revisitOf: slots[index]!.revisitOf } : {}),
      }));
      options.signal.throwIfAborted();
      await journal.save(run => ({
        phase: 'scored', scenarios: [...run.scenarios, ...batch],
        ...(diagnostic ? { planningDiagnostics: [...(run.planningDiagnostics ?? []), diagnostic] } : {}),
      }));
      for (const scenario of batch) if (scenario.targetKey) reservedKeys.set(scenario.targetKey, scenario.id);
      return batch;
    }
    if (optionsBySlot.every(choices => choices.length === 1)) return admit(drafts);
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const requests: PlanningDiagnostic['requests'] = [];
    let outcome: PlanningDiagnostic['outcome'] = 'fallback';
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(PROGRESSION_PLAN_MS)]);
    for (let retry = 0; retry < MAX_PLAN_REPLIES; retry++) {
      const requestStart = performance.now();
      try {
        const output = await generate({
          purpose: 'plan', route: 'device-preferred', allowCloudFrames: run.input.allowCloudFrames, allowCloudText: run.input.allowCloudText,
          input: { instructions: playerInstructions(run.input.instructions, run.knowledge),
            knowledge: run.knowledge!, count, existing, playthrough: retry ? {
              ...context, focus: context.focus + '\nThe earlier draft was invalid or duplicated an assigned objective. Return exactly the requested distinct goals and observable outcomes.',
            } : context },
        }, { ...options, signal });
        const proposed = validateScenarioBatch(output, count);
        const selected = proposed.map((draft, i) => optionsBySlot[i]!.find(option =>
          option.description === draft.description && option.observableOutcome === draft.observableOutcome));
        if (selected.some(item => !item)) throw new Error('Unknown goal selection.');
        drafts = selected.map(item => item!);
        outcome = 'recovered';
        break;
      } catch (error) {
        const reason = options.signal.aborted ? 'Planning was cancelled.'
          : signal.aborted ? 'Planning deadline reached.' : planningFailureReason(error);
        requests.push({ reason, durationMs: Math.round(performance.now() - requestStart) });
        if (signal.aborted) break;
        // Keep playing under the existing budget if the planner cannot supply a valid goal.
      }
    }
    const diagnostic: PlanningDiagnostic = {
      firstRound: assigned.length + 1, count, startedAt, durationMs: Math.round(performance.now() - started),
      outcome: options.signal.aborted ? 'cancelled' : outcome, requests,
    };
    if (options.signal.aborted && requests.length) {
      await journal.save(run => ({ planningDiagnostics: [...(run.planningDiagnostics ?? []), diagnostic] }));
    }
    options.signal.throwIfAborted();
    return admit(drafts, requests.length ? diagnostic : undefined);
  }

  async function independent(initial: RunRecord, options: RunOptions, resume = false) {
    if (active) throw Error('A campaign is already active.');
    if (options.demonstration) throw Error('Independent and directed trials cannot use demonstrations.');
    active = true;
    try {
      const portable = initial.input.portable;
      if (portable) await verifyAssignment(portable);
      const saved = (resume || portable) ? await store.loadRun(initial.id) : null;
      if (saved && canonicalJson(saved.input.portable?.request ?? null) !== canonicalJson(portable?.request ?? null)) {
        throw Error('Conflicting request ID. Use a new request ID for different settings.');
      }
      if (saved && (!resume || saved.phase === 'completed')) return saved;
      if (resume && !saved) throw Error('Saved trial not found.');
      const journal = createJournal(saved ?? initial, store, options);
      if (!saved) {
        try { await journal.initialize(); }
        catch (error) {
          const existing = portable && await store.loadRun(initial.id);
          if (existing?.input.portable && canonicalJson(existing.input.portable.request) === canonicalJson(portable?.request)) return existing;
          throw error;
        }
      }
      const run = journal.run;
      const spent = new Set(run.attempts.map(a => a.scenarioId));
      const slots = run.scenarios.filter(s => !spent.has(s.id));
      // Acquire the durable revision before any preparation or navigation.
      await journal.save({ phase: 'scored', failure: undefined, attempts: run.attempts.map(a => a.outcome ? a : {
        ...a, outcome: { stopReason: 'cancelled', observedOutcome: 'Interrupted before completion.', endedAt: run.updatedAt },
      }) });
      try {
        options.signal.throwIfAborted();
        const device = slots.length && await prepareDevice(options);
        if (device && (!run.input.allowCloudFrames || !run.input.allowCloudText) && device.state !== 'ready') {
          throw Error('Private play needs an available local player.');
        }
        const save = (row: AttemptRecord) => journal.save(current => ({
          attempts: current.attempts.map(item => item.id === row.id ? row : item),
        }));
        await playScoredQueue(slots, run.limits.concurrency ?? 'auto', options.signal, async (scenario, signal, onInputTiming) => {
          signal.throwIfAborted();
          const started: AttemptRecord = { id: createId('attempt'), scenarioId: scenario.id, startedAt: new Date().toISOString(),
            observations: [], events: [], evidence: [], decisions: 0 };
          await journal.save(current => ({ attempts: [...current.attempts, started] }));
          const attempt = await playIndependent(runner, inference, run, scenario, started, { ...options, signal, onInputTiming }, save);
          await save(attempt);
          return attempt;
        }, hasComputeHeadroom);
        await journal.save({ phase: 'completed' });
      } catch (error) {
        await journal.save(options.signal.aborted ? { phase: 'stopped' } : {
          phase: 'failed', failure: { stage: 'campaign', message: errorMessage(error), retryable: true },
        });
      }
      return journal.run;
    } finally {
      active = false;
    }
  }

  return {
    prepareDevice,
    async resume(run, options) {
      if (run.input.mode !== 'independent' && run.input.mode !== 'directed') throw Error('Only independent or directed runs can resume.');
      return independent(run, options, true);
    },
    async start(input, options) {
      if (active) throw new Error('A campaign is already active.');
      const normalized = normalizeRunInput(input);
      if (normalized.input.mode === 'independent' || normalized.input.mode === 'directed') {
        const request = normalized.input.portable?.request;
        const time = new Date().toISOString();
        return independent({
          ...normalized, id: request ? `run_${request.requestId}` : createId('run'),
          schemaVersion: RUN_SCHEMA_VERSION, revision: 0, phase: 'setup', createdAt: time, updatedAt: time,
          scenarios: independentSlots(normalized), attempts: [], followUp: { status: 'skipped', reason: 'Independent trials.' },
        }, options);
      }
      progressReviewsStarted = 0;
      const taught = includeInstructedKeys(options.demonstration?.knowledge, playerInstructions(normalized.input.instructions, options.demonstration?.knowledge));
      const time = new Date().toISOString();
      const journal = createJournal({
        ...normalized,
        ...(options.demonstration ? { demonstration: options.demonstration, knowledge: taught } : {}),
        schemaVersion: RUN_SCHEMA_VERSION,
        id: createId('run'),
        revision: 0,
        phase: 'setup',
        createdAt: time,
        updatedAt: time,
        scenarios: [],
        attempts: [],
        followUp: { status: 'pending' },
      }, store, options);
      active = true;
      try {
        // Invoke preparation on the original click before checkpoint I/O yields to the browser.
        reservedKeys.clear();
        const preparation = prepareDevice(options);
        await journal.initialize();
        try {
          const device = await preparation;
          options.signal.throwIfAborted();
          if ((!journal.run.input.allowCloudFrames || journal.run.input.allowCloudText === false) && device.state !== 'ready') {
            throw new Error('Private play needs the on-device model. Check model availability in Chrome and start again. No game frames were sent.');
          }
          const discoveryLimits = {
            ...journal.run.limits,
            maxDecisionsPerAttempt: Math.min(journal.run.limits.maxDecisionsPerAttempt, DISCOVERY_DECISIONS),
            maxAttemptMs: Math.min(journal.run.limits.maxAttemptMs, DISCOVERY_MS),
          };
          const discoveryScenarios: Scenario[] = discoveryDrafts.slice(journal.run.demonstration ? 1 : 0, DISCOVERY_ATTEMPT_COUNT).map(
            (draft) => ({ ...draft, id: createId('scenario'), kind: 'discovery' }),
          );
          await journal.save({ phase: 'discovery', scenarios: discoveryScenarios });
          const summaries: AttemptSummary[] = [];
          const discoveryResults: AttemptRecord[] = [];
          for (const scenario of discoveryScenarios) {
            const result = await playScenario(journal, scenario, discoveryLimits, options);
            discoveryResults.push(result);
            summaries.push(summarizeAttempt(scenario, result));
            if (journal.run.input.mode === 'progression') {
              // The play decisions already describe their visible checkpoints. Avoid another model turn.
              const knowledge = {
                controls: [...new Set(discoveryResults.flatMap(a => a.taughtControls ?? []))],
                keys: [...new Set(discoveryResults.flatMap(a => [...visibleGameKeys(a.taughtControls ?? []),
                  ...a.events.flatMap(e => e.result === 'applied' && e.action.type === 'key' ? [e.action.key] : [])]))],
                objectives: [...new Set(discoveryResults.flatMap(a => a.observedObjectives?.map(goal => goal.text) ?? []))],
                triedPaths: discoveryResults.flatMap(a => a.checkpoint ? [a.checkpoint.scene] : []),
                limitations: discoveryResults.filter(a => a.outcome?.stopReason === 'model-error').map(a => a.outcome!.observedOutcome),
              };
              await journal.save({ knowledge: ensureDiscoveryStartupLimitation(mergeKnowledge(taught, knowledge), discoveryResults) });
              continue;
            }
            let parsedKnowledge: DiscoveryKnowledge | undefined;
            for (let replyNumber = 1; replyNumber <= MAX_PLAN_REPLIES; replyNumber++) {
              try {
                const reply = await generate({
                  purpose: 'discovery',
                  route: 'device-preferred',
                  allowCloudFrames: journal.run.input.allowCloudFrames, allowCloudText: journal.run.input.allowCloudText,
                  input: { instructions: playerInstructions(journal.run.input.instructions, journal.run.knowledge), attempts: [...summaries] },
                }, options);
                parsedKnowledge = parseModelOutput('discovery', reply);
                break;
              } catch (error) {
                if (options.signal.aborted || replyNumber === MAX_PLAN_REPLIES) throw error;
                if (!isModelDecodeError(error) && !(error instanceof Error && error.name === 'ZodError')) {
                  throw error;
                }
              }
            }
            const proposed = parsedKnowledge!;
            if (proposed.controls.length) {
              try {
                const reviewed = await untilAborted(options.signal, () => reviewControls(inference, journal.run.input,
                  proposed.controls.map(effect => ({ input: '', effect })), proposed.limitations, taught, options.signal));
                proposed.controls = reviewed.controls;
                proposed.objectives = [...new Set([...proposed.objectives, ...reviewed.objectives])];
                proposed.limitations = reviewed.limitations;
              } catch {
                options.signal.throwIfAborted();
                proposed.limitations.push('The proposed control effects could not be verified.');
                proposed.controls = [];
              }
              if (proposed.keys) {
                const usedKeys = new Set(discoveryResults.flatMap(a => a.events.flatMap(e =>
                  e.result === 'applied' && e.action.type === 'key' ? [e.action.key] : [])));
                proposed.keys = proposed.keys.filter(key => usedKeys.has(key) || taught?.keys?.includes(key));
              }
            }
            await journal.save({
              knowledge: ensureDiscoveryStartupLimitation(mergeKnowledge(taught, proposed), discoveryResults),
            });
          }
          const moves = journal.run.input.mode !== 'progression' && device.state === 'ready' ? await learnMoves(journal.run, discoveryResults, options) : [];
          await journal.save({ phase: 'planning', ...(moves.length ? { moves } : {}) });
          const scenarios = journal.run.input.mode === 'progression'
            ? { count: journal.run.limits.scoredAttempts, plan: (count: number, signal: AbortSignal) =>
              assignPlaythrough(journal, count, { ...options, signal }) }
            : await plan(journal.run, options);
          if (Array.isArray(scenarios)) {
            await journal.save({ phase: 'scored', scenarios: [...journal.run.scenarios, ...scenarios] });
          }
          const requestedWidth = journal.run.limits.concurrency ?? 'auto';
          await playScoredQueue(scenarios, requestedWidth, options.signal,
            (scenario, signal, onInputTiming) => playScenario(journal, scenario, journal.run.limits, { ...options, signal, onInputTiming }),
            hasComputeHeadroom);
          options.signal.throwIfAborted();
          await journal.save(journal.run.input.allowCloudText === false
            ? { phase: 'completed', followUp: { status: 'skipped', reason: 'Evidence-only finish.' } }
            : { phase: 'investigating' });
          options.signal.throwIfAborted();
        } catch (error) {
          if (options.signal.aborted) {
            await journal.save({ phase: 'stopped', failure: undefined });
          } else {
            await journal.save({
              phase: 'failed',
              failure: {
                stage: journal.run.phase === 'setup' ? 'setup' : 'campaign',
                message: errorMessage(error),
                retryable: false,
              },
            });
          }
        }
        return journal.run;
      } finally {
        active = false;
      }
    },
    async playFollowUp(run, options) {
      if (active) throw new Error('A campaign is already active.');
      if (run.input.allowCloudText === false) throw new Error('Cloud text sharing is off.');
      if (run.followUp.status !== 'requested') throw new Error('A saved follow-up request is required.');
      const { scenario, attemptId } = run.followUp.request;
      const saved = run.attempts.find(({ id }) => id === attemptId);
      const next = getReportNextStep(run);
      if ((next === 'synthesize' || next === 'request-follow-up') && saved?.outcome && saved.scenarioId === scenario.id) return run;
      if (next !== 'run-follow-up' || !run.scenarios.some(({ id, kind }) => id === scenario.id && kind === 'follow-up')) {
        throw new Error('The saved follow-up is not ready to play.');
      }
      const journal = createJournal(run, store, options);
      active = true;
      try {
        await journal.save({ phase: 'follow-up', failure: undefined });
        if (!options.signal.aborted) await playScenario(journal, scenario, run.limits, options, attemptId);
        if (options.signal.aborted) await journal.save({ phase: 'stopped' });
        return journal.run;
      } finally {
        active = false;
      }
    },
  };
}
