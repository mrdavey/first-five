import {
  DEFAULT_ALLOW_CLOUD_FRAMES,
  DEFAULT_RUN_LIMITS,
  DISCOVERY_ATTEMPT_COUNT,
  getFollowUpBudget,
  getFollowUpRequests,
  getReportCoverage,
  getReportNextStep,
  buildReplayIndex,
} from '../contracts/index.ts';
import type {
  ActionEvent,
  AttemptId,
  AttemptKind,
  AttemptRecord,
  AttemptStopReason,
  DeviceStatus,
  EvidenceFile,
  EvidenceId,
  EventId,
  InferenceSource,
  InferenceTrace,
  Observation,
  ReplayEvidence,
  ReportCoverage,
  ReportFinding,
  ReportNextStep,
  RunPhase,
  RunRecord,
  Scenario,
} from '../contracts/index.ts';

export type StatusTone = 'neutral' | 'active' | 'success' | 'warning' | 'danger';

export interface PhaseDescriptor {
  label: string;
  detail: string;
  tone: StatusTone;
  active: boolean;
}

export interface DeviceStatusDescriptor {
  label: string;
  detail: string;
  progress: number | null;
  unavailable: boolean;
  tone: StatusTone;
}

export interface CloudFramePolicyView {
  allowCloudFrames: boolean;
  badge: string;
  headline: string;
  playFramesRule: string;
  cloudInvestigationRule: string;
  videoRule: string;
}

export interface ActiveScenarioView {
  scenario: Scenario;
  attempt: AttemptRecord | null;
  kindIndex: number;
  kindTotal: number;
  decisions: number;
  maxDecisions: number;
  isLive: boolean;
  rationale?: string;
}

export interface RunProgressView {
  phase: PhaseDescriptor;
  discoveryCompleted: number;
  discoveryTarget: number;
  scoredCompleted: number;
  scoredTarget: number;
  followUpCompleted: number;
  followUpBudget: number;
  followUpStatus: RunRecord['followUp']['status'];
  fraction: number;
  percent: number;
  activeScenario: ActiveScenarioView | null;
  coverage: ReportCoverage;
}

export interface InferenceSummaryView {
  latestTrace: InferenceTrace | null;
  sourceLabel: string;
  routeLabel: string;
  sourceCounts: { device: number; cloud: number };
  usedCloudFallback: boolean;
  localUnavailable: boolean;
  setupAdvice: string | null;
  fallbackNotice: string | null;
}

export interface AttemptRowView {
  attempt: AttemptRecord;
  scenario: Scenario | null;
  kind: AttemptKind;
  kindLabel: string;
  ordinal: number;
  description: string;
  observableOutcome: string;
  rationale?: string;
  observedOutcome: string;
  stopReason: AttemptStopReason | null;
  decisions: number;
  inferenceSource: InferenceSource | null;
  replayEvents: ReplayEvidence[];
  videoEvidence: Extract<EvidenceFile, { kind: 'video' }> | null;
}

export interface CitationView {
  index: number;
  eventId: EventId;
  replay: ReplayEvidence | null;
}

export interface SelectableFindingView {
  key: string;
  category: 'finding' | 'lead';
  index: number;
  finding: ReportFinding;
  citations: CitationView[];
}

export interface RetryStateView {
  canRetry: boolean;
  nextStep: ReportNextStep | null;
  stepLabel: string | null;
  reason: string | null;
}

export interface LatestStoredFrame {
  attemptId: AttemptId;
  observation: Observation;
  frameId: EvidenceId;
  latestEvent: ActionEvent | null;
}

const ACTIVE_PHASES: ReadonlySet<RunPhase> = new Set([
  'setup',
  'discovery',
  'planning',
  'scored',
  'investigating',
  'follow-up',
  'reporting',
]);

export function isActiveRunPhase(phase: RunPhase): boolean {
  return ACTIVE_PHASES.has(phase);
}

export { formatGameAction } from '../game-controls.ts';

export function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0 ms';
  if (durationMs < 1_000) return `${Math.round(durationMs)} ms`;
  return `${(durationMs / 1_000).toFixed(2)} s`;
}

export function formatVideoOffset(offsetMs: number): string {
  if (!Number.isFinite(offsetMs) || offsetMs < 0) return '0:00.000 (0 ms)';
  const wholeMs = Math.round(offsetMs);
  const minutes = Math.floor(wholeMs / 60_000);
  const seconds = Math.floor((wholeMs % 60_000) / 1_000);
  const millis = wholeMs % 1_000;
  const paddedSec = String(seconds).padStart(2, '0');
  const paddedMs = String(millis).padStart(3, '0');
  return `${minutes}:${paddedSec}.${paddedMs} (${wholeMs.toLocaleString('en-US')} ms)`;
}

export function formatStopReason(reason: AttemptStopReason | null): string {
  if (!reason) return 'In progress';
  switch (reason) {
    case 'completed': return 'Completed';
    case 'loss': return 'Ordinary loss';
    case 'blocked': return 'Blocked';
    case 'game-ended': return 'Results screen';
    case 'no-progress': return 'No visible progress';
    case 'decision-limit': return 'Decision limit';
    case 'input-limit': return 'Input limit';
    case 'startup-limit': return 'Startup limit';
    case 'time-limit': return 'Time limit';
    case 'cancelled': return 'Cancelled';
    case 'model-error': return 'Model error';
    case 'browser-error': return 'Browser error';
  }
}

export function describePhase(phase: RunPhase): PhaseDescriptor {
  switch (phase) {
    case 'setup':
      return {
        label: 'Setup',
        detail: 'Preparing local checkpoint and on-device model availability.',
        tone: 'active',
        active: true,
      };
    case 'discovery':
      return {
        label: 'Discovery',
        detail: 'Exploring opening screens in fresh browser contexts to learn controls and goals.',
        tone: 'active',
        active: true,
      };
    case 'planning':
      return {
        label: 'Planning',
        detail: 'Generating distinct playtest scenarios and observable outcomes.',
        tone: 'active',
        active: true,
      };
    case 'scored':
      return {
        label: 'Scored Play',
        detail: 'Running isolated playtest scenarios with live viewport observations.',
        tone: 'active',
        active: true,
      };
    case 'investigating':
      return {
        label: 'Investigating',
        detail: 'Cloud Gemini is reviewing attempt summaries for follow-up hypotheses.',
        tone: 'active',
        active: true,
      };
    case 'follow-up':
      return {
        label: 'Follow-up Playtest',
        detail: 'Running a targeted follow-up attempt in a fresh browser context.',
        tone: 'active',
        active: true,
      };
    case 'reporting':
      return {
        label: 'Reporting',
        detail: 'Cloud Gemini is synthesizing consolidated findings and replay citations.',
        tone: 'active',
        active: true,
      };
    case 'completed':
      return {
        label: 'Completed',
        detail: 'Consolidated report and replay evidence are ready for inspection.',
        tone: 'success',
        active: false,
      };
    case 'stopped':
      return {
        label: 'Stopped',
        detail: 'Playtest stopped by user. Partial evidence and completed attempts are preserved.',
        tone: 'warning',
        active: false,
      };
    case 'failed':
      return {
        label: 'Failed',
        detail: 'Run halted on an error. Saved checkpoints and recorded attempts remain intact.',
        tone: 'danger',
        active: false,
      };
  }
}

export function describeDeviceStatus(status: DeviceStatus | null): DeviceStatusDescriptor {
  if (!status) {
    return {
      label: 'Idle',
      detail: 'Starts from your Playtest click so Chrome can prepare Gemini Nano.',
      progress: null,
      unavailable: false,
      tone: 'neutral',
    };
  }
  switch (status.state) {
    case 'checking':
      return {
        label: 'Checking on-device model',
        detail: 'Inspecting Chrome Prompt API availability.',
        progress: null,
        unavailable: false,
        tone: 'active',
      };
    case 'downloading': {
      const clamped = Number.isFinite(status.progress)
        ? Math.min(1, Math.max(0, status.progress))
        : 0;
      const pct = Math.round(clamped * 100);
      return {
        label: `Downloading Gemini Nano (${pct}%)`,
        detail: 'Cold model download is measured separately from gameplay.',
        progress: clamped,
        unavailable: false,
        tone: 'active',
      };
    }
    case 'ready':
      return {
        label: 'On-device model ready',
        detail: 'Gemini Nano is available locally in Chrome.',
        progress: 1,
        unavailable: false,
        tone: 'success',
      };
    case 'unavailable':
      return {
        label: 'On-device model unavailable',
        detail: 'Local Gemini Nano is unavailable in this browser profile.',
        progress: null,
        unavailable: true,
        tone: 'warning',
      };
    case 'failed':
      return {
        label: 'On-device model unavailable',
        detail: status.message,
        progress: null,
        unavailable: true,
        tone: 'danger',
      };
  }
}

export function describeCloudFramePolicy(allowCloudFrames: boolean, interval?: 500 | 1000, allowCloudText = true): CloudFramePolicyView {
  if (!allowCloudText) {
    return {
      allowCloudFrames,
      badge: 'Cloud text off',
      headline: 'On-device play only. Text, frames and videos stay on this device. Results include recorded evidence without a cloud report.',
      playFramesRule: 'Cloud play needs both frame and text sharing.',
      cloudInvestigationRule: 'Cloud planning, follow-ups and reporting are off.',
      videoRule: 'Videos stay local.',
    };
  }
  if (!allowCloudFrames) {
    return {
      allowCloudFrames: false,
      badge: 'Cloud frames OFF (local-only screenshots)',
      headline: 'Cloud Gemini receives text summaries. Game frames and videos stay on this device.',
      playFramesRule:
        'Screenshot-based play requires the on-device model.',
      cloudInvestigationRule:
        'Cloud investigation and reporting use text summaries only.',
      videoRule: 'Full attempt videos always stay local on disk.',
    };
  }
  return {
    allowCloudFrames: true,
    badge: 'Cloud frames ON (selected frames authorized)',
    headline: interval
      ? `Gemini Decision 2 can receive ${interval === 500 ? 'two screenshots' : 'one screenshot'} per second per player. Cloud Gemini can review frames and gameplay text. Videos stay local.`
      : 'Cloud Gemini can use live screenshots for fallback play and selected frames for analysis. Gameplay text may also be shared. Videos stay on this device.',
    playFramesRule: interval
      ? 'Google receives the current frame, goal, control hints and recent actions. On the free tier, Google may use them to improve its products.'
      : 'If the on-device model is unavailable, cloud play may use live screenshots.',
    cloudInvestigationRule:
      'Investigation and reporting can use up to 4 selected frames per request. A follow-up movement check can also include one frame from the original attempt.',
    videoRule: 'Full attempt videos still stay local on disk (never uploaded).',
  };
}

export function deriveRunProgress(run: RunRecord | null): RunProgressView {
  if (!run) {
    const emptyCoverage: ReportCoverage = {
      discoveryAttempts: 0,
      scoredAttempts: 0,
      followUpAttempts: 0,
      stopReasons: {},
    };
    return {
      phase: {
        label: 'Ready',
        detail: 'Enter a game URL to start a playtest.',
        tone: 'neutral',
        active: false,
      },
      discoveryCompleted: 0,
      discoveryTarget: 1,
      scoredCompleted: 0,
      scoredTarget: 20,
      followUpCompleted: 0,
      followUpBudget: DEFAULT_RUN_LIMITS.maxFollowUps,
      followUpStatus: 'pending',
      fraction: 0,
      percent: 0,
      activeScenario: null,
      coverage: emptyCoverage,
    };
  }

  const coverage = safeCoverage(run);
  const phase = describePhase(run.phase);
  const scoredTarget = run.limits.scoredAttempts;
  const independent = run.input.mode === 'independent' || run.input.mode === 'directed';
  const discoveryTarget = independent ? 0 : run.demonstration ? 1 : DISCOVERY_ATTEMPT_COUNT;

  // Compute progress across discovery + scored + investigation/report milestones.
  const totalSteps = discoveryTarget + scoredTarget + (independent || run.input.allowCloudText === false ? 0 : 2);
  let completedSteps = Math.min(discoveryTarget, coverage.discoveryAttempts)
    + Math.min(scoredTarget, coverage.scoredAttempts);
  if (run.phase === 'follow-up' || run.phase === 'reporting' || (run.phase === 'investigating' && coverage.followUpAttempts > 0)) {
    completedSteps += 1;
  } else if (run.phase === 'completed') {
    completedSteps = totalSteps;
  }
  const fraction = totalSteps > 0 ? Math.min(1, Math.max(0, completedSteps / totalSteps)) : 0;

  return {
    phase,
    discoveryCompleted: coverage.discoveryAttempts,
    discoveryTarget,
    scoredCompleted: coverage.scoredAttempts,
    scoredTarget,
    followUpCompleted: coverage.followUpAttempts,
    followUpBudget: getFollowUpBudget(run),
    followUpStatus: run.followUp.status,
    fraction,
    percent: Math.round(fraction * 100),
    activeScenario: deriveActiveScenario(run),
    coverage,
  };
}

function safeCoverage(run: RunRecord): ReportCoverage {
  try {
    return getReportCoverage(run);
  } catch {
    return {
      discoveryAttempts: 0,
      scoredAttempts: 0,
      followUpAttempts: 0,
      stopReasons: {},
    };
  }
}

function deriveActiveScenario(run: RunRecord): ActiveScenarioView | null {
  const scenarioById = new Map<string, Scenario>(run.scenarios.map((s) => [s.id, s]));

  // 1. Prefer an open (unfinished) attempt.
  const openAttempt = [...run.attempts].reverse().find((attempt) => !attempt.outcome);
  if (openAttempt) {
    const scenario = scenarioById.get(openAttempt.scenarioId);
    if (scenario) {
      return buildScenarioView(run, scenario, openAttempt, true);
    }
  }

  // 2. If in follow-up phase with a requested follow-up, show that scenario even before attempt opens.
  const { followUp } = run;
  if (run.phase === 'follow-up' && (followUp.status === 'requested' || followUp.status === 'completed')) {
    const { request } = followUp;
    const attempt = run.attempts.find(({ id }) => id === request.attemptId) ?? null;
    return buildScenarioView(
      run,
      request.scenario,
      attempt,
      isActiveRunPhase(run.phase),
    );
  }

  // 3. Otherwise show the most recent attempt's scenario, or first planned scenario.
  const latestAttempt = run.attempts.at(-1) ?? null;
  if (latestAttempt) {
    const scenario = scenarioById.get(latestAttempt.scenarioId);
    if (scenario) {
      return buildScenarioView(run, scenario, latestAttempt, false);
    }
  }

  const firstScenario = run.scenarios[0];
  if (firstScenario) {
    return buildScenarioView(run, firstScenario, null, isActiveRunPhase(run.phase));
  }
  return null;
}

function buildScenarioView(
  run: RunRecord,
  scenario: Scenario,
  attempt: AttemptRecord | null,
  isLive: boolean,
): ActiveScenarioView {
  const sameKindScenarios = run.scenarios.filter((item) => item.kind === scenario.kind);
  const foundIndex = sameKindScenarios.findIndex((item) => item.id === scenario.id);
  const kindIndex = foundIndex >= 0 ? foundIndex + 1 : 1;
  const kindTotal = scenario.kind === 'discovery'
    ? (run.demonstration ? 1 : DISCOVERY_ATTEMPT_COUNT)
    : scenario.kind === 'scored'
      ? run.limits.scoredAttempts
      : getFollowUpBudget(run);
  const rationale = scenario.kind === 'follow-up'
    ? getFollowUpRequests(run).find(request => request.scenario.id === scenario.id)?.rationale : undefined;

  return {
    scenario,
    attempt,
    kindIndex,
    kindTotal,
    decisions: attempt?.decisions ?? 0,
    maxDecisions: run.limits.maxDecisionsPerAttempt,
    isLive,
    ...(rationale ? { rationale } : {}),
  };
}

export function deriveInferenceSummary(
  run: RunRecord | null,
  liveTrace: InferenceTrace | null,
  deviceStatus: DeviceStatus | null,
  allowCloudFramesDraft = DEFAULT_ALLOW_CLOUD_FRAMES,
  allowCloudTextDraft = true,
): InferenceSummaryView {
  const counts = { device: 0, cloud: 0 };
  let usedCloudFallback = false;
  let latestPersisted: InferenceTrace | null = null;

  if (run) {
    for (const attempt of run.attempts) {
      for (const event of attempt.events) {
        if (event.inference.source === 'rule') continue;
        counts[event.inference.source]++;
        if (event.inference.route === 'device-preferred' && event.inference.source === 'cloud') {
          usedCloudFallback = true;
        }
        latestPersisted = event.inference;
      }
      if (attempt.lastInference) {
        if (attempt.lastInference.route === 'device-preferred' && attempt.lastInference.source === 'cloud') {
          usedCloudFallback = true;
        }
        latestPersisted = attempt.lastInference;
      }
    }
    for (const request of getFollowUpRequests(run)) {
      if (request.inference) {
        counts[request.inference.source]++;
        latestPersisted = request.inference;
      }
    }
    if (run.report) {
      counts[run.report.inference.source]++;
      latestPersisted = run.report.inference;
    }
  }

  if (run?.metrics && !run.metrics.partial) {
    const requests = Object.values(run.metrics.requests);
    counts.device = requests.reduce((sum, request) => sum + request.device, 0);
    counts.cloud = requests.reduce((sum, request) => sum + request.cloud, 0);
  }
  const latestTrace = liveTrace ?? latestPersisted;
  if (latestTrace && latestTrace.route === 'device-preferred' && latestTrace.source === 'cloud') {
    usedCloudFallback = true;
  }

  const localUnavailable =
    deviceStatus?.state === 'unavailable' ||
    deviceStatus?.state === 'failed' ||
    Boolean(run?.failure && /on-device model is unavailable|private play needs (?:the on-device model|an available local player)/i.test(run.failure.message));

  let setupAdvice: string | null = null;
  if (localUnavailable && run?.failure?.stage === 'setup' &&
      (!run.input.allowCloudFrames || run.input.allowCloudText === false)) {
    const bytes = run.metrics?.availableBytes;
    setupAdvice = bytes !== undefined && bytes >= 0 && bytes < 22_000_000_000
      ? `At setup, the runner had ${Math.floor(bytes / 100_000_000) / 10} GB free. Chrome needs at least 22 GB free on its profile drive. Free up space and try again.`
      : 'Check Model Status at chrome://on-device-internals in this Chrome window, then try again.';
  }

  const effectiveAllowCloudFrames = run ? run.input.allowCloudFrames : allowCloudFramesDraft;

  let fallbackNotice: string | null = null;
  if (localUnavailable && (run ? run.input.allowCloudText === false : !allowCloudTextDraft)) {
    fallbackNotice = 'Local Gemini Nano is unavailable. Cloud play is off because sharing gameplay text is off.';
  } else if (localUnavailable && !effectiveAllowCloudFrames) {
    fallbackNotice =
      'Local Gemini Nano is unavailable and cloud frame sharing is off: game screenshots stay local and are never sent to Cloud Gemini. Any permitted cloud fallback remains text-only.';
  } else if (localUnavailable && effectiveAllowCloudFrames) {
    fallbackNotice =
      'Local Gemini Nano is unavailable: device-preferred requests may fall back to Cloud Gemini with your cloud frame authorization.';
  } else if (usedCloudFallback) {
    fallbackNotice = effectiveAllowCloudFrames
      ? 'SDK reported Cloud Gemini fallback on at least one device-preferred request (cloud frame sharing was authorized).'
      : 'SDK reported Cloud Gemini fallback on a text-only device-preferred request; game frames remain restricted to local inference.';
  }

  const sourceLabel = latestTrace
    ? latestTrace.source === 'device'
      ? 'On-device (Gemini Nano)'
      : `Cloud (${latestTrace.model ?? 'Gemini'})`
    : 'Awaiting first model call';

  return {
    latestTrace,
    sourceLabel,
    routeLabel: latestTrace?.route ?? 'none',
    sourceCounts: counts,
    usedCloudFallback,
    localUnavailable,
    setupAdvice,
    fallbackNotice,
  };
}

export function deriveLatestStoredFrame(run: RunRecord | null): LatestStoredFrame | null {
  if (!run) return null;
  let latest: LatestStoredFrame | null = null;
  for (const attempt of run.attempts) {
    const observation = attempt.observations.at(-1);
    if (!observation || (latest && observation.capturedAt < latest.observation.capturedAt)) continue;
    if (!attempt.evidence.some(file => file.id === observation.frameId && file.kind === 'frame')) continue;
    latest = {
      attemptId: attempt.id, observation, frameId: observation.frameId,
      latestEvent: attempt.events.findLast(event => event.afterObservationId === observation.id) ?? null,
    };
  }
  return latest;
}

export function deriveSelectableFindings(run: RunRecord | null): SelectableFindingView[] {
  if (!run?.report) return [];
  const items: SelectableFindingView[] = [];
  const replays = buildReplayIndex(run, new Set([...run.report.findings, ...run.report.leads].flatMap(item => item.eventIds)));

  run.report.findings.forEach((finding, idx) => {
    items.push({
      key: `finding_${idx}`,
      category: 'finding',
      index: idx + 1,
      finding,
      citations: finding.eventIds.map((eventId, citationIdx) => ({
        index: citationIdx + 1,
        eventId,
        replay: replays.get(eventId) ?? null,
      })),
    });
  });

  run.report.leads.forEach((lead, idx) => {
    items.push({
      key: `lead_${idx}`,
      category: 'lead',
      index: idx + 1,
      finding: lead,
      citations: lead.eventIds.map((eventId, citationIdx) => ({
        index: citationIdx + 1,
        eventId,
        replay: replays.get(eventId) ?? null,
      })),
    });
  });

  return items;
}

export function deriveAttemptRows(run: RunRecord | null): AttemptRowView[] {
  if (!run) return [];
  const replays = buildReplayIndex(run);
  const scenarioById = new Map<string, Scenario>(run.scenarios.map((s) => [s.id, s]));
  const reasons = new Map(getFollowUpRequests(run).map(request => [request.attemptId, request.rationale]));
  const counters: Record<AttemptKind, number> = {
    discovery: 0,
    scored: 0,
    'follow-up': 0,
  };

  return run.attempts.map((attempt) => {
    const scenario = scenarioById.get(attempt.scenarioId) ?? null;
    const kind: AttemptKind = scenario?.kind ?? 'scored';
    counters[kind] += 1;
    const ordinal = counters[kind];
    const kindPrefix =
      kind === 'discovery' ? 'Discovery' : kind === 'follow-up' ? 'Follow-up' : 'Scored';
    const kindLabel = `${kindPrefix} #${ordinal}`;

    const replayEvents: ReplayEvidence[] = [];
    for (const event of attempt.events) {
      const resolved = replays.get(event.id);
      if (resolved) replayEvents.push(resolved);
    }

    const videoEvidence = attempt.evidence.find(
      (file): file is Extract<EvidenceFile, { kind: 'video' }> =>
        file.attemptId === attempt.id && file.kind === 'video',
    ) ?? null;

    const last = attempt.events.findLast(event => event.inference.source !== 'rule')?.inference;
    const inferenceSource = attempt.lastInference?.source ?? (last && last.source !== 'rule' ? last.source : null);

    return {
      attempt,
      scenario,
      kind,
      kindLabel,
      ordinal,
      description: scenario?.description ?? `Scenario ${attempt.scenarioId}`,
      observableOutcome: scenario?.observableOutcome ?? 'No target observable outcome recorded.',
      rationale: reasons.get(attempt.id),
      observedOutcome: attempt.outcome?.observedOutcome ?? 'Attempt currently in progress…',
      stopReason: attempt.outcome?.stopReason ?? null,
      decisions: attempt.decisions,
      inferenceSource,
      replayEvents,
      videoEvidence,
    };
  });
}

export function deriveRetryState(run: RunRecord | null, isRunning: boolean): RetryStateView {
  if (!run || isRunning) {
    return { canRetry: false, nextStep: null, stepLabel: null, reason: null };
  }
  const nextStep = getReportNextStep(run);
  if (!nextStep || nextStep === 'done') {
    return {
      canRetry: false,
      nextStep,
      stepLabel: null,
      reason: run.failure ? run.failure.message : null,
    };
  }

  const stepLabel = {
    'request-follow-up': 'Resume cloud investigation from saved playtests',
    'run-follow-up': 'Resume the saved follow-up investigation',
    'recover-follow-up': 'Continue with the evidence saved before the follow-up was interrupted',
    synthesize: 'Synthesize cloud report from completed playtests',
  }[nextStep];

  return {
    canRetry: true,
    nextStep,
    stepLabel,
    reason:
      run.failure?.message ??
      'Saved investigation checkpoint can resume without re-running completed playtests.',
  };
}
