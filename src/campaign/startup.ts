import { INPUT_LIMITS } from '../contracts/index.ts';
import type {
  ActionEvent, AttemptRecord, DiscoveryKnowledge, PlayerDecision, ReportDraft, StartupDiagnostics,
} from '../contracts/index.ts';

export const STARTUP_WAIT_MS = INPUT_LIMITS.waitMs;
export const MAX_UNCHANGED_STARTUP_WAITS = 3;
export const MAX_TOTAL_STARTUP_WAITS = 8;

const STARTUP_WAIT_EXPECTED_PATTERN =
  /\b(?:load(?:ing|ed|s)?|start(?:ing|up)?|initializ(?:e|ing|ed)|boot(?:ing)?|splash|ready)\b/i;

const STARTUP_OR_LOAD_DETAIL_PATTERN =
  /\b(?:load(?:ing|ed)?|start(?:ing|up)?|initializ(?:e|ing|ed)|boot(?:ing)?|splash|stall(?:ed|ing)?|stuck|blank|black screen|white screen|unresponsive|crash(?:ed)?|failed to (?:load|start|render|init|open)|couldn['’]?t load|unable to (?:load|start)|webgl|wasm|asset|premature termination)\b/i;

const ORDINARY_LOSS_DETAIL_PATTERN =
  /\b(?:loss screen|game over|defeat(?:ed)?|out of (?:moves|turns|time|lives)|no (?:moves|turns|lives) left|hit a hazard|you (?:lost|died|snapped))\b/i;

const STARTUP_LIMITATION_TEXT_PATTERN =
  /\b(?:startup|load(?:ing)?|initializ(?:e|ing)|boot(?:ing)?|webgl|did not reach (?:playable|an interactive)|never became playable|could not reach playable)\b/i;

export function hasInteractiveAction(events: readonly Pick<ActionEvent, 'action' | 'result'>[]): boolean {
  return events.some((event) => event.result === 'applied' && event.action.type !== 'wait');
}

export function hasLoadFailureDiagnostics(diagnostics?: StartupDiagnostics): boolean {
  if (!diagnostics) return false;
  return (
    diagnostics.pageErrorCount > 0 ||
    diagnostics.failedAssetCount > 0 ||
    diagnostics.webglAvailable === false
  );
}

export function describeDiagnosticFailure(diagnostics?: StartupDiagnostics): string | null {
  if (!diagnostics || !hasLoadFailureDiagnostics(diagnostics)) return null;
  const parts: string[] = [];
  if (diagnostics.webglAvailable === false) parts.push('WebGL unavailable');
  if (diagnostics.failedAssetCount > 0) {
    parts.push(`${diagnostics.failedAssetCount} failed asset request${diagnostics.failedAssetCount === 1 ? '' : 's'}`);
  }
  if (diagnostics.pageErrorCount > 0) {
    parts.push(`${diagnostics.pageErrorCount} uncaught page error${diagnostics.pageErrorCount === 1 ? '' : 's'}`);
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

export function formatStartupLimitationOutcome(
  detail?: string,
  diagnostics?: StartupDiagnostics,
): string {
  const diagnosticSummary = describeDiagnosticFailure(diagnostics);
  const trimmed = detail?.trim() ?? '';
  const suffix = diagnosticSummary ? ` (${diagnosticSummary})` : '';
  if (trimmed.length > 0) {
    if (/^tester limitation:/i.test(trimmed)) {
      return diagnosticSummary && !trimmed.includes(diagnosticSummary) ? `${trimmed}${suffix}` : trimmed;
    }
    return `Tester limitation: game startup did not reach playable gameplay — ${trimmed}${suffix}`;
  }
  return `Tester limitation: game startup did not reach playable gameplay within the attempt budget${suffix}.`;
}

export function isStartupWaitDecision(decision: PlayerDecision): boolean {
  return (
    decision.type === 'act' &&
    decision.action.type === 'wait' &&
    STARTUP_WAIT_EXPECTED_PATTERN.test(decision.expectedChange)
  );
}

export function isStartupOrLoadFailureFinish(
  decision: Extract<PlayerDecision, { type: 'finish' }>,
): boolean {
  if (decision.outcome === 'completed') return false;
  const combined = `${decision.detail} ${decision.previousObservedChange ?? ''}`.trim();
  if (decision.outcome === 'loss') {
    if (ORDINARY_LOSS_DETAIL_PATTERN.test(combined) && !STARTUP_OR_LOAD_DETAIL_PATTERN.test(combined)) {
      return false;
    }
    return STARTUP_OR_LOAD_DETAIL_PATTERN.test(combined);
  }
  // outcome === 'blocked' before any interactive action was applied.
  return true;
}

export function computeStartupWaitMs(remainingAttemptMs: number): number {
  const halfRemaining = Math.floor(remainingAttemptMs / 2);
  return Math.max(1, Math.min(STARTUP_WAIT_MS, halfRemaining));
}

export type StartupResolution =
  | { kind: 'proceed' }
  | { kind: 'wait'; durationMs: number; expectedChange: string }
  | { kind: 'blocked'; observedOutcome: string };

export interface StartupTracker {
  readonly startupWaits: number;
  readonly unchangedStartupWaits: number;
  observeInitial(diagnostics?: StartupDiagnostics): void;
  resolveDecision(options: {
    decision: PlayerDecision;
    events: readonly Pick<ActionEvent, 'action' | 'result'>[];
    decisionsUsed: number;
    maxDecisions: number;
    remainingAttemptMs: number;
  }): StartupResolution;
  recordAfterWait(options: {
    beforeBase64: string;
    afterBase64: string;
    afterDiagnostics?: StartupDiagnostics;
    isStartupWait: boolean;
    events: readonly Pick<ActionEvent, 'action' | 'result'>[];
  }): { stopBlockedOutcome?: string };
  resolveBudgetExhaustion(
    events: readonly Pick<ActionEvent, 'action' | 'result'>[],
  ): { stopReason: 'blocked'; observedOutcome: string } | null;
}

export function createStartupTracker(): StartupTracker {
  let startupWaits = 0;
  let unchangedStartupWaits = 0;
  let latestDiagnostics: StartupDiagnostics | undefined;
  let lastStartupDetail: string | undefined;

  return {
    get startupWaits() {
      return startupWaits;
    },
    get unchangedStartupWaits() {
      return unchangedStartupWaits;
    },
    observeInitial(diagnostics) {
      latestDiagnostics = diagnostics;
    },
    resolveDecision({ decision, events, decisionsUsed, maxDecisions, remainingAttemptMs }) {
      if (hasInteractiveAction(events)) {
        return { kind: 'proceed' };
      }
      if (decision.type === 'act') {
        return { kind: 'proceed' };
      }
      if (!isStartupOrLoadFailureFinish(decision)) {
        return { kind: 'proceed' };
      }

      lastStartupDetail = decision.detail;
      const hasHardFailure = hasLoadFailureDiagnostics(latestDiagnostics);
      const assetsPending = (latestDiagnostics?.pendingAssets ?? 0) > 0;
      const canWaitAgain =
        decisionsUsed < maxDecisions &&
        remainingAttemptMs > 25 &&
        startupWaits < MAX_TOTAL_STARTUP_WAITS;

      if (!canWaitAgain) {
        return {
          kind: 'blocked',
          observedOutcome: formatStartupLimitationOutcome(decision.detail, latestDiagnostics),
        };
      }

      // When the browser observed a failed asset, uncaught runtime error, or missing WebGL
      // and no asset downloads remain in flight, confirm at most once before stopping blocked.
      if (hasHardFailure && !assetsPending && startupWaits >= 1) {
        return {
          kind: 'blocked',
          observedOutcome: formatStartupLimitationOutcome(decision.detail, latestDiagnostics),
        };
      }

      // Without browser errors, keep waiting while assets are in flight, before the first wait,
      // or while frames continue changing; stop blocked once startup remains static across 2 waits.
      if (!assetsPending && unchangedStartupWaits >= 2) {
        return {
          kind: 'blocked',
          observedOutcome: formatStartupLimitationOutcome(decision.detail, latestDiagnostics),
        };
      }

      return {
        kind: 'wait',
        durationMs: computeStartupWaitMs(remainingAttemptMs),
        expectedChange: 'Wait for game startup to finish loading and display interactive controls.',
      };
    },
    recordAfterWait({ beforeBase64, afterBase64, afterDiagnostics, isStartupWait, events }) {
      latestDiagnostics = afterDiagnostics ?? latestDiagnostics;
      if (!isStartupWait || hasInteractiveAction(events)) {
        return {};
      }
      startupWaits++;
      const assetsPending = (latestDiagnostics?.pendingAssets ?? 0) > 0;
      if (beforeBase64 === afterBase64 && !assetsPending) {
        unchangedStartupWaits++;
      } else {
        unchangedStartupWaits = 0;
      }

      const hasHardFailure = hasLoadFailureDiagnostics(latestDiagnostics);
      if (hasHardFailure && !assetsPending && unchangedStartupWaits >= 1) {
        return {
          stopBlockedOutcome: formatStartupLimitationOutcome(
            lastStartupDetail ?? 'The startup screen stalled after a browser or asset error.',
            latestDiagnostics,
          ),
        };
      }
      if (unchangedStartupWaits >= MAX_UNCHANGED_STARTUP_WAITS || startupWaits >= MAX_TOTAL_STARTUP_WAITS) {
        return {
          stopBlockedOutcome: formatStartupLimitationOutcome(
            lastStartupDetail ?? 'The loading screen remained unchanged across repeated waits.',
            latestDiagnostics,
          ),
        };
      }
      return {};
    },
    resolveBudgetExhaustion(events) {
      if (hasInteractiveAction(events) || startupWaits === 0) {
        return null;
      }
      return {
        stopReason: 'blocked',
        observedOutcome: formatStartupLimitationOutcome(lastStartupDetail, latestDiagnostics),
      };
    },
  };
}

export function isPersistentStartupFailureAttempt(attempt: AttemptRecord): boolean {
  if (attempt.outcome?.stopReason !== 'blocked') return false;
  if (hasInteractiveAction(attempt.events)) return false;
  return STARTUP_LIMITATION_TEXT_PATTERN.test(attempt.outcome.observedOutcome);
}

export function ensureDiscoveryStartupLimitation(
  knowledge: DiscoveryKnowledge,
  attempts: readonly AttemptRecord[],
): DiscoveryKnowledge {
  const failedCount = attempts.filter(isPersistentStartupFailureAttempt).length;
  if (failedCount === 0) return knowledge;
  if (knowledge.limitations.some((item) => STARTUP_LIMITATION_TEXT_PATTERN.test(item))) {
    return knowledge;
  }
  const detail = failedCount === attempts.length
    ? 'Tester limitation: game startup failed or stalled before interactive controls became available in discovery.'
    : `Tester limitation: ${failedCount} of ${attempts.length} discovery attempts could not reach playable gameplay during startup.`;
  return {
    ...knowledge,
    limitations: [...knowledge.limitations, detail],
  };
}

export function ensureReportStartupLimitation(
  draft: ReportDraft,
  attempts: readonly AttemptRecord[],
): ReportDraft {
  const failedCount = attempts.filter(isPersistentStartupFailureAttempt).length;
  if (failedCount === 0) return draft;
  if (draft.limitations.some((item) => STARTUP_LIMITATION_TEXT_PATTERN.test(item))) {
    return draft;
  }
  const detail = failedCount === 1
    ? 'Tester limitation: 1 attempt was blocked because game startup failed or never became playable.'
    : `Tester limitation: ${failedCount} attempts were blocked because game startup failed or never became playable.`;
  return {
    ...draft,
    limitations: [...draft.limitations, detail],
  };
}
