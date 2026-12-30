import { priorRunResults } from '../investigator/round-results.ts';
import {
  checkpointEncoder, CONTROLLER_BRIDGE_BINDING,
  CONTROLLER_BRIDGE_VERSION,
  isRecordId,
} from '../contracts/index.ts';
import type {
  BridgeBinding,
  BridgeRequest,
  ControllerBridge,
  EvidenceReader,
  InferenceAdapter,
  PlaytestService,
  RunId,
  RunRecord,
  RunHistoryStore,
  RunStore,
} from '../contracts/index.ts';

export type ControllerRunStore = RunStore & Partial<Pick<RunHistoryStore, 'deleteRuns'>>;

export interface FirstFiveControllerBootstrap {
  service?: PlaytestService | null;
  inference?: InferenceAdapter | null;
  store?: ControllerRunStore | null;
  evidence?: EvidenceReader | null;
  initialRun?: RunRecord | null;
  serviceError?: string | null;
}

declare global {
  interface Window {
    [CONTROLLER_BRIDGE_BINDING]: BridgeBinding;
    __firstFiveController?: FirstFiveControllerBootstrap;
  }
}

export function getWindowBridgeBinding(target: unknown = globalThis): BridgeBinding | null {
  if (!target || typeof target !== 'object') return null;
  const candidate = (target as Record<string, unknown>)[CONTROLLER_BRIDGE_BINDING];
  return typeof candidate === 'function' ? (candidate as BridgeBinding) : null;
}

/**
 * Wrap the versioned `__firstFiveBridge` function injected by the local Chrome launcher
 * into the typed ControllerBridge port.
 */
export function createBridgeClient(binding: BridgeBinding): ControllerBridge {
  const encode = checkpointEncoder();
  const call = <Method extends BridgeRequest['method']>(
    method: Method,
    args: Extract<BridgeRequest, { method: Method }>['args'],
  ) => binding({
    version: CONTROLLER_BRIDGE_VERSION,
    method,
    args,
  } as Extract<BridgeRequest, { method: Method }>);

  return {
    version: CONTROLLER_BRIDGE_VERSION,
    openDemo: (...args) => call('openDemo', args),
    demoFrame: (...args) => call('demoFrame', args),
    demoInput: (...args) => call('demoInput', args),
    finishDemo: (...args) => call('finishDemo', args),
    closeDemo: (...args) => call('closeDemo', args),
    loadGameLessons: gameUrl => call('loadGameLessons', [gameUrl]),
    readHostCounters: () => call('readHostCounters', []),
    hasComputeHeadroom: () => call('hasComputeHeadroom', []),
    setGameMuted: (runId, muted) => call('setGameMuted', [runId, muted]),
    decideMove: request => call('decideMove', [request]),
    cancelDecision: id => call('cancelDecision', [id]),
    openAttempt(input) {
      return call('openAttempt', [input]);
    },
    capture(attemptId) {
      if (!isRecordId('attempt', attemptId)) {
        return Promise.reject(new Error(`Invalid attempt ID: ${String(attemptId)}`));
      }
      return call('capture', [attemptId]);
    },
    execute(input) {
      return call('execute', [input]);
    },
    closeAttempt(attemptId) {
      if (!isRecordId('attempt', attemptId)) {
        return Promise.reject(new Error(`Invalid attempt ID: ${String(attemptId)}`));
      }
      return call('closeAttempt', [attemptId]);
    },
    previousResults: id => call('previousResults', [id]),
    listRunSummaries: () => call('listRunSummaries', []),
    listRuns() {
      return call('listRuns', []);
    },
    deleteRuns: runIds => call('deleteRuns', [runIds]),
    loadRun(runId) {
      if (!isRecordId('run', runId)) {
        return Promise.reject(new Error(`Invalid run ID: ${String(runId)}`));
      }
      return call('loadRun', [runId]);
    },
    async saveRun(run, previousRevision) {
      const { payload, acknowledge } = encode(run, previousRevision);
      await call('saveRun', [payload, previousRevision]);
      acknowledge();
    },
    evidenceUrl(runId, evidenceId) {
      if (!isRecordId('run', runId)) {
        return Promise.reject(new Error(`Invalid run ID: ${String(runId)}`));
      }
      if (!isRecordId('evidence', evidenceId)) {
        return Promise.reject(new Error(`Invalid evidence ID: ${String(evidenceId)}`));
      }
      return call('evidenceUrl', [runId, evidenceId]);
    },
  };
}

export function getDefaultBridgeClient(target: unknown = globalThis): ControllerBridge | null {
  const binding = getWindowBridgeBinding(target);
  return binding ? createBridgeClient(binding) : null;
}

/**
 * Browser-safe in-memory RunStore used when the controller is opened without a
 * backing launcher bridge, preserving atomic revision checks.
 */
export function createMemoryRunStore(initialRuns: readonly RunRecord[] = []): RunHistoryStore & Pick<ControllerBridge, 'previousResults'> {
  const records = new Map<RunId, RunRecord>();
  for (const run of initialRuns) {
    records.set(run.id, structuredClone(run));
  }

  return {
    async previousResults(id) {
      const run = records.get(id);
      if (!run) return null;
      const candidates = [...records.values()].filter(r => r.report).sort((a, b) => b.report!.completedAt.localeCompare(a.report!.completedAt));
      for (const candidate of candidates) {
        const previous = priorRunResults(run, candidate);
        if (previous) return previous;
      }
      return null;
    },
    async listRuns(): Promise<RunRecord[]> {
      return [...records.values()]
        .map((record) => structuredClone(record))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async deleteRuns(runIds) {
      if (!runIds.every(id => isRecordId('run', id))) throw new Error('Invalid run ID.');
      for (const id of runIds) records.delete(id);
      return 0;
    },
    async loadRun(runId: RunId): Promise<RunRecord | null> {
      const found = records.get(runId);
      return found ? structuredClone(found) : null;
    },
    async saveRun(run: RunRecord, previousRevision: number | null): Promise<void> {
      const existing = records.get(run.id);
      if (previousRevision === null) {
        if (existing) {
          throw new Error(`Run ${run.id} already exists at revision ${existing.revision}.`);
        }
        if (run.revision !== 0) {
          throw new Error(`New run ${run.id} must start at revision 0.`);
        }
      } else {
        if (!existing) {
          throw new Error(`Cannot update missing run ${run.id}.`);
        }
        if (existing.revision !== previousRevision) {
          throw new Error(`Revision conflict on ${run.id}: expected ${previousRevision}, got ${existing.revision}.`);
        }
      }
      records.set(run.id, structuredClone(run));
    },
  };
}
