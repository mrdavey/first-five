import { buildReplayIndex, verifyTrial } from './validation.ts';
import type { TestSpec } from './portable.ts';
import type { ActionEvent, AttemptId, EventId, VerifiedMilestone, AttemptRecord, ObjectiveAnswer, Observation, RunRecord, Scenario } from './records.ts';

export function ownedObservations(attempt: AttemptRecord) {
  const owned = new Set(attempt.evidence.filter(e => e.kind === 'frame' && e.attemptId === attempt.id).map(e => e.id));
  return new Map(attempt.observations.filter(o => owned.has(o.frameId)).map(o => [o.id, o]));
}

export function isGenericChange(text?: string) {
  return !text || /^(?:The captured image (?:matched|differed from) the previous frame\.?|No change\.?|The screen has changed\.?|\.{1,3})$/i.test(text.trim());
}

export function requirementFor(scenario: Pick<Scenario, 'requirement' | 'targetKey' | 'revisitOf' | 'questionKey' | 'observableOutcome'>) {
  if (scenario.requirement) return scenario.requirement;
  if (scenario.targetKey) return 'binding';
  if (scenario.revisitOf) return 'reproduction';
  if (scenario.questionKey?.startsWith('ending:') || /\brecord (?:the |a )?(?:visible |new )?ending\b/i.test(scenario.observableOutcome)) return 'ending';
  return scenario.questionKey ? 'milestone' : 'unspecified';
}

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Recompute from finished evidence. Never infer success from an attempt's stop reason. */
export function evaluateObjectives(run: RunRecord, attempts = run.attempts): ObjectiveAnswer[] {
  if (run.input.portable) {
    const verified = verifiedStudyTrials(run);
    const count = run.input.portable.test.milestones.length;
    return attempts.flatMap(({ id, scenarioId, outcome }) => {
      const trial = verified.get(id);
      if (!trial || !outcome) return [];
      const points = [...trial.milestones, ...trial.failures];
      return [{ scenarioId, attemptId: id, requirement: 'milestone' as const,
        status: trial.milestones.length === count ? 'answered' as const : trial.attempted || points.length ? 'inconclusive' as const : 'untested' as const,
        observationIds: points.map(p => p.observationId), eventIds: points.flatMap(p => p.eventId ? [p.eventId] : []) }];
    });
  }
  const scenarios = new Map(run.scenarios.map(s => [s.id, s]));
  const finished = new Map(run.attempts.filter(a => a.outcome).map(a => [a.id, a]));
  const replays = buildReplayIndex(run);
  const answers: ObjectiveAnswer[] = [];
  for (const attempt of attempts) {
    const scenario = scenarios.get(attempt.scenarioId);
    if (!scenario || !attempt.outcome || scenario.kind === 'discovery') continue;
    const requirement = requirementFor(scenario);
    const frames = ownedObservations(attempt);
    const basis = scenario.stallTrial?.basisAttemptId ?? scenario.revisitOf;
    const prior = basis && basis !== attempt.id ? finished.get(basis) : undefined;
    const trial = attempt.trialReview && verifyTrial(prior, attempt, replays);
    const failure = prior && [...ownedObservations(prior).values()].find(o => o.visibleFailure &&
      (!scenario.goalEvidence || o.id === scenario.goalEvidence.observationId && o.visibleFailure === scenario.goalEvidence.text))?.visibleFailure;
    const answer: ObjectiveAnswer = {
      scenarioId: scenario.id, attemptId: attempt.id, requirement, status: 'untested',
      observationIds: [], eventIds: [],
    };
    const points = [...(attempt.milestones ?? []), ...(attempt.checkpoint ? [attempt.checkpoint] : [])];
    const goal = scenario.goalEvidence;
    const grounded = !goal || attempt.observedObjectives?.some(q => frames.has(q.observationId) && q.text === goal.text);
    for (const event of attempt.events) {
      if (event.result !== 'applied' || event.action.type === 'wait') continue;
      if (requirement === 'binding' && (event.playState !== 'gameplay' || event.action.type !== 'key' ||
          !scenario.targetKey || ![event.action.key, event.action.withKey].includes(scenario.targetKey))) continue;
      answer.status = 'inconclusive';
      const before = frames.get(event.beforeObservationId);
      const after = event.afterObservationId && frames.get(event.afterObservationId);
      if (!before || !after || replays.get(event.id)?.attemptId !== attempt.id) continue;
      const point = points.find(p => p.eventId === event.id && p.observationId === after.id &&
        normalize(p.scene) === normalize(event.observedChange ?? ''));
      const reached = !scenario.landmarkEvidence ||
        normalize(event.beforeScene ?? '') === normalize(scenario.landmarkEvidence.scene);
      if (requirement === 'reproduction') {
        const matches = (frame: Observation) => !!failure && !!frame.visibleFailure && normalize(frame.visibleFailure) === normalize(failure);
        const recovered = matches(before) && event.recovery === 'visible-retry-control' && !after.visibleFailure &&
          (!!after.result || !!point && !isGenericChange(event.observedChange));
        if (!matches(after) && !recovered && !(trial?.verified && trial.review?.outcome !== 'inconclusive' &&
            trial.events.includes(event.id))) continue;
      } else if (requirement === 'milestone') {
        if (!point || !grounded || !reached || !event.beforeScene || normalize(point.scene) === normalize(event.beforeScene) ||
            isGenericChange(event.observedChange) || event.playState !== 'gameplay' || after.result && point.scene === after.result.summary) continue;
      } else if (requirement === 'ending') {
        if (!after.result) continue;
      } else if (requirement !== 'binding') continue;
      answer.status = 'answered';
      answer.eventIds = requirement === 'reproduction' && trial?.verified ? trial.events : [event.id];
      answer.observationIds = [...new Set(answer.eventIds.flatMap(id => {
        const action = replays.get(id)!.event;
        return [action.beforeObservationId, action.afterObservationId!];
      }))];
      break;
    }
    if (requirement === 'ending' && answer.status !== 'answered') {
      const ending = [...frames.values()].find(o => o.result);
      if (ending) {
        answer.status = 'answered';
        answer.observationIds = [ending.id];
      }
    }
    answers.push(answer);
  }
  return answers;
}

export interface StudyEvidence {
  milestones: VerifiedMilestone[];
  failures: VerifiedMilestone[];
  attempted?: EventId;
}

type StudyFrame = Pick<Observation, 'id' | 'playMs' | 'captions' | 'frameId'>;
type StudyInput = Pick<ActionEvent, 'id' | 'result' | 'action' | 'beforeObservationId' | 'afterObservationId'>;

export function matchingCaption(frame: Pick<Observation, 'captions'>, caption: string) {
  const normalize = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
  return frame.captions?.find(line => normalize(line) === normalize(caption));
}

function eligible(event: StudyInput, before: StudyFrame, point: TestSpec['milestones'][number]) {
  const action = event.action;
  return event.result === 'applied' && action.type !== 'wait' && event.beforeObservationId === before.id &&
    (!point.key || (action.type === 'key' && [action.key, action.withKey].includes(point.key))) &&
    (!point.beforeText || !!matchingCaption(before, point.beforeText));
}

/** Online triggers and offline scoring use the same ordered pass. Only exact,
 * visible captions can settle a claim. A model's description never can. */
export function observeMilestones(test: TestSpec, evidence: StudyEvidence, frame: StudyFrame,
  before?: StudyFrame, event?: StudyInput) {
  const elapsedMs = frame.playMs;
  if (elapsedMs === undefined) return;
  const prior = new Set(evidence.milestones.map(m => m.id));
  for (const point of test.milestones) {
    if (prior.has(point.id) || (point.after && !prior.has(point.after))) continue;
    const caption = point.visibleText ?? point.condition;
    const quote = matchingCaption(frame, caption);
    let eventId: EventId | undefined;
    if (point.evidence === 'input-effect') {
      if (!before || !event || !eligible(event, before, point) || event.afterObservationId !== frame.id ||
          frame.id === before.id || frame.frameId === before.frameId || before.playMs === undefined ||
          before.playMs > elapsedMs || matchingCaption(before, caption)) continue;
      eventId = event.id;
      const contradiction = point.failureText && matchingCaption(frame, point.failureText);
      if (contradiction) {
        if (!quote && !matchingCaption(before, contradiction) && !evidence.failures.some(f => f.id === point.id)) {
          evidence.failures.push({ id: point.id, eventId, observationId: frame.id, elapsedMs, quote: contradiction });
        }
        continue;
      }
    }
    if (quote) evidence.milestones.push({ id: point.id, observationId: frame.id, elapsedMs, quote, ...(eventId ? { eventId } : {}) });
  }
}

/** Rebuild from owned frame pairs even when a recording was interrupted.
 * Require a separate buildReplayIndex lookup before offering video playback. */
export function verifiedStudyTrials(run: RunRecord) {
  const test = run.input.portable?.test;
  const result = new Map<AttemptId, StudyEvidence>();
  if (!test) return result;
  const seen = new Set<string>(), duplicate = new Set<string>();
  function claim(id: string) {
    if (seen.has(id)) duplicate.add(id);
    seen.add(id);
  }
  for (const attempt of run.attempts) {
    claim(attempt.id);
    for (const file of attempt.evidence) claim(file.id);
    for (const frame of attempt.observations) claim(frame.id);
    for (const event of attempt.events) { claim(event.id); claim(event.actionId); }
  }
  const slots = new Set(run.scenarios.filter(s => s.kind === 'scored').map(s => s.id));
  for (const attempt of run.attempts) {
    if (!slots.delete(attempt.scenarioId) || duplicate.has(attempt.id)) continue;
    const evidence: StudyEvidence = { milestones: [], failures: [] };
    result.set(attempt.id, evidence);
    const trial = attempt.trial;
    if (!trial?.startObservationId) continue;
    const owned = ownedObservations(attempt);
    const events = new Map<Observation['id'], ActionEvent | null>();
    for (const event of attempt.events) {
      if (duplicate.has(event.id) || duplicate.has(event.actionId)) continue;
      events.set(event.beforeObservationId, events.has(event.beforeObservationId) ? null : event);
    }
    let started = false;
    let before: Observation | undefined;
    for (const frame of attempt.observations) {
      if (frame.playMs === undefined) { before = undefined; continue; }
      if (!owned.has(frame.id) || duplicate.has(frame.id) || duplicate.has(frame.frameId) ||
          !Number.isSafeInteger(frame.playMs) || frame.playMs < (before?.playMs ?? 0) ||
          frame.playMs > trial.elapsedMs || frame.playMs >= run.limits.maxAttemptMs) break;
      if (!started && (frame.id !== trial.startObservationId || frame.playMs !== 0 ||
          (test.startGate && !matchingCaption(frame, test.startGate)))) break;
      started = true;
      observeMilestones(test, evidence, frame, before, before ? events.get(before.id) ?? undefined : undefined);
      const event = events.get(frame.id);
      if (event && test.milestones.some(m => m.evidence === 'input-effect' && eligible(event, frame, m) &&
          (!m.after || evidence.milestones.some(p => p.id === m.after)))) evidence.attempted ??= event.id;
      before = frame;
    }
  }
  return result;
}
