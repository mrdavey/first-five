import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { RunId, RunSummary } from '../contracts/index.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { describePhase } from './view-model.ts';

export function savedRunStatus(run: RunSummary) {
  if (run.hasReport) return run.endedEarly ? 'Early report' : 'Report ready';
  return describePhase(run.phase).label;
}

interface RunHistoryProps {
  runs: RunSummary[];
  loading: boolean;
  loadError: string | null;
  onRetry(): void;
  onClose(): void;
  onDelete(ids: RunId[]): Promise<number>;
}

export function RunHistory({ runs, loading, loadError, onRetry, onClose, onDelete }: RunHistoryProps) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const selectAll = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState<Set<RunId>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const count = selected.size;
  const quantity = count === 1 ? '1 run' : `${count} runs`;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = count > 0 && count < runs.length;
  }, [count, runs.length]);

  function toggle(id: RunId) {
    setSelected(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function remove() {
    setConfirming(false);
    setDeleting(true);
    setError('');
    setNotice('');
    try {
      const pending = await onDelete([...selected]);
      setSelected(new Set());
      setNotice(`Deleted ${quantity}.${pending ? ' Some run files could not be removed. First Five will retry cleanup on restart.' : ''}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not delete the selected runs.');
    } finally {
      setDeleting(false);
    }
  }

  return <>
    <dialog ref={dialog} className="ff-session-dialog ff-history-dialog" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); if (!deleting) onClose(); }}>
      <div className="ff-title-row">
        <h2 id={titleId}>Run history</h2>
        <button type="button" autoFocus disabled={deleting} onClick={onClose}>Close</button>
      </div>
      {loading ? <p role="status">Loading runs…</p> : loadError ? <div className="ff-actions">
        <p role="alert">{loadError}</p><button type="button" onClick={onRetry}>Retry</button>
      </div> : runs.length ? <>
        <div className="ff-history-toolbar">
          <label className="ff-checkbox"><input type="checkbox" ref={selectAll} disabled={deleting}
            checked={count === runs.length} onChange={event => setSelected(event.target.checked ? new Set(runs.map(run => run.id)) : new Set())} />
            Select all</label>
          <span className="ff-muted" role="status">{count ? `${count} selected` : `${runs.length} saved`}</span>
          <button type="button" className="ff-stop" disabled={!count || deleting}
            onClick={() => setConfirming(true)}>{deleting ? 'Deleting…' : 'Delete selected'}</button>
        </div>
        <ul className="ff-history-list">{runs.map(run => <li key={run.id}>
          <label className="ff-checkbox"><input type="checkbox" checked={selected.has(run.id)} disabled={deleting}
            onChange={() => toggle(run.id)} />
            <span><strong>{run.gameUrl}</strong>
              <small>{savedRunStatus(run)} · <time dateTime={run.updatedAt}>{new Date(run.updatedAt).toLocaleString()}</time></small>
            </span>
          </label>
        </li>)}</ul>
      </> : <p>No saved runs.</p>}
      {error && <p className="ff-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </dialog>
    {confirming && <ConfirmDialog title={`Delete ${quantity}?`} cancel="Cancel" confirm={`Delete ${quantity}`}
      onCancel={() => setConfirming(false)} onConfirm={() => void remove()}>
      This permanently deletes the selected runs, including their reports, recordings, screenshots, and logs.
    </ConfirmDialog>}
  </>;
}
