import { useEffect, useRef, useState } from 'react';
import type { EvidenceId, EvidenceReader, ReplayEvidence, RunId } from '../contracts/index.ts';
import { formatDurationMs, formatGameAction, formatVideoOffset } from './view-model.ts';

interface ReplayProps {
  runId: RunId;
  replay: ReplayEvidence;
  reader: EvidenceReader | null;
}

// Each asset can be slow, absent on disk or unreadable by the browser.
function useMedia(reader: EvidenceReader | null, runId: RunId, id: EvidenceId) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    if (reader) void reader.evidenceUrl(runId, id)
      .then(value => { if (active) setUrl(value); })
      .catch(() => { if (active) setUrl(''); });
    return () => { active = false; };
  }, [reader, runId, id]);
  return { url: reader ? url : '', fail: () => setUrl('') };
}

/** The caller keys each replay by its citation so the previous clip never flashes. */
export function EvidenceReplay({ runId, replay, reader }: ReplayProps) {
  const { video, before, after, event } = replay;
  const clip = useMedia(reader, runId, video.id);
  const first = useMedia(reader, runId, before.id);
  const last = useMedia(reader, runId, after.id);
  const player = useRef<HTMLVideoElement>(null);
  const target = event.videoOffsetMs / 1000;
  function seek(delta: number) {
    const element = player.current;
    if (!element) return;
    element.currentTime = delta ? Math.max(0, element.currentTime + delta) : target;
  }

  return (
    <section className="ff-replay" aria-label="Action evidence" data-testid="evidence-replay-panel">
      <p data-testid="replay-action-summary">{formatGameAction(event.action)} · {formatVideoOffset(event.videoOffsetMs)}</p>
      {clip.url ? <>
        <video ref={player} controls playsInline preload="metadata" src={clip.url} data-testid="replay-video"
          aria-label="Attempt recording" data-target-offset-ms={event.videoOffsetMs}
          onError={clip.fail} onLoadedMetadata={() => seek(0)} />
        <div className="ff-actions">
          <button type="button" onClick={() => seek(-2)}>Back 2 s</button>
          <button type="button" onClick={() => seek(0)}>Go to input</button>
          <button type="button" onClick={() => seek(2)}>Forward 2 s</button>
        </div>
      </> : <p role="status">{clip.url === null ? 'Opening recording…' : 'Recording unavailable.'}</p>}
      <div className="ff-frames-pair">
        <figure>
          {first.url ? <img src={first.url} onError={first.fail} alt={`Before ${formatGameAction(event.action)}`} data-testid="replay-before-img" />
            : <p>{first.url === null ? 'Opening frame…' : 'Before frame unavailable.'}</p>}
          <figcaption><strong>Before</strong>Expected · {event.expectedChange}</figcaption>
        </figure>
        <figure>
          {last.url ? <img src={last.url} onError={last.fail} alt={`After ${formatGameAction(event.action)}`} data-testid="replay-after-img" />
            : <p>{last.url === null ? 'Opening frame…' : 'After frame unavailable.'}</p>}
          <figcaption><strong>After</strong>Observed · {event.observedChange ?? 'No change recorded.'}</figcaption>
        </figure>
      </div>
      <details>
        <summary>Evidence details and downloads</summary>
        <p>{event.inference.source === 'rule' ? 'Local ' + event.inference.rule : event.inference.playMode === 'decision' ? 'Gemini Decision 2 · cloud' : 'Model source · ' + event.inference.source} · Input latency {formatDurationMs(event.observationToInputMs)}</p>
        <div className="ff-actions">
          {clip.url && <a href={clip.url} download={`${video.id}.${video.mimeType === 'video/mp4' ? 'mp4' : 'webm'}`} data-testid="download-replay-video">Download recording</a>}
          {first.url && <a href={first.url} download={`${before.id}.${before.mimeType === 'image/png' ? 'png' : 'jpg'}`} data-testid="download-before-frame">Before frame</a>}
          {last.url && <a href={last.url} download={`${after.id}.${after.mimeType === 'image/png' ? 'png' : 'jpg'}`} data-testid="download-after-frame">After frame</a>}
        </div>
      </details>
    </section>
  );
}
