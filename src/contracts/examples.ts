import { RUN_SCHEMA_VERSION } from './records.ts';
import type {
  AttemptRecord, DiscoveryKnowledge, FollowUpRequest, PlanningDiagnostic, RunPhase, RunRecord, Scenario,
} from './records.ts';
import { getReportCoverage } from './validation.ts';

const at = (second: number) => new Date(Date.UTC(2026, 10, 29, 10, 0, second)).toISOString();
const cloud = { source: 'cloud', route: 'cloud-only', durationMs: 850 } as const;

const discovery: Scenario[] = [
  {
    id: 'scenario_controls', kind: 'discovery', description: 'Find the movement controls.',
    observableOutcome: 'The player tile moves.',
  },
  {
    id: 'scenario_help_discovery', kind: 'discovery', description: 'Open Help to find the objective.',
    observableOutcome: 'Help shows the target tile.',
  },
];
const scored: Scenario[] = [
  {
    id: 'scenario_move', kind: 'scored', requirement: 'binding', targetKey: 'ArrowRight', description: 'Move one tile right.',
    observableOutcome: 'The player tile appears one column to the right.',
  },
  {
    id: 'scenario_help', kind: 'scored', description: 'Open Help and click Close.',
    observableOutcome: 'The Help overlay disappears and the board is visible.',
  },
];
const followUp: FollowUpRequest = {
  scenario: {
    id: 'scenario_help_repeat', kind: 'follow-up', description: 'Repeat the Close click from a fresh board.',
    observableOutcome: 'The Help overlay disappears after one click.',
  },
  attemptId: 'attempt_help_repeat',
  rationale: 'The first Close click left Help open.',
  inference: cloud,
};

export const VIDEO_DISCOVERY_EXAMPLE = {
  attemptId: 'attempt_controls', perspective: 'direct', objective: 'reach-target', atMs: 250, experiments: [],
  instructions: [{ key: 'ArrowRight', effect: 'right', atMs: 250 }],
  effects: [{ key: 'ArrowRight', effect: 'right', baselineId: 'event_idle', eventId: 'event_right', source: 'video' }],
} satisfies import('./records.ts').DiscoveryVideoLesson;

const knowledge: DiscoveryKnowledge = {
  controls: ['Arrow keys move the player tile.', 'Help opens with a click.'],
  keys: ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'],
  objectives: ['Move to the outlined target tile.'],
  triedPaths: ['Moved right from spawn.', 'Opened Help from the starting board.'],
  limitations: [],
};

const discoveryAttempts: AttemptRecord[] = [
  {
    id: 'attempt_controls', scenarioId: 'scenario_controls', startedAt: at(1),
    observations: [], events: [], evidence: [], decisions: 2,
    outcome: { stopReason: 'completed', observedOutcome: 'Arrow Right moved the tile.', endedAt: at(3) },
  },
  {
    id: 'attempt_help_discovery', scenarioId: 'scenario_help_discovery', startedAt: at(4),
    observations: [], events: [], evidence: [], decisions: 2,
    outcome: { stopReason: 'completed', observedOutcome: 'Help described the target tile.', endedAt: at(6) },
  },
];

function helpAttempt(repeated: boolean): AttemptRecord {
  const suffix = repeated ? 'help_repeat' : 'help';
  const attemptId = `attempt_${suffix}` as const;
  const second = repeated ? 19 : 13;
  const startedAt = at(second);
  const endedAt = at(second + 2);
  return {
    id: attemptId,
    scenarioId: `scenario_${suffix}`,
    startedAt,
    observations: [
      { id: `observation_${suffix}_before`, frameId: `evidence_${suffix}_before`, capturedAt: startedAt, width: 960, height: 540 },
      { id: `observation_${suffix}_after`, frameId: `evidence_${suffix}_after`, capturedAt: endedAt, width: 960, height: 540 },
    ],
    evidence: [
      { id: `evidence_${suffix}_before`, attemptId, kind: 'frame', mimeType: 'image/jpeg' },
      { id: `evidence_${suffix}_after`, attemptId, kind: 'frame', mimeType: 'image/jpeg' },
      { id: `evidence_${suffix}_video`, attemptId, kind: 'video', mimeType: 'video/webm' },
    ],
    events: [{
      id: `event_${suffix}_close`, actionId: `action_${suffix}_close`, startedAt: at(second + 1),
      action: { type: 'click', x: 0.85, y: 0.2 },
      beforeObservationId: `observation_${suffix}_before`,
      afterObservationId: `observation_${suffix}_after`,
      videoOffsetMs: 1_000, observationToInputMs: 1_000, result: 'applied',
      expectedChange: 'The Help overlay closes.', observedChange: 'The Help overlay stays open.',
      inference: { route: 'device-preferred', source: 'device', durationMs: 950 },
    }],
    decisions: 2,
    lastInference: { route: 'device-preferred', source: 'device', durationMs: 800 },
    outcome: { stopReason: 'completed', observedOutcome: 'Help stayed open after the Close click.', endedAt },
  };
}

const moveAttempt: AttemptRecord = {
  id: 'attempt_move', scenarioId: 'scenario_move', startedAt: at(9),
  observations: [], events: [], evidence: [], decisions: 2,
  outcome: {
    stopReason: 'loss', observedOutcome: 'The tile moved right into a hazard and the loss screen appeared.',
    endedAt: at(11),
  },
};

const setup: RunRecord = {
  schemaVersion: RUN_SCHEMA_VERSION, id: 'run_example', revision: 0, phase: 'setup',
  createdAt: at(0), updatedAt: at(0),
  input: { gameUrl: 'http://localhost:4173/game.html', instructions: 'Use the arrow keys.', allowCloudFrames: true },
  limits: { concurrency: 'auto', scoredAttempts: 2, maxDecisionsPerAttempt: 20, maxAttemptMs: 120_000 },
  scenarios: [], attempts: [], followUp: { status: 'pending' },
};
const discovered: RunRecord = {
  ...setup, revision: 4, phase: 'planning', updatedAt: at(7),
  scenarios: discovery, attempts: discoveryAttempts, knowledge,
  moves: [{ label: 'Move right', action: { type: 'key', key: 'ArrowRight' }, expectedChange: 'The tile moves right.' }],
};
const investigated: RunRecord = {
  ...discovered, revision: 8, phase: 'investigating', updatedAt: at(16),
  scenarios: [...discovery, ...scored], attempts: [...discoveryAttempts, moveAttempt, helpAttempt(false)],
};
const followingUp: RunRecord = {
  ...investigated, revision: 9, phase: 'follow-up', updatedAt: at(18),
  scenarios: [...investigated.scenarios, followUp.scenario],
  followUp: { status: 'requested', request: followUp },
};
const reporting: RunRecord = {
  ...followingUp, revision: 11, phase: 'reporting', updatedAt: at(22),
  attempts: [...followingUp.attempts, helpAttempt(true)],
  followUp: { status: 'completed', request: followUp },
};

const goalFollowUp: FollowUpRequest = {
  scenario: {
    id: 'scenario_goal_route', kind: 'follow-up',
    description: 'Approach the outlined target from above after the right-hand route caused a loss.',
    observableOutcome: 'The tile reaches the target or shows a new loss screen.',
  },
  attemptId: 'attempt_goal_route', basisAttemptId: moveAttempt.id,
  rationale: 'Check whether a second approach to the target avoids the hazard.',
  inference: cloud,
};

/** The second reservation keeps the first round and its citations available on retry. */
export const SECOND_FOLLOW_UP_EXAMPLE: RunRecord = {
  ...reporting, phase: 'follow-up', revision: 13, updatedAt: at(25),
  limits: { ...reporting.limits, maxFollowUps: 3 },
  followUpHistory: [followUp], followUp: { status: 'requested', request: goalFollowUp },
  scenarios: [...reporting.scenarios, goalFollowUp.scenario],
};

/** Illustrative saved snapshots. The two-scenario batch keeps the sample readable. */
export const RUN_EXAMPLES: Record<RunPhase, RunRecord> = {
  setup,
  discovery: {
    ...setup, revision: 1, phase: 'discovery', updatedAt: at(3),
    scenarios: discovery, attempts: discoveryAttempts.slice(0, 1),
  },
  planning: discovered,
  scored: {
    ...investigated, revision: 6, phase: 'scored', updatedAt: at(12),
    attempts: [...discoveryAttempts, moveAttempt],
  },
  investigating: investigated,
  'follow-up': followingUp,
  reporting,
  completed: {
    ...reporting, revision: 12, phase: 'completed', updatedAt: at(24),
    report: {
      summary: 'The player moved and opened Help. The Close click left Help open twice.',
      coverage: getReportCoverage(reporting),
      playCoverage: { attempts: 3, observedOutcomes: 2, visibleEndings: 0, limitStops: 0, checkpoints: [],
        longestRoute: [], untriedKeys: [], inputs: ['click'], unverifiedObjectives: ['The player tile appears one column to the right.'], hudClicks: 0 },
      findings: [{
        title: 'Help stays open after Close',
        description: 'Two fresh attempts show the Close click leaving Help open.',
        eventIds: ['event_help_close', 'event_help_repeat_close'],
      }],
      leads: [],
      limitations: ['Only keyboard movement and the Help overlay were exercised.'],
      inference: cloud,
      completedAt: at(24),
    },
  },
  stopped: {
    ...discovered, revision: 5, phase: 'stopped', updatedAt: at(10),
    metrics: { elapsedMs: 10_000, partial: false, requests: {}, computeSamples: 0, recentCompute: [] },
    scenarios: [...discovery, ...scored],
    attempts: [
      ...discoveryAttempts,
      {
        ...moveAttempt,
        outcome: { stopReason: 'cancelled', observedOutcome: 'Stopped after the first input.', endedAt: at(10) },
      },
    ],
  },
  failed: {
    ...reporting, revision: 12, phase: 'failed', updatedAt: at(24),
    failure: { stage: 'report', message: 'Cloud request timed out.', retryable: true },
  },
};

/** A progression checkpoint cites the frame and inputs from that attempt. */
export const PROGRESSION_EXAMPLE: AttemptRecord = {
  ...helpAttempt(false),
  playerStyle: 'explorer',
  actionLessons: [{ eventId: 'event_help_close', beforeObservationId: 'observation_help_before',
    afterObservationId: 'observation_help_after', landmark: 'Help overlay', input: 'click Close',
    consequence: 'Help remains open.', kind: 'observed' }],
  checkpoint: { scene: 'Help overlay', eventId: 'event_help_close', observationId: 'observation_help_after', route: ['click 0.85 0.20'] },
  milestones: [{ scene: 'Help overlay', eventId: 'event_help_close', observationId: 'observation_help_after', route: ['click 0.85 0.20'] }],
  observedBindings: [{ key: 'Escape', text: 'Press Escape to close Help.', observationId: 'observation_help_after' }],
  learnedFrom: ['attempt_controls'],
  invalidReplies: 1,
  recoveredReplies: 1,
};

export const PLANNING_DIAGNOSTIC_EXAMPLE: PlanningDiagnostic = {
  firstRound: 2, count: 2, startedAt: at(12), durationMs: 12000, outcome: 'fallback',
  requests: [{ reason: 'Planning deadline reached.', durationMs: 12000 }],
};

/** A possible movement stall retains the real action references selected across its duration. */
export const STALL_EXAMPLE: NonNullable<AttemptRecord['stallEvidence']> = {
  kind: 'movement', keys: ['j', 'k'], inputCount: 12, spanMs: 58_000,
  eventIds: ['event_move_start', 'event_move_middle', 'event_move_end'],
};

/** A comparison of an ordinary route with the original obstruction. */
export const STALL_CONTROL_TRIAL: NonNullable<Scenario['stallTrial']> = {
  basisAttemptId: 'attempt_travel', role: 'open-route',
};

/** A reviewed human demonstration. Only the learned controls and model provenance are saved. */
export const DEMONSTRATION_EXAMPLE: NonNullable<RunRecord['demonstration']> = {
  gameUrl: setup.input.gameUrl, rounds: 1, questions: ['What marks the end of a level?'], actions: [{ type: 'key', key: 'ArrowRight' }],
  knowledge: { controls: ['ArrowRight moves the tile right.'], keys: ['ArrowRight'],
    objectives: ['Reach the goal.'], triedPaths: ['Moved one tile.'], limitations: [] },
  inference: { route: 'device-preferred', source: 'device', durationMs: 110 },
};

// The second click is grounded in the first event, with a new point on the new frame.
export const REPEATED_CONTROL_EXAMPLE = {
  learnedFromEvent: 'event_first_lamp',
  targetCaption: 'Lamp B',
  action: { type: 'click', x: .7, y: .4 },
  expectedChange: 'Tap the blue lamp on each path.',
  inference: { source: 'rule', route: 'local', rule: 'repeat', durationMs: 0 },
} as const satisfies Pick<AttemptRecord['events'][number], 'learnedFromEvent' | 'targetCaption' | 'action' | 'expectedChange' | 'inference'>;

/** Two taught keys may be held together for one bounded gameplay action. */
export const COMBINED_INPUT_EXAMPLE = { type: 'key', key: 'ArrowRight', withKey: 'Shift', holdMs: 320 } as const;
export const DRAG_EXAMPLE = { type: 'drag', x: 0.2, y: 0.4, toX: 0.8, toY: 0.6, durationMs: 300, samples: 12 } as const;

/** The local model selects concise, evidence-backed facts after the detailed report is validated. */
export const REPORT_BRIEF_EXAMPLE: NonNullable<NonNullable<RunRecord['report']>['brief']> = {
  tested: '2 scored sessions and 1 follow-up session. 0 reached a visible ending. Clicked Close.',
  issues: 'Help remained open after Close in two sessions.',
  nextAction: 'Inspect the Close replay and repeat the interaction in a fresh session.',
  source: 'device', inference: { source: 'device', route: 'device-preferred', durationMs: 240 },
};

/** A shared run received one choice and escalated a second frame to the local player. */
export const DECISIONS_EXAMPLE: RunRecord = {
  ...setup, input: { ...setup.input, mode: 'progression', decisionIntervalMs: 500 },
  metrics: {
    partial: false, computeSamples: 0, recentCompute: [],
    requests: { play: { cloud: 1, device: 1, failed: 0, cancelled: 0, durationMs: 580 } },
    decisions: { selected: 1, review: 1, unavailable: 0, metered: 2, inputTokens: 1650 },
  },
};
