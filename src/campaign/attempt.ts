import { firstSampleReady } from './discovery-review.ts';
import { actionLessons } from './exploration.ts';
import { ControlStudy, learnedCue } from './control-study.ts';
import { taughtHolds } from './key-holds.ts';
import { groundedKeys, safeTimedAction, timedKeyPrompt, visibleGameKeys, visibleKeyLegend, warnedKeys } from '../game-controls.ts';
import { isGenericChange, isRecoveryCaption, playerInstructions } from '../contracts/index.ts';
import { createId, parseModelOutput } from '../contracts/index.ts';
import type {
  ActionEvent, AttemptRecord, AttemptStopReason, AttemptSummary, BrowserRunner,
  CapturedObservation, GameAction, InferenceAdapter, InferenceRequest, RunLimits, RunOptions, RunRecord, Scenario,
} from '../contracts/index.ts';
import { checkInferenceTrace, errorMessage, isModelDecodeError, untilAborted } from './model.ts';
import { appliedGameplayKeys, canProbeBinding, confirmedColorTask, discoveryGuide, gameplayFrame, interactionEffect, repeatedTarget, readBindings, recordVisibleObjectives } from './playthrough.ts';
import { alternateMovement, movementKeys, openingMovement, directionToGoal, stationaryTravel, describeStall, StallWatch } from './stall.ts';
import { priorPlays } from './lessons.ts';
import { familiarMovement, playerStyleFor, remainingReactionMs, sampledSceneChange, timedGameplayClick, timedGameplayKey, timedGameplayMotion } from './player-style.ts';
import { createStartupTracker, isStartupWaitDecision } from './startup.ts';

import { confirmResult, compactRoute, holdEscapeKey, invalidProgressionReason, recordCheckpoint, controlList, frameDifference, frameSample, lessons, MenuMemory, ProgressWatch, parseProgression, screenKey } from './progression.ts';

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
  reviewEpisode?: (snapshot: AttemptRecord, episode: NonNullable<AttemptRecord['stallEvidence']>, signal: AbortSignal) =>
    Promise<AttemptRecord['progressReview']>,
  reservedKeys = new Map<string, Scenario['id']>(),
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
  let finalScreenConfirmed = false;

  const progression = run.input.mode === 'progression';
  const interval = run.input.allowCloudFrames === true && run.input.allowCloudText !== false ? run.input.decisionIntervalMs : undefined;
  let captureStarted = 0;
  const style = playerStyleFor(run, scenario);
  if (style) attempt.playerStyle = style;
  const discovery = scenario.kind === 'discovery';
  const readResultScreen = progression || !discovery;
  const instructions = playerInstructions(run.input.instructions, run.knowledge);
  const study = progression && discovery && !run.demonstration && !instructions?.trim() ? new ControlStudy() : undefined;
  const guide = study && scenario.id === run.scenarios.filter(s => s.kind === 'discovery')[1]?.id ? discoveryGuide() : undefined;
  const memory = progression ? lessons(run, scenario) : undefined;
  const hints = progression ? [] : priorPlays(run, scenario);
  if (hints.length) attempt.learnedFrom = hints.map(hint => hint.attemptId);
  const startingKeys = progression ? controlList(run) : [];
  const warned = new Set<string>();
  if (memory) attempt.learnedFrom = memory.ids;
  const retriedFailures = new Set<string>();
  let correction: string | undefined;
  let terminal: string | undefined;
  const menus = progression ? new MenuMemory(run) : undefined;
  let watch = new ProgressWatch(performance.now());
  let tryEscape = false;
  const stallWatch = new StallWatch();
  let pendingReview: Promise<void> | undefined;
  let liveSuggestion: string | undefined;
  let lastStallPrompt = -Infinity;
  let movementRecovery = false;
  let goalDirection: string | undefined;
  let previousMarker: CapturedObservation['markers'];
  let guidedSteps = 0;
  let continuation: ReturnType<typeof repeatedTarget>;
  const requestedKeys = visibleGameKeys([run.input.instructions ?? '']);
  const scoredIds = new Set(run.scenarios.filter(s => s.kind === 'scored').map(s => s.id));
  const previouslyTried = appliedGameplayKeys(run.attempts.filter(a => a.outcome && scoredIds.has(a.scenarioId)));
  const localGameplayKeys = new Set<string>();
  let activeDecisions = 0;
  let retriedTransport = false;
  const attemptedProbes = new Map<string, number>();
  // A deadline releases the controller's wait while issued runner work may still
  // finish. Serialize the final frame behind that input/capture and its evidence.
  let previousBrowserCall = Promise.resolve();
  function browserCall<T>(callSignal: AbortSignal, work: () => Promise<T>) {
    return untilAborted(callSignal, () => {
      const pending = previousBrowserCall.then(() => { callSignal.throwIfAborted(); return work(); });
      previousBrowserCall = pending.then(() => {}, () => {});
      return pending;
    });
  }

  function capture(event?: ActionEvent, before?: CapturedObservation, captureSignal = signal): Promise<CapturedObservation> {
    return browserCall(captureSignal, async () => {
      captureStarted = performance.now();
      const frame = await runner.capture(attempt.id);
      if (!acceptEvidence) return frame;
      attempt.observations.push(frame.observation);
      if (progression) {
        // A fresh start, retry or skipped input breaks the sequence of paired frames.
        if (event?.result !== 'applied') watch = new ProgressWatch(performance.now());
        readBindings(attempt, frame);
        recordVisibleObjectives(attempt, frame);
      }
      attempt.evidence.push(frame.evidence);
      if (event && before) {
        event.afterObservationId = frame.observation.id;
        event.observedChange = before.image.base64 === frame.image.base64
          ? 'The captured image matched the previous frame.'
          : 'The captured image differed from the previous frame.';
      }
      if (!captureSignal.aborted) options.onProgress?.({ latestFrame: frame });
      return frame;
    });
  }

  function recordEnding(frame: CapturedObservation, result: NonNullable<CapturedObservation['observation']['result']>) {
    attempt.checkpoint = { scene: result.summary.slice(0, 200), observationId: frame.observation.id,
      score: result.score, route: compactRoute(attempt.events) };
  }

  try {
    await untilAborted(signal, () => {
      openingStarted = true;
      return runner.openAttempt({ runId: run.id, attemptId: attempt.id, gameUrl: run.input.gameUrl, ...(run.input.sound !== undefined ? { sound: run.input.sound } : {}), ...(readResultScreen ? { readResultScreen: true } : {}) });
    });
    let frame = await capture();
    let beforeFixedMove: CapturedObservation['image'] | undefined;
    startup.observeInitial(frame.diagnostics);
    let invalidDecisions = 0;
    let afterDecisionTimeout = false;
    const recentSceneChanges: number[] = [];
    let sample = progression ? await frameSample(frame.image) : undefined;
    while (true) {
      if (liveSuggestion) {
        correction = liveSuggestion;
        liveSuggestion = undefined;
      }
      const visibleFailure = frame.observation.visibleFailure;
      const retry = visibleFailure ? frame.visibleControls?.find(c => isRecoveryCaption(c.label)) : undefined;
      if (visibleFailure && (retriedFailures.has(visibleFailure) || !retry)) {
        const confirmed = await capture();
        if (confirmed.observation.visibleFailure === visibleFailure) {
          stopReason = 'blocked';
          observedOutcome = retriedFailures.has(visibleFailure)
            ? 'The game showed the same error after retry: ' + visibleFailure
            : 'The game showed an error: ' + visibleFailure;
          break;
        }
        frame = confirmed;
        sample = progression ? await frameSample(frame.image) : undefined;
        continue;
      }
      const result = frame.observation.result;
      if (progression && result) {
        const resultObservationId = frame.observation.id;
        const confirmed = await confirmResult(frame, capture, signal);
        frame = confirmed.frame;
        if (confirmed.result) {
          const outcome = confirmed.result;
          const last = attempt.events.at(-1);
          // The first result frame follows the input; the later frames confirm the ending.
          if (last?.afterObservationId === resultObservationId && result.summary) last.observedChange = result.summary;
          stopReason = outcome.kind;
          observedOutcome = outcome.summary;
          recordEnding(frame, outcome);
          break;
        }
        sample = await frameSample(frame.image);
      }
      if (attempt.decisions >= limits.maxDecisionsPerAttempt ||
          (discovery && run.attempts.length === 1 && limits.maxDecisionsPerAttempt > 10 && firstSampleReady(attempt))) {
        if (visibleFailure) { stopReason = 'blocked'; observedOutcome = 'The game showed an error: ' + visibleFailure; }
        break;
      }
      failure = 'model-error';
      const prompt = progression && timedKeyPrompt(frame.visibleText ?? []);
      const warnings = warnedKeys(frame.visibleText ?? []);
      for (const key of warnings) warned.add(key);
      if (prompt && !safeTimedAction(prompt.label)) warned.add(prompt.key);
      const observed = attempt.observedBindings ?? [];
      const controls = groundedKeys({
        controls: [...(run.knowledge?.controls ?? []), ...(attempt.taughtControls ?? [])],
        keys: [...new Set([...startingKeys, ...observed.map(b => b.key)])],
        effects: [...(run.knowledge?.effects ?? []), ...(attempt.controlEffects ?? [])],
      }).filter(key => {
        if (prompt && prompt.key === key && prompt.durationMs <= 0) return false;
        if (!warned.has(key)) return true;
        if (prompt && prompt.key === key && safeTimedAction(prompt.label) && !warnings.includes(key)) return true;
        return requestedKeys.includes(key) && /\b(?:end (?:the )?(?:game|run|round)|quit|leave)\b/i.test(instructions ?? '') &&
          !/\b(?:avoid|never|not)\b/i.test(instructions ?? '');
      });
      const bindings = observed.filter(b => controls.includes(b.key));
      // OCR may find the tutorial without recognizing a neighboring Play button.
      // An intro can be a separate menu before the first visible guide.
      const seekControls = !run.knowledge?.controls.length && !attempt.taughtControls?.length &&
        !attempt.events.some(e => e.result === 'applied' && e.action.type !== 'wait' &&
          !(e.playState === 'other' && e.action.type === 'click' && /^skip(?: intro)?[ ›»→]*$/i.test(e.targetCaption ?? '')));
      const guideStep = !visibleFailure ? guide?.next(frame, limits.maxDecisionsPerAttempt - attempt.decisions, seekControls) : undefined;
      const guideAction = guideStep?.action;
      const canAct = progression && !tryEscape && !correction && !afterDecisionTimeout &&
        !terminal && !invalidDecisions && gameplayFrame(frame, 'playing') && !instructions && !run.demonstration &&
        (discovery || scenario.kind === 'scored' && scenario.intent !== 'reproduce') &&
        (!scenario.targetKey || localGameplayKeys.has(scenario.targetKey));
      const trial = canAct && !guideStep ? study?.next(run, attempt, frame, controls, limits.maxDecisionsPerAttempt - attempt.decisions, warned) : undefined;
      // Close an extended sample once the paired trial sequence is complete.
      // Further full-player calls would spend the allowance for its review.
      if (discovery && attempt.decisions >= 10 && !trial && attempt.controlEffects?.length) break;
      const reflex = canAct && !discovery && guidedSteps < 2 && !scenario.landmarkEvidence
        ? learnedCue(run, attempt, frame, controls, previousMarker) : undefined;
      previousMarker = reflex ? frame.markers : undefined;
      const canGuide = canAct && !interval;
      const cue = canGuide && !attempt.decisions && scenario.intent === 'advance' && !scenario.landmarkEvidence
        ? confirmedColorTask(frame, run.attempts) : undefined;
      const navigate = canGuide && frame.markers;
      const repeat = canGuide && (discovery || scenario.intent === 'advance') && !scenario.landmarkEvidence &&
        attempt.events.at(-1)?.afterObservationId === frame.observation.id ? continuation : undefined;
      continuation = undefined;
      const opening = navigate && !attempt.decisions && (discovery || scenario.intent === 'advance')
        ? openingMovement(frame, bindings) : undefined;
      const travel = navigate && goalDirection && controls.includes(goalDirection) && !frame.controlsChanged &&
          attempt.events.at(-1)?.afterObservationId === frame.observation.id
        ? goalDirection : undefined;
      const travelReview = travel && guidedSteps === 2 && openingMovement(frame, bindings);
      goalDirection = undefined;
      const familiarMoves = !correction && !tryEscape && !terminal && !visibleFailure && !afterDecisionTimeout &&
        scenario.intent !== 'reproduce' ? familiarMovement(attempt, frame, recentSceneChanges)
          ?.filter(move => move.action.type === 'key' && controls.includes(move.action.key)) : undefined;
      const request: InferenceRequest = {
        purpose: 'play',
        route: interval ? 'decision-preferred' : 'device-preferred',
        allowCloudFrames: run.input.allowCloudFrames, allowCloudText: run.input.allowCloudText,
        input: {
          instructions, ...(cue ? { screenCue: cue } : {}),
          knowledge: run.knowledge, discovery, ...(afterDecisionTimeout ? { afterDecisionTimeout } : {}),
          ...(progression && invalidDecisions ? { afterInvalidDecision: true } : {}),
          visibleControls: guideAction ? frame.visibleControls?.filter(c => guideAction.type === 'click' &&
            c.x === guideAction.x && c.y === guideAction.y) : frame.visibleControls, controlsChanged: frame.controlsChanged,
          visibleText: [...new Set([...(frame.visibleText ?? []), ...(attempt.taughtControls ?? [])])],
          ...(!progression && run.moves?.length ? { moves: run.moves } : {}),
          ...(hints.length ? { priorPlays: hints } : {}),
          scenario: { description: guideStep?.purpose ?? scenario.description, observableOutcome: scenario.observableOutcome },
          image: frame.image, correction: visibleFailure ? 'A visible error appeared: ' + visibleFailure + '. Try the visible recovery control once.' : correction ?? (tryEscape
            ? 'Your recent inputs left you stuck. Use a different direction or a control from the instructions to get around the obstacle.' : undefined),
          ...(memory ? { progression: { controls, memory: memory.memory, ...(style ? { style } : {}),
            ...(travelReview ? { travelReview: true } : opening ? { familiarMoves: [opening] } : familiarMoves ? { familiarMoves } : {}),
            best: attempt.checkpoint?.scene ?? memory.best, objective: scenario.description,
            ...(discovery ? { discovery: true } : {}),
            ...(scenario.kind === 'follow-up' ? { followUpTarget: scenario.observableOutcome } : {}) } } : {}),
          ...(beforeFixedMove ? { beforeFixedMove } : {}),
          history: summarizeEvents(attempt.events.slice(-RECENT_ACTIONS)),
        },
      };
      let trace: ActionEvent['inference'];
      let decision;
      let fromEvent: ActionEvent['id'] | undefined;
      let playState: ActionEvent['playState'] = progression ? 'other' : undefined;
      let rejectedDecision: string | undefined;
      let controlProbe = false;
      let releasedEarly = false;
      let menuScreen: string | undefined;
      let beforeScene: { frameId: string; scene: string } | undefined;
      let interaction = false;
      let recoveredStart = false;
      let extraActions: GameAction[] = [];
      attempt.decisions++;
      const decisionDeadline = AbortSignal.timeout(20_000);
      const decisionSignal = AbortSignal.any([signal, decisionDeadline]);
      try {
        if (visibleFailure && retry) {
          trace = { source: 'rule', route: 'local', rule: 'retry', durationMs: 0 };
          decision = { type: 'act', action: { type: 'click', x: retry.x, y: retry.y },
            expectedChange: 'Recover from the visible error: ' + visibleFailure,
            previousObservedChange: visibleFailure } as const;
        } else if (guideStep) {
          trace = { source: 'rule', route: 'local', rule: 'guide', durationMs: 0 };
          decision = { type: 'act', action: guideStep.action, expectedChange: guideStep.purpose } as const;
        } else if (trial) {
          trace = { source: 'rule', route: 'local', rule: 'probe', durationMs: 0 };
          playState = 'gameplay';
          controlProbe = trial.action.type === 'key';
          decision = { type: 'act', action: trial.action, expectedChange: trial.expectedChange } as const;
        } else if (reflex) {
          trace = { source: 'rule', route: 'local', rule: 'cue', durationMs: 0 };
          guidedSteps++;
          playState = 'gameplay';
          fromEvent = reflex.eventId;
          beforeScene = { frameId: frame.observation.id, scene: reflex.cue };
          decision = { type: 'act', action: { type: 'key', key: reflex.key, holdMs: reflex.holdMs },
            expectedChange: 'Respond to the current cue and check the result.' } as const;
        } else if (repeat && guidedSteps < 2) {
          trace = { source: 'rule', route: 'local', rule: 'repeat', durationMs: 0 };
          guidedSteps++;
          interaction = true;
          fromEvent = repeat.eventId;
          decision = { type: 'act', action: repeat.action, expectedChange: repeat.instruction } as const;
        } else if (travel && guidedSteps < 2) {
          trace = { source: 'rule', route: 'local', rule: 'travel', durationMs: 0 };
          guidedSteps++;
          playState = 'gameplay';
          beforeScene = { frameId: frame.observation.id, scene: 'Moving toward the ' + frame.markers!.goal + ' target.' };
          decision = { type: 'act', action: { type: 'key', key: travel, holdMs: 220 },
            expectedChange: 'Move closer to the visible ' + frame.markers!.goal + ' target.' } as const;
        } else {
          guidedSteps = 0;
          const reply = await untilAborted(decisionSignal, () => inference.generate(request, decisionSignal));
          afterDecisionTimeout = false;
          checkInferenceTrace(request, reply);
          trace = attempt.lastInference = reply.trace;
          options.onProgress?.({ inference: reply.trace });
          if (!progression) {
            try { decision = parseModelOutput('play', reply.output); }
            catch (error) { rejectedDecision = 'Unexpected player reply structure.'; throw error; }
          } else {
            let plan;
            try { plan = parseProgression(reply.output, controls); }
            catch (error) { rejectedDecision = invalidProgressionReason(error); throw error; }
            interaction = plan.state === 'interaction';
            playState = gameplayFrame(frame, plan.state) ? 'gameplay' : 'other';
            if (playState === 'gameplay') beforeScene = { frameId: frame.observation.id, scene: plan.seen };
            if (plan.objectiveQuote) recordVisibleObjectives(attempt, frame, plan.objectiveQuote);
            const currentScreen = screenKey(sample);
            const previousRoute = menus?.resolve(attempt, plan.state, currentScreen);
            if (plan.state === 'menu') menuScreen = currentScreen;
            recordCheckpoint(attempt, plan, frame.observation.id, memory?.best);
            const preceding = attempt.events.at(-1);
            if (!interaction && preceding?.afterObservationId === frame.observation.id && isGenericChange(preceding.observedChange) && plan.seen) preceding.observedChange = plan.seen;
            if (plan.state === 'won' || plan.state === 'lost' || plan.state === 'blocked') {
              if (terminal !== plan.state) {
                if (invalidDecisions) attempt.recoveredReplies = (attempt.recoveredReplies ?? 0) + invalidDecisions;
                invalidDecisions = 0;
                terminal = plan.state;
                correction = 'Check this fresh frame. A result must actually be visible; otherwise continue playing.';
                failure = 'browser-error';
                frame = await capture();
                sample = await frameSample(frame.image);
                continue;
              }
              decision = { type: 'finish', outcome: plan.state === 'won' ? 'completed' : plan.state === 'lost' ? 'loss' : 'blocked', detail: plan.seen } as const;
            } else {
              terminal = undefined;
              let [first, ...rest] = plan.actions;
              const proposed = first;
              const selectedControl = proposed?.type === 'click' && frame.visibleControls?.some(control =>
                Math.abs(proposed.x - control.x) < 0.01 && Math.abs(proposed.y - control.y) < 0.01);
              if (tryEscape && frame.startControl && !selectedControl) {
                first = { type: 'click', ...frame.startControl };
                rest = [];
                menuScreen = currentScreen;
                recoveredStart = true;
              } else if (previousRoute?.action.type === 'key' && controls.includes(previousRoute.action.key) &&
                  plan.state === 'menu' && proposed?.type === 'wait') {
                first = previousRoute.action;
                fromEvent = previousRoute.eventId;
                rest = [];
              }
              let probeExpectation: string | undefined;
              if (travel && playState === 'gameplay' && first?.type === 'key' && !first.withKey &&
                  movementKeys(bindings).has(first.key)) {
                first = { type: 'key', key: travel, holdMs: first.holdMs };
                rest = [];
                probeExpectation = 'Move toward the visible target and check the new position.';
              }
              if (tryEscape && plan.state === 'playing' && first?.type === 'key' && first.key !== 'Enter') {
                const alternate = movementRecovery && alternateMovement(first.key, attempt.events, bindings);
                if (alternate) probeExpectation = 'Try the displayed ' + alternate + ' binding to leave the obstruction.';
                first = holdEscapeKey(alternate ? { type: 'key', key: alternate } : first);
                rest = [];
              }
              movementRecovery = false;
              if (playState === 'gameplay') {
                activeDecisions++;
                if (!tryEscape && scenario.kind === 'scored' && scenario.intent !== 'reproduce') {
                  const eligible = bindings.filter(b =>
                    (scenario.intent === 'explore' || b.key === scenario.targetKey || requestedKeys.includes(b.key)) &&
                    (!reservedKeys.has(b.key) || reservedKeys.get(b.key) === scenario.id) &&
                    ((b.key === scenario.targetKey && !localGameplayKeys.has(b.key)) || !previouslyTried.has(b.key)) &&
                    (attemptedProbes.get(b.key) ?? 0) < 2 && canProbeBinding(b.text));
                  // A newly displayed HUD ability may only be available on this frame.
                  const hud = new Set([...(frame.renderedText ?? []), ...(frame.visibleText ?? [])].flatMap(line => visibleKeyLegend(line).flatMap(entry => entry.keys)));
                  const immediate = eligible.find(b => b.observationId === frame.observation.id && hud.has(b.key));
                  const scheduled = activeDecisions % 2 === 0 ? eligible.find(b => b.key === scenario.targetKey) ?? eligible[0] : undefined;
                  const binding = immediate ?? scheduled;
                  if (binding && !(first?.type === 'key' && (first.key === binding.key || first.withKey === binding.key))) {
                    const keys = visibleGameKeys([binding.text]);
                    const combo = keys.length === 2 && /\btogether\b|\w\s*\+\s*\w|\b(?:hold|press)\s+\w+\s+and\s+\w+\b/i.test(binding.text)
                      ? keys.find(k => k !== binding.key) : undefined;
                    const hold = [...taughtHolds([binding.text], controls).values()].find(a => a.key === binding.key || a.withKey === binding.key);
                    first = hold ?? { type: 'key', key: binding.key, ...(combo ? { withKey: combo } : {}),
                      holdMs: /\bhold\b/i.test(binding.text) ? 600 : 180 };
                    rest = [];
                    reservedKeys.set(binding.key, scenario.id);
                    controlProbe = true;
                    attemptedProbes.set(binding.key, (attemptedProbes.get(binding.key) ?? 0) + 1);
                    probeExpectation = 'Try ' + binding.key + ' during gameplay and observe the effect of “' + binding.text + '”.';
                  }
                }
              }
              if (style && playState === 'gameplay' && first && !controlProbe && !tryEscape) {
                const original = first;
                const demonstrated = run.demonstration?.actions ?? [];
                first = original.type === 'click'
                  ? timedGameplayClick(original, style, activeDecisions - 1, frame, demonstrated, plan.holdMs)
                  : original.type === 'drag' || original.type === 'move'
                  ? timedGameplayMotion(original, style, preceding, frame, demonstrated, request.input.instructions)
                  : timedGameplayKey(original, style, activeDecisions - 1, bindings, demonstrated, request.input.instructions);
                releasedEarly = style === 'explorer' && original.type === 'key' && first.type === 'key' && !first.withKey &&
                  (first.holdMs ?? 0) < (original.holdMs ?? 0) * 0.7;
                if (releasedEarly) probeExpectation = 'Release the displayed key early and check whether the intended interaction completes.';
                if (releasedEarly || first.type === 'key' && first.withKey) rest = [];
              }
              tryEscape = false;
              extraActions = interval || discovery || prompt || style === 'novice' ? [] : rest;
              decision = { type: 'act', action: first!, expectedChange: plan.state === 'loading' ? 'Wait for game startup.' : probeExpectation || plan.expect || scenario.observableOutcome, previousObservedChange: interaction ? undefined : plan.seen } as const;
            }
          }
        }
      } catch (error) {
        if ((decisionDeadline.aborted || (error instanceof Error && error.message === 'Decision frame expired.')) && !signal.aborted) {
          attempt.decisionTimeouts = (attempt.decisionTimeouts ?? 0) + 1;
          if (afterDecisionTimeout || attempt.decisions >= limits.maxDecisionsPerAttempt) {
            throw new Error('The player model did not respond within the decision budget.');
          }
          afterDecisionTimeout = true;
          terminal = undefined;
          beforeFixedMove = undefined;
          failure = 'browser-error';
          frame = await capture();
          sample = progression ? await frameSample(frame.image) : undefined;
          continue;
        }
        if (signal.aborted) throw error;
        // A disconnected model request sent no game input. Reobserve once,
        // charging the next decision normally. Never retry refusals or quotas.
        if (error instanceof Error && /^AI: Error fetching from https:\/\/[^ ]+ Failed to fetch \(AI\/error\)$/.test(error.message)) {
          if (retriedTransport || attempt.decisions >= limits.maxDecisionsPerAttempt) {
            throw new Error('The player could not reach the model service.');
          }
          retriedTransport = true;
          terminal = undefined;
          beforeFixedMove = undefined;
          failure = 'browser-error';
          frame = await capture();
          sample = progression ? await frameSample(frame.image) : undefined;
          continue;
        }
        if (isModelDecodeError(error)) rejectedDecision = 'Invalid JSON.';
        if (error instanceof Error && ['Invalid compact play state.', 'Invalid compact play input.'].includes(error.message)) {
          rejectedDecision = error.message;
        }
        if (!rejectedDecision) throw error;
        attempt.invalidReplies = (attempt.invalidReplies ?? 0) + 1;
        attempt.lastInvalidDecision = { number: attempt.decisions, reason: rejectedDecision };
        invalidDecisions++;
        if (invalidDecisions >= (progression ? 4 : MAX_INVALID_DECISIONS) || attempt.decisions >= limits.maxDecisionsPerAttempt) {
          throw new Error('Invalid play decision. ' + rejectedDecision);
        }
        correction = progression
          ? 'Your previous reply was invalid. ' + rejectedDecision +
            ' Choose one input from this fresh frame. Use the current target ID if listed. Wait if the position is unclear.'
          : 'Your previous reply was invalid. Use only the specified fields and one allowed input on this fresh frame.';
        terminal = undefined;
        failure = 'browser-error';
        frame = await capture();
        sample = progression ? await frameSample(frame.image) : undefined;
        continue;
      }
      if (invalidDecisions) attempt.recoveredReplies = (attempt.recoveredReplies ?? 0) + invalidDecisions;
      invalidDecisions = 0;
      correction = undefined;

      const previousEvent = attempt.events.at(-1);
      if (previousEvent?.afterObservationId === frame.observation.id && isGenericChange(previousEvent.observedChange) && decision.previousObservedChange) {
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
      if (style && playState === 'gameplay' && !isStartupWait && !reflex && actionToRun.type !== 'wait') {
        const reactionMs = remainingReactionMs(style, frame.observation.capturedAt, Date.now());
        if (reactionMs) await untilAborted(signal, () => new Promise(resolve => setTimeout(resolve, reactionMs)));
      }
      const batch = isStartupWait ? [actionToRun] : [actionToRun, ...extraActions];
      for (const action of batch) {
        signal.throwIfAborted();
        const experimentalKey = trial?.binding?.experiment && action === trial.action;
        // Timing variations and holds can add a second key after the model's selection.
        if (progression && playState === 'gameplay' && action.type === 'key' &&
            (!experimentalKey && !controls.includes(action.key) ||
             action.withKey && !controls.includes(action.withKey))) {
          correction = 'Choose an available binding on the current frame.';
          break;
        }
        const actionId = createId('action');
        const eventId = createId('event');
        const beforeFrame = frame;
        const beforeObservationId = beforeFrame.observation.id;
        const event = await browserCall(signal, async () => {
          const execution = await runner.execute({
            attemptId: attempt.id, actionId, beforeObservationId, action,
          });
          if (action === batch[0] && action.type !== 'wait' && trace.source !== 'rule') options.onInputTiming?.(execution);
          if (execution.actionId !== actionId) throw new Error('The browser returned a different action ID.');
          const caption = action.type === 'click' ? beforeFrame.visibleControls?.find(c =>
            Math.abs(c.x - action.x) < 0.01 && Math.abs(c.y - action.y) < 0.01)?.label : undefined;
          const event: ActionEvent = {
            ...execution,
            id: eventId,
            ...(beforeScene?.frameId === beforeObservationId ? { beforeScene: beforeScene.scene } : {}),
            ...(caption ? { targetCaption: caption.slice(0, 100) } : {}),
            action, decisionNumber: attempt.decisions, ...(fromEvent ? { learnedFromEvent: fromEvent } : {}),
            beforeObservationId, ...(playState ? { playState: isStartupWait ? 'other' as const : playState } : {}),
            ...(controlProbe && !isStartupWait ? { controlProbe: true } : {}),
            ...(experimentalKey ? { experimentalKey: true as const } : {}),
            ...(visibleFailure && retry ? { recovery: 'visible-retry-control' as const } :
              recoveredStart ? { recovery: 'visible-start-control' as const } : {}),
            expectedChange,
            inference: trace,
          };
          // Close waits for issued input to settle. Retain its result if Stop arrived mid-action.
          if (acceptEvidence) attempt.events.push(event);
          return event;
        });
        beforeFixedMove = trace.playMode === 'fixed-move' || (!progression && trace.playMode === 'decision')
          ? beforeFrame.image : undefined;
        menus?.remember(menuScreen, event);
        if (guideStep && !isStartupWait && event.result === 'applied') guide?.applied(guideStep);
        if (visibleFailure && retry && event.result === 'applied') retriedFailures.add(visibleFailure);
        // Start each sample from fresh pixels. Count capture, inference and input time
        // toward the interval and never enqueue missed ticks or overlap this player's requests.
        if (interval && attempt.decisions < limits.maxDecisionsPerAttempt && event.result === 'applied') {
          const delay = captureStarted + interval - performance.now();
          if (delay > 0) await untilAborted(signal, () => new Promise(resolve => setTimeout(resolve, delay)));
        }
        frame = await capture(event, beforeFrame);
        if (trial) study?.observe(attempt, event, beforeFrame, frame, trial);
        const effect = interaction && interactionEffect(beforeFrame, frame, event);
        if (effect) {
          Object.assign(event, effect, { playState: 'gameplay' });
          if (!frame.observation.visibleFailure && !frame.observation.result) {
            continuation = repeatedTarget(beforeFrame, frame, event);
            const milestone = { eventId, observationId: frame.observation.id, scene: effect.observedChange, route: compactRoute(attempt.events) };
            (attempt.milestones ??= []).push(milestone);
            attempt.checkpoint = milestone;
          }
        }
        if (event.playState === 'gameplay' && event.result === 'applied' && action.type === 'key' &&
            beforeFrame.observation.frameId !== frame.observation.frameId) {
          for (const key of [action.key, action.withKey]) if (key) {
            previouslyTried.add(key);
            localGameplayKeys.add(key);
          }
        }
        if (frame.observation.visibleFailure) event.observedChange = frame.observation.visibleFailure;
        if (progression && !discovery) {
          const stall = stallWatch.observe(event, beforeFrame, frame, attempt.observedBindings);
          const episode = stall ?? stallWatch.reviewCandidate;
          if (episode && reviewEpisode && !pendingReview) {
            // Let the game keep playing during cloud review. The snapshot fixes the reviewed window.
            pendingReview = reviewEpisode(structuredClone(attempt), episode, signal).then(review => {
              if (!review || options.signal.aborted) return;
              attempt.progressReview = review;
              if (review.state === 'stalled' && !attempt.stallEvidence) attempt.stallEvidence = episode;
              if (review.state === 'stalled' || review.state === 'uncertain') {
                liveSuggestion = 'The recent frames suggest: ' + review.observation + ' If this still matches your screen, ' + review.nextExperiment;
              }
            }).catch(() => {});
          }
          if (stall) {
            if (!attempt.stallEvidence || stall.spanMs > attempt.stallEvidence.spanMs) attempt.stallEvidence = stall;
            if (event.videoOffsetMs - lastStallPrompt >= 30_000) {
              lastStallPrompt = event.videoOffsetMs;
              correction = describeStall(stall) + ' Look for a visible obstruction, prompt, or different way out. Try a different direction or interaction and verify that the player changes position.';
              movementRecovery = stall.kind === 'movement';
              tryEscape = true;
              break;
            }
          }
        }
        if (event.result === 'stale') {
          const repeated = attempt.events.at(-2)?.result === 'stale';
          correction = repeated
            ? 'The target moved twice during review. Wait to observe its motion or choose a different stable target. Do not repeat the missed point.'
            : 'The target changed before the input could be applied. Inspect this new frame and choose a current target.';
          break;
        }
        if (frame.observation.visibleFailure) break;
        if (releasedEarly && event.result === 'applied') {
          correction = 'You released the previous key early. Inspect the result. If the intended interaction was interrupted, try to recover using the visible controls.';
        }
        // A new landmark can put a different target near the previous click.
        if (action.type === 'click' && !(effect && frame.controlsChanged)) {
          const target = beforeFrame.visibleControls?.find(control => Math.abs(action.x - control.x) < 0.01 && Math.abs(action.y - control.y) < 0.01);
          if (target && frame.visibleControls?.some(control => control.label === target.label &&
              Math.abs(control.x - target.x) < 0.01 && Math.abs(control.y - target.y) < 0.01)) {
            correction = 'The control you clicked is still visible. Check the expected change before repeating the click or declaring success.';
          }
        }
        if (progression) {
          const next = await frameSample(frame.image);
          const change = frameDifference(sample, next);
          recentSceneChanges.push(sample && next ? change : sampledSceneChange(beforeFrame.sceneSample, frame.sceneSample));
          if (recentSceneChanges.length > 2) recentSceneChanges.shift();
          sample = next;
          goalDirection = trial ? undefined : directionToGoal(beforeFrame, frame, event, bindings);
          const a = beforeFrame.markers, b = frame.markers;
          if (goalDirection && a && b && Math.hypot(a.x - a.goalX, a.y - a.goalY) >
              Math.hypot(b.x - b.goalX, b.y - b.goalY) + b.tolerance) {
            const scene = 'The ' + b.color + ' marker moved closer to the ' + b.goal + ' target.';
            event.beforeScene ||= 'The ' + a.color + ' marker and the ' + a.goal + ' target are visible.';
            event.observedChange = scene;
            if (!attempt.milestones?.some(p => p.scene === scene)) {
              (attempt.milestones ??= []).push({ eventId, observationId: frame.observation.id, scene, route: compactRoute(attempt.events) });
            }
          }
          const stationary = stationaryTravel(event, beforeFrame, frame, attempt.observedBindings);
          const progress = watch.observe(change, beforeFrame.image.base64 === frame.image.base64, action, performance.now(), stationary);
          if (progress === 'redirect') {
            movementRecovery = tryEscape = true;
            correction = 'Two travel inputs left the playfield in place. Check the player position and choose a different route.';
            break;
          }
          if (progress === 'frozen') {
            stopReason = 'no-progress';
            observedOutcome = 'The exact same frame persisted for 45 seconds despite repeated inputs.';
            break;
          }
          if (progress === 'escape') { tryEscape = true; break; }
          if (frame.observation.result || (batch.length > 1 &&
              (change > 0.12 || event.result !== 'applied' || timedKeyPrompt(frame.visibleText ?? []) ||
                warnedKeys(frame.visibleText ?? []).length))) break;
        }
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
      if (stopReason === 'blocked' || stopReason === 'no-progress') break;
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
    // A real-time game can finish while the model is thinking. The play budget
    // still ends here. Read the screen before closing without issuing another input.
    const interruptedPlay = stopReason === 'time-limit' || stopReason === 'decision-limit' || stopReason === 'model-error';
    // A preplanned task may intentionally restart a game. Confirm its final result after the task finishes.
    const scenarioEnding = !progression && attempt.observations.at(-1)?.result;
    if (readResultScreen && attempt.observations.length && !options.signal.aborted && (interruptedPlay || scenarioEnding)) {
      const evidenceSignal = AbortSignal.any([options.signal, AbortSignal.timeout(2_500)]);
      const finalFrame = () => capture(undefined, undefined, evidenceSignal);
      try {
        const frame = await finalFrame();
        if (frame.observation.result) {
          const settled = await confirmResult(frame, finalFrame, evidenceSignal, 3);
          if (settled.result) {
            recordEnding(settled.frame, settled.result);
            observedOutcome += ' Final screen: ' + settled.result.summary;
            finalScreenConfirmed = true;
          }
        }
      } catch {
        // An interrupted or unavailable final capture leaves prior evidence and the stop reason intact.
      }
    }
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

  await pendingReview;
  const lastChange = attempt.events.at(-1)?.observedChange;
  if (!finalScreenConfirmed && lastChange && (stopReason === 'decision-limit' || stopReason === 'time-limit' || stopReason === 'cancelled')) {
    observedOutcome = `${observedOutcome} Last observation: ${lastChange}`;
  }
  if (progression) {
    const learned = actionLessons(attempt);
    if (learned.length) attempt.actionLessons = learned;
  }
  return { ...attempt, outcome: { stopReason, observedOutcome, endedAt: new Date().toISOString() } };
}
