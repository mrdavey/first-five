import {
  DISCOVERY_ATTEMPT_COUNT,
  getReportCoverage,
  getReportNextStep,
  resolveReplayEvidence,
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
  GameAction,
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

export function formatGameAction(action: GameAction): string {
  switch (action.type) {
    case 'key':
      return action.holdMs
        ? `Key ${action.key} (hold ${action.holdMs} ms)`
        : `Key ${action.key}`;
    case 'click': {
      const pctX = Math.round(action.x * 100);
      const pctY = Math.round(action.y * 100);
      const button = action.button && action.button !== 'left' ? ` (${action.button})` : '';
      return `Click${button} at (${pctX}%, ${pctY}%)`;
    }
    case 'scroll': {
      const pctX = Math.round(action.x * 100);
      const pctY = Math.round(action.y * 100);
      return `Scroll (${action.deltaX}, ${action.deltaY} px) at (${pctX}%, ${pctY}%)`;
    }
    case 'wait':
      return `Wait ${action.durationMs} ms`;
  }
}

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
    case 'decision-limit': return 'Decision limit';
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

export function describeCloudFramePolicy(allowCloudFrames: boolean): CloudFramePolicyView {
  if (!allowCloudFrames) {
    return {
      allowCloudFrames: false,
      badge: 'Cloud frames OFF (local-only screenshots)',
      headline: 'Zero game frames will be sent to Cloud Gemini.',
      playFramesRule:
        'Gameplay screenshots stay on-device via Firebase ONLY_ON_DEVICE. If local Gemini Nano is unavailable, screenshot play stops rather than uploading frames.',
      cloudInvestigationRule:
        'Cloud Gemini investigation, any text-only fallback, and final report synthesis receive compact text summaries only (0 frames).',
      videoRule: 'Full attempt videos always stay local on disk.',
    };
  }
  return {
    allowCloudFrames: true,
    badge: 'Cloud frames ON (selected frames authorized)',
    headline: 'Selected game frames may go to Cloud Gemini.',
    playFramesRule:
      'Gameplay decisions prefer on-device Gemini Nano (PREFER_ON_DEVICE), and live viewport screenshots may fall back to Cloud Gemini if local inference is unavailable.',
    cloudInvestigationRule:
      'Cloud Gemini investigation and final report synthesis may include up to 4 selected before/after action frames per call alongside text summaries.',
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
        detail: 'Paste a playable HTTP/HTTPS game URL and click Playtest.',
        tone: 'neutral',
        active: false,
      },
      discoveryCompleted: 0,
      discoveryTarget: DISCOVERY_ATTEMPT_COUNT,
      scoredCompleted: 0,
      scoredTarget: 20,
      followUpCompleted: 0,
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
  const discoveryTarget = DISCOVERY_ATTEMPT_COUNT;

  // Compute progress across discovery + scored + investigation/report milestones.
  const totalSteps = discoveryTarget + scoredTarget + 2;
  let completedSteps = Math.min(discoveryTarget, coverage.discoveryAttempts)
    + Math.min(scoredTarget, coverage.scoredAttempts);
  if (run.phase === 'follow-up' || run.phase === 'reporting') {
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
      request.rationale,
    );
  }

  // 3. Otherwise show the most recent attempt's scenario, or first planned scenario.
  const latestAttempt = run.attempts.at(-1) ?? null;
  if (latestAttempt) {
    const scenario = scenarioById.get(latestAttempt.scenarioId);
    if (scenario) {
      const rationale = (followUp.status === 'requested' || followUp.status === 'completed') &&
        followUp.request.scenario.id === scenario.id
        ? followUp.request.rationale
        : undefined;
      return buildScenarioView(run, scenario, latestAttempt, false, rationale);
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
  rationale?: string,
): ActiveScenarioView {
  const sameKindScenarios = run.scenarios.filter((item) => item.kind === scenario.kind);
  const foundIndex = sameKindScenarios.findIndex((item) => item.id === scenario.id);
  const kindIndex = foundIndex >= 0 ? foundIndex + 1 : 1;
  const kindTotal = scenario.kind === 'discovery'
    ? DISCOVERY_ATTEMPT_COUNT
    : scenario.kind === 'scored'
      ? run.limits.scoredAttempts
      : 1;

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
  allowCloudFramesDraft = false,
): InferenceSummaryView {
  const counts = { device: 0, cloud: 0 };
  let usedCloudFallback = false;
  let latestPersisted: InferenceTrace | null = null;

  if (run) {
    for (const attempt of run.attempts) {
      for (const event of attempt.events) {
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
    if (run.followUp.status === 'requested' || run.followUp.status === 'completed') {
      counts[run.followUp.request.inference.source]++;
      latestPersisted = run.followUp.request.inference;
    }
    if (run.report) {
      counts[run.report.inference.source]++;
      latestPersisted = run.report.inference;
    }
  }

  const latestTrace = liveTrace ?? latestPersisted;
  if (latestTrace && latestTrace.route === 'device-preferred' && latestTrace.source === 'cloud') {
    usedCloudFallback = true;
  }

  const localUnavailable =
    deviceStatus?.state === 'unavailable' ||
    deviceStatus?.state === 'failed' ||
    Boolean(run?.failure && /on-device model is unavailable/i.test(run.failure.message));

  const effectiveAllowCloudFrames = run ? run.input.allowCloudFrames : allowCloudFramesDraft;

  let fallbackNotice: string | null = null;
  if (localUnavailable && !effectiveAllowCloudFrames) {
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

  const routeLabel = latestTrace
    ? latestTrace.route === 'device-preferred'
      ? 'device-preferred'
      : 'cloud-only'
    : 'none';

  return {
    latestTrace,
    sourceLabel,
    routeLabel,
    sourceCounts: counts,
    usedCloudFallback,
    localUnavailable,
    fallbackNotice,
  };
}

export function deriveLatestStoredFrame(run: RunRecord | null): LatestStoredFrame | null {
  if (!run) return null;
  for (let i = run.attempts.length - 1; i >= 0; i--) {
    const attempt = run.attempts[i];
    if (!attempt) continue;
    const observation = attempt.observations.at(-1);
    if (!observation) continue;
    const hasFrameEvidence = attempt.evidence.some(
      (file) => file.id === observation.frameId && file.kind === 'frame',
    );
    if (!hasFrameEvidence) continue;
    return {
      attemptId: attempt.id,
      observation,
      frameId: observation.frameId,
      latestEvent: attempt.events.at(-1) ?? null,
    };
  }
  return null;
}

export function deriveSelectableFindings(run: RunRecord | null): SelectableFindingView[] {
  if (!run?.report) return [];
  const items: SelectableFindingView[] = [];

  run.report.findings.forEach((finding, idx) => {
    items.push({
      key: `finding_${idx}`,
      category: 'finding',
      index: idx + 1,
      finding,
      citations: finding.eventIds.map((eventId, citationIdx) => ({
        index: citationIdx + 1,
        eventId,
        replay: resolveReplayEvidence(run, eventId),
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
        replay: resolveReplayEvidence(run, eventId),
      })),
    });
  });

  return items;
}

export function deriveAttemptRows(run: RunRecord | null): AttemptRowView[] {
  if (!run) return [];
  const scenarioById = new Map<string, Scenario>(run.scenarios.map((s) => [s.id, s]));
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
    const kindLabel = kind === 'follow-up' ? 'Follow-up' : `${kindPrefix} #${ordinal}`;

    const replayEvents: ReplayEvidence[] = [];
    for (const event of attempt.events) {
      const resolved = resolveReplayEvidence(run, event.id);
      if (resolved) replayEvents.push(resolved);
    }

    const videoEvidence = attempt.evidence.find(
      (file): file is Extract<EvidenceFile, { kind: 'video' }> =>
        file.attemptId === attempt.id && file.kind === 'video',
    ) ?? null;

    const inferenceSource =
      attempt.lastInference?.source ?? attempt.events.at(-1)?.inference.source ?? null;

    return {
      attempt,
      scenario,
      kind,
      kindLabel,
      ordinal,
      description: scenario?.description ?? `Scenario ${attempt.scenarioId}`,
      observableOutcome: scenario?.observableOutcome ?? 'No target observable outcome recorded.',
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

  const stepLabel =
    nextStep === 'request-follow-up'
      ? 'Resume cloud investigation from saved playtests'
      : nextStep === 'run-follow-up'
        ? 'Run saved follow-up scenario and synthesize report'
        : 'Synthesize cloud report from completed playtests';

  return {
    canRetry: true,
    nextStep,
    stepLabel,
    reason:
      run.failure?.message ??
      'Saved investigation checkpoint can resume without re-running completed playtests.',
  };
}
