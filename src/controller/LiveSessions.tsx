import { useEffect, useMemo, useRef, useState } from 'react';
import { PlayStatus } from './RunMetrics.tsx';
import type { ReactNode } from 'react';
import type { AttemptId, CapturedObservation, RunRecord } from '../contracts/index.ts';

const PAGE_SIZE = 6;

export function LiveSessions({ run, frames, soundControl }: {
  run: RunRecord;
  frames: ReadonlyMap<AttemptId, CapturedObservation>;
  soundControl: ReactNode;
}) {
  const [page, setPage] = useState(0);
  const [selected, select] = useState<AttemptId | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const sessions = useMemo(() => {
    const scenarios = new Map(run.scenarios.filter(item => item.kind === 'scored')
      .map((scenario, i) => [scenario.id, { scenario, number: i + 1 }]));
    return run.attempts.flatMap(attempt => {
      const item = scenarios.get(attempt.scenarioId);
      return item && !attempt.outcome ? [{ ...item, id: attempt.id, attempt }] : [];
    });
  }, [run]);
  const screen = (id: AttemptId, alt: string) => {
    const image = frames.get(id)?.image;
    return image ? <img src={`data:${image.mimeType};base64,${image.base64}`} alt={alt} /> : 'Waiting for frame…';
  };
  const pages = Math.ceil(sessions.length / PAGE_SIZE);
  const current = Math.max(0, Math.min(page, pages - 1));
  const focused = sessions.find(session => session.id === selected);

  const showingSession = Boolean(focused);
  useEffect(() => {
    if (showingSession && !dialog.current?.open) dialog.current?.showModal();
    if (selected && !showingSession) {
      dialog.current?.close();
      select(null);
      heading.current?.focus({ preventScroll: true });
    }
  }, [showingSession, selected]);

  return <section className="ff-sessions" aria-label="Live sessions">
    <div className="ff-session-heading">
      <h2 ref={heading} tabIndex={-1}>Live sessions</h2>
      {pages > 1 && <nav aria-label="Session pages">
        <button type="button" disabled={!current} onClick={() => setPage(current - 1)} aria-label="Previous sessions">‹</button>
        <span>{current + 1} / {pages}</span>
        <button type="button" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)} aria-label="Next sessions">›</button>
      </nav>}
    </div>
    <div className="ff-session-grid">
      {sessions.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(session =>
        <button key={session.id} type="button" className="ff-session" aria-haspopup="dialog"
          aria-label={`View scenario ${session.number}: ${session.scenario.description}`}
          onClick={() => select(session.id)}>
          <span className="ff-session-screen">
            {screen(session.id, '')}
          </span>
          <span className="ff-session-caption">
            <span className="ff-accent">Scenario {session.number} <span aria-hidden="true">↗</span></span>
            <strong>{session.scenario.description}</strong>
            <PlayStatus attempt={session.attempt} limits={run.limits} />
          </span>
        </button>)}
    </div>
    <dialog ref={dialog} className="ff-session-dialog" aria-labelledby="session-title" onClose={() => select(null)}>
      {focused && <>
        <div className="ff-session-heading">
          <h2 id="session-title">Scenario {focused.number}</h2>
          <div className="ff-actions">
            {soundControl}
            <button type="button" onClick={() => dialog.current?.close()}>Close</button>
          </div>
        </div>
        <p>{focused.scenario.description}</p>
        <PlayStatus attempt={focused.attempt} limits={run.limits} />
        <div className="ff-session-screen">
          {screen(focused.id, `Latest frame from scenario ${focused.number}`)}
        </div>
      </>}
    </dialog>
  </section>;
}
