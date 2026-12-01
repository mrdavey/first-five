import { buildReplayIndex, getFollowUpRequests } from '../contracts/index.ts';
import type { AttemptId, AttemptRecord, EventId, RunRecord, StallEvidence, StallTrialOutcome, StallTrialRole } from '../contracts/index.ts';
import { describeStall, reviewForStall } from '../campaign/stall.ts';

const trialOrder: StallTrialRole[] = ['reapproach', 'open-route', 'alternate-approach'];

export function nextStallTrial(run: RunRecord, sources: { attempt: AttemptRecord; evidence: StallEvidence; events: EventId[] }[]) {
  const prior = getFollowUpRequests(run);
  for (const { attempt, evidence, events } of sources) {
    if (!run.scenarios.some(s => s.id === attempt.scenarioId && s.kind === 'scored')) continue;
    const tried = new Set(prior.filter(r => r.scenario.stallTrial?.basisAttemptId === attempt.id).map(r => r.scenario.stallTrial?.role));
    const role = trialOrder.find(item => !tried.has(item));
    if (!role) continue;
    const control = evidence.keys.join(', ');
    const source = reviewForStall(attempt)?.observation ?? describeStall(evidence);
    const comparison = evidence.kind === 'movement' ? 'find an open path, away from the suspected obstruction' :
      'find another ordinary navigation control where the same click should work';
    const instruction = role === 'open-route' ? comparison :
      role === 'alternate-approach' ? 'find the suspected location in this layout and approach it from a different side or through another route' :
      'find the corresponding location or control in this layout and try the original approach';
    return {
      revisitOf: attempt.id, basisAttemptId: attempt.id, basisEventId: events[0]!, selectedBy: 'local-stall' as const,
      stallTrial: { basisAttemptId: attempt.id, role },
      description: 'From a fresh start, ' + instruction + '. Try the observed input (' + control + '). Earlier observation: ' + source,
      observableOutcome: role === 'open-route' ? 'Compare the effect of the input in the ordinary case. Record visible movement or a control response.' :
        'Compare position relative to nearby landmarks or the response of the control. If blocked, try to escape and observe the result.',
      rationale: describeStall(evidence),
    };
  }
}

interface TrialRow { attemptId: AttemptId; role: StallTrialRole; outcome: StallTrialOutcome; eventIds: EventId[] }
export interface StallTrialSummary {
  basisAttemptId: AttemptId; attempted: number; recurred: number; escaped: number; advanced: number;
  inconclusive: number; controls: number; controlAdvanced: number; trials: TrialRow[];
}

/** Include every completed trial in its denominator. A different layout or missing evidence stays inconclusive. */
export function summarizeStallTrials(run: RunRecord): StallTrialSummary[] {
  const groups = new Map<AttemptId, StallTrialSummary>();
  const attempts = new Map(run.attempts.map(a => [a.id, a]));
  const requests = getFollowUpRequests(run).filter(r => r.scenario.stallTrial);
  if (!requests.length) return [];
  const wanted = new Set(requests.flatMap(r => [
    ...(attempts.get(r.attemptId)?.trialReview?.eventIds ?? []),
    ...(attempts.get(r.scenario.stallTrial!.basisAttemptId)?.stallEvidence?.eventIds ?? []),
  ]));
  const replays = buildReplayIndex(run, wanted);
  for (const request of requests) {
    const { basisAttemptId, role } = request.scenario.stallTrial!;
    const attempt = attempts.get(request.attemptId);
    if (!attempt?.outcome || attempt.scenarioId !== request.scenario.id) continue;
    const summary: StallTrialSummary = groups.get(basisAttemptId) ?? {
      basisAttemptId, attempted: 0, recurred: 0, escaped: 0, advanced: 0, controls: 0, controlAdvanced: 0, inconclusive: 0, trials: [],
    };
    const review = attempt.trialReview;
    const events = (review?.eventIds ?? []).filter(id => replays.get(id)?.attemptId === attempt.id);
    const ownedFrames = new Set(events.flatMap(id => [replays.get(id)!.before.id, replays.get(id)!.after.id]));
    const matchingBasis = attempts.get(basisAttemptId)?.stallEvidence?.eventIds.some(id => {
      const pair = replays.get(id);
      return pair?.attemptId === basisAttemptId && pair.after.id === review?.basisFrameId;
    });
    const verified = matchingBasis && review?.inference.source === 'cloud' && new Set(events).size >= 2 &&
      new Set(review.frameIds).size === 4 && review.frameIds.every(id => ownedFrames.has(id));
    const outcome = verified ? review.outcome : 'inconclusive';
    summary.attempted++;
    if (outcome === 'inconclusive') summary.inconclusive++;
    if (role === 'open-route') {
      summary.controls++;
      if (outcome === 'advanced') summary.controlAdvanced++;
    } else {
      if (outcome === 'stalled' || outcome === 'escaped') summary.recurred++;
      if (outcome === 'escaped') summary.escaped++;
      if (outcome === 'advanced') summary.advanced++;
    }
    summary.trials.push({ attemptId: attempt.id, role, outcome, eventIds: verified ? events : [] });
    groups.set(basisAttemptId, summary);
  }
  return [...groups.values()];
}
