import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  DEFAULT_ALLOW_CLOUD_FRAMES,
  DEFAULT_MANUAL_CONCURRENCY,
  DEFAULT_RUN_LIMITS,
  MAX_RUN_LIMITS,
  MAX_INSTRUCTION_LENGTH,
  normalizeRunInput, summarizeRun,
} from '../contracts/index.ts';
import type {
  AttemptId, Demonstration, RunInput,
  CapturedObservation,
  DeviceStatus,
  EvidenceReader,
  InferenceTrace,
  RunId, RunMetrics,
  RunRecord, RunSummary,
} from '../contracts/index.ts';
import {
  describeCloudFramePolicy,
  describeDeviceStatus,
  deriveInferenceSummary,
  deriveLatestStoredFrame,
  deriveRetryState,
  deriveRunProgress,
  formatDurationMs,
  formatGameAction,
  formatStopReason,
} from './view-model.ts';
import type { ControllerRunStore } from './bridge.ts';
import type { ControllerPlaytestService } from './service.ts';
import { DemonstrationPanel } from './Demonstration.tsx';
import { recordingEstimate } from './metrics.ts';
import { RunMetricsScreen } from './RunMetrics.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { RunHistory, savedRunStatus } from './RunHistory.tsx';
import { LiveSessions } from './LiveSessions.tsx';
import { PortableTest } from './PortableTest.tsx';
import { Findings, RecordedAttempts, RoundResults, StudyResults } from './RunEvidence.tsx';

export interface ControllerAppProps {
  service?: ControllerPlaytestService | null;
  store?: ControllerRunStore | null;
  evidence?: EvidenceReader | null;
  initialRun?: RunRecord | null;
  serviceError?: string | null;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && (error.name === 'AbortError' || /abort|cancel/i.test(error.message)))
  );
}

type HistoryEntry = RunSummary & { checkpoint?: RunRecord };

function historyEntry(run: RunRecord, store: ControllerRunStore | null): HistoryEntry {
  return store?.listRunSummaries ? summarizeRun(run) : { ...summarizeRun(run), checkpoint: run };
}

async function listHistory(store: ControllerRunStore): Promise<HistoryEntry[]> {
  if (store.listRunSummaries) return store.listRunSummaries();
  return (await store.listRuns()).map(run => historyEntry(run, store));
}

function upsertSavedRun(list: readonly HistoryEntry[], updated: HistoryEntry): HistoryEntry[] {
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
    () => initialRun ? initialRun.input.allowCloudFrames === true : DEFAULT_ALLOW_CLOUD_FRAMES,
  );
  const [allowCloudText, setAllowCloudText] = useState(initialRun?.input.allowCloudText !== false);
  const [decisionRate, setDecisionRate] = useState(initialRun?.input.decisionIntervalMs?.toString() ?? '500');
  const decisionIntervalMs = service?.decisionsEnabled && allowCloudFrames && allowCloudText && decisionRate !== 'off'
    ? decisionRate === '1000' ? 1000 : 500 : undefined;
  const [sound, setSound] = useState(initialRun?.input.sound ?? true);
  const [soundPending, setSoundPending] = useState(false);
  const [soundError, setSoundError] = useState<string | null>(null);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const finishRef = useRef<AbortController | null>(null);
  const [study, setStudy] = useState<boolean>(!!initialRun?.input.portable);
  const [assignment, setAssignment] = useState(initialRun?.input.portable);
  const [progression, setProgression] = useState(initialRun ? initialRun.input.mode === 'progression' : true);
  const [scoredAttemptsInput, setScoredAttemptsInput] = useState<string>(
    () => String(initialRun?.limits.scoredAttempts ?? DEFAULT_RUN_LIMITS.scoredAttempts),
  );
  const [followUpLimit, setFollowUpLimit] = useState(String(DEFAULT_RUN_LIMITS.maxFollowUps));

  const [autoConcurrency, setAutoConcurrency] = useState(typeof initialRun?.limits.concurrency !== 'number');
  const [manualLimit, setManualLimit] = useState(String(
    typeof initialRun?.limits.concurrency === 'number' ? initialRun.limits.concurrency : DEFAULT_MANUAL_CONCURRENCY,
  ));

  const [run, setRun] = useState<RunRecord | null>(initialRun);
  const [savedRuns, setSavedRuns] = useState<HistoryEntry[]>(() => (initialRun ? [historyEntry(initialRun, store)] : []));
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(Boolean(store));
  const [historyLoadError, setHistoryLoadError] = useState<string | null>(null);
  const [historyRequest, setHistoryRequest] = useState(0);
  const [teachingInput, setTeachingInput] = useState<RunInput | null>(null);
  const [showMetrics, setShowMetrics] = useState(false);
  const [metrics, setMetrics] = useState<RunMetrics>();
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [isStopping, setIsStopping] = useState<boolean>(false);
  const [formError, setFormError] = useState<{ field: string; message: string } | null>(null);
  const errorFor = (field: string) => formError?.field === field &&
    <p role="alert" className="ff-error" data-testid="form-error">{formError.message}</p>;
  const [actionError, setActionError] = useState<string | null>(null);

  const [deviceStatus, setDeviceStatus] = useState<DeviceStatus | null>(null);
  const [liveFrame, setLiveFrame] = useState<CapturedObservation | null>(null);
  const [sessionFrames, setSessionFrames] = useState(new Map<AttemptId, CapturedObservation>());
  const [liveTrace, setLiveTrace] = useState<InferenceTrace | null>(null);
  const [storedFrameUrl, setStoredFrameUrl] = useState<string | null>(null);

  const [attemptsOpen, setAttemptsOpen] = useState(false);
  const urlRef = useRef<HTMLInputElement>(null);
  const settingsRef = useRef<HTMLDetailsElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const navigation = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const setupFailed = run?.failure?.stage === 'setup' && !run.attempts.length;
  const screen = isRunning ? 'live' : run && !setupFailed ? 'review' : 'setup';
  const destination = screen === 'review' ? run?.id : screen;
  useEffect(() => {
    const target = destination === 'setup' ? urlRef.current : headingRef.current;
    target?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [destination]);

  // Load saved runs from RunStore on mount (and honor ?runId=... if supplied).
  useEffect(() => {
    if (!store) return;
    const initialNavigation = navigation.current;
    let cancelled = false;
    void (async () => {
      try {
        const listed = await listHistory(store);
        if (cancelled) return;
        setHistoryLoading(false);
        setHistoryLoadError(null);
        setSavedRuns((prev) => {
          const merged = new Map(listed.map(item => [item.id, item]));
          for (const existing of prev) {
            const listedItem = merged.get(existing.id);
            if (!listedItem || existing.revision > listedItem.revision) merged.set(existing.id, existing);
          }
          return [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        });

        if (!initialRun && historyRequest === 0 && typeof window !== 'undefined') {
          const params = new URLSearchParams(window.location.search);
          const requestedRunId = params.get('runId');
          if (requestedRunId && requestedRunId.startsWith('run_')) {
            const loaded = await store.loadRun(requestedRunId as RunId);
            if (!cancelled && loaded && navigation.current === initialNavigation) {
              applyLoadedRun(loaded);
            }
          }
        }
      } catch {
        if (!cancelled) {
          setHistoryLoading(false);
          setHistoryLoadError('Could not load run history.');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [store, initialRun, historyRequest]);

  function applyLoadedRun(loaded: RunRecord): void {
    setShowMetrics(false);
    setMetrics(undefined);
    setRun(loaded);
    setStudy(!!loaded.input.portable);
    setAssignment(loaded.input.portable);
    setGameUrl(loaded.input.gameUrl);
    setSound(loaded.input.sound ?? true);
    setProgression(!!loaded.input.portable || loaded.input.mode === 'progression');
    setInstructions(loaded.input.instructions ?? '');
    setAllowCloudFrames(loaded.input.allowCloudFrames === true);
    setAllowCloudText(loaded.input.allowCloudText !== false);
    setDecisionRate(loaded.input.decisionIntervalMs?.toString() ?? 'off');
    setScoredAttemptsInput(String(loaded.limits.scoredAttempts));
    setAutoConcurrency(typeof loaded.limits.concurrency !== 'number');
    setManualLimit(String(typeof loaded.limits.concurrency === 'number'
      ? loaded.limits.concurrency : DEFAULT_MANUAL_CONCURRENCY));
    setLiveFrame(null);
    setLiveTrace(null);
    setFormError(null);
    setActionError(null);
    setDeviceStatus(null);
    setAttemptsOpen(false);
  }

  const cloudPolicy = useMemo(
    () => describeCloudFramePolicy(allowCloudFrames, decisionIntervalMs, allowCloudText),
    [allowCloudFrames, decisionIntervalMs, allowCloudText],
  );
  const progress = useMemo(() => deriveRunProgress(run), [run]);
  const deviceView = useMemo(() => describeDeviceStatus(deviceStatus), [deviceStatus]);
  const inferenceSummary = useMemo(
    () => deriveInferenceSummary(run, liveTrace, deviceStatus, allowCloudFrames, allowCloudText),
    [run, liveTrace, deviceStatus, allowCloudFrames, allowCloudText],
  );
  const latestStoredFrame = useMemo(() => deriveLatestStoredFrame(run), [run]);
  const retryState = useMemo(() => deriveRetryState(run, isRunning), [run, isRunning]);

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

  function recordCheckpoint(checkpoint: RunRecord) {
    setRun(checkpoint);
    setSavedRuns(prev => upsertSavedRun(prev, historyEntry(checkpoint, store)));
    const active = new Set(checkpoint.attempts.filter(attempt => !attempt.outcome).map(attempt => attempt.id));
    setSessionFrames(prev => new Map([...prev].filter(([id]) => active.has(id))));
  }

  function recordFrame(frame: CapturedObservation) {
    setLiveFrame(frame);
    setSessionFrames(prev => new Map(prev).set(frame.evidence.attemptId, frame));
  }

  function handleSetupSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (isRunning) return;

    setFormError(null);
    setActionError(null);

    const parsedBudget = Number(scoredAttemptsInput);
    if (!Number.isInteger(parsedBudget) || parsedBudget < 1 || parsedBudget > MAX_RUN_LIMITS.scoredAttempts) {
      if (settingsRef.current) settingsRef.current.open = true;
      setFormError({ field: 'scoredAttempts', message: `Scenarios must be a whole number between 1 and ${MAX_RUN_LIMITS.scoredAttempts}.` });
      return;
    }
    const maxFollowUps = allowCloudText ? Number(followUpLimit) : 0;
    if ((allowCloudText && !followUpLimit.trim()) || !Number.isInteger(maxFollowUps) || maxFollowUps < 0 || maxFollowUps > MAX_RUN_LIMITS.maxFollowUps) {
      if (settingsRef.current) settingsRef.current.open = true;
      setFormError({ field: 'maxFollowUps', message: `Maximum follow-ups must be a whole number between 0 and ${MAX_RUN_LIMITS.maxFollowUps}.` });
      return;
    }

    const concurrency = autoConcurrency ? 'auto' : Number(manualLimit);
    if (typeof concurrency === 'number' && (!Number.isSafeInteger(concurrency) || concurrency < 1)) {
      if (settingsRef.current) settingsRef.current.open = true;
      setFormError({ field: 'concurrency', message: 'Maximum concurrent plays must be a positive whole number.' });
      return;
    }

    let normalized: ReturnType<typeof normalizeRunInput>;
    try {
      normalized = normalizeRunInput({
        gameUrl,
        ...(instructions.trim() ? { instructions } : {}),
        allowCloudFrames, allowCloudText, sound, ...(decisionIntervalMs && { decisionIntervalMs }),
        mode: progression ? 'progression' : 'scenarios',
        limits: { scoredAttempts: parsedBudget, concurrency, maxFollowUps },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Enter a valid HTTP or HTTPS game URL.';
      setFormError({ field: 'url', message });
      return;
    }

    if (!service) {
      setActionError(
        serviceError ??
          'Playtest orchestration service is not connected. Launch First Five through the local Chrome runner.',
      );
      return;
    }

    const input = { ...normalized.input, limits: normalized.limits };
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (!(submitter instanceof HTMLButtonElement) || submitter.value !== 'demonstrate') {
      startPlaytest(input, setupFailed && gameUrl === run?.input.gameUrl ? run.demonstration : undefined);
      return;
    }
    if (!service.teaching) {
      setActionError('The demonstration recorder is unavailable. Restart First Five with npm start.');
      return;
    }
    navigation.current++;
    setTeachingInput(input);
  }

  function startPlaytest(input: RunInput, demonstration?: Demonstration) {
    if (!service) return;
    setSound(input.sound ?? true);
    setSoundPending(false);
    setSoundError(null);
    setTeachingInput(null);
    setSessionFrames(new Map());
    const controller = new AbortController();
    abortRef.current = controller;
    const finish = new AbortController();
    finishRef.current = finish;
    setFinishing(false);
    setIsRunning(true);
    setIsStopping(false);
    setDeviceStatus({ state: 'checking' });
    setLiveFrame(null);
    setLiveTrace(null);
    setAttemptsOpen(false);
    navigation.current++;
    setShowMetrics(false);
    setMetrics(undefined);
    setRun(null);

    // Invoke service.start synchronously inside the submit gesture so Chrome
    // preserves transient user activation for on-device Gemini Nano preparation.
    const runPromise = service.start(
      input,
      {
        ...(demonstration ? { demonstration } : {}),
        signal: controller.signal, finishEarly: finish.signal,
        onCheckpoint: recordCheckpoint,
        onProgress: (update) => {
          if (update.metrics) setMetrics(update.metrics);
          if (update.device) setDeviceStatus(update.device);
          if (update.latestFrame) recordFrame(update.latestFrame);
          if (update.inference) setLiveTrace(update.inference);
        },
      },
    );

    void runPromise
      .then((finalRun) => {
        setRun(finalRun);
        setSavedRuns((prev) => upsertSavedRun(prev, historyEntry(finalRun, store)));
      })
      .catch(async (error) => {
        if (!isAbortError(error)) {
          setActionError(error instanceof Error ? error.message : String(error));
        }
        if (store) {
          try {
            const listed = await listHistory(store);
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
        setConfirmFinish(false);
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

  async function toggleGameSound() {
    const active = abortRef.current;
    if (!active || !run || !service?.setGameMuted || soundPending) return;
    setSoundPending(true);
    setSoundError(null);
    try {
      await service.setGameMuted(run.id, sound);
      if (abortRef.current === active) setSound(!sound);
    } catch {
      if (abortRef.current === active) setSoundError('Could not change game sound. Try again.');
    } finally {
      if (abortRef.current === active) setSoundPending(false);
    }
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
    setSound(run.input.sound ?? true);
    setSoundPending(false);
    setSoundError(null);
    setSessionFrames(new Map());
    const controller = new AbortController();
    abortRef.current = controller;
    const finish = new AbortController();
    finishRef.current = finish;
    setFinishing(false);
    setIsRunning(true);
    setIsStopping(false);

    void service
      .retryReport(run.id, {
        signal: controller.signal, finishEarly: finish.signal,
        onCheckpoint: recordCheckpoint,
        onProgress: (update) => {
          if (update.metrics) setMetrics(update.metrics);
          if (update.device) setDeviceStatus(update.device);
          if (update.latestFrame) recordFrame(update.latestFrame);
          if (update.inference) setLiveTrace(update.inference);
        },
      }, run)
      .then((finalRun) => {
        setRun(finalRun);
        setSavedRuns((prev) => upsertSavedRun(prev, historyEntry(finalRun, store)));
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
        setConfirmFinish(false);
        setIsRunning(false);
        setIsStopping(false);
      });
  }

  async function handleSelectSavedRun(runIdValue: string): Promise<void> {
    const request = ++navigation.current;
    if (!runIdValue) {
      setShowMetrics(false);
      setMetrics(undefined);
      setRun(null);
      setStudy(false);
      setAssignment(undefined);
      if (run?.input.portable) setScoredAttemptsInput(String(DEFAULT_RUN_LIMITS.scoredAttempts));
      setProgression(true);
      setDeviceStatus(null);
      setLiveFrame(null);
      setLiveTrace(null);
      setActionError(null);
      setFormError(null);
      setAttemptsOpen(false);
      setAllowCloudFrames(DEFAULT_ALLOW_CLOUD_FRAMES);
      setAllowCloudText(true);
      setDecisionRate('500');
      return;
    }
    const targetId = runIdValue as RunId;
    if (store) {
      try {
        const loaded = await store.loadRun(targetId);
        if (request !== navigation.current) return;
        if (loaded) {
          applyLoadedRun(loaded);
          return;
        }
      } catch (error) {
        if (request !== navigation.current) return;
        setActionError(error instanceof Error ? error.message : String(error));
        return;
      }
    }
    const fallback = savedRuns.find((item) => item.id === targetId);
    if (fallback?.checkpoint) applyLoadedRun(fallback.checkpoint);
    else setActionError('This saved run is no longer available.');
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
  const frameAttemptId = liveFrame?.evidence.attemptId ?? latestStoredFrame?.attemptId;
  const frameAttempt = run?.attempts.find(attempt => attempt.id === frameAttemptId);
  const latestActionEvent = frameAttempt?.events.findLast(event => event.afterObservationId === activeObservation?.id);
  const activeCount = run?.attempts.filter(attempt => !attempt.outcome).length ?? 0;
  const scoredQueue = run?.phase === 'scored';
  const queued = Math.max(0, progress.scoredTarget - progress.scoredCompleted - activeCount);

  const scenario = progress.activeScenario;
  const playing = run?.phase === 'discovery' || run?.phase === 'scored' || run?.phase === 'follow-up';
  const phaseLabel = isRunning && (!run || run.failure) ? 'Preparing playtest' : progress.phase.label;
  const liveTitles = {
    setup: 'Preparing the playtest', discovery: 'Learning the controls',
    planning: 'Planning scenarios', scored: 'Testing the game',
    investigating: 'Reviewing the attempts', 'follow-up': 'Checking a follow-up',
    reporting: 'Writing the report', completed: 'Finishing the report',
    stopped: 'Stopping the playtest', failed: 'Resuming the playtest',
  };
  const title = showMetrics && run ? 'Run metrics' : screen === 'setup' ? (study ? 'Portable test' : 'New playtest')
    : screen === 'live' ? (playing && scenario?.isLive && !scoredQueue ? scenario.scenario.description : liveTitles[run?.phase ?? 'setup'])
    : run?.report ? 'Playtest report'
    : run?.phase === 'completed' ? 'Playtest results'
    : run?.phase === 'stopped' ? 'Playtest stopped'
    : run?.phase === 'failed' ? (retryState.canRetry ? 'Report interrupted' : 'Playtest failed')
    : 'Saved playtest';
  const knowledge = run?.knowledge;
  const report = run?.report;
  const game = run?.input.gameUrl ?? gameUrl;
  const deleteRuns = store?.deleteRuns?.bind(store);
  const liveSoundControl = isRunning && run && run.phase !== 'reporting' && service?.setGameMuted && <>
    <button type="button" disabled={soundPending} onClick={() => void toggleGameSound()}>
      {sound ? 'Mute all games' : 'Unmute all games'}
    </button>
    {soundError && <span role="alert">{soundError}</span>}
  </>;

  return (
    <div className="ff-shell">
      <header className="ff-header">
        <span className="ff-brand"><span className="ff-mark" aria-hidden="true" />First Five <span className="ff-brand-badge">Engine</span></span>
        {screen !== 'live' && !teachingInput && <div className="ff-actions">
          {savedRuns.length > 0 && (
            <label className="ff-history">Recent runs
              <span className="ff-select-wrap">
                <select className="ff-select" aria-label="Recent runs" value={run?.id ?? ''}
                  onChange={e => void handleSelectSavedRun(e.target.value)}>
                  <option value="">Choose a run</option>
                  {savedRuns.map(saved => <option key={saved.id} value={saved.id}>
                    {saved.gameUrl} · {savedRunStatus(saved)} · {new Date(saved.updatedAt).toLocaleString()}
                  </option>)}
                </select>
                <span className="ff-select-arrow" aria-hidden="true" />
              </span>
            </label>
          )}
          {screen === 'setup' && <button type="button" onClick={() => {
            setStudy(!study);
            setFormError(null);
            setActionError(null);
            requestAnimationFrame(() => urlRef.current?.focus());
          }}>{study ? 'Standard playtest' : 'Portable test'}</button>}
          {deleteRuns && <button type="button" aria-haspopup="dialog" onClick={() => {
            navigation.current++;
            setHistoryOpen(true);
          }}>Manage history</button>}
          {run && <button type="button" onClick={() => void handleSelectSavedRun('')}>New playtest</button>}
        </div>}
      </header>

      {historyOpen && deleteRuns && <RunHistory runs={savedRuns} loading={historyLoading} loadError={historyLoadError}
        onClose={() => setHistoryOpen(false)} onRetry={() => {
          setHistoryLoading(true);
          setHistoryRequest(value => value + 1);
        }} onDelete={async ids => {
          const pending = await deleteRuns(ids);
          const deleted = new Set(ids);
          setSavedRuns(list => list.filter(item => !deleted.has(item.id)));
          if (run && deleted.has(run.id)) await handleSelectSavedRun('');
          return pending;
        }} />}
      <main className={`ff-focus ff-${teachingInput ? 'demonstration' : screen}${screen === 'setup' && !teachingInput && !study ? ' ff-standard' : ''}`} key={destination}>
        {screen !== 'setup' && <div className="ff-context">
          <span className="ff-status" role="status" data-testid="run-phase-badge">{phaseLabel}</span>
          <span>{game}</span>
        </div>}
        {run && !setupFailed && <nav className="ff-run-nav" aria-label="Run views">
          <button type="button" aria-pressed={!showMetrics} onClick={() => setShowMetrics(false)}>{isRunning ? 'Live play' : 'Overview'}</button>
          <button type="button" aria-pressed={showMetrics} onClick={() => setShowMetrics(true)}>Metrics</button>
        </nav>}
        {!teachingInput && (screen !== 'setup' || study) && <div className="ff-title-row">
          <h1 ref={headingRef} tabIndex={-1} data-testid={isRunning && scenario?.isLive && !scoredQueue ? 'current-scenario-description' : undefined}>{title}</h1>
          {screen === 'review' && run?.input.portable && <button type="button" onClick={() => {
            navigation.current++;
            setAssignment(run.input.portable);
            setStudy(true);
            setRun(null);
            setShowMetrics(false);
            setActionError(null);
            setGameUrl(run.input.gameUrl);
          }}>Retest</button>}
          {isRunning && <div className="ff-actions">
            {liveSoundControl}
            {run && !run.input.portable && allowCloudText && (playing || run.phase === 'planning' || run.phase === 'investigating') && <button type="button" disabled={finishing || isStopping}
              onClick={() => setConfirmFinish(true)}>{finishing ? 'Finishing…' : 'Finish and report'}</button>}
            <button type="button" className="ff-stop" disabled={isStopping}
            onClick={handleStop} data-testid="stop-button">{isStopping ? 'Stopping…' : 'Stop'}</button></div>}
        </div>}
        {confirmFinish && isRunning && <ConfirmDialog title="Finish this playtest early?" confirm="Finish and report" cancel="Keep playing"
          onCancel={() => setConfirmFinish(false)} onConfirm={() => {
            setConfirmFinish(false); setFinishing(true); finishRef.current?.abort();
          }}>{'Active sessions will stop. Cloud Gemini will report on the gameplay recorded so far. ' +
            (allowCloudFrames ? 'Selected frames may be shared.' : 'Only text summaries will be shared.')}</ConfirmDialog>}
        {isRunning && run && recordingEstimate(run, metrics?.availableBytes)?.low &&
          <p role="alert">Recordings may exceed free disk space. Free up space or stop early to save the current evidence.</p>}
        {showMetrics && run ? <RunMetricsScreen run={run} live={isRunning} metrics={isRunning ? metrics ?? run.metrics : run.metrics} /> : <>
        {teachingInput && service?.teaching && <DemonstrationPanel service={service.teaching} input={teachingInput}
          onEditInstructions={value => setTeachingInput({ ...teachingInput, instructions: value })}
          onCancel={() => { setTeachingInput(null); requestAnimationFrame(() => urlRef.current?.focus()); }}
          onStart={lesson => startPlaytest(teachingInput, lesson)} />}

        {screen === 'setup' && !teachingInput && study && (
          <PortableTest initial={assignment} gameUrl={gameUrl} urlRef={urlRef} onUrl={setGameUrl}
            decisions={!!service?.decisionsEnabled} onStart={input => {
              if (!service) {
                setActionError(serviceError ?? 'Launch First Five through the local Chrome runner.');
                return;
              }
              setActionError(null);
              setAssignment(input.portable);
              setAllowCloudFrames(!!input.allowCloudFrames);
              setAllowCloudText(!!input.allowCloudText);
              startPlaytest(input);
            }} />
        )}
        {screen === 'setup' && !teachingInput && !study && (
          <form onSubmit={handleSetupSubmit} onChange={() => setFormError(null)} noValidate className="ff-stack">
            <section className="ff-launch">
              <h1 ref={headingRef} tabIndex={-1}>{title}</h1>
              <label htmlFor={formIdPrefix + '-url'}>Game URL</label>
              <div className="ff-entry">
                <input ref={urlRef} id={formIdPrefix + '-url'} name="gameUrl" type="url" placeholder="https://your-game.example"
                  autoComplete="url" spellCheck={false} required value={gameUrl} onChange={e => setGameUrl(e.target.value)}
                  aria-invalid={formError?.field === 'url'} aria-describedby={formError?.field === 'url' ? formIdPrefix + '-url-error' : undefined} />
                <button type="submit" className="ff-primary" aria-describedby={formIdPrefix + '-privacy'} data-testid="playtest-button">
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path fill="currentColor" d="M3 2Q3 1 4 1.5L14 7.4Q15 8 14 8.6L4 14.5Q3 15 3 14Z" /></svg>
                  Start playtest
                </button>
              </div>
              {formError?.field === 'url' && <p id={formIdPrefix + '-url-error'} role="alert" className="ff-error" data-testid="form-error">{formError.message}</p>}
              <button type="submit" className="ff-demonstrate" value="demonstrate" aria-describedby={formIdPrefix + '-privacy'}>
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinejoin="round"><rect x="2" y="5" width="14" height="14" rx="3"/><path d="m16 10 6-4v12l-6-4z"/></svg>
                Demonstrate play
              </button>
            </section>
            <div className="ff-options">
              <details ref={settingsRef}>
                <summary>Test settings <span>{scoredAttemptsInput} {scoredAttemptsInput === '1' ? 'scenario' : 'scenarios'}</span></summary>
                <div className="ff-stack">
                  <label className="ff-field">Scenarios
                    <input type="number" name="scoredAttempts" min={1} max={MAX_RUN_LIMITS.scoredAttempts} step={1}
                      value={scoredAttemptsInput} onChange={e => setScoredAttemptsInput(e.target.value)} />
                  </label>
                  {errorFor('scoredAttempts')}
                  <label className="ff-field">Maximum follow-ups
                    <input type="number" name="maxFollowUps" disabled={!allowCloudText} min={0} max={MAX_RUN_LIMITS.maxFollowUps} step={1}
                      value={allowCloudText ? followUpLimit : '0'} onChange={e => setFollowUpLimit(e.target.value)} />
                  </label>
                  {errorFor('maxFollowUps')}
                  <div className="ff-field">
                    <label htmlFor={formIdPrefix + '-concurrency'}>Concurrent plays</label>
                    <span className="ff-select-wrap">
                      <select className="ff-select" id={formIdPrefix + '-concurrency'} value={autoConcurrency ? 'auto' : 'manual'}
                        onChange={e => setAutoConcurrency(e.target.value === 'auto')}>
                        <option value="auto">Auto</option>
                        <option value="manual">Manual limit</option>
                      </select>
                      <span className="ff-select-arrow" aria-hidden="true" />
                    </span>
                  </div>
                  {!autoConcurrency && <label className="ff-field">Maximum concurrent plays
                    <input type="number" min={1} step={1} value={manualLimit}
                      onChange={e => setManualLimit(e.target.value)} />
                  </label>}
                  {errorFor('concurrency')}
                  <label className="ff-field">Control hints (optional)
                    <textarea name="instructions" rows={2} maxLength={MAX_INSTRUCTION_LENGTH} value={instructions} onChange={e => setInstructions(e.target.value)} />
                  </label>
                  <label className="ff-checkbox"><input type="checkbox" checked={sound}
                    onChange={e => setSound(e.target.checked)} />Play game sound</label>
                  <label className="ff-checkbox"><input type="checkbox" checked={progression}
                    onChange={e => setProgression(e.target.checked)} />Play for progression across attempts</label>
                </div>
              </details>
              <details>
                <summary>Frame sharing <span>Frames {allowCloudFrames ? 'on' : 'off'} · Text {allowCloudText ? 'on' : 'off'}</span></summary>
                <div className="ff-stack">
                  <label className="ff-checkbox"><input type="checkbox" checked={allowCloudFrames}
                    onChange={e => setAllowCloudFrames(e.target.checked)} />Share selected game frames with Cloud Gemini</label>
                  {service?.decisionsEnabled && allowCloudFrames && allowCloudText && <div className="ff-field">
                    <label htmlFor={formIdPrefix + '-decisions'}>Gemini Decision 2</label>
                    <span className="ff-select-wrap">
                      <select className="ff-select" id={formIdPrefix + '-decisions'} value={decisionRate}
                        onChange={e => setDecisionRate(e.target.value)}>
                        <option value="500">Every 0.5 seconds</option>
                        <option value="1000">Every second</option>
                        <option value="off">Off · Prefer on-device play</option>
                      </select>
                      <span className="ff-select-arrow" aria-hidden="true" />
                    </span>
                  </div>}
                  <label className="ff-checkbox"><input type="checkbox" checked={allowCloudText}
                    onChange={e => setAllowCloudText(e.target.checked)} />Share gameplay text with Cloud Gemini</label>
                  <p>{cloudPolicy.playFramesRule} {cloudPolicy.cloudInvestigationRule}</p>
                </div>
              </details>
            </div>
            <p id={formIdPrefix + '-privacy'} className="ff-muted" aria-live="polite" data-testid="cloud-frame-disclosure">{cloudPolicy.headline}</p>
          </form>
        )}

        {!isRunning && (actionError || run?.failure || retryState.canRetry) && (
          <section className="ff-notice" role="alert" data-testid="failure-retry-banner">
            <p>{actionError ?? run?.failure?.message ?? retryState.reason}</p>
            {!actionError && inferenceSummary.setupAdvice && <p>{inferenceSummary.setupAdvice}</p>}
            {retryState.canRetry && <>
              <p>{retryState.stepLabel}. Completed attempts are saved.</p>
              <button className="ff-primary" type="button" onClick={handleRetryReport} data-testid="retry-report-button">Retry report</button>
            </>}
          </section>
        )}
        {screen === 'review' && run?.phase === 'stopped' && (
          <p role="status" data-testid="stopped-banner">
            {run.attempts.length ? 'Your recorded attempts are available below.' : 'The playtest stopped before an attempt was recorded.'}
          </p>
        )}
        {screen === 'live' && (
          <section className="ff-stack" aria-label="Live playtest" data-testid="progress-panel">
            <p className="ff-accent" role="status">
              {scoredQueue
                ? `${activeCount} active · ${queued} queued · ${progress.scoredCompleted} of ${progress.scoredTarget} completed`
                : run?.phase === 'follow-up' && scenario?.isLive
                ? `Follow-up ${scenario.kindIndex} · Budget ${progress.followUpBudget}`
                : run?.phase === 'investigating'
                ? `${progress.followUpCompleted} follow-ups completed · Budget ${progress.followUpBudget}`
                : playing && scenario?.isLive
                ? `${scenario.scenario.kind === 'scored' ? 'Scenario' : progress.phase.label} ${scenario.kindIndex} of ${scenario.kindTotal}`
                : run?.phase === 'discovery' ? `${progress.discoveryCompleted} of ${progress.discoveryTarget} discovery attempts completed`
                : null}
            </p>
            {deviceStatus?.state === 'downloading'
              ? <><p role="status">{deviceView.label}</p><progress value={deviceView.progress ?? 0} max={1} aria-label="On-device model download progress" /></>
              : <progress value={run ? progress.fraction : undefined} max={1} aria-label="Overall playtest progress" />}
            {scoredQueue && run && activeCount > 0 && <LiveSessions run={run} frames={sessionFrames} soundControl={liveSoundControl} />}
            {!scoredQueue && liveFrameSrc && <figure className="ff-stage" data-testid="latest-frame-panel">
              <img src={liveFrameSrc} alt="Latest captured game frame" data-testid="latest-game-frame-img" />
              {latestActionEvent && <figcaption>Latest action · {formatGameAction(latestActionEvent.action)}</figcaption>}
            </figure>}
            {run && !run.input.portable && (scoredQueue || progress.scoredCompleted > 0) && <RoundResults run={run} reader={evidence} />}
          </section>
        )}
        {screen === 'review' && run?.input.portable && <StudyResults run={run} reader={evidence} />}
        {screen === 'review' && run && !report && !run.input.portable && run.attempts.length > 0 && <RoundResults run={run} reader={evidence} />}
        {screen === 'review' && run && report && <Findings key={run.id} run={run} reader={evidence} regenerateBrief={service?.regenerateBrief && (async signal => {
          const updated = await service.regenerateBrief!(run.id, { signal });
          signal.throwIfAborted();
          setMetrics(updated.metrics);
          setSavedRuns(list => upsertSavedRun(list, historyEntry(updated, store)));
          setRun(current => current?.id === updated.id ? updated : current);
          return updated.report?.brief?.source === 'device';
        })} />}
        {inferenceSummary.fallbackNotice && screen !== 'setup' &&
          <p className="ff-notice" role="status" data-testid="fallback-notice">{inferenceSummary.fallbackNotice}</p>}

        {screen === 'review' && run && run.attempts.length > 0 && (
          <details open={attemptsOpen} onToggle={e => setAttemptsOpen(e.currentTarget.open)}>
            <summary>Recorded attempts <span>{run.attempts.length}</span></summary>
            {attemptsOpen && <RecordedAttempts run={run} reader={evidence} />}
          </details>
        )}
        {run && !setupFailed && <details>
          <summary>Run details</summary>
          <div className="ff-stack ff-details">
            {report && <>
              <p data-testid="report-summary">{report.summary}</p>
              <p>Report model · {report.inference.model ?? report.inference.source} · {formatDurationMs(report.inference.durationMs)}</p>
              {report.limitations.length > 0 && <div><h3>Tester limitations</h3><ul>{report.limitations.map((item, i) => <li key={i}>{item}</li>)}</ul></div>}
              <p>{Object.entries(report.coverage.stopReasons).map(([reason, count]) =>
                `${formatStopReason(reason as Parameters<typeof formatStopReason>[0])}: ${count}`).join(' · ')}</p>
            </>}
            <p data-testid="scored-progress-count">Scenarios {progress.scoredCompleted} / {progress.scoredTarget} · Discovery {progress.discoveryCompleted} / {progress.discoveryTarget} · Follow-ups {progress.followUpCompleted} / {progress.followUpBudget}</p>
            {run.followUp.status === 'skipped' && <p>{run.followUp.reason}</p>}
            <p data-testid="persisted-privacy-badge">Frame sharing {run.input.allowCloudFrames ? 'on' : 'off'} · Text sharing {run.input.allowCloudText === false ? 'off' : 'on'}</p>
            <div data-testid="inference-source-panel">
              <p>Latest model source · <strong data-testid="actual-inference-source">{inferenceSummary.sourceLabel}</strong></p>
              <p>Route · {inferenceSummary.routeLabel} · {inferenceSummary.sourceCounts.device} on device / {inferenceSummary.sourceCounts.cloud} cloud</p>
              {inferenceSummary.latestTrace && <p>Model latency · {formatDurationMs(inferenceSummary.latestTrace.durationMs)}</p>}
              {deviceStatus && <p>{deviceView.label}</p>}
            </div>
            {scenario && <div><h3>{scenario.isLive && isRunning ? 'Current scenario' : 'Last scenario'}</h3>
              <p>{scenario.scenario.description} · {scenario.decisions} / {scenario.maxDecisions} decisions</p>
              <p>Expected · {scenario.scenario.observableOutcome}</p>
              {scenario.rationale && <p>{scenario.rationale}</p>}
            </div>}
            {knowledge && <div>
              {([
                ['Your clarifications', knowledge.clarifications ?? []], ['Learned controls', knowledge.controls], ['Objectives', knowledge.objectives],
                ['Tried paths', knowledge.triedPaths], ['Discovery limitations', knowledge.limitations],
              ] as const).map(([label, items]) => items.length > 0 && <div key={label}>
                <h3>{label}</h3><ul data-testid={label === 'Learned controls' ? 'learned-controls-list' : undefined}>
                  {items.map((item, i) => <li key={i}>{item}</li>)}
                </ul>
              </div>)}
            </div>}
            {latestActionEvent && <p>Latest input · {formatGameAction(latestActionEvent.action)} · {formatDurationMs(latestActionEvent.observationToInputMs)}<br />
              {latestActionEvent.observedChange ?? latestActionEvent.expectedChange}</p>}
            <div className="ff-actions">
              {!run.input.portable && <button type="button" onClick={handleDownloadRunJson} data-testid="download-run-json">Download run JSON</button>}
              {liveFrameSrc && <a href={liveFrameSrc} download={activeObservation?.frameId ?? 'latest-frame'}
                data-testid="download-latest-frame">Download latest frame</a>}
            </div>
          </div>
        </details>}
        </>}
      </main>
    </div>
  );
}
