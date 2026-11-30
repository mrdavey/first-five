import type {
  AttemptId, AttemptKind, AttemptRecord, BrowserRunner, EvidenceFile, EvidenceReader, EventId,
  InferenceAdapter, InvestigationInput, ModelImage, ReplayEvidence, ReportCorrectionFeedback, RunId,
  RunOptions, RunRecord, RunStore, Scenario, ScenarioId,
} from '../contracts/index.ts';

export type { ReportCorrectionFeedback } from '../contracts/index.ts';

export type FrameEvidence = Extract<EvidenceFile, { kind: 'frame' }>;

/** Loads an encoded frame image for cloud analysis when frame sharing is authorized. */
export type FrameLoader = (
  runId: RunId,
  frame: FrameEvidence,
  signal?: AbortSignal,
) => Promise<ModelImage | null>;

export interface PlayFollowUpInput {
  run: RunRecord;
  scenario: Scenario & { kind: 'follow-up' };
  attemptId: AttemptId;
  options: RunOptions;
}

export type FollowUpPlayResult =
  | AttemptRecord
  | { attempt: AttemptRecord; run?: RunRecord };

/** Runs a single follow-up scenario in a fresh browser context using the shared player. */
export type FollowUpPlayer = (input: PlayFollowUpInput) => Promise<FollowUpPlayResult>;

/** Verified saved action from an eligible scored or follow-up attempt with owned replay media. */
export interface EligibleReportEvent {
  eventId: EventId;
  attemptId: AttemptId;
  scenarioId: ScenarioId;
  kind: Extract<AttemptKind, 'scored' | 'follow-up'>;
  replay: ReplayEvidence;
}

/** Synthesis input carrying the unambiguous set of eligible saved event IDs and optional retry context. */
export interface SynthesisInvestigationInput extends InvestigationInput {
  eligibleEventIds: EventId[];
  correction?: ReportCorrectionFeedback;
}

export interface CloudInvestigatorConfig {
  inference: InferenceAdapter;
  store: RunStore;
  evidence?: EvidenceReader;
  loadFrame?: FrameLoader;
  /** Optional campaign player hook; falls back to a BrowserRunner-backed player when runner is set. */
  player?: FollowUpPlayer;
  runner?: BrowserRunner;
  /** Maximum number of replayable before/after event pairs attached per cloud call (default: 8). */
  maxSelectedEventPairs?: number;
  /** Maximum character length per compact summary text field (default: 500). */
  maxSummaryTextLength?: number;
  /**
   * Maximum bounded model correction retries per synthesis run when Cloud Gemini returns
   * malformed JSON or invalid citations (default: 1, capped at MAX_REPORT_CORRECTIONS = 2).
   */
  maxReportCorrections?: number;
  now?: () => Date;
  monotonicNow?: () => number;
}

export interface CloudInvestigator {
  /** Executes cloud investigation, optional follow-up, and final report synthesis from a run snapshot. */
  investigate(run: RunRecord, options: RunOptions): Promise<RunRecord>;
  /** Resumes cloud investigation or report synthesis from the first missing saved checkpoint. */
  retryReport(runId: RunId, options: RunOptions): Promise<RunRecord>;
}
