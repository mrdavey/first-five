import { buildReplayIndex, parseModelOutput } from '../contracts/index.ts';
import type {
  InferenceAdapter, PlayCoverage, ReportBrief, ReportBriefSections, ReportDraft, RunOptions, RunRecord,
} from '../contracts/index.ts';
import { formatGameAction, visibleGameKeys } from '../game-controls.ts';
import { scoredRoundResults } from './round-results.ts';
import { untilAborted } from '../campaign/model.ts';

type Choices = ReportBriefSections<string[]>;
const clip = (value: string, max = 140) => {
  const clean = value.trim().replace(/\s+/g, ' ');
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
};
const sentence = (s: string) => /[.!?…]$/.test(s) ? s : s + '.';

/** Rank only statements whose facts come from this run. Goals remain explicitly unverified. */
export function briefChoices(run: RunRecord, draft: ReportDraft, coverage: PlayCoverage): Choices {
  const replays = buildReplayIndex(run);
  const confirmed = draft.findings.filter(f => f.eventIds.length && f.eventIds.every(id => replays.get(id)));
  const leads = draft.leads.filter(f => f.eventIds.length && f.eventIds.every(id => replays.get(id)));
  const interactions = new Set<string>(), controls = new Set<string>(), results = new Set<string>();
  const tally = { scored: 0, 'follow-up': 0, discovery: 0 };
  let testerFailures = 0;
  const kinds = new Map(run.scenarios.map(s => [s.id, s.kind]));
  for (const attempt of run.attempts) {
    const kind = kinds.get(attempt.scenarioId);
    if (!attempt.outcome || !kind || kind === 'discovery' && !run.endedEarly) continue;
    if (kind === 'follow-up' && (run.followUp.status !== 'completed' || run.followUp.request.attemptId !== attempt.id)) continue;
    tally[kind]++;
    if (['model-error', 'browser-error'].includes(attempt.outcome.stopReason)) testerFailures++;
    const owned = new Set(attempt.evidence.filter(e => e.kind === 'frame' && e.attemptId === attempt.id).map(e => e.id));
    const result = attempt.observations.findLast(o => o.result && owned.has(o.frameId))?.result;
    if (result && results.size < 4) results.add('Result screen: ' + sentence(clip(result.summary, 105)));
    const used = new Set(attempt.events.flatMap(e => e.result === 'applied' && e.playState !== 'other' && e.action.type === 'key'
      ? [e.action.key, ...(e.action.withKey ? [e.action.withKey] : [])] : []));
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
  const score = rounds.high === undefined ? '' : `Final scores from ${rounds.scores.length} of ${rounds.rows.length} rounds: highest ${rounds.high.toLocaleString()}, median ${rounds.median!.toLocaleString()}.`;
  const panels = rounds.scores.length ? [] : [...results];
  const tested = Array.from({ length: Math.max(1, panels.length, details.length) }, (_, i) =>
    [summary, outcomes, score, details.length && details[i % details.length], panels.length && panels[i % panels.length]].filter(Boolean).join(' '));
  const issueTexts = confirmed.length ? confirmed.slice(0, 3).map(f => sentence(clip(f.title))) : ['No replay-backed defect confirmed.'];
  const stallEvents = new Map(run.attempts.flatMap(a => a.stallEvidence?.eventIds.map(id => [id, a.stallEvidence!.kind] as const) ?? []));
  const firstLead = leads[0];
  const unusual = firstLead ? 'Unconfirmed: ' + sentence(clip(firstLead.title, 90)) +
    (firstLead.eventIds.some(id => stallEvents.has(id)) ? ' ' + sentence(clip(firstLead.description, 155)) : '') : '';
  const limitation = testerFailures ? `${testerFailures} ${testerFailures === 1 ? 'session stopped' : 'sessions stopped'} on a model or browser error.`
    : coverage.hudClicks ? `The tester clicked a timer ${coverage.hudClicks} times.`
    : coverage.limitStops ? `${coverage.limitStops} ${coverage.limitStops === 1 ? 'attempt reached its' : 'attempts reached their'} time or decision limit.`
    : draft.limitations[0] ? sentence(clip(draft.limitations[0], 100)) : '';
  const nextAction = confirmed.length ? confirmed.slice(0, 3).map(f => `Inspect the cited replay for “${clip(f.title, 90)}” and rerun that interaction on a fresh layout.`)
    : leads.length ? leads.slice(0, 3).map(l => l.eventIds.some(id => stallEvents.get(id) === 'movement')
      ? 'Approach the suspected obstruction from another direction, then try the same controls on an open route and compare movement.'
      : `Replay “${clip(l.title, 90)}” in a fresh session to check whether it recurs.`)
    : [...(!rounds.wins && rounds.losses ? ['Check whether the game has a win condition. If it does, compare the furthest milestone with a practiced player’s route.'] : []),
       ...coverage.unverifiedObjectives.slice(0, 3).map(g => 'Verify this outcome in another session: ' + sentence(clip(g))),
        ...coverage.untriedKeys.slice(0, 2).map(k => 'Try the advertised ' + clip(k, 30) + ' binding and check its visible effect.')];
  return {
    tested,
    issues: issueTexts.map(text => [text, unusual, limitation].filter(Boolean).join(' ')),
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
