import { useEffect, useState } from 'react';
import type { EvidenceReader, ReplayEvidence, RunId } from '../contracts/index.ts';
import { formatDurationMs, formatGameAction, formatVideoOffset } from './view-model.ts';

interface ReplayProps {
  runId: RunId;
  replay: ReplayEvidence;
  reader: EvidenceReader | null;
}

/** The caller keys each replay by its citation so the previous clip never flashes. */
export function EvidenceReplay({ runId, replay, reader }: ReplayProps) {
  const [media, setMedia] = useState<{ video: string; before: string; after: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const { video, before, after, event } = replay;

  useEffect(() => {
    if (!reader) return;
    let cancelled = false;
    void Promise.all([video, before, after].map(file => reader.evidenceUrl(runId, file.id)))
      .then(([clip, first, last]) => {
        if (!cancelled && clip && first && last) setMedia({ video: clip, before: first, after: last });
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [reader, runId, video.id, before.id, after.id]);

  if (!media) {
    return <p role="status">{failed || !reader ? 'The saved evidence is unavailable.' : 'Opening evidence…'}</p>;
  }

  return (
    <section className="ff-replay" aria-label="Action evidence" data-testid="evidence-replay-panel">
      <p data-testid="replay-action-summary">{formatGameAction(event.action)} · {formatVideoOffset(event.videoOffsetMs)}</p>
      <video controls playsInline preload="metadata" src={media.video} data-testid="replay-video"
        aria-label="Attempt recording" data-target-offset-ms={event.videoOffsetMs}
        onLoadedMetadata={e => { e.currentTarget.currentTime = event.videoOffsetMs / 1000; }} />
      <div className="ff-frames-pair">
        <figure>
          <img src={media.before} alt={`Before ${formatGameAction(event.action)}`} data-testid="replay-before-img" />
          <figcaption><strong>Before</strong>Expected · {event.expectedChange}</figcaption>
        </figure>
        <figure>
          <img src={media.after} alt={`After ${formatGameAction(event.action)}`} data-testid="replay-after-img" />
          <figcaption><strong>After</strong>Observed · {event.observedChange ?? 'No change recorded.'}</figcaption>
        </figure>
      </div>
      <details>
        <summary>Evidence details and downloads</summary>
        <p>{event.inference.source === 'rule' ? 'Local ' + event.inference.rule : event.inference.playMode === 'decision' ? 'Gemini Decision 2 · cloud' : 'Model source · ' + event.inference.source} · Input latency {formatDurationMs(event.observationToInputMs)}</p>
        <div className="ff-actions">
          <a href={media.video} download={`${video.id}.${video.mimeType === 'video/mp4' ? 'mp4' : 'webm'}`} data-testid="download-replay-video">Download recording</a>
          <a href={media.before} download={`${before.id}.${before.mimeType === 'image/png' ? 'png' : 'jpg'}`} data-testid="download-before-frame">Before frame</a>
          <a href={media.after} download={`${after.id}.${after.mimeType === 'image/png' ? 'png' : 'jpg'}`} data-testid="download-after-frame">After frame</a>
        </div>
      </details>
    </section>
  );
}
