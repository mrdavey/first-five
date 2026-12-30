import { studyResults } from '../investigator/study.ts';
import { ExportPreview, ResultsExport } from './PortableTest.tsx';
import { resolveReplayEvidence, verifiedStudyTrials, type AttemptRecord, type VerifiedMilestone } from '../contracts/index.ts';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AttemptKind, EvidenceId, EvidenceReader, EventId, RunRecord, ScoredOutcomes } from '../contracts/index.ts';
import { formatDurationMs, formatGameAction, deriveAttemptRows, deriveSelectableFindings, formatStopReason, formatVideoOffset } from './view-model.ts';
import type { AttemptRowView } from './view-model.ts';
import { briefChoices, recordedBrief } from '../investigator/report-brief.ts';
import { describePlayCoverage } from '../investigator/play-coverage.ts';
import { formatScore, scoredRoundResults, scoredOutcomes, outcomesByStyle } from '../investigator/round-results.ts';
import { StallTrials } from './StallTrials.tsx';
import { branchMap } from '../campaign/exploration.ts';
import { EvidenceReplay } from './EvidenceReplay.tsx';

interface EvidenceProps {
  run: RunRecord;
  reader: EvidenceReader | null;
}

function OutcomeComparison({ current, previous }: { current: ScoredOutcomes; previous: NonNullable<RunRecord['previousResults']> }) {
  const metrics: [string, (value: ScoredOutcomes) => string][] = [
    ['Wins', v => `${v.wins}/${v.rounds}`], ['Losses', v => `${v.losses}/${v.rounds}`],
    ['Unknown outcomes', v => `${v.unknown}/${v.rounds}`], ['Tester errors', v => `${v.testerStops}/${v.rounds}`],
    ['Verified scores', v => `${v.verifiedScores}/${v.rounds}`], ['Highest score', v => v.high === undefined ? '—' : formatScore(v.high)],
    ['Median score', v => v.median === undefined ? '—' : formatScore(v.median)],
  ];
  return <details><summary>Compare with previous run</summary><div className="ff-stack ff-details ff-metric-table">
    <table><caption>Scored rounds compared with {new Date(previous.completedAt).toLocaleDateString()}</caption>
      <thead><tr><th scope="col">Measure</th><th scope="col">Previous{previous.gameVersion && ` · ${previous.gameVersion}`}</th>
        <th scope="col">Current{current.gameVersion && ` · ${current.gameVersion}`}</th></tr></thead>
      <tbody>{metrics.map(([label, format]) => <tr key={label}><th scope="row">{label}</th><td>{format(previous)}</td><td>{format(current)}</td></tr>)}</tbody>
    </table>
    {!!previous.distribution.length && <details><summary>Previous score distribution</summary><table>
      <caption>Verified scores in {previous.verifiedScores} of {previous.rounds} previous rounds</caption>
      <thead><tr><th scope="col">Score</th><th scope="col">Rounds</th></tr></thead><tbody>{previous.distribution.map(b =>
        <tr key={b.label}><th scope="row">{b.label}</th><td>{b.count}</td></tr>)}</tbody></table></details>}
  </div></details>;
}

export function RoundResults({ run, reader }: EvidenceProps) {
  const totals = useMemo(() => scoredRoundResults(run), [run.scenarios, run.attempts]);
  const outcomes = useMemo(() => scoredOutcomes(totals), [totals]);
  const styles = useMemo(() => outcomesByStyle(totals.rows), [totals]);
  const { distribution } = outcomes;
  const missing = totals.rows.length - totals.scores.length;
  return <section aria-label="Scored round results" className="ff-stack">
    <h2>Scored rounds</h2>
    {!totals.rows.length ? <p className="ff-muted">{run.phase === 'scored' ? 'Waiting for a finished scored round.' : 'No finished scored rounds.'}</p> : <>
      <dl className="ff-stats">
        <div><dt>Wins</dt><dd>{totals.wins}</dd></div><div><dt>Losses</dt><dd>{totals.losses}</dd></div>
        <div><dt>Unknown outcome</dt><dd>{totals.unknown}</dd></div>
        {totals.high !== undefined && <>
          <div><dt>Highest final score</dt><dd>{formatScore(totals.high)}</dd></div>
          <div><dt>Median final score</dt><dd>{formatScore(totals.median!)}</dd></div>
        </>}
      </dl>
      <p className="ff-muted">{outcomes.rounds} scored {outcomes.rounds === 1 ? 'round' : 'rounds'} · Tester errors in {outcomes.testerStops} of {outcomes.rounds}</p>
      {run.previousResults === null && <p className="ff-muted">No earlier comparable run on record.</p>}
      {run.previousResults && <OutcomeComparison current={outcomes} previous={run.previousResults} />}
      {styles.length > 0 && <details><summary>Results by player style</summary><div className="ff-details ff-metric-table"><table>
        <caption>Finished scored rounds by style</caption><thead><tr>{['Style', 'Rounds', 'Wins', 'Losses', 'Unknown', 'Tester errors'].map(h => <th scope="col" key={h}>{h}</th>)}</tr></thead>
        <tbody>{styles.map(g => <tr key={g.style}><th scope="row">{g.style}</th><td>{g.rounds}</td><td>{g.wins}</td><td>{g.losses}</td><td>{g.unknown}</td><td>{g.testerStops}</td></tr>)}</tbody>
      </table></div></details>}
      {distribution.length ? <div className="ff-metric-table"><table className="ff-score-distribution">
        <caption>Final score distribution · {totals.scores.length} of {totals.rows.length} rounds</caption>
        <thead><tr><th scope="col">Score</th><th scope="col">Rounds</th></tr></thead>
        <tbody>{distribution.map(bin => <tr key={bin.label}><th scope="row">{bin.label}</th>
          <td><span className="ff-score-bar" aria-hidden="true" style={{ width: 65 * bin.count / totals.scores.length + '%' }} />{bin.count}</td>
        </tr>)}</tbody>
      </table></div> : <p className="ff-muted">No final score was recorded.</p>}
      {missing > 0 && distribution.length > 0 && <p className="ff-muted">{missing} {missing === 1 ? 'round has' : 'rounds have'} no recorded final score.</p>}
      <details><summary>Round evidence <span>{totals.rows.length}</span></summary>
        <div className="ff-stack ff-details">{totals.rows.map(row => <div key={row.round} className="ff-actions">
          <span>Round {row.round} · {row.outcome}{row.frameId && row.outcome === 'Unknown' && ' (game ended)'} · {row.score === undefined ? 'No score' : 'Score ' + formatScore(row.score)}</span>
          {reader && row.frameId && <FrameDisclosure runId={run.id} frameId={row.frameId} reader={reader} label={'Result frame ' + row.round} alt={'Final game screen for scored round ' + row.round} />}
        </div>)}</div>
      </details>
    </>}
  </section>;
}

export function Findings({ run, reader, regenerateBrief }: EvidenceProps & { regenerateBrief?: (signal: AbortSignal) => Promise<boolean> }) {
  const [regenerating, setRegenerating] = useState(false);
  const [notice, setNotice] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function summarize() {
    if (!regenerateBrief || regenerating) return;
    const operation = new AbortController();
    pending.current = operation;
    setRegenerating(true);
    setNotice('');
    try {
      if (!await regenerateBrief(operation.signal)) setNotice('The device could not summarize this report. The recorded summary is available.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not save the on-device summary.');
    } finally { pending.current = null; setRegenerating(false); }
  }
  const entries = useMemo(() => deriveSelectableFindings(run), [run]);
  // Rebuild from the recorded plays so older reports also count visible losses.
  const coverage = useMemo(() => describePlayCoverage(run), [run]);
  const brief = useMemo(() => run.report?.brief ?? (run.report && recordedBrief(briefChoices(run, run.report, coverage))), [run, coverage]);
  const questions = useMemo(() => new Map(run.scenarios.map(s => [s.id, s.description])), [run.scenarios]);
  const branches = useMemo(() => branchMap(run.attempts), [run.attempts]);
  const limited = !coverage.observedOutcomes && !coverage.visibleEndings && !coverage.checkpoints.length;
  const [selection, setSelection] = useState<{ key: string; eventId?: EventId; seek: number } | null>(null);
  if (!run.report || !brief) return null;
  const count = run.report.findings.length;
  return (
    <section data-testid="consolidated-report-section" aria-label="Findings" className="ff-stack">
      <article className="ff-finding" aria-label="Playtest TL;DR" data-testid="report-brief">
        <div className="ff-actions">
          <h2>TL;DR</h2>
          <small className="ff-muted">{brief.source === 'device' ? 'Summarized on device' : 'From recorded evidence'}</small>
          {brief.source === 'evidence' && regenerateBrief &&
            <button type="button" className="ff-link" disabled={regenerating} onClick={summarize}>
              {regenerating ? 'Summarizing…' : 'Summarize on device'}
            </button>}
        </div>
        <dl className="ff-brief">
          <dt>What was tested</dt><dd>{brief.tested}</dd>
          <dt>Bugs and unusual results</dt><dd>{brief.issues}</dd>
          <dt>Next action</dt><dd>{brief.nextAction}</dd>
        </dl>
        {notice && <p role="status">{notice}</p>}
      </article>
      <div className="ff-actions">
        <p className="ff-accent">{count} {count === 1 ? 'finding' : 'findings'}</p>
        <small className="ff-muted">Report synthesis · Cloud Gemini</small>
      </div>
      {count === 0 && <h2 data-testid="empty-findings">{run.report.leads.length
        ? (run.report.leads.length === 1 ? 'One observation to investigate' : `${run.report.leads.length} observations to investigate`)
        : limited ? 'Limited gameplay coverage' : 'No reproducible defects found'}</h2>}
      <details>
        <summary>Gameplay coverage <span>{coverage.checkpoints.length} {coverage.checkpoints.length === 1 ? 'milestone' : 'milestones'}</span></summary>
        <div className="ff-stack ff-details">
          <p>{coverage.observedOutcomes} of {coverage.attempts} sessions with a recorded outcome · {coverage.visibleEndings} with a visible ending · {coverage.limitStops} budget stops</p>
          {!!coverage.longestRoute.length && <p><strong>Longest recorded route</strong> · {coverage.longestRoute.join(' → ')}</p>}
          {coverage.checkpoints.some(scene => !coverage.longestRoute.includes(scene)) && <details>
            <summary>All reached milestones <span>{coverage.checkpoints.length}</span></summary>
            <ul>{coverage.checkpoints.map(scene => <li key={scene}>{scene}</li>)}</ul>
          </details>}
          {!!branches.length && <details><summary>Routes from recorded landmarks <span>{branches.length}</span></summary><ul>
            {branches.map(({ evidence, exits, sessions }) => <li key={evidence.observationId}><strong>{evidence.scene}</strong> · {sessions} {sessions === 1 ? 'session' : 'sessions'} · {exits.size ? [...exits].join(', ') : 'No later landmark recorded'}</li>)}
          </ul></details>}
          {!!coverage.inputs.length && <p><strong>Inputs used</strong> · {coverage.inputs.join(', ')}</p>}
          {!!coverage.untriedKeys.length && <p><strong>Untested visible bindings</strong> · {coverage.untriedKeys.join(', ')}</p>}
          {!!coverage.answers?.length && <details>
            <summary>Questions answered <span>{coverage.answers.filter(a => a.status === 'answered').length}/{coverage.answers.length}</span></summary>
            <ol>{coverage.answers.map(a => {
              const eventId = a.eventIds[0];
              const open = selection?.key === a.scenarioId;
              const replay = open && eventId ? resolveReplayEvidence(run, eventId) : null;
              return <li key={a.scenarioId}>
                <strong>{a.status}</strong> · {questions.get(a.scenarioId)}
                {eventId && <button type="button" className="ff-link" aria-expanded={open}
                  onClick={() => setSelection(open ? null : { key: a.scenarioId, eventId, seek: 0 })}>
                  {open ? 'Hide replay' : 'View replay'}
                </button>}
                {replay && <EvidenceReplay key={eventId} runId={run.id} replay={replay} reader={reader} />}
              </li>;
            })}</ol>
          </details>}
        </div>
      </details>
      {entries.map(entry => {
        const open = selection?.key === entry.key;
        const first = entry.citations.find(c => c.replay);
        const active = open ? entry.citations.find(c => c.eventId === selection.eventId)?.replay : null;
        const prefix = entry.category === 'finding' ? 'finding' : 'lead';
        return (
          <article key={entry.key} className="ff-finding" data-testid={`${prefix}-card-${entry.index}`}>
            {entry.category === 'lead' && <span className="ff-muted">Unconfirmed observation</span>}
            <h2>{entry.finding.title}</h2>
            <p>{entry.finding.description}</p>
            <button type="button" className="ff-link" aria-expanded={open} data-testid={`select-${prefix}-${entry.index}`}
              aria-label={`${open ? 'Hide' : 'View'} evidence for ${entry.finding.title}`}
              onClick={() => setSelection(open ? null : { key: entry.key, eventId: first?.eventId, seek: 0 })}>
              {open ? 'Hide evidence' : 'View evidence'}
            </button>
            {open && <>
              {entry.citations.length > 1 && <div className="ff-actions" aria-label="Cited actions">
                {entry.citations.map(c => (
                  <button type="button" key={c.eventId} disabled={!c.replay}
                    aria-pressed={c.eventId === selection.eventId} data-testid={`citation-${c.eventId}`}
                    onClick={() => setSelection({ key: entry.key, eventId: c.eventId, seek: selection.seek + 1 })}>
                    Action {c.index} · {c.replay ? formatVideoOffset(c.replay.event.videoOffsetMs) : 'Unavailable'}
                  </button>
                ))}
              </div>}
              {active
                ? <EvidenceReplay key={`${active.event.id}-${selection.seek}`} runId={run.id} replay={active} reader={reader} />
                : <p role="status">No replay is available for this observation.</p>}
            </>}
          </article>
        );
      })}
      <StallTrials run={run} reader={reader} />
      <RoundResults run={run} reader={reader} />
    </section>
  );
}

function FrameDisclosure({ runId, frameId, reader, label, alt, quote }: {
  runId: RunRecord['id']; frameId: EvidenceId; reader: EvidenceReader; label: string; alt: string; quote?: string;
}) {
  const [open, setOpen] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    void reader.evidenceUrl(runId, frameId).then(url => { if (active) setSrc(url); })
      .catch(() => { if (active) setSrc(''); });
    return () => { active = false; };
  }, [open, runId, frameId, reader]);
  return <div>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{label}</button>
    {open && <>
      {quote && <p><q>{quote}</q></p>}
      {src ? <div className="ff-stage"><img src={src} alt={alt} onError={() => setSrc('')} /></div>
        : <p role="status">{src === '' ? 'Frame unavailable.' : 'Opening frame…'}</p>}
    </>}
  </div>;
}

function AttemptEvidence({ row, run, reader }: EvidenceProps & { row: AttemptRowView }) {
  const [selected, setSelected] = useState<{ index: number; seek: number } | null>(null);
  const [url, setUrl] = useState('');
  const video = row.videoEvidence;
  const observation = row.attempt.observations.find(o => o.id === row.attempt.checkpoint?.observationId);
  const landmark = row.scenario?.landmarkEvidence;
  const goal = row.scenario?.goalEvidence ?? (landmark && { text: landmark.scene, observationId: landmark.observationId });
  const goalFrame = useMemo(() => {
    if (!goal) return;
    for (const source of run.attempts) {
      const frame = source.observations.find(o => o.id === goal.observationId);
      if (frame) return frame.frameId;
    }
  }, [goal, run.attempts]);
  useEffect(() => {
    if (!video || !reader) return;
    let cancelled = false;
    void reader.evidenceUrl(run.id, video.id).then(value => {
      if (!cancelled) setUrl(value);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [reader, run.id, video?.id]);
  const replay = selected && row.replayEvents[selected.index];
  return (
    <div className="ff-stack">
      {row.rationale && <p><strong>Why this follow-up ran</strong> · {row.rationale}</p>}
      <p><strong>Expected</strong> · {row.observableOutcome}</p>
      {goal && goalFrame && reader && <FrameDisclosure key={goalFrame} runId={run.id} frameId={goalFrame} reader={reader}
        label={row.scenario?.goalEvidence ? "Goal source" : "Landmark frame"} alt="Game screen that supplied the goal" quote={row.scenario?.goalEvidence?.text} />}
      <p><strong>Observed</strong> · {row.observedOutcome}</p>
      {row.attempt.progressReview && <details>
        <summary>Cloud frame review · {row.attempt.progressReview.state}</summary>
        <p>{row.attempt.progressReview.observation}</p>
        <p><strong>Suggested test</strong> · {row.attempt.progressReview.nextExperiment}</p>
        {reader && row.attempt.progressReview.frameIds.map((frameId, i) => <FrameDisclosure key={frameId}
          runId={run.id} frameId={frameId} reader={reader} label={`Frame ${i + 1}`} alt={`Game screen in sequence at sample ${i + 1}`} />)}
      </details>}
      {row.attempt.checkpoint && <>
        <p>{observation?.result ? <strong>Game result</strong> : <strong>Player checkpoint</strong>} · {row.attempt.checkpoint.score !== undefined
          ? `${formatScore(row.attempt.checkpoint.score)} points` : row.attempt.checkpoint.scene}</p>
        {observation && reader && <FrameDisclosure key={observation.frameId} runId={run.id} frameId={observation.frameId}
          reader={reader} label="Checkpoint frame" alt="Game screen at the recorded checkpoint" />}
      </>}
      {row.attempt.playerStyle && <p><strong>Player style</strong> · {row.attempt.playerStyle}</p>}
      {!!row.attempt.actionLessons?.length && <details><summary>Learned from this play <span>{row.attempt.actionLessons.length}</span></summary>
        <ul>{row.attempt.actionLessons.map(lesson => {
          const i = row.replayEvents.findIndex(pair => pair.event.id === lesson.eventId);
          return <li key={lesson.eventId}>{lesson.landmark} · {lesson.input} · {lesson.consequence}
            {i >= 0 && <button type="button" className="ff-link" onClick={() => setSelected({ index: i, seek: (selected?.seek ?? 0) + 1 })}>Replay input</button>}</li>;
        })}</ul>
      </details>}
      {!!row.attempt.learnedFrom?.length && <p>Used notes from {row.attempt.learnedFrom.length} earlier {row.attempt.learnedFrom.length === 1 ? 'attempt' : 'attempts'}.</p>}
      {!!row.attempt.invalidReplies && <p>Recovered from {row.attempt.recoveredReplies ?? 0} of {row.attempt.invalidReplies} invalid replies.</p>}
      <p className="ff-muted">{row.decisions} decisions{row.inferenceSource && ` · Model source: ${row.inferenceSource}`}</p>
      <div className="ff-actions">{row.replayEvents.map((action, index) => (
        <button type="button" key={action.event.id} data-testid={`inspect-attempt-event-${action.event.id}`}
          aria-pressed={index === selected?.index}
          onClick={() => setSelected({ index, seek: (selected?.seek ?? 0) + 1 })}>
          Replay action {index + 1} · {formatVideoOffset(action.event.videoOffsetMs)}
        </button>
      ))}
        {url && video && <a href={url} download={`${video.id}.${video.mimeType === 'video/mp4' ? 'mp4' : 'webm'}`}>Download video</a>}
      </div>
      {replay && <EvidenceReplay key={`${replay.event.id}-${selected.seek}`} runId={run.id} replay={replay} reader={reader} />}
    </div>
  );
}

export function RecordedAttempts({ run, reader }: EvidenceProps) {
  const rows = useMemo(() => deriveAttemptRows(run), [run]);
  const [filter, setFilter] = useState<AttemptKind | 'all'>('all');
  const [expanded, setExpanded] = useState<string | null>(null);
  const shown = rows.filter(row => filter === 'all' || row.kind === filter);
  return (
    <div className="ff-stack" data-testid="attempts-section">
      <div className="ff-actions" role="group" aria-label="Filter attempts by kind">
        {(['all', 'discovery', 'scored', 'follow-up'] as const).map(kind => {
          const count = kind === 'all' ? rows.length : rows.filter(row => row.kind === kind).length;
          return count > 0 && <button type="button" key={kind} aria-pressed={kind === filter}
            onClick={() => setFilter(kind)}>{kind.charAt(0).toUpperCase() + kind.slice(1)} ({count})</button>;
        })}
      </div>
      <div>{shown.map(row => (
        <div key={row.attempt.id} className="ff-attempt" data-testid={`attempt-row-${row.attempt.id}`}>
          <button className="ff-attempt-trigger" type="button" aria-expanded={expanded === row.attempt.id}
            onClick={() => setExpanded(expanded === row.attempt.id ? null : row.attempt.id)}>
            <span className="ff-muted">{row.kindLabel}</span>
            <strong>{row.description}</strong>
            <span className="ff-muted">{formatStopReason(row.stopReason)}</span>
          </button>
          {expanded === row.attempt.id && <AttemptEvidence row={row} run={run} reader={reader} />}
        </div>
      ))}</div>
    </div>
  );
}

function StudyCitation({ run, reader, attempt, point }: EvidenceProps & { attempt: AttemptRecord; point: VerifiedMilestone }) {
  const replay = point.eventId && resolveReplayEvidence(run, point.eventId);
  if (replay && replay.attemptId === attempt.id) {
    return <EvidenceReplay runId={run.id} reader={reader} replay={replay} />;
  }
  // An interrupted recording may still have an owned observation or frame pair.
  const event = attempt.events.find(e => e.id === point.eventId && e.afterObservationId === point.observationId);
  const after = attempt.observations.find(o => o.id === point.observationId);
  const before = event && attempt.observations.find(o => o.id === event.beforeObservationId);
  return <div className="ff-stack">
    {event && <>
      <p>{formatGameAction(event.action)} · Recording unavailable.</p>
      <p>Expected · {event.expectedChange}</p>
      <p>Observed · {event.observedChange ?? point.quote}</p>
    </>}
    <div className="ff-actions">
      {reader && before && <FrameDisclosure runId={run.id} frameId={before.frameId} reader={reader} label="Before frame" alt="Before the cited input" />}
      {reader && after && <FrameDisclosure runId={run.id} frameId={after.frameId} reader={reader} label={event ? 'After frame' : 'Source frame'} alt={point.quote} />}
    </div>
  </div>;
}

export function StudyResults({ run, reader }: EvidenceProps) {
  const [selected, setSelected] = useState('');
  const groups = useMemo(() => studyResults(run), [run]);
  const trials = useMemo(() => verifiedStudyTrials(run), [run]);
  const assignment = run.input.portable;
  if (!assignment) return null;
  const { test, request } = assignment;
  const conditions = new Map(run.scenarios.map(s => [s.id, s.conditionId]));
  return <section className="ff-stack" aria-label="Study results">
    <p className="ff-accent">{test.testId} · Revision {test.revision} · {request.mode} · Build {request.build.id}</p>
    <h2>{test.question}</h2>
    {request.sharedProgress && <p className="ff-notice">The game shares server progress. Players may have started from different states.</p>}
    {groups.map(group => {
      const { conditionId } = group;
      const plays = run.attempts.filter(a => conditions.get(a.scenarioId) === conditionId);
      return <section className="ff-stack ff-attempt ff-condition" aria-label={conditionId} key={conditionId}>
        <h3>{conditionId}</h3>
        <dl className="ff-stats">
          <div><dt>Verified / assigned</dt><dd>{group.verified} / {group.requested}</dd></div>
          <div><dt>Effects / tried</dt><dd>{group.effects} / {group.attempted}</dd></div>
          <div><dt>Median success · n = {group.timed}</dt><dd>{group.medianMs === null ? 'Unavailable' : formatDurationMs(group.medianMs)}</dd></div>
        </dl>
        <p>{group.started} started · {group.notStarted} pending or skipped · {group.reached} reached the cue · {group.finished} finished · {group.stopped} stopped</p>
        <p>{group.failed} observed failures · {group.unresolved} unresolved · {group.losses} ordinary losses</p>
        {conditionId === test.hint?.conditionId && <p>{group.eligible} eligible for a hint · {group.delivered} delivered · {group.acknowledged} acknowledged · {group.beforeHint} successes without delivery · {group.afterHint} after delivery</p>}
        {test.milestones.map(m => {
          const citations = plays.flatMap((attempt, i) => {
            const facts = trials.get(attempt.id);
            if (!facts) return [];
            const points = [...facts.milestones, ...facts.failures].filter(item => item.id === m.id);
            return points.map(point => ({ attempt, number: i + 1, point, failed: facts.failures.includes(point) }));
          });
          return <details key={m.id}>
            <summary>{m.condition} <span>{citations.filter(c => !c.failed).length} verified</span></summary>
            {!citations.length ? <p>No matching evidence.</p> : <div className="ff-stack">
              {citations.map(({ attempt, number, point, failed }) => {
                const key = JSON.stringify([conditionId, attempt.id, point.id, point.observationId]);
                return <div key={key}>
                  <button type="button" aria-expanded={selected === key} onClick={() => setSelected(selected === key ? '' : key)}>
                    Play {number} · {failed ? 'Failed' : 'Verified'} · {formatDurationMs(point.elapsedMs)} · <q>{point.quote}</q>
                  </button>
                  {selected === key && <StudyCitation run={run} reader={reader} attempt={attempt} point={point} />}
                </div>;
              })}
            </div>}
          </details>;
        })}
      </section>;
    })}
    <ResultsExport key={run.id + run.revision} run={run} />
    <ExportPreview data={test} name={test.testId + '-r' + test.revision + '.json'} label="test" />
  </section>;
}
