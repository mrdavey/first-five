export const RUN_SCHEMA_VERSION = 1;
export const DISCOVERY_ATTEMPT_COUNT = 2;

export const DEFAULT_RUN_LIMITS = {
  concurrency: 'auto',
  scoredAttempts: 20,
  maxFollowUps: 3,
  maxDecisionsPerAttempt: 20,
  maxAttemptMs: 120_000,
} as const;

export const MAX_RUN_LIMITS = {
  scoredAttempts: 1_000,
  maxFollowUps: 20,
  maxDecisionsPerAttempt: 100,
  maxAttemptMs: 600_000,
} as const;

type IdKind = 'run' | 'scenario' | 'attempt' | 'action' | 'event' | 'observation' | 'evidence';
export type RecordId<Kind extends IdKind> = `${Kind}_${string}`;
export type RunId = RecordId<'run'>;
export type ScenarioId = RecordId<'scenario'>;
export type AttemptId = RecordId<'attempt'>;
export type ActionId = RecordId<'action'>;
export type EventId = RecordId<'event'>;
export type ObservationId = RecordId<'observation'>;
export type EvidenceId = RecordId<'evidence'>;

export function createId<Kind extends IdKind>(kind: Kind): RecordId<Kind> {
  return `${kind}_${crypto.randomUUID()}`;
}

export function isRecordId<Kind extends IdKind>(kind: Kind, value: unknown): value is RecordId<Kind> {
  const prefix = `${kind}_`;
  return typeof value === 'string' && value.startsWith(prefix) &&
    /^[A-Za-z0-9_-]{1,96}$/.test(value.slice(prefix.length));
}

export const DEFAULT_ALLOW_CLOUD_FRAMES = true;
export const DEFAULT_MANUAL_CONCURRENCY = 5;
export type PlayConcurrency = 'auto' | number;

export interface RunLimits {
  maxInputsPerAttempt?: number;
  maxStartupMs?: number;
  /** Absent on older checkpoints. New runs default to Auto. */
  concurrency?: PlayConcurrency;
  scoredAttempts: number;
  /** Older checkpoints retain their original budget of one follow-up. */
  maxFollowUps?: number;
  maxDecisionsPerAttempt: number;
  maxAttemptMs: number;
}

export interface RunInput {
  gameUrl: string;
  sound?: boolean;
  mode?: 'progression' | 'scenarios' | 'independent' | 'directed';
  portable?: import('./portable.ts').PortableAssignment;
  allowCloudText?: boolean;
  instructions?: string;
  /** Present only when the player requested Gemini Decision 2 for shared frames. */
  decisionIntervalMs?: 500 | 1000;
  /** New runs allow sharing game frames unless set to false. */
  allowCloudFrames?: boolean;
  limits?: Partial<RunLimits>;
}

export type AttemptKind = 'discovery' | 'scored' | 'follow-up';

export interface ScenarioDraft {
  description: string;
  observableOutcome: string;
}

export interface ScreenQuote {
  text: string;
  observationId: ObservationId;
}

export type PlayerStyle = 'novice' | 'practiced' | 'explorer';
export type PlayIntent = 'advance' | 'explore' | 'vary' | 'recover' | 'reproduce';
export type StallTrialRole = 'reapproach' | 'open-route' | 'alternate-approach';
export type StallTrialOutcome = 'stalled' | 'escaped' | 'advanced' | 'inconclusive';
export interface Scenario extends ScenarioDraft {
  conditionId?: string;
  stallTrial?: { basisAttemptId: AttemptId; role: StallTrialRole };
  /** Assigned as workers become available, using only completed attempts for evidence. */
  intent?: PlayIntent;
  goalEvidence?: ScreenQuote;
  /** Semantic investigation reserved while this scored scenario is running. */
  questionKey?: string;
  requirement?: ObjectiveRequirement;
  /** All currently grounded alternatives were already assigned. */
  independentRepeat?: boolean;
  /** Visual landmark interpreted by a player, paired with the original applied input. */
  landmarkEvidence?: { scene: string; attemptId: AttemptId; observationId: ObservationId; eventId: EventId };
  targetKey?: string;
  /** Independent replay of a previously observed failure. */
  revisitOf?: AttemptId;
  id: ScenarioId;
  kind: AttemptKind;
}

export const controlEffects = ['left', 'right', 'forward', 'sprint', 'interact', 'jump', 'automatic', 'unclear'] as const;
export interface ControlEffect {
  key: string;
  effect: typeof controlEffects[number];
  eventId: EventId;
  baselineId: EventId;
  cue?: string;
  source?: 'local' | 'video';
}

/** Tentative visual lessons refer to one finished discovery recording, never a future layout. */
export interface DiscoveryVideoLesson {
  attemptId: AttemptId;
  objective: 'reach-target' | 'avoid-obstacles' | 'collect' | 'solve' | 'survive' | 'unclear';
  experiments?: ('steering' | 'sprint')[];
  perspective: 'auto-run' | 'direct' | 'pointer' | 'unclear';
  atMs: number;
  instructions: { key: string; effect: Exclude<ControlEffect['effect'], 'automatic' | 'unclear'>; atMs: number }[];
  effects: ControlEffect[];
}

export interface DiscoveryKnowledge {
  effects?: ControlEffect[];
  videoLessons?: DiscoveryVideoLesson[];
  clarifications?: string[];
  controls: string[];
  /** Individual keyboard bindings identified in discovery. Older records can omit these. */
  keys?: string[];
  objectives: string[];
  triedPaths: string[];
  limitations: string[];
}

export type GameAction =
  | { type: 'key'; key: string; withKey?: string; holdMs?: number }
  | { type: 'move'; x: number; y: number; toX: number; toY: number; durationMs: number; samples: number }
  | { type: 'drag'; x: number; y: number; toX: number; toY: number; durationMs: number; samples: number; button?: 'left' | 'middle' | 'right' }
  | { type: 'click'; x: number; y: number; button?: 'left' | 'middle' | 'right'; holdMs?: number }
  | { type: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { type: 'wait'; durationMs: number };

export interface LearnedMove {
  label: string;
  action: GameAction;
  expectedChange: string;
}

export type PlayerDecision = (
  | { type: 'act'; action: GameAction; expectedChange: string }
  | { type: 'finish'; outcome: 'completed' | 'loss' | 'blocked'; detail: string }
) & { previousObservedChange?: string; acknowledgedHint?: boolean };

export type InferenceRoute = 'device-preferred' | 'decision-preferred' | 'cloud-only';
export type InferenceSource = 'device' | 'cloud';

export interface InferenceTrace {
  route: InferenceRoute;
  source: InferenceSource;
  durationMs: number;
  model?: string;
  /** A review includes time spent on the initial choice. */
  playMode?: 'fixed-move' | 'quick-move' | 'decision' | 'review';
  /** Successful compact on-device retry after a context-limit error. */
  contextRecovery?: 'visual' | 'text';
}

export type ImageMimeType = 'image/jpeg' | 'image/png';
export type EvidenceFile = { bytes?: number } & (
  | { id: EvidenceId; attemptId: AttemptId; kind: 'frame'; mimeType: ImageMimeType }
  | { id: EvidenceId; attemptId: AttemptId; kind: 'video'; mimeType: 'video/webm' | 'video/mp4' });

export interface Observation {
  /** Monotonic time from the first usable frame. Startup and late captures are unscored. */
  playMs?: number;
  captions?: string[];
  /** Optional version declared by the game server on its entry document. */
  gameVersion?: string;
  /** Exact visible system error from rendered text or local OCR. */
  visibleFailure?: string;
  result?: { kind: 'completed' | 'loss' | 'game-ended'; summary: string; score?: number; roundWon?: true };
  id: ObservationId;
  frameId: EvidenceId;
  capturedAt: string;
  width: number;
  height: number;
}

export interface ActionExecution {
  targetCheckMs?: number;
  dispatchMs?: number;
  actionId: ActionId;
  startedAt: string;
  /** Milliseconds from the first playable frame of the actual attempt recording. */
  videoOffsetMs: number;
  observationToInputMs: number;
  result: 'applied' | 'failed' | 'cancelled' | 'stale';
  detail?: string;
}

export type ActionTrace = InferenceTrace | {
  route: 'local';
  source: 'rule';
  rule: 'retry' | 'guide' | 'travel' | 'repeat' | 'probe' | 'cue';
  durationMs: 0;
  playMode?: never;
};

export interface ActionEvent extends ActionExecution {
  id: EventId;
  action: GameAction;
  beforeObservationId: ObservationId;
  /** What the player saw on this exact frame, and the visible caption of an applied pointer target. */
  beforeScene?: string;
  targetCaption?: string;
  /** Capture can fail or be interrupted after an input has started. */
  afterObservationId?: ObservationId;
  expectedChange: string;
  /** Several consecutive inputs can share one model decision. */
  decisionNumber?: number;
  /** Classification of the frame immediately before this input. */
  playState?: 'gameplay' | 'other';
  /** A scheduled trial of a binding shown in this game. */
  controlProbe?: boolean;
  /** Candidate tested in discovery only, never evidence of a binding by itself. */
  experimentalKey?: true;
  learnedFromEvent?: EventId;
  recovery?: 'visible-start-control' | 'visible-retry-control';
  observedChange?: string;
  inference: ActionTrace;
}

export type AttemptStopReason =
  | 'completed' | 'loss' | 'blocked' | 'decision-limit' | 'time-limit' | 'input-limit' | 'startup-limit'
  | 'game-ended' | 'no-progress' | 'cancelled' | 'model-error' | 'browser-error';

export interface AttemptOutcome {
  stopReason: AttemptStopReason;
  observedOutcome: string;
  endedAt: string;
}

export interface PlayCheckpoint {
  eventId?: EventId;
  score?: number;
  observationId: ObservationId;
  scene: string;
  route: string[];
}

export interface StallEvidence {
  kind: 'movement' | 'control';
  /** Textured landmarks remained in place while other areas animated. */
  landmarkCandidate?: boolean;
  spanMs: number;
  inputCount: number;
  keys: string[];
  /** Up to four time-separated applied inputs with paired observations. */
  eventIds: EventId[];
}

export interface ActionLesson {
  eventId: EventId;
  beforeObservationId: ObservationId;
  afterObservationId: ObservationId;
  landmark: string;
  input: string;
  consequence: string;
  kind: 'observed' | 'setback' | 'unchanged';
}

export interface VerifiedMilestone {
  id: string;
  elapsedMs: number;
  observationId: ObservationId;
  eventId?: EventId;
  quote: string;
}

export interface TrialRecord {
  startupMs: number;
  startObservationId?: ObservationId;
  elapsedMs: number;
  inputs: number;
  hint?: {
    eligibleMs?: number;
    observationId?: ObservationId;
    deliveredMs?: number;
    decisionNumber?: number;
    acknowledgedMs?: number;
  };
  milestones: VerifiedMilestone[];
  failures?: VerifiedMilestone[];
}

export interface AttemptRecord {
  controlEffects?: ControlEffect[];
  trial?: TrialRecord;
  /** Automatically assigned to adaptive scored plays. */
  playerStyle?: PlayerStyle;
  actionLessons?: ActionLesson[];
  trialReview?: {
    basisFrameId: EvidenceId; frameIds: EvidenceId[]; eventIds: EventId[];
    outcome: StallTrialOutcome; observation: string; inference: InferenceTrace;
  };
  stallEvidence?: StallEvidence;
  /** Optional interpretation of a chronological sample, with links to its original frames. */
  progressReview?: {
    state: 'stalled' | 'progressing' | 'scripted' | 'uncertain';
    observation: string;
    nextExperiment: string;
    eventIds?: EventId[];
    frameIds: EvidenceId[];
    inference: InferenceTrace;
  };
  /** The player's best visible milestone, linked to its original frame. */
  checkpoint?: PlayCheckpoint;
  milestones?: PlayCheckpoint[];
  /** Short, visible instructions that explicitly teach a binding. */
  taughtControls?: string[];
  observedBindings?: Array<ScreenQuote & { key: string }>;
  /** Objective text read from a specific frame, including rendered instructions. */
  observedObjectives?: Array<{ text: string; observationId: ObservationId }>;
  learnedFrom?: AttemptId[];
  menuRoutes?: Array<{ screen: string; action: GameAction; eventId: EventId }>;
  decisionTimeouts?: number;
  invalidReplies?: number;
  /** Validation category of the latest rejected player reply. Never stores the raw reply. */
  lastInvalidDecision?: { number: number; reason: string };
  recoveredReplies?: number;
  id: AttemptId;
  scenarioId: ScenarioId;
  startedAt: string;
  observations: Observation[];
  events: ActionEvent[];
  evidence: EvidenceFile[];
  /** Includes finish decisions and model replies that fail validation. */
  decisions: number;
  lastInference?: InferenceTrace;
  outcome?: AttemptOutcome;
}

export type FollowUpRequest = {
  scenario: Scenario & { kind: 'follow-up' };
  attemptId: AttemptId;
  rationale: string;
  basisAttemptId?: AttemptId;
  basisEventId?: EventId;
} & (
  | { selectedBy: 'visible-failure' | 'local-stall'; inference?: undefined }
  | { selectedBy?: 'cloud'; inference: InferenceTrace & { source: 'cloud'; route: 'cloud-only' } }
);

export type FollowUpCheckpoint =
  | { status: 'pending' }
  | { status: 'skipped'; reason: string }
  | { status: 'requested'; request: FollowUpRequest }
  | { status: 'completed'; request: FollowUpRequest };

export interface ReportFinding {
  title: string;
  description: string;
  eventIds: EventId[];
}

export interface ReportDraft {
  summary: string;
  findings: ReportFinding[];
  leads: ReportFinding[];
  limitations: string[];
}

export interface ReportCoverage {
  discoveryAttempts: number;
  scoredAttempts: number;
  followUpAttempts: number;
  stopReasons: Partial<Record<AttemptStopReason, number>>;
}

export type ObjectiveRequirement = 'binding' | 'milestone' | 'ending' | 'reproduction' | 'unspecified';

export interface ObjectiveAnswer {
  scenarioId: ScenarioId;
  attemptId: AttemptId;
  requirement: ObjectiveRequirement;
  status: 'answered' | 'untested' | 'inconclusive';
  eventIds: EventId[];
  observationIds: ObservationId[];
}

export interface PlayCoverage {
  answers?: ObjectiveAnswer[];
  attempts: number;
  observedOutcomes: number;
  visibleEndings: number;
  limitStops: number;
  checkpoints: string[];
  longestRoute: string[];
  untriedKeys: string[];
  inputs: string[];
  unverifiedObjectives: string[];
  hudClicks: number;
}

export type ReportBriefSections<Value> = { tested: Value; issues: Value; nextAction: Value };

export type ReportBrief = ReportBriefSections<string> & (
  | { source: 'device'; inference: InferenceTrace & { source: 'device' } }
  | { source: 'evidence'; inference?: undefined }
);

export interface ScoredOutcomes {
  rounds: number;
  wins: number;
  losses: number;
  unknown: number;
  testerStops: number;
  verifiedScores: number;
  high?: number;
  median?: number;
  distribution: { label: string; count: number }[];
  gameVersion?: string;
}

export interface PreviousResults extends ScoredOutcomes {
  runId: RunId;
  completedAt: string;
}

export interface RunReport extends ReportDraft {
  brief?: ReportBrief;
  /** Evidence from scored and follow-up sessions, including discovery on early reports. */
  playCoverage?: PlayCoverage;
  coverage: ReportCoverage;
  inference: InferenceTrace & { source: 'cloud'; route: 'cloud-only' };
  completedAt: string;
}

export type RunPhase =
  | 'setup' | 'discovery' | 'planning' | 'scored' | 'investigating'
  | 'follow-up' | 'reporting' | 'completed' | 'stopped' | 'failed';

export interface RunFailure {
  stage: 'setup' | 'campaign' | 'investigation' | 'report';
  message: string;
  retryable: boolean;
}

/** A scored planning batch that needed recovery. Raw model replies and provider messages stay transient. */
export interface PlanningDiagnostic {
  /** One-based ordinal of the first scored round the planner was assigning. */
  firstRound: number;
  count: number;
  startedAt: string;
  durationMs: number;
  outcome: 'recovered' | 'fallback' | 'cancelled';
  /** Failed or cancelled requests in call order. Successful retries are included in the batch duration. */
  requests: Array<{ reason: string; durationMs: number }>;
}

export interface RunRecord {
  /** Frozen at report preparation. Null indicates that no eligible prior run existed. */
  previousResults?: PreviousResults | null;
  metrics?: import('./metrics.ts').RunMetrics;
  planningDiagnostics?: PlanningDiagnostic[];
  schemaVersion: typeof RUN_SCHEMA_VERSION;
  id: RunId;
  revision: number;
  phase: RunPhase;
  createdAt: string;
  updatedAt: string;
  input: Omit<RunInput, 'limits' | 'allowCloudFrames'> & { allowCloudFrames: boolean };
  limits: RunLimits;
  demonstration?: import('./demonstration.ts').Demonstration;
  knowledge?: DiscoveryKnowledge;
  moves?: LearnedMove[];
  scenarios: Scenario[];
  attempts: AttemptRecord[];
  /** Completed requests preceding the current investigation decision, oldest first. */
  followUpHistory?: FollowUpRequest[];
  followUp: FollowUpCheckpoint;
  endedEarly?: boolean;
  report?: RunReport;
  failure?: RunFailure;
}

export interface RunSummary extends Pick<RunRecord, 'id' | 'revision' | 'updatedAt' | 'phase'> {
  gameUrl: string;
  hasReport: boolean;
  endedEarly: boolean;
}

export function summarizeRun(run: RunRecord): RunSummary {
  return { id: run.id, revision: run.revision, updatedAt: run.updatedAt, phase: run.phase,
    gameUrl: run.input.gameUrl, hasReport: Boolean(run.report), endedEarly: run.endedEarly === true };
}

export function getFollowUpBudget(run: Pick<RunRecord, 'limits'>): number {
  return run.limits.maxFollowUps ?? 1;
}

/** Includes reserved rounds so a retry consumes the same slot and reuses its attempt ID. */
export function getFollowUpRequests(run: Pick<RunRecord, 'followUp' | 'followUpHistory'>): FollowUpRequest[] {
  const prior = run.followUpHistory ?? [];
  return run.followUp.status === 'requested' || run.followUp.status === 'completed'
    ? [...prior, run.followUp.request] : [...prior];
}
