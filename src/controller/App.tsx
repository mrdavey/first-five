/**
 * First Five developer-facing playtest controller.
 *
 * Layout rationale from inspecting two comparable test-run and replay tools:
 * 1. Cypress Test Runner: split desktop workspace pairing setup, active command/scenario
 *    telemetry, and learned game controls on the left with a live game viewport stage on
 *    the right, collapsing into a single vertical flow on narrow screens.
 * 2. Playwright Trace Viewer: consolidated report findings paired directly with an
 *    evidence replay stage that seeks the local attempt video to `videoOffsetMs` while
 *    displaying the paired Before and After action frames side-by-side.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  DEFAULT_RUN_LIMITS,
  MAX_RUN_LIMITS,
  normalizeRunInput,
  resolveReplayEvidence,
} from '../contracts/index.ts';
import type {
  AttemptKind,
  CapturedObservation,
  DeviceStatus,
  EvidenceId,
  EvidenceReader,
  EventId,
  InferenceTrace,
  ReplayEvidence,
  RunId,
  RunRecord,
  RunStore,
} from '../contracts/index.ts';
import {
  describeCloudFramePolicy,
  describeDeviceStatus,
  deriveAttemptRows,
  deriveInferenceSummary,
  deriveLatestStoredFrame,
  deriveRetryState,
  deriveRunProgress,
  deriveSelectableFindings,
  formatDurationMs,
  formatGameAction,
  formatStopReason,
  formatVideoOffset,
} from './view-model.ts';
import type { ControllerPlaytestService } from './service.ts';
import type { StatusTone } from './view-model.ts';

export interface ControllerAppProps {
  service?: ControllerPlaytestService | null;
  store?: RunStore | null;
  evidence?: EvidenceReader | null;
  initialRun?: RunRecord | null;
  serviceError?: string | null;
}

interface ResolvedReplayMedia {
  eventId: EventId;
  videoId: EvidenceId;
  videoUrl: string;
  beforeUrl: string;
  afterUrl: string;
}

type AttemptFilter = 'all' | AttemptKind;

function pillClass(tone: StatusTone): string {
  switch (tone) {
    case 'active': return 'ff-pill ff-pill-active';
    case 'success': return 'ff-pill ff-pill-success';
    case 'warning': return 'ff-pill ff-pill-warning';
    case 'danger': return 'ff-pill ff-pill-danger';
    case 'neutral': return 'ff-pill';
  }
}

function stopReasonTone(reason: string | null): StatusTone {
  switch (reason) {
    case 'completed': return 'success';
    case 'loss': return 'neutral';
    case 'cancelled':
    case 'time-limit':
    case 'decision-limit':
    case 'blocked':
      return 'warning';
    case 'model-error':
    case 'browser-error':
      return 'danger';
    default:
      return 'active';
  }
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && (error.name === 'AbortError' || /abort|cancel/i.test(error.message)))
  );
}

function upsertSavedRun(list: readonly RunRecord[], updated: RunRecord): RunRecord[] {
  const filtered = list.filter((item) => item.id !== updated.id);
  return [updated, ...filtered].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function ControllerApp({
  service = null,
  store = null,
  evidence = null,
  initialRun = null,
  serviceError = null,
}: ControllerAppProps) {
  const formIdPrefix = useId();
  const [gameUrl, setGameUrl] = useState<string>(() => initialRun?.input.gameUrl ?? '');
  const [instructions, setInstructions] = useState<string>(() => initialRun?.input.instructions ?? '');
  const [allowCloudFrames, setAllowCloudFrames] = useState<boolean>(
    () => initialRun?.input.allowCloudFrames ?? false,
  );
  const [scoredAttemptsInput, setScoredAttemptsInput] = useState<string>(
    () => String(initialRun?.limits.scoredAttempts ?? DEFAULT_RUN_LIMITS.scoredAttempts),
  );

  const [run, setRun] = useState<RunRecord | null>(initialRun);
  const [savedRuns, setSavedRuns] = useState<RunRecord[]>(() => (initialRun ? [initialRun] : []));
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [isStopping, setIsStopping] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [deviceStatus, setDeviceStatus] = useState<DeviceStatus | null>(null);
  const [liveFrame, setLiveFrame] = useState<CapturedObservation | null>(null);
  const [liveTrace, setLiveTrace] = useState<InferenceTrace | null>(null);
  const [storedFrameUrl, setStoredFrameUrl] = useState<string | null>(null);

  const [selectedFindingKey, setSelectedFindingKey] = useState<string | null>(null);
  const [selectedEventId, setSelectedEventId] = useState<EventId | null>(null);
  const [seekRequest, setSeekRequest] = useState<{ offsetMs: number; nonce: number } | null>(null);
  const [seekedOffsetMs, setSeekedOffsetMs] = useState<number | null>(null);
  const [replayMedia, setReplayMedia] = useState<ResolvedReplayMedia | null>(null);
  const [attemptVideoUrls, setAttemptVideoUrls] = useState<Record<string, string>>({});
  const [attemptFilter, setAttemptFilter] = useState<AttemptFilter>('all');

  const abortRef = useRef<AbortController | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  // Load saved runs from RunStore on mount (and honor ?runId=... if supplied).
  useEffect(() => {
    if (!store) return;
    let cancelled = false;
    void (async () => {
      try {
        const listed = await store.listRuns();
        if (cancelled) return;
        setSavedRuns((prev) => {
          const merged = [...listed];
          for (const existing of prev) {
            if (!merged.some((item) => item.id === existing.id)) merged.push(existing);
          }
          return merged.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        });

        if (!initialRun && typeof window !== 'undefined') {
          const params = new URLSearchParams(window.location.search);
          const requestedRunId = params.get('runId');
          if (requestedRunId && requestedRunId.startsWith('run_')) {
            const loaded = await store.loadRun(requestedRunId as RunId);
            if (!cancelled && loaded) {
              applyLoadedRun(loaded);
            }
          }
        }
      } catch {
        // Non-fatal if store listing is unavailable on cold start.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [store, initialRun]);

  function applyLoadedRun(loaded: RunRecord): void {
    setRun(loaded);
    setGameUrl(loaded.input.gameUrl);
    setInstructions(loaded.input.instructions ?? '');
    setAllowCloudFrames(loaded.input.allowCloudFrames);
    setScoredAttemptsInput(String(loaded.limits.scoredAttempts));
    setLiveFrame(null);
    setLiveTrace(null);
    setFormError(null);
    setActionError(null);
    setSelectedFindingKey(null);
    setSelectedEventId(null);
  }

  const cloudPolicy = useMemo(
    () => describeCloudFramePolicy(allowCloudFrames),
    [allowCloudFrames],
  );
  const progress = useMemo(() => deriveRunProgress(run), [run]);
  const deviceView = useMemo(() => describeDeviceStatus(deviceStatus), [deviceStatus]);
  const inferenceSummary = useMemo(
    () => deriveInferenceSummary(run, liveTrace, deviceStatus, allowCloudFrames),
    [run, liveTrace, deviceStatus, allowCloudFrames],
  );
  const latestStoredFrame = useMemo(() => deriveLatestStoredFrame(run), [run]);
  const selectableFindings = useMemo(() => deriveSelectableFindings(run), [run]);
  const attemptRows = useMemo(() => deriveAttemptRows(run), [run]);
  const retryState = useMemo(() => deriveRetryState(run, isRunning), [run, isRunning]);

  // Auto-select the first finding with valid replay evidence when a report arrives.
  useEffect(() => {
    if (!run?.report) return;
    if (selectedEventId && resolveReplayEvidence(run, selectedEventId)) return;
    const firstWithReplay = selectableFindings.find((entry) =>
      entry.citations.some((citation) => citation.replay !== null),
    );
    if (firstWithReplay) {
      const validCitation = firstWithReplay.citations.find((c) => c.replay !== null);
      if (validCitation?.replay) {
        setSelectedFindingKey(firstWithReplay.key);
        setSelectedEventId(validCitation.eventId);
        setSeekRequest((prev) => ({
          offsetMs: validCitation.replay!.event.videoOffsetMs,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      }
    }
  }, [run, selectableFindings, selectedEventId]);

  const activeReplay: ReplayEvidence | null = useMemo(() => {
    if (!run || !selectedEventId) return null;
    return resolveReplayEvidence(run, selectedEventId);
  }, [run, selectedEventId]);

  // Resolve latest stored frame URL when no live base64 frame is present.
  useEffect(() => {
    if (liveFrame || !run || !latestStoredFrame || !evidence) {
      setStoredFrameUrl(null);
      return;
    }
    let cancelled = false;
    void evidence
      .evidenceUrl(run.id, latestStoredFrame.frameId)
      .then((url) => {
        if (!cancelled) setStoredFrameUrl(url);
      })
      .catch(() => {
        if (!cancelled) setStoredFrameUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [liveFrame, run, latestStoredFrame, evidence]);

  // Resolve cited replay video + before/after frame URLs without flashing stale media.
  useEffect(() => {
    if (!run || !activeReplay || !evidence) {
      setReplayMedia(null);
      return;
    }
    const targetEventId = activeReplay.event.id;
    const targetVideoId = activeReplay.video.id;
    let cancelled = false;
    void Promise.all([
      evidence.evidenceUrl(run.id, activeReplay.video.id),
      evidence.evidenceUrl(run.id, activeReplay.before.id),
      evidence.evidenceUrl(run.id, activeReplay.after.id),
    ])
      .then(([videoUrl, beforeUrl, afterUrl]) => {
        if (!cancelled) {
          setReplayMedia({
            eventId: targetEventId,
            videoId: targetVideoId,
            videoUrl,
            beforeUrl,
            afterUrl,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setReplayMedia(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [run, activeReplay, evidence]);

  // Resolve video URLs for attempts so developers can download any attempt's recording.
  useEffect(() => {
    if (!run || !evidence) {
      setAttemptVideoUrls({});
      return;
    }
    const videos: Array<{ evidenceId: EvidenceId }> = [];
    for (const row of attemptRows) {
      if (row.videoEvidence) {
        videos.push({ evidenceId: row.videoEvidence.id });
      }
    }
    if (videos.length === 0) {
      setAttemptVideoUrls({});
      return;
    }
    let cancelled = false;
    void Promise.all(
      videos.map(async ({ evidenceId }) => {
        try {
          const url = await evidence.evidenceUrl(run.id, evidenceId);
          return [evidenceId, url] as const;
        } catch {
          return [evidenceId, ''] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, string> = {};
      for (const [id, url] of entries) {
        if (url) next[id] = url;
      }
      setAttemptVideoUrls(next);
    });
    return () => {
      cancelled = true;
    };
  }, [run, evidence, attemptRows]);

  const matchedReplayMedia =
    activeReplay && replayMedia?.eventId === activeReplay.event.id ? replayMedia : null;

  // Seek the <video> element whenever a citation or finding is selected or video metadata loads.
  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl || !seekRequest || !matchedReplayMedia) return;
    const targetSec = Math.max(0, seekRequest.offsetMs / 1_000);
    if (videoEl.readyState >= 1) {
      try {
        videoEl.currentTime = targetSec;
        setSeekedOffsetMs(seekRequest.offsetMs);
      } catch {
        // Wait for metadata if media engine is not seekable yet.
      }
    }
  }, [seekRequest, matchedReplayMedia]);

  function handleVideoLoadedMetadata(): void {
    const videoEl = videoRef.current;
    if (!videoEl || !seekRequest) return;
    const targetSec = Math.max(0, seekRequest.offsetMs / 1_000);
    try {
      videoEl.currentTime = targetSec;
      setSeekedOffsetMs(seekRequest.offsetMs);
    } catch {
      // Ignore transient browser media seek errors.
    }
  }

  function selectCitation(findingKey: string | null, eventId: EventId): void {
    setSelectedFindingKey(findingKey);
    setSelectedEventId(eventId);
    if (run) {
      const resolved = resolveReplayEvidence(run, eventId);
      if (resolved) {
        setSeekRequest((prev) => ({
          offsetMs: resolved.event.videoOffsetMs,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      }
    }
  }

  function handleSelectFinding(key: string): void {
    const entry = selectableFindings.find((item) => item.key === key);
    if (!entry) return;
    const firstValid = entry.citations.find((c) => c.replay !== null) ?? entry.citations[0];
    if (firstValid) {
      selectCitation(entry.key, firstValid.eventId);
    } else {
      setSelectedFindingKey(entry.key);
    }
  }

  function handleStartPlaytest(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (isRunning) return;

    setFormError(null);
    setActionError(null);

    const parsedBudget = Number(scoredAttemptsInput);
    if (!Number.isInteger(parsedBudget) || parsedBudget < 1 || parsedBudget > MAX_RUN_LIMITS.scoredAttempts) {
      setFormError(`Scored playtests must be a whole number between 1 and ${MAX_RUN_LIMITS.scoredAttempts}.`);
      return;
    }

    let normalized: ReturnType<typeof normalizeRunInput>;
    try {
      normalized = normalizeRunInput({
        gameUrl,
        ...(instructions.trim() ? { instructions } : {}),
        allowCloudFrames,
        limits: { scoredAttempts: parsedBudget },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Enter a valid HTTP or HTTPS game URL.';
      setFormError(message);
      return;
    }

    if (!service) {
      setActionError(
        serviceError ??
          'Playtest orchestration service is not connected. Launch First Five through the local Chrome runner.',
      );
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setIsRunning(true);
    setIsStopping(false);
    setDeviceStatus({ state: 'checking' });
    setLiveFrame(null);
    setLiveTrace(null);
    setSelectedFindingKey(null);
    setSelectedEventId(null);
    setSeekedOffsetMs(null);

    // Invoke service.start synchronously inside the submit gesture so Chrome
    // preserves transient user activation for on-device Gemini Nano preparation.
    const runPromise = service.start(
      {
        gameUrl: normalized.input.gameUrl,
        ...(normalized.input.instructions ? { instructions: normalized.input.instructions } : {}),
        allowCloudFrames: normalized.input.allowCloudFrames,
        limits: normalized.limits,
      },
      {
        signal: controller.signal,
        onCheckpoint: (checkpoint) => {
          setRun(checkpoint);
          setSavedRuns((prev) => upsertSavedRun(prev, checkpoint));
        },
        onProgress: (update) => {
          if (update.device) setDeviceStatus(update.device);
          if (update.latestFrame) setLiveFrame(update.latestFrame);
          if (update.inference) setLiveTrace(update.inference);
        },
      },
    );

    void runPromise
      .then((finalRun) => {
        setRun(finalRun);
        setSavedRuns((prev) => upsertSavedRun(prev, finalRun));
      })
      .catch(async (error) => {
        if (!isAbortError(error)) {
          setActionError(error instanceof Error ? error.message : String(error));
        }
        if (store) {
          try {
            const listed = await store.listRuns();
            setSavedRuns(listed);
          } catch {
            // Keep latest checkpoint in memory.
          }
        }
      })
      .finally(() => {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setIsRunning(false);
        setIsStopping(false);
      });
  }

  function handleStop(): void {
    const active = abortRef.current;
    if (!active) return;
    setIsStopping(true);
    active.abort();
  }

  function handleRetryReport(): void {
    if (!run || isRunning) return;
    if (!service) {
      setActionError(
        serviceError ??
          'Playtest orchestration service is not connected. Launch First Five through the local Chrome runner.',
      );
      return;
    }

    setActionError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    setIsRunning(true);
    setIsStopping(false);

    void service
      .retryReport(run.id, {
        signal: controller.signal,
        onCheckpoint: (checkpoint) => {
          setRun(checkpoint);
          setSavedRuns((prev) => upsertSavedRun(prev, checkpoint));
        },
        onProgress: (update) => {
          if (update.device) setDeviceStatus(update.device);
          if (update.latestFrame) setLiveFrame(update.latestFrame);
          if (update.inference) setLiveTrace(update.inference);
        },
      }, run)
      .then((finalRun) => {
        setRun(finalRun);
        setSavedRuns((prev) => upsertSavedRun(prev, finalRun));
      })
      .catch((error) => {
        if (!isAbortError(error)) {
          setActionError(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setIsRunning(false);
        setIsStopping(false);
      });
  }

  async function handleSelectSavedRun(runIdValue: string): Promise<void> {
    if (!runIdValue) {
      setRun(null);
      setLiveFrame(null);
      setLiveTrace(null);
      setActionError(null);
      setSelectedFindingKey(null);
      setSelectedEventId(null);
      return;
    }
    const targetId = runIdValue as RunId;
    if (store) {
      try {
        const loaded = await store.loadRun(targetId);
        if (loaded) {
          applyLoadedRun(loaded);
          return;
        }
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error));
        return;
      }
    }
    const fallback = savedRuns.find((item) => item.id === targetId);
    if (fallback) {
      applyLoadedRun(fallback);
    }
  }

  function handleDownloadRunJson(): void {
    if (!run || typeof document === 'undefined') return;
    const blob = new Blob([`${JSON.stringify(run, null, 2)}\n`], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${run.id}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  const liveFrameSrc = liveFrame
    ? `data:${liveFrame.image.mimeType};base64,${liveFrame.image.base64}`
    : storedFrameUrl;
  const activeObservation = liveFrame?.observation ?? latestStoredFrame?.observation ?? null;
  const latestActionEvent = run?.attempts.at(-1)?.events.at(-1) ?? latestStoredFrame?.latestEvent ?? null;

  const filteredAttempts = useMemo(() => {
    if (attemptFilter === 'all') return attemptRows;
    return attemptRows.filter((row) => row.kind === attemptFilter);
  }, [attemptRows, attemptFilter]);

  return (
    <div className="ff-shell">
      <header className="ff-header">
        <div className="ff-brand">
          <h1>First Five</h1>
          <p>Local-first hybrid AI playtester for browser games</p>
        </div>

        <div className="ff-header-controls">
          {savedRuns.length > 0 && (
            <div className="ff-saved-runs">
              <label htmlFor={`${formIdPrefix}-saved-run`}>Saved runs</label>
              <select
                id={`${formIdPrefix}-saved-run`}
                className="ff-select"
                value={run?.id ?? ''}
                disabled={isRunning}
                onChange={(e) => {
                  void handleSelectSavedRun(e.target.value);
                }}
              >
                <option value="">New run workspace</option>
                {savedRuns.map((saved) => (
                  <option key={saved.id} value={saved.id}>
                    {saved.input.gameUrl} — {saved.phase} (rev {saved.revision})
                  </option>
                ))}
              </select>
            </div>
          )}

          <span
            className={pillClass(progress.phase.tone)}
            role="status"
            aria-live="polite"
            data-testid="run-phase-badge"
          >
            Phase: {progress.phase.label}
          </span>
        </div>
      </header>

      {(actionError || (run?.phase === 'failed' && run.failure) || retryState.canRetry) && (
        <div
          className="ff-banner ff-banner-danger"
          role="alert"
          data-testid="failure-retry-banner"
        >
          <div className="ff-banner-body">
            <p className="ff-banner-title">
              {run?.failure
                ? `Run halted during ${run.failure.stage}`
                : retryState.canRetry
                  ? 'Saved checkpoint ready to resume'
                  : 'Playtest error'}
            </p>
            <p className="ff-banner-text">
              {actionError ?? retryState.reason ?? run?.failure?.message}
            </p>
            {retryState.stepLabel && (
              <p className="ff-banner-text">
                Next checkpoint step: <strong>{retryState.stepLabel}</strong> ({retryState.nextStep})
              </p>
            )}
          </div>
          {retryState.canRetry && (
            <button
              type="button"
              className="ff-btn ff-btn-primary"
              onClick={handleRetryReport}
              data-testid="retry-report-button"
            >
              Retry Report
            </button>
          )}
        </div>
      )}

      {run?.phase === 'stopped' && (
        <div
          className="ff-banner ff-banner-warning"
          role="status"
          data-testid="stopped-banner"
        >
          <div className="ff-banner-body">
            <p className="ff-banner-title">Playtest stopped</p>
            <p className="ff-banner-text">
              Active inputs were released and partial evidence ({run.attempts.length} recorded{' '}
              {run.attempts.length === 1 ? 'attempt' : 'attempts'}) remains available below.
            </p>
          </div>
        </div>
      )}

      <div className="ff-workspace">
        <div className="ff-column">
          <section className="ff-card" aria-labelledby={`${formIdPrefix}-setup-heading`}>
            <div className="ff-card-header">
              <h2 id={`${formIdPrefix}-setup-heading`} className="ff-card-title">
                Game &amp; Playtest Setup
              </h2>
              {run && (
                <span className="ff-pill" data-testid="persisted-privacy-badge">
                  Run policy: {run.input.allowCloudFrames ? 'Cloud frames ON' : 'Cloud frames OFF'}
                </span>
              )}
            </div>

            <form className="ff-form" onSubmit={handleStartPlaytest} noValidate>
              <div className="ff-field">
                <label htmlFor={`${formIdPrefix}-game-url`}>Game URL</label>
                <input
                  id={`${formIdPrefix}-game-url`}
                  className="ff-input"
                  name="gameUrl"
                  type="url"
                  placeholder="http://localhost:4173/game.html"
                  value={gameUrl}
                  disabled={isRunning}
                  onChange={(e) => setGameUrl(e.target.value)}
                  required
                />
                <p className="ff-field-hint">
                  Paste a playable localhost or public HTTP/HTTPS browser game URL.
                </p>
              </div>

              <div className="ff-field">
                <label htmlFor={`${formIdPrefix}-instructions`}>
                  Controls &amp; instructions (optional)
                </label>
                <textarea
                  id={`${formIdPrefix}-instructions`}
                  className="ff-textarea"
                  name="instructions"
                  placeholder="Example: Arrow keys move the player tile. Click Help to view rules."
                  value={instructions}
                  disabled={isRunning}
                  onChange={(e) => setInstructions(e.target.value)}
                />
              </div>

              <div className="ff-inline-fields">
                <div className="ff-field">
                  <label htmlFor={`${formIdPrefix}-scored-attempts`}>Scored playtest scenarios</label>
                  <input
                    id={`${formIdPrefix}-scored-attempts`}
                    className="ff-input"
                    name="scoredAttempts"
                    type="number"
                    min={1}
                    max={MAX_RUN_LIMITS.scoredAttempts}
                    step={1}
                    value={scoredAttemptsInput}
                    disabled={isRunning}
                    onChange={(e) => setScoredAttemptsInput(e.target.value)}
                  />
                </div>
              </div>

              <div className="ff-privacy-box" data-testid="cloud-frame-disclosure">
                <label className="ff-checkbox-row" htmlFor={`${formIdPrefix}-allow-cloud`}>
                  <input
                    id={`${formIdPrefix}-allow-cloud`}
                    type="checkbox"
                    checked={allowCloudFrames}
                    disabled={isRunning}
                    onChange={(e) => setAllowCloudFrames(e.target.checked)}
                  />
                  <span>Share selected game frames with Cloud Gemini</span>
                </label>
                <p className="ff-privacy-headline">{cloudPolicy.headline}</p>
                <ul className="ff-privacy-list">
                  <li>{cloudPolicy.playFramesRule}</li>
                  <li>{cloudPolicy.cloudInvestigationRule}</li>
                  <li>{cloudPolicy.videoRule}</li>
                </ul>
              </div>

              {formError && (
                <div className="ff-banner ff-banner-danger" role="alert" data-testid="form-error">
                  <p className="ff-banner-text">{formError}</p>
                </div>
              )}

              <div className="ff-button-row">
                <button
                  type="submit"
                  className="ff-btn ff-btn-primary"
                  disabled={isRunning}
                  data-testid="playtest-button"
                >
                  {isRunning ? 'Playtesting…' : 'Playtest'}
                </button>
                <button
                  type="button"
                  className="ff-btn ff-btn-danger"
                  disabled={!isRunning || isStopping}
                  onClick={handleStop}
                  data-testid="stop-button"
                >
                  {isStopping ? 'Stopping…' : 'Stop'}
                </button>
                {run && (
                  <button
                    type="button"
                    className="ff-btn ff-btn-secondary"
                    onClick={handleDownloadRunJson}
                    data-testid="download-run-json"
                  >
                    Download Run JSON
                  </button>
                )}
              </div>
            </form>
          </section>

          <section
            className="ff-card"
            aria-labelledby={`${formIdPrefix}-progress-heading`}
            data-testid="progress-panel"
          >
            <div className="ff-card-header">
              <h2 id={`${formIdPrefix}-progress-heading`} className="ff-card-title">
                Progress &amp; Inference Source
              </h2>
              <span className={pillClass(deviceView.tone)} data-testid="device-status-badge">
                {deviceView.label}
              </span>
            </div>

            <div className="ff-progress-group">
              <p className="ff-subtitle">{progress.phase.detail}</p>
              <progress
                className="ff-progress-bar"
                max={1}
                value={progress.fraction}
                aria-label="Overall playtest progress"
              />
              {deviceView.progress !== null && deviceStatus?.state === 'downloading' && (
                <progress
                  className="ff-progress-bar"
                  max={1}
                  value={deviceView.progress}
                  aria-label="On-device model download progress"
                  data-testid="device-download-progress"
                />
              )}
              <p className="ff-field-hint">{deviceView.detail}</p>
            </div>

            <div className="ff-metrics-grid">
              <div className="ff-metric">
                <span className="ff-metric-label">Discovery</span>
                <span className="ff-metric-value">
                  {progress.discoveryCompleted} / {progress.discoveryTarget}
                </span>
              </div>
              <div className="ff-metric">
                <span className="ff-metric-label">Scored tests</span>
                <span className="ff-metric-value" data-testid="scored-progress-count">
                  {progress.scoredCompleted} / {progress.scoredTarget}
                </span>
              </div>
              <div className="ff-metric">
                <span className="ff-metric-label">Follow-up</span>
                <span className="ff-metric-value">
                  {progress.followUpCompleted} ({progress.followUpStatus})
                </span>
              </div>
            </div>

            <div
              className="ff-kv-list"
              style={{ marginTop: 12 }}
              data-testid="inference-source-panel"
            >
              <div>
                <strong>Actual inference source (SDK): </strong>
                <span
                  className={pillClass(
                    inferenceSummary.latestTrace?.source === 'device'
                      ? 'success'
                      : inferenceSummary.latestTrace?.source === 'cloud'
                        ? 'active'
                        : 'neutral',
                  )}
                  data-testid="actual-inference-source"
                >
                  {inferenceSummary.sourceLabel}
                </span>
              </div>
              <div className="ff-subtitle">
                Route: <code>{inferenceSummary.routeLabel}</code>
                {inferenceSummary.latestTrace && (
                  <> · Latency: {formatDurationMs(inferenceSummary.latestTrace.durationMs)}</>
                )}{' '}
                · Totals: {inferenceSummary.sourceCounts.device} on-device /{' '}
                {inferenceSummary.sourceCounts.cloud} cloud
              </div>
              {inferenceSummary.fallbackNotice && (
                <div
                  className="ff-banner ff-banner-warning"
                  role="status"
                  data-testid="fallback-notice"
                >
                  <p className="ff-banner-text">{inferenceSummary.fallbackNotice}</p>
                </div>
              )}
            </div>
          </section>

          <section
            className="ff-card"
            aria-labelledby={`${formIdPrefix}-scenario-heading`}
            data-testid="current-scenario-panel"
          >
            <div className="ff-card-header">
              <h2 id={`${formIdPrefix}-scenario-heading`} className="ff-card-title">
                Current Scenario
              </h2>
              {progress.activeScenario && (
                <span className={pillClass(progress.activeScenario.isLive ? 'active' : 'neutral')}>
                  {progress.activeScenario.scenario.kind} {progress.activeScenario.kindIndex}/
                  {progress.activeScenario.kindTotal} · Decisions{' '}
                  {progress.activeScenario.decisions}/{progress.activeScenario.maxDecisions}
                </span>
              )}
            </div>

            {progress.activeScenario ? (
              <div className="ff-kv-list">
                <p className="ff-attempt-desc" data-testid="current-scenario-description">
                  {progress.activeScenario.scenario.description}
                </p>
                <p className="ff-subtitle">
                  <strong>Expected observable outcome:</strong>{' '}
                  {progress.activeScenario.scenario.observableOutcome}
                </p>
                {progress.activeScenario.rationale && (
                  <p className="ff-subtitle">
                    <strong>Cloud follow-up rationale:</strong> {progress.activeScenario.rationale}
                  </p>
                )}
              </div>
            ) : (
              <p className="ff-subtitle">
                No active scenario yet. Discovery and scored scenarios appear here during play.
              </p>
            )}
          </section>

          <section
            className="ff-card"
            aria-labelledby={`${formIdPrefix}-controls-heading`}
            data-testid="learned-controls-panel"
          >
            <div className="ff-card-header">
              <h2 id={`${formIdPrefix}-controls-heading`} className="ff-card-title">
                Learned Controls &amp; Game Knowledge
              </h2>
            </div>

            {run?.knowledge ? (
              <div className="ff-kv-list">
                <div>
                  <strong>Learned controls</strong>
                  {run.knowledge.controls.length > 0 ? (
                    <ul className="ff-tag-list" data-testid="learned-controls-list">
                      {run.knowledge.controls.map((control, idx) => (
                        <li key={idx} className="ff-tag">
                          {control}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="ff-subtitle">No responsive controls confirmed during discovery.</p>
                  )}
                </div>

                {run.knowledge.objectives.length > 0 && (
                  <div>
                    <strong>Objectives</strong>
                    <ul className="ff-tag-list">
                      {run.knowledge.objectives.map((objective, idx) => (
                        <li key={idx} className="ff-tag">
                          {objective}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {run.knowledge.triedPaths.length > 0 && (
                  <div>
                    <strong>Tried discovery paths</strong>
                    <ul className="ff-tag-list">
                      {run.knowledge.triedPaths.map((pathItem, idx) => (
                        <li key={idx} className="ff-tag">
                          {pathItem}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {run.knowledge.limitations.length > 0 && (
                  <div>
                    <strong>Discovery limitations</strong>
                    <ul className="ff-tag-list">
                      {run.knowledge.limitations.map((limitation, idx) => (
                        <li key={idx} className="ff-tag">
                          {limitation}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ) : (
              <p className="ff-subtitle">
                First Five runs two short discovery attempts in fresh browser contexts to learn
                controls and objectives before planning the scored batch.
              </p>
            )}
          </section>
        </div>

        <div className="ff-column">
          <section
            className="ff-card ff-stage-card"
            aria-labelledby={`${formIdPrefix}-viewport-heading`}
            data-testid="latest-frame-panel"
          >
            <div className="ff-card-header">
              <div>
                <h2 id={`${formIdPrefix}-viewport-heading`} className="ff-card-title">
                  Latest Game Frame
                </h2>
                <p className="ff-subtitle">
                  {activeObservation
                    ? `${activeObservation.width}×${activeObservation.height} captured at ${activeObservation.capturedAt}`
                    : 'Visible game frames stream here during discovery, scored play, and follow-up.'}
                </p>
              </div>
              {liveFrameSrc && (
                <a
                  href={liveFrameSrc}
                  download={`${activeObservation?.frameId ?? 'latest-frame'}.jpg`}
                  className="ff-btn ff-btn-secondary ff-btn-small"
                  data-testid="download-latest-frame"
                >
                  Download Frame
                </a>
              )}
            </div>

            <div className="ff-viewport-box">
              {liveFrameSrc ? (
                <img
                  src={liveFrameSrc}
                  alt="Latest captured game viewport frame"
                  data-testid="latest-game-frame-img"
                />
              ) : (
                <div className="ff-empty-stage">
                  Click <strong>Playtest</strong> to launch a fresh game context and view captured
                  frames in real time.
                </div>
              )}
            </div>

            {latestActionEvent && (
              <div className="ff-metrics-grid" style={{ marginTop: 12 }}>
                <div className="ff-metric">
                  <span className="ff-metric-label">Latest input</span>
                  <span className="ff-metric-value">
                    {formatGameAction(latestActionEvent.action)}
                  </span>
                </div>
                <div className="ff-metric">
                  <span className="ff-metric-label">Obs → Input latency</span>
                  <span className="ff-metric-value">
                    {formatDurationMs(latestActionEvent.observationToInputMs)}
                  </span>
                </div>
                <div className="ff-metric">
                  <span className="ff-metric-label">Expected / Observed</span>
                  <span className="ff-metric-value">
                    {latestActionEvent.observedChange ?? latestActionEvent.expectedChange}
                  </span>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      {(run?.report || activeReplay) && (
        <section
          className="ff-card"
          aria-labelledby={`${formIdPrefix}-report-heading`}
          data-testid="consolidated-report-section"
        >
          <div className="ff-card-header">
            <div>
              <h2 id={`${formIdPrefix}-report-heading`} className="ff-card-title">
                Consolidated Playtest Report
              </h2>
              {run?.report && (
                <p className="ff-subtitle">
                  Synthesized via Cloud ({run.report.inference.model ?? 'Gemini'}) in{' '}
                  {formatDurationMs(run.report.inference.durationMs)} · Coverage:{' '}
                  {run.report.coverage.discoveryAttempts} discovery,{' '}
                  {run.report.coverage.scoredAttempts} scored,{' '}
                  {run.report.coverage.followUpAttempts} follow-up
                </p>
              )}
            </div>
            {run?.report && (
              <div className="ff-tag-list">
                {Object.entries(run.report.coverage.stopReasons).map(([reason, count]) => (
                  <span key={reason} className="ff-pill">
                    {formatStopReason(reason as Parameters<typeof formatStopReason>[0])}: {count}
                  </span>
                ))}
              </div>
            )}
          </div>

          {run?.report && (
            <p style={{ margin: '0 0 12px', fontSize: 14.5 }} data-testid="report-summary">
              {run.report.summary}
            </p>
          )}

          <div className="ff-report-grid">
            <div className="ff-finding-list">
              {run?.report && run.report.findings.length === 0 && (
                <div className="ff-finding-card" data-testid="empty-findings">
                  <span className="ff-pill ff-pill-success">0 confirmed defects</span>
                  <div className="ff-finding-title">No reproducible defects found</div>
                  <div className="ff-finding-desc">
                    All scored scenarios completed without reproducible unexpected behavior.
                    Ordinary game losses and unconfirmed observations are listed in the individual
                    playtest records below rather than claimed as defects.
                  </div>
                </div>
              )}

              {selectableFindings.map((entry) => {
                const isSelected = selectedFindingKey === entry.key;
                return (
                  <div
                    key={entry.key}
                    className={`ff-finding-card${isSelected ? ' ff-finding-card-selected' : ''}`}
                    data-testid={
                      entry.category === 'finding'
                        ? `finding-card-${entry.index}`
                        : `lead-card-${entry.index}`
                    }
                  >
                    <button
                      type="button"
                      className="ff-finding-trigger"
                      aria-pressed={isSelected}
                      onClick={() => handleSelectFinding(entry.key)}
                      data-testid={
                        entry.category === 'finding'
                          ? `select-finding-${entry.index}`
                          : `select-lead-${entry.index}`
                      }
                    >
                      <span
                        className={pillClass(entry.category === 'finding' ? 'danger' : 'warning')}
                      >
                        {entry.category === 'finding'
                          ? `Finding #${entry.index}`
                          : `One-off Lead #${entry.index}`}
                      </span>
                      <span className="ff-finding-title">{entry.finding.title}</span>
                      <span className="ff-finding-desc">{entry.finding.description}</span>
                    </button>

                    <div className="ff-citation-row">
                      {entry.citations.map((citation) => {
                        const activeCitation = selectedEventId === citation.eventId;
                        return (
                          <button
                            key={citation.eventId}
                            type="button"
                            className={`ff-btn ff-btn-small ${
                              activeCitation ? 'ff-btn-primary' : 'ff-btn-secondary'
                            }`}
                            aria-pressed={activeCitation}
                            disabled={!citation.replay}
                            onClick={() => selectCitation(entry.key, citation.eventId)}
                            data-testid={`citation-${citation.eventId}`}
                          >
                            Replay #{citation.index}
                            {citation.replay
                              ? ` (${formatVideoOffset(citation.replay.event.videoOffsetMs)})`
                              : ' (unavailable)'}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}

              {run?.report && run.report.limitations.length > 0 && (
                <div className="ff-finding-card" data-testid="report-limitations">
                  <div className="ff-finding-title">Tester Limitations</div>
                  <ul className="ff-privacy-list">
                    {run.report.limitations.map((limitation, idx) => (
                      <li key={idx}>{limitation}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <div className="ff-replay-panel" data-testid="evidence-replay-panel">
              {activeReplay ? (
                <>
                  <div className="ff-card-header" style={{ marginBottom: 0 }}>
                    <div>
                      <h3 className="ff-card-title">
                        Cited Evidence Replay ({activeReplay.attemptId})
                      </h3>
                      <p className="ff-subtitle" data-testid="replay-action-summary">
                        {formatGameAction(activeReplay.event.action)} · Offset{' '}
                        {formatVideoOffset(activeReplay.event.videoOffsetMs)} · SDK source:{' '}
                        {activeReplay.event.inference.source} · Latency:{' '}
                        {formatDurationMs(activeReplay.event.observationToInputMs)}
                      </p>
                    </div>
                    <span
                      className="ff-pill ff-pill-active"
                      data-testid="replay-seek-badge"
                      data-offset-ms={activeReplay.event.videoOffsetMs}
                      data-seeked-ms={seekedOffsetMs ?? ''}
                    >
                      Seek @ {(activeReplay.event.videoOffsetMs / 1_000).toFixed(2)}s
                    </span>
                  </div>

                  <div className="ff-video-wrap">
                    {matchedReplayMedia ? (
                      <video
                        key={matchedReplayMedia.videoId}
                        ref={videoRef}
                        src={matchedReplayMedia.videoUrl}
                        controls
                        playsInline
                        preload="metadata"
                        onLoadedMetadata={handleVideoLoadedMetadata}
                        data-testid="replay-video"
                        data-video-id={activeReplay.video.id}
                        data-target-offset-ms={activeReplay.event.videoOffsetMs}
                      />
                    ) : (
                      <div className="ff-empty-stage">
                        Recording URL requires the local evidence reader (`{activeReplay.video.id}`).
                      </div>
                    )}
                  </div>

                  <div className="ff-frames-pair">
                    <figure className="ff-frame-figure" data-testid="replay-before-frame">
                      {matchedReplayMedia ? (
                        <img
                          src={matchedReplayMedia.beforeUrl}
                          alt={`Frame before ${formatGameAction(activeReplay.event.action)}`}
                          data-testid="replay-before-img"
                        />
                      ) : (
                        <div className="ff-empty-stage">Before frame ({activeReplay.before.id})</div>
                      )}
                      <figcaption className="ff-frame-caption">
                        <strong>Before Cited Action</strong>
                        <span>Expected: {activeReplay.event.expectedChange}</span>
                      </figcaption>
                    </figure>

                    <figure className="ff-frame-figure" data-testid="replay-after-frame">
                      {matchedReplayMedia ? (
                        <img
                          src={matchedReplayMedia.afterUrl}
                          alt={`Frame after ${formatGameAction(activeReplay.event.action)}`}
                          data-testid="replay-after-img"
                        />
                      ) : (
                        <div className="ff-empty-stage">After frame ({activeReplay.after.id})</div>
                      )}
                      <figcaption className="ff-frame-caption">
                        <strong>After Cited Action</strong>
                        <span>
                          Observed:{' '}
                          {activeReplay.event.observedChange ?? 'No observed change recorded.'}
                        </span>
                      </figcaption>
                    </figure>
                  </div>

                  <div className="ff-button-row">
                    {matchedReplayMedia && (
                      <a
                        href={matchedReplayMedia.videoUrl}
                        download={`${activeReplay.video.id}.${
                          activeReplay.video.mimeType === 'video/mp4' ? 'mp4' : 'webm'
                        }`}
                        className="ff-btn ff-btn-secondary ff-btn-small"
                        data-testid="download-replay-video"
                      >
                        Download Recording
                      </a>
                    )}
                    {matchedReplayMedia && (
                      <a
                        href={matchedReplayMedia.beforeUrl}
                        download={`${activeReplay.before.id}.${
                          activeReplay.before.mimeType === 'image/png' ? 'png' : 'jpg'
                        }`}
                        className="ff-btn ff-btn-secondary ff-btn-small"
                        data-testid="download-before-frame"
                      >
                        Download Before Frame
                      </a>
                    )}
                    {matchedReplayMedia && (
                      <a
                        href={matchedReplayMedia.afterUrl}
                        download={`${activeReplay.after.id}.${
                          activeReplay.after.mimeType === 'image/png' ? 'png' : 'jpg'
                        }`}
                        className="ff-btn ff-btn-secondary ff-btn-small"
                        data-testid="download-after-frame"
                      >
                        Download After Frame
                      </a>
                    )}
                  </div>
                </>
              ) : (
                <div className="ff-empty-stage">
                  Select a finding or cited action to seek its local attempt recording and inspect
                  the paired before/after frames.
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      <section
        className="ff-card"
        aria-labelledby={`${formIdPrefix}-attempts-heading`}
        data-testid="attempts-section"
      >
        <div className="ff-card-header">
          <div>
            <h2 id={`${formIdPrefix}-attempts-heading`} className="ff-card-title">
              Individual Playtest Scenarios &amp; Observed Outcomes
            </h2>
            <p className="ff-subtitle">
              Every discovery, scored, and follow-up test ran in a fresh browser context.
            </p>
          </div>

          {attemptRows.length > 0 && (
            <div className="ff-filter-tabs" role="group" aria-label="Filter attempts by kind">
              {(['all', 'scored', 'follow-up', 'discovery'] as const).map((filterKey) => {
                const count =
                  filterKey === 'all'
                    ? attemptRows.length
                    : attemptRows.filter((r) => r.kind === filterKey).length;
                return (
                  <button
                    key={filterKey}
                    type="button"
                    className={`ff-btn ff-btn-small ${
                      attemptFilter === filterKey ? 'ff-btn-primary' : 'ff-btn-secondary'
                    }`}
                    aria-pressed={attemptFilter === filterKey}
                    onClick={() => setAttemptFilter(filterKey)}
                  >
                    {filterKey === 'all'
                      ? `All (${count})`
                      : filterKey === 'scored'
                        ? `Scored (${count})`
                        : filterKey === 'follow-up'
                          ? `Follow-up (${count})`
                          : `Discovery (${count})`}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {filteredAttempts.length > 0 ? (
          <div className="ff-attempts-list">
            {filteredAttempts.map((row) => {
              const videoDownloadUrl = row.videoEvidence
                ? attemptVideoUrls[row.videoEvidence.id]
                : undefined;
              return (
                <article
                  key={row.attempt.id}
                  className="ff-attempt-item"
                  data-testid={`attempt-row-${row.attempt.id}`}
                >
                  <div className="ff-attempt-top">
                    <div className="ff-button-row">
                      <span className="ff-pill">{row.kindLabel}</span>
                      <span className={pillClass(stopReasonTone(row.stopReason))}>
                        {formatStopReason(row.stopReason)}
                      </span>
                      <span className="ff-pill">Decisions: {row.decisions}</span>
                      {row.inferenceSource && (
                        <span className="ff-pill">SDK source: {row.inferenceSource}</span>
                      )}
                    </div>

                    <div className="ff-button-row">
                      {row.replayEvents.map((replay, idx) => (
                        <button
                          key={replay.event.id}
                          type="button"
                          className="ff-btn ff-btn-secondary ff-btn-small"
                          onClick={() => selectCitation(null, replay.event.id)}
                          data-testid={`inspect-attempt-event-${replay.event.id}`}
                        >
                          Replay action #{idx + 1} (
                          {(replay.event.videoOffsetMs / 1_000).toFixed(2)}s)
                        </button>
                      ))}
                      {row.videoEvidence && videoDownloadUrl && (
                        <a
                          href={videoDownloadUrl}
                          download={`${row.videoEvidence.id}.${
                            row.videoEvidence.mimeType === 'video/mp4' ? 'mp4' : 'webm'
                          }`}
                          className="ff-btn ff-btn-secondary ff-btn-small"
                          data-testid={`download-attempt-video-${row.attempt.id}`}
                        >
                          Download video
                        </a>
                      )}
                    </div>
                  </div>

                  <p className="ff-attempt-desc">{row.description}</p>
                  <p className="ff-subtitle">
                    <strong>Target observable outcome:</strong> {row.observableOutcome}
                  </p>
                  <p className="ff-attempt-outcome">
                    <strong>Observed outcome:</strong> {row.observedOutcome}
                  </p>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="ff-subtitle" data-testid="empty-attempts">
            {run
              ? 'No playtest attempts match the selected filter yet.'
              : 'Completed and in-progress playtest descriptions and observed outcomes will appear here beneath the report.'}
          </p>
        )}
      </section>
    </div>
  );
}
