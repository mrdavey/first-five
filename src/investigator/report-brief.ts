import { buildReplayIndex, parseModelOutput } from '../contracts/index.ts';
import type {
  InferenceAdapter, PlayCoverage, ReportBrief, ReportBriefSections, ReportDraft, RunOptions, RunRecord,
} from '../contracts/index.ts';
import { formatGameAction, visibleGameKeys } from '../game-controls.ts';
import { formatScore, scoredRoundResults } from './round-results.ts';
import { studyResults } from './study.ts';
import { summarizeStallTrials } from './stall-trials.ts';
import { ownedObservations, terminalAttempts, testedKeys } from './play-coverage.ts';
import { untilAborted } from '../campaign/model.ts';

type Choices = ReportBriefSections<string[]>;
const clip = (value: string, max = 140) => {
  const clean = value.trim().replace(/\s+/g, ' ');
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
};
const sentence = (s: string) => /[.!?…]$/.test(s) ? s : s + '.';

/** Rank only statements whose facts come from this run. Goals remain explicitly unverified. */
export function briefChoices(run: RunRecord, draft: ReportDraft, coverage: PlayCoverage): Choices {
  if (run.input.portable) {
    const groups = studyResults(run);
    return {
      tested: [groups.map(g => `${g.conditionId} — ${g.verified}/${g.requested} verified, ${g.delivered} hints delivered.`).join(' ')],
      issues: [groups.map(g => `${g.conditionId} — ${g.failed} visible contradictions, ${g.unresolved} unresolved, ${g.stopped} tester stops, ${g.notStarted} unstarted.`).join(' ')],
      nextAction: [groups.some(g => g.failed) ? 'Inspect the before and after frames for each contradiction.'
        : groups.some(g => !g.freshStart) ? 'Reset shared progress before comparing fresh starts.'
        : 'Review the cited observations before drawing conclusions about player behavior.'],
    };
  }
  const replays = buildReplayIndex(run);
  const confirmed = draft.findings.filter(f => f.eventIds.length && f.eventIds.every(id => replays.get(id)));
  const leads = draft.leads.filter(f => f.eventIds.length && f.eventIds.every(id => replays.get(id)));
  const interactions = new Set<string>(), controls = new Set<string>(), results = new Set<string>();
  const tally = { scored: 0, 'follow-up': 0, discovery: 0 };
  let testerFailures = 0;
  const kinds = new Map(run.scenarios.map(s => [s.id, s.kind]));
  for (const attempt of terminalAttempts(run)) {
    const kind = kinds.get(attempt.scenarioId)!;
    tally[kind]++;
    if (['model-error', 'browser-error'].includes(attempt.outcome!.stopReason)) testerFailures++;
    const observations = ownedObservations(attempt);
    const result = attempt.observations.findLast(o => o.result && observations.has(o.id))?.result;
    if (result && results.size < 4) results.add('Result screen: ' + sentence(clip(result.summary, 105)));
    const used = new Set(attempt.events.flatMap(event => testedKeys(event, observations)));
    for (const line of attempt.taughtControls ?? []) {
      for (const instruction of line.split(/[.;!?]\s+/)) {
        const keys = visibleGameKeys([instruction]).filter(k => used.has(k));
        if (controls.size < 4 && keys.length && /\b(?:steer|use|move|tap|press|hold|with|key)\b/i.test(instruction)) {
          controls.add(`Sent ${keys.join(' and ')}. On-screen instruction: “${clip(instruction, 90)}”`);
        }
      }
    }
    for (const event of attempt.events) {
      if (interactions.size >= 4) break;
      if (!replays.get(event.id)) continue;
      const control = event.expectedChange.match(/^Activate the visible “(.+?)” option/);
      if (event.action.type === 'click' && control) interactions.add(`Clicked the visible “${clip(control[1]!, 70)}” caption.`);
      if (event.action.type === 'key' && (event.action.withKey || event.action.holdMs)) interactions.add(sentence(formatGameAction(event.action)));
    }
  }
  const sessions = Object.entries(tally).filter(([, count]) => count).map(([kind, count]) => `${count} ${kind} ${count === 1 ? 'session' : 'sessions'}`).join(' and ');
  const summary = coverage.attempts ? `${sessions}. ${coverage.visibleEndings} reached a visible ending.`
    : 'No scored or follow-up session was recorded.';
  const details = controls.size ? [...controls] : [...interactions];
  if (!details.length && coverage.inputs.length) details.push('Recorded inputs: ' + sentence(clip(coverage.inputs.slice(0, 8).join(', '))));
  const rounds = scoredRoundResults(run);
  const outcomes = rounds.rows.length ? `Scored outcomes: ${rounds.wins} wins, ${rounds.losses} losses, ${rounds.unknown} unknown.` : '';
  const score = rounds.high === undefined ? '' : `Final scores from ${rounds.scores.length} of ${rounds.rows.length} rounds: highest ${formatScore(rounds.high)}, median ${formatScore(rounds.median!)}.`;
  const previous = run.previousResults;
  const comparison = previous && rounds.rows.length
    ? `Wins in the previous comparable run: ${previous.wins}/${previous.rounds}. Wins here: ${rounds.wins}/${rounds.rows.length}.` : '';
  const panels = rounds.scores.length ? [] : [...results];
  const questions = coverage.answers?.length ? coverage.answers.filter(a => a.status === 'answered').length + ' of ' + coverage.answers.length + ' questions answered.' : '';
  const tested = Array.from({ length: Math.max(1, panels.length, details.length) }, (_, i) =>
    [summary, outcomes, score, questions, comparison, details.length && details[i % details.length], panels.length && panels[i % panels.length]].filter(Boolean).join(' '));
  const issueTexts = confirmed.length ? confirmed.slice(0, 3).map(f => sentence(clip(f.title))) : ['No replay-backed defect confirmed.'];
  const stallEvents = new Map(run.attempts.flatMap(a => a.stallEvidence?.eventIds.map(id => [id, a.stallEvidence!.kind] as const) ?? []));
  const firstLead = leads[0];
  const unusual = firstLead ? 'Unconfirmed: ' + sentence(clip(firstLead.title, 90)) +
    (firstLead.eventIds.some(id => stallEvents.has(id)) ? ' ' + sentence(clip(firstLead.description, 155)) : '') : '';
  const limitation = testerFailures ? `${testerFailures} ${testerFailures === 1 ? 'session stopped' : 'sessions stopped'} on a model or browser error (${testerFailures} of ${tally.scored + tally['follow-up'] + tally.discovery}).`
    : coverage.hudClicks ? `The tester clicked a timer ${coverage.hudClicks} times.`
    : coverage.limitStops ? `${coverage.limitStops} ${coverage.limitStops === 1 ? 'attempt reached its' : 'attempts reached their'} time or decision limit.`
    : !rounds.wins && rounds.losses ? `No win was observed in ${rounds.rows.length} scored ${rounds.rows.length === 1 ? 'round' : 'rounds'}.`
    : draft.limitations[0] ? sentence(clip(draft.limitations[0], 100)) : '';
  const trials = summarizeStallTrials(run);
  const counts = trials.reduce((total, g) => ({ repeats: total.repeats + g.attempted - g.controls,
    recurred: total.recurred + g.recurred, escaped: total.escaped + g.escaped, controls: total.controls + g.controls,
    advanced: total.advanced + g.controlAdvanced, inconclusive: total.inconclusive + g.inconclusive }),
  { repeats: 0, recurred: 0, escaped: 0, controls: 0, advanced: 0, inconclusive: 0 });
  const trialResult = trials.length ? [
    counts.repeats && `Frame review flagged a possible obstruction on ${counts.recurred}/${counts.repeats} repeat approaches (${counts.escaped} escaped).`,
    counts.controls ? `Ordinary routes advanced on ${counts.advanced}/${counts.controls} checks.` : 'Ordinary route untested.',
    counts.inconclusive && `${counts.inconclusive} of ${counts.repeats + counts.controls} checks were inconclusive.`,
  ].filter(Boolean).join(' ') : '';
  const nextAction = confirmed.length ? confirmed.slice(0, 3).map(f => `Inspect the cited replay for “${clip(f.title, 90)}” and rerun that interaction on a fresh layout.`)
    : trials.length && counts.recurred && counts.advanced ? ['Compare the cited obstruction and ordinary-route replays. Review the first input where their visible effects diverge.']
    : leads.length ? leads.slice(0, 3).map(l => l.eventIds.some(id => stallEvents.get(id) === 'movement')
      ? 'Approach the suspected obstruction from another direction, then try the same controls on an open route and compare movement.'
      : `Replay “${clip(l.title, 90)}” in a fresh session to check whether it recurs.`)
    : [...(!rounds.wins && rounds.losses ? ['Check whether the game has a win condition. If it does, compare the furthest milestone with a practiced player’s route.'] : []),
       ...coverage.unverifiedObjectives.slice(0, 3).map(g => 'Verify this outcome in another session: ' + sentence(clip(g))),
        ...coverage.untriedKeys.slice(0, 2).map(k => 'Try the advertised ' + clip(k, 30) + ' binding and check its visible effect.')];
  return {
    tested,
    issues: issueTexts.map(text => [text, unusual, trialResult, limitation].filter(Boolean).join(' ')),
    nextAction: nextAction.length ? nextAction : ['Play a different route in a fresh session and compare the observed outcome.'],
  };
}

export function recordedBrief(choices: Choices): ReportBrief {
  return { source: 'evidence', tested: choices.tested[0]!, issues: choices.issues[0]!, nextAction: choices.nextAction[0]! };
}

export async function createReportBrief(choices: Choices, inference: InferenceAdapter, options: RunOptions): Promise<ReportBrief> {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(20_000)]);
  try {
    const reply = await untilAborted(signal, () => inference.generate({
      purpose: 'report-brief', route: 'device-preferred', allowCloudFrames: false, input: choices,
    }, signal));
    const trace = reply.trace;
    if (trace.source !== 'device' || trace.route !== 'device-preferred' || !Number.isFinite(trace.durationMs) || trace.durationMs < 0) {
      return recordedBrief(choices);
    }
    const selection = parseModelOutput('report-brief', reply.output);
    const tested = choices.tested[selection.tested];
    const issues = choices.issues[selection.issues];
    const nextAction = choices.nextAction[selection.nextAction];
    if (!tested || !issues || !nextAction) return recordedBrief(choices);
    options.onProgress?.({ inference: trace });
    return { tested, issues, nextAction, source: 'device', inference: { ...trace, source: 'device' } };
  } catch {
    options.signal.throwIfAborted();
    return recordedBrief(choices);
  }
}
