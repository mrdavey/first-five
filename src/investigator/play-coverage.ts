import { formatScore, scoredRoundResults } from './round-results.ts';
import { nextStallTrial } from './stall-trials.ts';
import { repeatsFollowUp } from './follow-up.ts';
import { describeStall, reviewForStall } from '../campaign/stall.ts';
import { visibleGameKeys } from '../game-controls.ts';
import { evaluateObjectives, isGenericChange, ownedObservations, buildReplayIndex, classifyVisibleFailure, getFollowUpRequests, isRecoveryCaption, MAX_FINDINGS } from '../contracts/index.ts';
import type { ActionEvent, AttemptId, AttemptRecord, EventId, Observation, PlayCoverage, ReportDraft, ReportFinding, RunRecord } from '../contracts/index.ts';

export function terminalAttempts(run: RunRecord) {
  const kinds = new Map(run.scenarios.map(s => [s.id, s.kind]));
  const followUps = new Map(getFollowUpRequests(run).map(request => [request.attemptId, request.scenario.id]));
  const seen = new Set<AttemptId>();
  const assigned = new Set<string>();
  return run.attempts.filter(attempt => {
    const kind = kinds.get(attempt.scenarioId);
    if (run.input.portable && assigned.has(attempt.scenarioId)) return false;
    assigned.add(attempt.scenarioId);
    if (!attempt.outcome || !kind || seen.has(attempt.id)) return false;
    seen.add(attempt.id);
    if (kind === 'follow-up') return followUps.get(attempt.id) === attempt.scenarioId;
    return kind === 'scored' || run.endedEarly;
  });
}

function targetCaption(event: ActionEvent): string {
  return event.action.type === 'click' ? event.expectedChange.match(/^Activate the visible “(.+?)” option/)?.[1] ?? '' : '';
}

export { ownedObservations };

export function testedKeys(event: ActionEvent, observations: ReadonlyMap<Observation['id'], Observation>): string[] {
  if (event.result !== 'applied' || event.action.type !== 'key' || event.playState === 'other') return [];
  const before = observations.get(event.beforeObservationId);
  const after = event.afterObservationId && observations.get(event.afterObservationId);
  if (!before || !after || before.frameId === after.frameId) return [];
  return event.action.withKey ? [event.action.key, event.action.withKey] : [event.action.key];
}

export function describePlayCoverage(run: RunRecord): PlayCoverage {
  const attempts = terminalAttempts(run);
  const checkpoints = new Set<string>();
  const inputs = new Set<string>();
  const answers = evaluateObjectives(run, attempts);
  const triedKeys = new Set<string>();
  const advertised = new Set<string>();
  let longestRoute: string[] = [];
  let limitStops = 0, visibleEndings = 0, observedOutcomes = 0, hudClicks = 0;
  const scenarios = new Map(run.scenarios.map(s => [s.id, s]));
  for (const attempt of attempts) {
    const { stopReason } = attempt.outcome!;
    const observations = ownedObservations(attempt);
    const ending = [...observations.values()].some(o => o.result);
    if (ending) visibleEndings++;
    const recorded = [...(attempt.milestones ?? []), ...(attempt.checkpoint ? [attempt.checkpoint] : [])];
    const route = new Set<string>();
    for (const point of recorded) {
      const anchor = point.eventId && attempt.events.find(e => e.id === point.eventId && e.result === 'applied');
      const paired = anchor && anchor.afterObservationId === point.observationId;
      if (observations.has(point.observationId) && (paired || observations.get(point.observationId)?.result)) {
        route.add(point.scene);
        checkpoints.add(point.scene);
      }
    }
    if (route.size > longestRoute.length) longestRoute = [...route];
    for (const key of visibleGameKeys(attempt.taughtControls ?? [])) advertised.add(key);
    const applied = attempt.events.filter(e => e.result === 'applied');
    for (const event of applied) {
      const action = event.action;
      if (action.type === 'key') {
        for (const key of testedKeys(event, observations)) triedKeys.add(key);
        inputs.add(action.withKey ? [action.key, action.withKey].join(' + ') : action.key);
      } else if (action.type !== 'wait') inputs.add(action.type);
      if (/^\d+:\d{2}$/.test(targetCaption(event))) hudClicks++;
    }
    const pairedEffect = applied.some(e => e.afterObservationId && observations.has(e.beforeObservationId) &&
      observations.has(e.afterObservationId) && !isGenericChange(e.observedChange));
    if (ending || (stopReason === 'completed' && pairedEffect)) observedOutcomes++;
    if (['time-limit', 'decision-limit', 'input-limit', 'startup-limit'].includes(stopReason)) limitStops++;
  }
  const unverifiedObjectives = answers.filter(a => a.status !== 'answered')
    .map(a => run.input.portable?.test.question ?? scenarios.get(a.scenarioId)!.observableOutcome);
  return { attempts: attempts.length, observedOutcomes, visibleEndings, limitStops, answers,
    checkpoints: [...checkpoints], longestRoute, untriedKeys: [...advertised].filter(k => !triedKeys.has(k)), inputs: [...inputs], unverifiedObjectives, hudClicks };
}

interface FailureEvidence {
  label: string;
  attempts: Set<AttemptId>;
  citedAttempts: Set<AttemptId>;
  repeatedRetries: number;
  events: EventId[];
}

function failureKey(label: string) {
  return label.toLowerCase().replace(/[’‘]/g, "'").replace(/[^\p{L}\p{N}']+/gu, ' ').trim();
}

/** Only rendered error text is authoritative. Action expectations never establish a failure. */
export function visibleFailures(run: RunRecord): FailureEvidence[] {
  const groups = new Map<string, FailureEvidence>();
  let replays: ReturnType<typeof buildReplayIndex> | undefined;
  for (const attempt of terminalAttempts(run)) {
    const owned = new Set(attempt.evidence.filter(f => f.kind === 'frame' && f.attemptId === attempt.id).map(f => f.id));
    const observed = new Map(attempt.observations.flatMap(o => o.visibleFailure && owned.has(o.frameId) ? [[o.id, o.visibleFailure] as const] : []));
    if (!observed.size) continue;
    for (const label of observed.values()) {
      const key = failureKey(label);
      const group = groups.get(key) ?? { label, attempts: new Set<AttemptId>(), citedAttempts: new Set<AttemptId>(), repeatedRetries: 0, events: [] };
      group.attempts.add(attempt.id);
      groups.set(key, group);
    }
    let pending: string | undefined;
    let latestPairedFrame: ActionEvent['afterObservationId'];
    for (const event of attempt.events) {
      const before = observed.get(event.beforeObservationId);
      const after = event.afterObservationId && observed.get(event.afterObservationId);
      if (event.afterObservationId) latestPairedFrame = event.afterObservationId;
      if (!before && !after) continue;
      replays ??= buildReplayIndex(run);
      const replay = replays.get(event.id);
      if (event.result !== 'applied' || replay?.attemptId !== attempt.id) continue;
      // A loading frame often appears between the retry and the next error.
      if (pending && before && failureKey(before) === pending) {
        groups.get(pending)!.repeatedRetries++;
        pending = undefined;
      }
      if (before && event.action.type === 'click' &&
          (event.recovery === 'visible-retry-control' || isRecoveryCaption(targetCaption(event)))) {
        pending = failureKey(before);
      }
      for (const label of new Set([before, after])) {
        if (!label) continue;
        const group = groups.get(failureKey(label))!;
        if (!group.citedAttempts.has(attempt.id)) {
          group.citedAttempts.add(attempt.id);
          group.events.unshift(event.id);
          if (group.events.length > 20) group.events.pop();
        } else if (group.events.length < 20 && !group.events.includes(event.id)) group.events.push(event.id);
      }
      if (pending && after && failureKey(after) === pending) {
        groups.get(pending)!.repeatedRetries++;
        pending = undefined;
      }
    }
    // A confirmation capture or the final recording frame can follow the last action pair.
    if (pending && latestPairedFrame) {
      const last = attempt.observations.findIndex(o => o.id === latestPairedFrame);
      if (last >= 0 && attempt.observations.slice(last + 1).some(o =>
        owned.has(o.frameId) && o.visibleFailure && failureKey(o.visibleFailure) === pending)) groups.get(pending)!.repeatedRetries++;
    }
  }
  return [...groups.values()].sort((a, b) => Number(b.attempts.size > 1) - Number(a.attempts.size > 1) ||
    b.repeatedRetries - a.repeatedRetries);
}

export function replayableStalls(run: RunRecord) {
  const candidates = terminalAttempts(run).filter(a => a.stallEvidence &&
    !['scripted', 'progressing'].includes(reviewForStall(a)?.state ?? ''));
  const ids = new Set(candidates.flatMap(a => a.stallEvidence!.eventIds));
  const replays = buildReplayIndex(run, ids);
  return candidates.flatMap(attempt => {
    const evidence = attempt.stallEvidence!;
    const events = evidence.eventIds.filter(id => replays.get(id)?.attemptId === attempt.id);
    return new Set(events).size >= 2 ? [{ attempt, evidence, events }] : [];
  }).sort((a, b) => b.evidence.spanMs - a.evidence.spanMs);
}

export function recoveryTarget(run: RunRecord) {
  const revisited = new Set(run.scenarios.filter(s => s.revisitOf &&
    run.attempts.some(a => a.scenarioId === s.id && a.outcome)).map(s => s.revisitOf));
  const previous = run.scenarios.filter(s => s.kind === 'follow-up');
  for (const issue of visibleFailures(run)) {
    if (issue.attempts.size !== 1 || !issue.events.length) continue;
    const attemptId = [...issue.attempts][0]!;
    if (revisited.has(attemptId)) continue;
    const attempt = run.attempts.find(a => a.id === attemptId)!;
    const scenario = run.scenarios.find(s => s.id === attempt.scenarioId)!;
    const target = {
      revisitOf: attemptId,
      selectedBy: 'visible-failure' as const,
      description: `Retry from a fresh session. Original goal: ${scenario.description.slice(0, 400)}`,
      observableOutcome: `Check whether “${issue.label}” returns. If it does, use the visible recovery control once and observe the result.`,
      rationale: 'An earlier session displayed an explicit game error. Check whether it recurs independently.',
    };
    if (!repeatsFollowUp(target, previous)) return target;
  }
  return nextStallTrial(run, replayableStalls(run));
}

/** A replay establishes that an input occurred. The claim must also identify an
 * unexpected game response and connect it to the cited interaction. */
function supportedMismatch(item: ReportFinding, event: ActionEvent, reviewed: boolean) {
  if (event.result !== 'applied' || event.action.type === 'wait') return false;
  const expected = event.expectedChange.trim();
  const observed = event.observedChange?.trim() ?? '';
  const comparison = item.description.match(/^Expected:\s*([\s\S]+?)\s+Observed:\s*([\s\S]+)$/i);
  const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const symptom = /\b(?:stuck|flicker\w*|freez\w*|froze|frozen|crash\w*|glitch\w*|unresponsive|disappear\w*|unexpected\w*|incorrect\w*|instead|(?:stays?|stayed|remains?|remained|still) (?:open|closed|covered|unchanged|blocked)|(?:does|did|will|would) not|failed to)\b/i;
  if (/^(?:explore|investigate|optimi[sz]e|consider|try|test|verify|retest)\b/i.test(item.title)) return false;
  if (comparison) {
    const expectation = normalize(comparison[1]!);
    const observation = normalize(comparison[2]!);
    if (!expectation || !observation || expectation === observation || isGenericChange(comparison[2])) return false;
    const opposite = [
      [/\bclos(?:e|es|ed|ing)\b/, /\bopen\b/], [/\bopen(?:s|ed|ing)?\b/, /\bclosed\b/],
      [/\b(?:increase\w*|advance\w*)\b/, /\b(?:decrease\w*|backward\w*)\b/],
      [/\b(?:decrease\w*|lower\w*)\b/, /\b(?:increase\w*|higher)\b/],
      [/\bleft\b/, /\bright\b/], [/\bright\b/, /\bleft\b/],
    ].some(([first, second]) => first!.test(expectation) && second!.test(observation));
    const numericMismatch = /\d/.test(expectation) && expectation.replace(/\d+/g, '#') === observation.replace(/\d+/g, '#');
    if (!symptom.test(observation) && !opposite && !numericMismatch) return false;
    if (expectation !== normalize(expected)) return false;
    if (!isGenericChange(observed)) return observation === normalize(observed);
    // A frame-only claim must still identify the same subject in both halves.
    const subject = normalize(event.targetCaption || targetCaption(event) || expected).split(' ').filter(word =>
      word.length > 2 && !/^(?:the|and|visible|activate|option|inspect|next|screen|after|should|click|press|will|open|close)$/.test(word));
    return reviewed && subject.some(word => observation.split(' ').includes(word)) ? 'visual' : false;
  }
  // Older report writers described the discrepancy in prose. Require a symptom
  // in the recorded effect as well as a claim about the same interaction.
  const claim = item.title + ' ' + item.description;
  if (!expected || isGenericChange(observed) || normalize(expected) === normalize(observed) ||
      !symptom.test(observed) || !(symptom.test(claim) || /\bfailure\b/i.test(item.title))) return false;
  const words = new Set(normalize(expected + ' ' + observed).split(' '));
  return normalize(item.title).split(' ').some(word => word.length > 3 && words.has(word) &&
    !/^(?:with|when|after|before|stays|stayed|still|does|during|remains|failed|failure|once|single|reported)$/.test(word));
}

export function unsupportedCitation(run: RunRecord, draft: ReportDraft, reviewed: ReadonlySet<EventId>) {
  const items = [...draft.findings, ...draft.leads];
  const replays = buildReplayIndex(run, new Set(items.flatMap(item => item.eventIds)));
  for (const item of items) for (const id of item.eventIds) {
    const replay = replays.get(id);
    if (!replay || !supportedMismatch(item, replay.event, reviewed.has(id))) return id;
  }
}

export function auditReport(run: RunRecord, draft?: ReportDraft, reviewedFrames: ReadonlySet<EventId> = new Set()): ReportDraft {
  const coverage = describePlayCoverage(run);
  const errors = visibleFailures(run);
  const findings: ReportFinding[] = [], leads: ReportFinding[] = [];
  const attempts = terminalAttempts(run);
  const testerErrors = attempts.some(a => a.outcome?.stopReason === 'model-error' || a.outcome?.stopReason === 'browser-error' ||
    a.events.some(e => e.result === 'failed'));
  const failedRequests = Object.values(run.metrics?.requests ?? {}).some(c => c.failed > 0);
  function unsupportedTesterFailure(text: string) {
    const failure = /\b(?:tester|testing tool|test harness|runner|model|browser)[ -]+(?:failures?|errors?|crashes?|timeouts?)\b/i.exec(text);
    if (!failure || /\b(?:no|without|zero|potential|possible)\b[^.!?]{0,35}$/i.test(text.slice(0, failure.index))) return false;
    // Losing a game is a game result. Even a failed planning call elsewhere in the run cannot establish this causal claim.
    if (/\b(?:due to|caused by|because of)\b[^.!?]{0,65}\b(?:loss(?:es)?|defeats?|losing)\b/i.test(text.slice(failure.index))) return true;
    return !testerErrors && (!/\b(?:model|browser)\b/i.test(failure[0]) || !failedRequests);
  }
  const limitations = (draft?.limitations ?? []).filter(text => !unsupportedTesterFailure(text));
  for (const issue of errors) {
    const count = issue.attempts.size;
    const text = `“${issue.label}” appeared in ${count} ${count === 1 ? 'session' : 'sessions'}.`;
    if (!issue.events.length) { limitations.push(`${text} Replay evidence is incomplete.`); continue; }
    const recurrence = issue.repeatedRetries
      ? ` The error was visible again after ${issue.repeatedRetries} ${issue.repeatedRetries === 1 ? 'recovery attempt' : 'recovery attempts'}.` : '';
    const item = { title: issue.label, description: text + recurrence, eventIds: issue.events };
    (issue.citedAttempts.size > 1 || issue.repeatedRetries ? findings : leads).push(item);
  }
  const stalls = replayableStalls(run);
  for (const kind of ['movement', 'control'] as const) {
    const matches = stalls.filter(row => row.evidence.kind === kind);
    const longest = matches[0];
    if (!longest) continue;
    const ids = matches.slice(0, 5).flatMap(row => row.events);
    const review = reviewForStall(longest.attempt);
    leads.push({ title: kind === 'movement' ? 'Possible movement obstruction' : 'Repeated control activation',
      description: describeStall(longest.evidence) + (matches.length > 1 ? ' Similar delays were recorded in ' + matches.length + ' sessions.' : '') +
        (review?.state === 'stalled' ? ' Frame review: ' + review.observation.slice(0, 240) : '') +
        ' Check for a scripted wait, a blocked route, or missing input feedback.', eventIds: ids });
  }
  const cited = new Set([...(draft?.findings ?? []), ...(draft?.leads ?? [])].flatMap(item => item.eventIds));
  const replays = buildReplayIndex(run, cited);
  const concrete = (item: ReportFinding) => item.eventIds.length > 0 && item.eventIds.every(id => {
    const replay = replays.get(id);
    return replay && supportedMismatch(item, replay.event, reviewedFrames.has(id));
  });
  const additional = (item: ReportFinding) => concrete(item) && !errors.some(error =>
    item.eventIds.some(id => error.events.includes(id)) &&
    (classifyVisibleFailure([item.title, item.description]) || /load(?:ing)? failure|failed recover/i.test(item.title)));
  const stallCitations = new Set(stalls.flatMap(row => row.events));
  const mentionsStall = /\b(?:stall(?:s|ed|ing)?|obstructions?|stuck|unresponsive|blocked routes?|nearly unchanged)\b/i;
  const repeatsStall = (item: ReportFinding) => item.eventIds.some(id => stallCitations.has(id)) &&
    (mentionsStall.test(item.title + ' ' + item.description) || /\bmovement\b/i.test(item.title + ' ' + item.description));
  for (const item of draft?.findings ?? []) {
    if (!additional(item) || repeatsStall(item)) continue;
    const visual = item.eventIds.some(id => supportedMismatch(item, replays.get(id)!.event, reviewedFrames.has(id)) === 'visual');
    const sessions = new Set(item.eventIds.map(id => replays.get(id)!.attemptId));
    (visual && sessions.size < 2 ? leads : findings).push(item);
  }
  for (const item of draft?.leads ?? []) if (additional(item) && !repeatsStall(item)) leads.push(item);
  if (coverage.hudClicks) limitations.push(`The tester targeted an on-screen timer ${coverage.hudClicks} times. Those clicks provide no evidence of gameplay progress.`);
  const limited = coverage.attempts === 0 || coverage.observedOutcomes === 0 && coverage.visibleEndings === 0 && !coverage.checkpoints.length;
  const rounds = scoredRoundResults(run);
  const testerStops = attempts.filter(a => a.outcome?.stopReason === 'model-error' || a.outcome?.stopReason === 'browser-error').length;
  const scores = rounds.high !== undefined && rounds.median !== undefined ?
    ` The highest verified score was ${formatScore(rounds.high)} and the median was ${formatScore(rounds.median)} (${rounds.scores.length} of ${rounds.rows.length} scored rounds).` : '';
  const coverageText = `Across ${rounds.rows.length} scored ${rounds.rows.length === 1 ? 'round' : 'rounds'}, ` +
    `the tester recorded ${rounds.wins} ${rounds.wins === 1 ? 'win' : 'wins'}, ${rounds.losses} ${rounds.losses === 1 ? 'loss' : 'losses'} ` +
    `and ${rounds.unknown} unknown ${rounds.unknown === 1 ? 'outcome' : 'outcomes'}.${scores} ` +
    `${coverage.visibleEndings} of ${coverage.attempts} ${run.endedEarly ? 'recorded' : 'scored and follow-up'} attempts had a visible ending. ` +
    `${testerStops} of ${coverage.attempts} stopped on a model or browser error.` +
    (coverage.limitStops ? ` ${coverage.limitStops} reached a time or decision limit.` : '');
  let summary = coverageText;
  if (limited) summary = 'Limited gameplay coverage. ' + coverageText;
  if (errors.length) summary = (limited ? summary : coverageText) + ' ' +
    errors.slice(0, 2).map(issue => `A saved frame showed “${issue.label.replace(/[.!?]+$/, '')}”.`).join(' ');
  if (stalls.length) summary += ' A possible input stall has replayable evidence for review.';
  return { summary, findings: findings.slice(0, MAX_FINDINGS), leads: [...findings.slice(MAX_FINDINGS), ...leads], limitations: [...new Set(limitations)] };
}
