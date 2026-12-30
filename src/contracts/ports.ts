import type {
  ActionEvent, ActionExecution, ActionId, AttemptId, AttemptKind, AttemptRecord, AttemptStopReason,
  DiscoveryKnowledge, EvidenceFile, EvidenceId, EventId, GameAction, ImageMimeType,
  InferenceTrace, LearnedMove, Observation, ObservationId, PlayerDecision, PlayerStyle, ReportBriefSections, ReportCoverage, ReportDraft,
  PreviousResults, RunId, RunInput, RunRecord, RunSummary, ScenarioDraft, ScenarioId, StallTrialOutcome, StallTrialRole,
} from './records.ts';

import type { DemoCapture, DemoRunner, Demonstration } from './demonstration.ts';

export interface ModelImage {
  mimeType: ImageMimeType;
  base64: string;
}

/** An ephemeral choice about the current visible game frame. */
export interface DecisionRequest {
  diagnostics?: true;
  id: string;
  allowCloudFrames: true;
  image: ModelImage;
  context: string;
  choices: Record<string, string>;
}

export interface DecisionAnswer {
  choice: string;
  confidence: number;
  scene: 'playing' | 'menu' | 'review';
  sceneConfidence: number;
  inputTokens?: number;
}

export type DecisionFailureReason = 'not-configured' | 'no-candidates' | 'requested-review' | 'low-confidence' |
  'invalid-reply' | 'throttled' | 'timeout' | 'cancelled' | 'paused' | 'unavailable';

export interface DecisionFailure {
  reason: DecisionFailureReason;
  sent: boolean;
  inputTokens?: number;
}

export interface StartupDiagnostics {
  /** Monotonic milliseconds elapsed since openAttempt began navigating. */
  elapsedMs: number;
  /** Number of asset or network requests currently in flight on the game page. */
  pendingAssets: number;
  /** Count of failed asset requests or HTTP >= 400 asset responses observed. */
  failedAssetCount: number;
  /** Count of uncaught page runtime errors observed on the game page. */
  pageErrorCount: number;
  /** Whether WebGL context creation succeeded in the game page, when checked. */
  webglAvailable?: boolean;
}

/** A visible control center, or a caption center recognized in the screenshot. */
export interface VisibleControl { label: string; x: number; y: number; color?: string; source?: 'image' }

export interface CapturedObservation {
  /** Local spatial sample for detecting movement stalls. Never sent to model requests. */
  sceneSample?: string;
  timing?: {
    captureMs: number;
    ocrMs?: number;
    /** Browser performance clock in epoch milliseconds at the rendered-text read. */
    renderedAtMs?: number;
  };
  markers?: { color: string; goal: string; x: number; y: number; goalX: number; goalY: number; tolerance: number };
  /** Visible instructions, status and captions. Text alone does not imply a clickable control. */
  visibleText?: string[];
  renderedText?: string[];
  visibleControls?: VisibleControl[];
  controlsChanged?: boolean;
  startControl?: { x: number; y: number };
  observation: Observation;
  evidence: Extract<EvidenceFile, { kind: 'frame' }>;
  image: ModelImage;
  /** Runner-level browser diagnostics used to distinguish slow startup from load failure. */
  diagnostics?: StartupDiagnostics;
}

export interface OpenAttempt {
  viewport?: { width: number; height: number };
  sound?: boolean;
  readResultScreen?: boolean;
  runId: RunId;
  attemptId: AttemptId;
  gameUrl: string;
}

export interface ExecuteAction {
  attemptId: AttemptId;
  actionId: ActionId;
  beforeObservationId: ObservationId;
  action: GameAction;
}

/** Only the trusted controller can use this port. All arguments are serializable. */
export interface BrowserRunner {
  openAttempt(input: OpenAttempt): Promise<void>;
  capture(attemptId: AttemptId): Promise<CapturedObservation>;
  execute(input: ExecuteAction): Promise<ActionExecution>;
  /** Idempotent, including during open. Resolves after release, close, and evidence flush. */
  closeAttempt(attemptId: AttemptId): Promise<Extract<EvidenceFile, { kind: 'video' }> | null>;
}

export type DeviceStatus =
  | { state: 'checking' | 'ready' | 'unavailable' }
  /** Fraction of the model download completed, from 0 through 1. */
  | { state: 'downloading'; progress: number }
  | { state: 'failed'; message: string };

export interface AttemptSummary {
  attemptId: AttemptId;
  scenarioId: ScenarioId;
  kind: AttemptKind;
  basisAttemptId?: AttemptId;
  basisEventId?: EventId;
  description: string;
  observableOutcome: string;
  stopReason?: AttemptStopReason;
  observedOutcome?: string;
  /** Number of source events before a large investigation payload was sampled. */
  totalEvents?: number;
  events: Array<Pick<ActionEvent, 'id' | 'action' | 'expectedChange' | 'observedChange' | 'result' | 'inference'>>;
}

/** Ephemeral structured feedback for a bounded report synthesis retry. Never persisted in a run. */
export interface ReportCorrectionFeedback {
  /** 1-based correction retry index. */
  attempt: number;
  /** Maximum correction retries allowed after the initial synthesis request. */
  maxAttempts: number;
  /** Concise validation failure and selection guidance for the next synthesis attempt. */
  error: string;
  /** Raw invalid, duplicate, invented, or ineligible eventIds from the rejected output. */
  rejectedEventIds: string[];
  /** Replay-verified saved action IDs included in the outgoing evidence for this request. */
  eligibleEventIds: EventId[];
}

export interface InvestigationInput {
  knowledge: DiscoveryKnowledge;
  coverage: ReportCoverage;
  attempts: AttemptSummary[];
  /** Bounded aggregates of recorded result screens and replay-verified stall episodes for synthesis. */
  reportFacts?: {
    previousResults?: PreviousResults;
    testerStops?: number;
    gameVersion?: string;
    playerStyles?: { style: PlayerStyle; rounds: number; wins: number; losses: number; unknown: number; testerStops: number }[];
    scoredRounds: { total: number; wins: number; losses: number; unknown: number; verifiedScores: number;
      highestScore?: number; medianScore?: number; distribution: { label: string; count: number }[] };
    suspectedStalls: { attemptId: AttemptId; kind: 'movement' | 'control'; observation: string; eventIds: EventId[] }[];
    totalStallSessions: number;
    stallTrials?: { attempted: number; recurred: number; escaped: number; advanced: number;
      inconclusive: number; controls: number; controlAdvanced: number; basisAttemptId: AttemptId;
      trials: { attemptId: AttemptId; role: StallTrialRole; outcome: StallTrialOutcome; eventIds: EventId[] }[] }[];
  };
  /** Replay-verified saved actions eligible for citations in this request. */
  eligibleEventIds?: EventId[];
  /** Ephemeral feedback for a bounded synthesis retry. Never persisted in a run. */
  correction?: ReportCorrectionFeedback;
  frames: Array<{ eventId: EventId; when: 'before' | 'after'; image: ModelImage }>;
}

export interface FollowUpDraft extends ScenarioDraft {
  rationale: string;
  basisAttemptId?: AttemptId;
  basisEventId?: EventId;
}

export interface MoveCandidate {
  id: string;
  action: GameAction;
  hint?: string;
}

export interface MoveDefinition {
  input: string;
  label: string;
  expectedChange: string;
}

/** Each call is single-turn. Images are inline and full recordings stay local. */
export type InferenceRequest = { allowCloudText?: boolean } & (
  | { purpose: 'review-progress'; route: 'cloud-only'; allowCloudFrames: boolean;
      input: { frames: Array<{ elapsedMs: number; inputs: string; image: ModelImage }>;
        reference?: { role: StallTrialRole; image: ModelImage; inputs: string } } }
  | { purpose: 'demonstration'; route: 'device-preferred'; allowCloudFrames: boolean;
      input: { action: GameAction; instructions?: string; measuredMotion?: string; frames?: { before: ModelImage; after: ModelImage } } }
  | { purpose: 'review-controls'; route: 'device-preferred'; allowCloudFrames: boolean;
      input: { observations: string[]; uncertainties: string[]; instructions?: string; prior?: DiscoveryKnowledge } }
  | { purpose: 'discovery'; route: 'device-preferred'; allowCloudFrames: boolean;
      input: { instructions?: string; attempts: AttemptSummary[] } }
  | { purpose: 'report-brief'; route: 'device-preferred'; allowCloudFrames: false; input: ReportBriefSections<string[]> }
  | { purpose: 'learn-moves'; route: 'device-preferred'; allowCloudFrames: boolean;
      input: { instructions?: string; controls: string[]; candidates: MoveCandidate[] } }
  | { purpose: 'plan'; route: 'device-preferred'; allowCloudFrames: boolean;
      input: { instructions?: string; knowledge: DiscoveryKnowledge; count: number; existing: ScenarioDraft[];
        playthrough?: { goalOptions?: ScenarioDraft[][]; completed: number; focus: string; openGoals: string[];
          coverage: { uniqueMilestones: number; leastVisited: Array<{ scene: string; sessions: number }>;
            appliedKeys: Array<{ key: string; sessions: number }>; untriedKeys: string[] };
          recent: Array<{ objective: string; stopped: string; observed: string; milestone?: string; inputs: string[] }> } } }
  | { purpose: 'play'; route: 'device-preferred' | 'decision-preferred'; allowCloudFrames: boolean;
      input: { instructions?: string; knowledge?: DiscoveryKnowledge; moves?: LearnedMove[]; scenario: ScenarioDraft;
        priorPlays?: Array<{ attemptId: AttemptId; scenario: string; observed: string; action?: GameAction; change?: string }>;
        /** The previous decision timed out. This is a freshly captured frame. */
        afterDecisionTimeout?: boolean;
        /** A rejected full decision is being retried on a fresh frame. */
        afterInvalidDecision?: boolean;
        image: ModelImage; discovery?: boolean; visibleText?: string[]; visibleControls?: VisibleControl[]; controlsChanged?: boolean; beforeFixedMove?: ModelImage; history: AttemptSummary['events']; correction?: string;
        /** A repeated instruction previously observed in play. Its target is from this frame only. */
        screenCue?: { instruction: string; target: VisibleControl };
        progression?: { style?: PlayerStyle; familiarMoves?: LearnedMove[]; objective: string; discovery?: boolean;
          travelReview?: boolean; followUpTarget?: string; memory: string; best: string; controls: string[] } } }
  | { purpose: 'follow-up' | 'report'; route: 'cloud-only'; allowCloudFrames: boolean;
      input: InvestigationInput });

export interface InferenceOutputs {
  'review-progress': Pick<NonNullable<AttemptRecord['progressReview']>, 'state' | 'observation' | 'nextExperiment'> & { comparison?: StallTrialOutcome };
  'review-controls': { bindings: Array<{ observation: number; supported: boolean; effect: string }>; objectives: string[]; questions: string[] };
  demonstration: { observed: boolean; effect: string };
  discovery: DiscoveryKnowledge;
  'learn-moves': MoveDefinition[];
  'report-brief': ReportBriefSections<number>;
  plan: ScenarioDraft[];
  play: PlayerDecision;
  'follow-up': FollowUpDraft | null;
  report: ReportDraft;
}

export interface InferenceReply {
  /** Model text decoded to JSON. Consumers validate it against the requested purpose. */
  output: unknown;
  trace: InferenceTrace;
}

/** Account for provider usage even when another model must finish the decision. */
export type DecisionObserver = (result: 'selected' | 'review' | 'unavailable', inputTokens?: number, diagnostic?: DecisionFailure) => void;

export type SdkCallObserver = (event: { status: 'started' | 'failed' | 'cancelled' } | {
  status: 'returned'; source?: 'device' | 'cloud'; inputTokens?: number; outputTokens?: number;
}) => void;

export interface InferenceAdapter {
  /** Start from the Playtest click before awaiting other work that can lose user activation. */
  prepareDevice(onStatus: (status: DeviceStatus) => void, signal?: AbortSignal): Promise<DeviceStatus>;
  generate(request: InferenceRequest, signal?: AbortSignal, onDecision?: DecisionObserver, onSdkCall?: SdkCallObserver): Promise<InferenceReply>;
}

/** Save whole snapshots atomically. New runs start at revision zero with previousRevision null. */
export interface RunStore {
  previousResults?(runId: RunId): Promise<PreviousResults | null>;
  loadGameLessons?(gameUrl: string): Promise<DiscoveryKnowledge | null>;
  listRunSummaries?(): Promise<RunSummary[]>;
  listRuns(): Promise<RunRecord[]>;
  loadRun(runId: RunId): Promise<RunRecord | null>;
  saveRun(run: RunRecord, previousRevision: number | null): Promise<void>;
}

/** History deletion returns the number of run folders still awaiting cleanup. */
export interface RunHistoryStore extends RunStore {
  deleteRuns(runIds: RunId[]): Promise<number>;
}

export interface EvidenceReader {
  /** A controller-readable URL scoped to this run and file. Supports seeking for video. */
  evidenceUrl(runId: RunId, evidenceId: EvidenceId): Promise<string>;
}

export const CONTROLLER_BRIDGE_VERSION = 1;
export const CONTROLLER_BRIDGE_BINDING = '__firstFiveBridge';

export interface ControllerBridge extends BrowserRunner, RunHistoryStore, EvidenceReader, DemoRunner {
  decideMove(request: DecisionRequest): Promise<DecisionAnswer | DecisionFailure | null>;
  cancelDecision(id: string): Promise<void>;
  listRunSummaries(): Promise<RunSummary[]>;
  previousResults(runId: RunId): Promise<PreviousResults | null>;
  setGameMuted(runId: RunId, muted: boolean): Promise<void>;
  loadGameLessons(gameUrl: string): Promise<DiscoveryKnowledge | null>;
  readHostCounters(): Promise<import('./metrics.ts').HostCounters>;
  hasComputeHeadroom(): Promise<boolean>;
  version: typeof CONTROLLER_BRIDGE_VERSION;
}

type BridgeMethod = Exclude<keyof ControllerBridge, 'version'>;
export type BridgeRequest = {
  [Method in BridgeMethod]: {
    version: typeof CONTROLLER_BRIDGE_VERSION;
    method: Method;
    args: Method extends 'saveRun' ? [RunRecord | string, number | null] : Parameters<ControllerBridge[Method]>;
  };
}[BridgeMethod];

export interface BridgeBinding {
  /** Typed callers get the method-specific result. */
  <Request extends BridgeRequest>(request: Request): ReturnType<ControllerBridge[Request['method']]>;
  /** Broad envelope for untyped callers, including functions evaluated in the browser. */
  (
    request: { version: number; method: string; args: unknown[] },
  ): Promise<any>;
}

/** The controller orchestration port can be backed by real or deterministic models. */
export interface DemonstrationService extends DemoRunner {
  learn(capture: Promise<DemoCapture>, input: RunInput, previous?: Demonstration, options?: Pick<RunOptions, 'signal' | 'onProgress'>): Promise<Demonstration>;
}

export interface PlaytestService {
  decisionsEnabled?: boolean;
  setGameMuted?(runId: RunId, muted: boolean): Promise<void>;
  teaching?: DemonstrationService;
  regenerateBrief?(runId: RunId, options: RunOptions): Promise<RunRecord>;
  start(input: RunInput, options: RunOptions): Promise<RunRecord>;
  retryReport(runId: RunId, options: RunOptions): Promise<RunRecord>;
}

export interface RunOptions {
  /** Optional review of a closed, durable discovery recording. No caller-provided media paths. */
  reviewDiscovery?: (ref: { runId: RunId; attemptId: AttemptId }, signal: AbortSignal) => Promise<unknown>;
  /** Observed while a scored worker is active, so Auto can reduce new admissions. */
  onInputTiming?: (execution: Pick<ActionExecution, 'result' | 'observationToInputMs'>) => void;
  finishEarly?: AbortSignal;
  demonstration?: Demonstration;
  signal: AbortSignal;
  /** Called after the checkpoint is durable. */
  onCheckpoint?: (run: RunRecord) => void;
  /** Ephemeral UI state. Persist its relevant provenance in the attempt record. */
  onProgress?: (progress: {
    metrics?: import('./metrics.ts').RunMetrics;
    device?: DeviceStatus;
    latestFrame?: CapturedObservation;
    inference?: InferenceTrace;
  }) => void;
}
