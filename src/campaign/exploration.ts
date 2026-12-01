import { reviewForStall } from './stall.ts';
import { formatGameAction } from '../game-controls.ts';
import type { ActionLesson, AttemptRecord, EventId, Scenario } from '../contracts/index.ts';

// A visual model often describes a HUD value as a whole sentence ("The game is active,
// and Moves left: 11 is displayed"). Its changing value and surrounding narration
// cannot establish a branch. Keep spatial words and meaningful level numbers.
const statusWords = new Set(('a an the and with of on in at as is are was were it there currently now still has have ' +
  'game gameplay player screen view display shows show showing displayed visible appears reads says active playing ' +
  'counter counters status hud value indicator marked').split(' '));
const hudLabels = new Set('timer clock time score point points move moves turn turns lives remaining left'.split(' '));
const counters = /\b(?:(?:(?:moves?|turns?|lives|time|steps?)\s+(?:left|remaining)|remaining\s+(?:moves?|turns?|lives|time|steps?)|score|points?|health|hp|energy|ammo|timer)\s*(?:is\s+|[:=]\s*)?[+-]?\d[\d,]*(?:\.\d+)?(?:\s*\/\s*\d[\d,]*(?:\.\d+)?)?|[+-]?\d[\d,]*(?:\.\d+)?\s*(?:points?|pts|(?:moves?|turns?|lives|steps?)\s+(?:left|remaining)))\b/gi;

export function landmarkKey(scene: string) {
  const cleaned = scene.toLowerCase().replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\b/g, '').replace(counters, '');
  const words = (cleaned.match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => !statusWords.has(word));
  return words.some(word => !hudLabels.has(word) && /\p{L}/u.test(word)) ? words.join(' ') : '';
}

function ownedObservations(attempt: AttemptRecord) {
  const frames = new Set(attempt.evidence.filter(e => e.kind === 'frame' && e.attemptId === attempt.id).map(e => e.id));
  return new Map(attempt.observations.filter(o => frames.has(o.frameId)).map(o => [o.id, o]));
}

/** Only paired applied inputs can establish a strategy. Do not copy pointer coordinates into another layout. */
export function actionLessons(attempt: AttemptRecord): ActionLesson[] {
  const observations = ownedObservations(attempt);
  const known = new Map<string, ActionLesson>();
  const reviewedState = reviewForStall(attempt)?.state;
  const stalledInputs = new Set(reviewedState === 'progressing' || reviewedState === 'scripted' ? [] : attempt.stallEvidence?.eventIds);
  for (const event of attempt.events) {
    if (event.result !== 'applied' || event.playState !== 'gameplay' || event.action.type === 'wait' ||
        !event.beforeScene || !observations.has(event.beforeObservationId) || !event.afterObservationId) continue;
    const after = observations.get(event.afterObservationId);
    if (!after) continue;
    const landmark = event.beforeScene.trim().slice(0, 130);
    if (!landmarkKey(landmark) || /^(?:unknown|none|n\/a)$/i.test(landmark)) continue;
    const unchanged = event.observedChange === 'The captured image matched the previous frame.';
    const suspectedStall = stalledInputs.has(event.id);
    const consequence = after.visibleFailure ?? after.result?.summary ??
      (suspectedStall ? 'Part of a sequence with little visible progress.' : undefined) ??
      (unchanged ? 'The frame stayed identical.' : event.observedChange);
    if (!consequence || consequence.startsWith('The captured image ')) continue;
    const kind = after.visibleFailure || after.result?.kind === 'loss' || suspectedStall ? 'setback' : unchanged ? 'unchanged' : 'observed';
    const input = event.action.type === 'click' ?
      [event.action.button && event.action.button !== 'left' ? event.action.button : '', 'click',
        event.targetCaption ?? 'a visible target', event.action.holdMs ? '(hold ' + event.action.holdMs + ' ms)' : ''].filter(Boolean).join(' ') :
      event.action.type === 'scroll' ? 'scroll the current view' : formatGameAction(event.action);
    const lesson = { landmark, input, consequence: consequence.slice(0, 160), kind,
      eventId: event.id, beforeObservationId: event.beforeObservationId, afterObservationId: event.afterObservationId } satisfies ActionLesson;
    known.set(JSON.stringify([landmarkKey(landmark), input, landmarkKey(consequence)]), lesson);
  }
  const all = [...known.values()].reverse();
  // Reserve room for unsuccessful inputs even when later decisions went well.
  return [...all.filter(l => l.kind !== 'observed').slice(0, 2), ...all.filter(l => l.kind === 'observed').slice(0, 4)];
}

export function relevantLessons(completed: AttemptRecord[], target?: Scenario) {
  const candidates = completed.flatMap(attempt => {
    if (!attempt.actionLessons?.length) return [];
    const observations = ownedObservations(attempt);
    const events = new Map(attempt.events.map(e => [e.id, e]));
    return attempt.actionLessons.filter(lesson => {
      const event = events.get(lesson.eventId);
      return event?.result === 'applied' && event.beforeObservationId === lesson.beforeObservationId &&
        event.afterObservationId === lesson.afterObservationId && observations.has(lesson.beforeObservationId) &&
        observations.has(lesson.afterObservationId);
    }).map(lesson => ({ attempt, lesson }));
  });
  const targetScene = target?.landmarkEvidence?.scene;
  const priority = ({ attempt, lesson }: typeof candidates[number]) =>
    Number(target?.revisitOf === attempt.id) * 4 + Number(!!targetScene && landmarkKey(targetScene) === landmarkKey(lesson.landmark)) * 3 +
    Number(!!target?.targetKey && lesson.input.toLowerCase().split(/\W+/).includes(target.targetKey.toLowerCase())) * 2;
  candidates.reverse().sort((a, b) => priority(b) - priority(a));
  const first = candidates[0];
  if (!first) return [];
  const second = candidates.find(({ lesson }) => lesson.kind !== first.lesson.kind);
  return second ? [first, second] : [first];
}

interface Landmark {
  evidence: NonNullable<Scenario['landmarkEvidence']>;
  sessions: number;
  exits: Set<string>;
}

/** Each edge is a journey between two recorded milestones in the same finished session. */
export function branchMap(attempts: AttemptRecord[]): Landmark[] {
  const landmarks = new Map<string, Landmark>();
  for (const attempt of attempts) {
    if (!attempt.outcome) continue;
    const observations = ownedObservations(attempt);
    const inputs = new Map<EventId, AttemptRecord['events'][number]>(attempt.events.filter(e => e.result === 'applied').map(e => [e.id, e]));
    const visited = new Set<string>();
    let prior: Landmark | undefined;
    for (const point of attempt.milestones ?? []) {
      const frame = observations.get(point.observationId);
      const event = point.eventId && inputs.get(point.eventId);
      const key = landmarkKey(point.scene);
      if (!key || !frame || frame.result || !event || event.playState !== 'gameplay' || event.afterObservationId !== point.observationId) continue;
      // A repeated caption reported as an advance does not establish a newly reached landmark.
      if (event.beforeScene && landmarkKey(event.beforeScene) === key) continue;
      const node = landmarks.get(key) ?? { evidence: { scene: point.scene, observationId: frame.id, eventId: event.id, attemptId: attempt.id },
        sessions: 0, exits: new Set<string>() };
      if (!visited.has(key)) node.sessions++;
      visited.add(key);
      if (prior && prior !== node) prior.exits.add(node.evidence.scene);
      landmarks.set(key, node);
      prior = node;
    }
  }
  return [...landmarks.values()].sort((a, b) => a.sessions - b.sessions || a.exits.size - b.exits.size);
}
