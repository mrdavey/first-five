import { useMemo, useState } from 'react';
import { buildReplayIndex } from '../contracts/index.ts';
import type { EvidenceReader, EventId, RunRecord } from '../contracts/index.ts';
import { summarizeStallTrials } from '../investigator/stall-trials.ts';
import { EvidenceReplay } from './EvidenceReplay.tsx';

export function StallTrials({ run, reader }: { run: RunRecord; reader: EvidenceReader | null }) {
  const [selected, setSelected] = useState<EventId>();
  const groups = useMemo(() => summarizeStallTrials(run), [run]);
  const replays = useMemo(() => {
    const bases = new Set(groups.map(g => g.basisAttemptId));
    const ids = run.attempts.flatMap(a => bases.has(a.id) ? a.stallEvidence?.eventIds ?? [] : []);
    for (const group of groups) for (const trial of group.trials) ids.push(...trial.eventIds);
    return buildReplayIndex(run, new Set(ids));
  }, [run, groups]);
  const replay = selected && replays.get(selected);
  if (!groups.length) return null;
  const attempts = new Map(run.attempts.map(a => [a.id, a]));
  const scored = run.scenarios.filter(s => s.kind === 'scored');
  const roles = { reapproach: 'Original approach', 'alternate-approach': 'Alternate approach', 'open-route': 'Ordinary route' };
  return <section className="ff-stack" aria-label="Obstruction checks"><h2>Obstruction checks</h2>{groups.map(group => {
    const source = attempts.get(group.basisAttemptId);
    const round = scored.findIndex(s => s.id === source?.scenarioId) + 1;
    const original = source?.stallEvidence?.eventIds.find(id => replays.get(id)?.attemptId === group.basisAttemptId);
    return <article className="ff-stack ff-finding" key={group.basisAttemptId}>
      <h3>{round ? `Follow-ups to round ${round}` : 'Follow-up checks'}</h3>
      <p>{group.attempted > group.controls && `Frame review flagged a possible obstruction in ${group.recurred} of ${group.attempted - group.controls} repeat approaches. Escaped in ${group.escaped}. `}
        {group.controls ? `Ordinary route advanced in ${group.controlAdvanced} of ${group.controls} checks. ` : 'Ordinary route untested. '}
        {group.inconclusive > 0 && `Inconclusive checks: ${group.inconclusive} of ${group.attempted}.`}</p>
      <div className="ff-actions">{original && <button type="button" className="ff-link" onClick={() => setSelected(original)}>Original replay</button>}
        {group.trials.map(t => t.eventIds[0] ? <button type="button" className="ff-link" key={t.attemptId}
          onClick={() => setSelected(t.eventIds[0])}>{roles[t.role]} · {t.outcome}</button> : <span key={t.attemptId}>{roles[t.role]} · {t.outcome}</span>)}
      </div>
      {replay && (replay.attemptId === group.basisAttemptId || group.trials.some(t => t.attemptId === replay.attemptId)) &&
        <EvidenceReplay key={replay.event.id} runId={run.id} replay={replay} reader={reader} />}
    </article>;
  })}</section>;
}
