import { buildReplayIndex, verifyTrial } from './validation.ts';
import type { AttemptRecord, ObjectiveAnswer, Observation, RunRecord, Scenario } from './records.ts';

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
