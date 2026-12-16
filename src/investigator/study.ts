import { verifiedStudyTrials, type RunRecord } from '../contracts/index.ts';

/** One assignment, one denominator entry. Never substitute a more favorable retry. */
export function studyResults(run: RunRecord) {
  const verified = verifiedStudyTrials(run);
  const assignment = run.input.portable;
  const test = assignment?.test;
  const rows = new Map<string, ReturnType<typeof counts>>();
  function counts(conditionId: string) {
    return { conditionId, requested: 0, started: 0, reached: 0, attempted: 0, verified: 0,
      failed: 0, unresolved: 0, stopped: 0, finished: 0, eligible: 0, delivered: 0, acknowledged: 0,
      beforeHint: 0, afterHint: 0, effects: 0, losses: 0, times: [] as number[] };
  }
  const attempts = new Map(run.attempts.filter(a => verified.has(a.id)).map(a => [a.scenarioId, a]));
  const seen = new Set<string>();
  for (const scenario of run.scenarios) {
    if (scenario.kind !== 'scored' || seen.has(scenario.id) || !scenario.conditionId) continue;
    seen.add(scenario.id);
    const row = rows.get(scenario.conditionId) ?? counts(scenario.conditionId);
    rows.set(scenario.conditionId, row);
    row.requested++;
    const attempt = attempts.get(scenario.id);
    if (!attempt || !test) continue;
    row.started++;
    const evidence = verified.get(attempt.id)!;
    const cue = test.hint?.onMilestone ?? test.milestones[0]!.id;
    if (evidence.milestones.some(p => p.id === cue)) row.reached++;
    if (evidence.attempted) row.attempted++;
    const reason = attempt.outcome?.stopReason;
    if (!reason || ['model-error', 'browser-error', 'startup-limit', 'cancelled'].includes(reason)) row.stopped++;
    else row.finished++;
    if (reason === 'loss') row.losses++;
    const hint = attempt.trial?.hint;
    const assigned = scenario.conditionId === test.hint?.conditionId;
    const delivered = assigned ? hint?.deliveredMs : undefined;
    if (assigned && hint?.eligibleMs !== undefined) row.eligible++;
    if (delivered !== undefined) row.delivered++;
    if (delivered !== undefined && hint?.acknowledgedMs !== undefined) row.acknowledged++;
    if (evidence.failures.length) row.failed++;
    if (evidence.milestones.some(m => m.eventId)) row.effects++;
    if (evidence.milestones.length === test.milestones.length) {
      row.verified++;
      const success = evidence.milestones.at(-1)!;
      row.times.push(success.elapsedMs);
      if (assigned && delivered === undefined) row.beforeHint++;
      if (delivered !== undefined && success.elapsedMs >= delivered) row.afterHint++;
    } else if (!evidence.failures.length) row.unresolved++;
  }
  return [...rows.values()].map(({ times, ...row }) => {
    times.sort((a, b) => a - b);
    const middle = Math.floor(times.length / 2);
    return { ...row, notStarted: row.requested - row.started, timed: times.length,
      medianMs: times.length ? (times[middle]! + times[Math.floor((times.length - 1) / 2)]!) / 2 : null,
      successRate: row.verified / row.requested, interactionRate: row.attempted ? row.effects / row.attempted : null,
      freshStart: !assignment?.request.sharedProgress };
  });
}
