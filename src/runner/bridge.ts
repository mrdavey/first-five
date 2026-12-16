import { cpus, freemem, totalmem } from 'node:os';
import type { Page } from 'playwright';
import { z } from 'zod';
import {
  CONTROLLER_BRIDGE_BINDING, CONTROLLER_BRIDGE_VERSION, demoInputSchema, gameActionSchema, gameUrlSchema, isRecordId, summarizeRun, viewportSchema,
} from '../contracts/index.ts';
import type { AttemptId, AttemptRecord, BrowserRunner, ControllerBridge, DemoRunner, EvidenceReader, RunRecord, RunHistoryStore } from '../contracts/index.ts';
import type { DecisionTransport } from './decisions.ts';

type LiveRunner = BrowserRunner & { availableBytes?(): Promise<number> } & Pick<ControllerBridge, 'setGameMuted'>;

const recordId = <K extends Parameters<typeof isRecordId>[0]>(kind: K) =>
  z.custom<`${K}_${string}`>(id => isRecordId(kind, id), `Invalid ${kind} ID.`);
const attemptId = recordId('attempt');
const runId = recordId('run');
const open = z.strictObject({ runId, attemptId, gameUrl: gameUrlSchema, viewport: viewportSchema.optional(),
  sound: z.boolean().optional(), readResultScreen: z.boolean().optional() });
const execute = z.strictObject({
  attemptId, actionId: recordId('action'), beforeObservationId: recordId('observation'), action: gameActionSchema,
});
const envelope = z.strictObject({ version: z.literal(CONTROLLER_BRIDGE_VERSION), method: z.string(), args: z.array(z.unknown()) });
type WireCheckpoint = Omit<RunRecord, 'attempts'> & { attempts: (AttemptRecord | AttemptId)[] };
const snapshot = z.custom<WireCheckpoint>(value => typeof value === 'object' && value !== null &&
  'id' in value && isRecordId('run', value.id) && 'schemaVersion' in value && value.schemaVersion === 1 &&
  'revision' in value && Number.isSafeInteger(value.revision) &&
  'attempts' in value && Array.isArray(value.attempts) && 'scenarios' in value && Array.isArray(value.scenarios) &&
  value.attempts.every(row => isRecordId('attempt', typeof row === 'string' ? row : row?.id)));

// The durable revision check in the store remains authoritative. Cache only
// one successful snapshot per store and fall back to disk after a restart.
const previousWrites = new WeakMap<RunHistoryStore, RunRecord>();

async function saveCheckpoint(store: RunHistoryStore, wire: WireCheckpoint, revision: number | null) {
  const { attempts: rows, ...run } = wire;
  let finished: Map<AttemptId, AttemptRecord> | undefined;
  if (rows.some(a => typeof a === 'string')) {
    let previous = previousWrites.get(store);
    if (previous?.id !== run.id || previous.revision !== revision) previous = await store.loadRun(run.id) ?? undefined;
    if (!previous || previous.id !== run.id || previous.revision !== revision) throw Error('Checkpoint revision conflict.');
    finished = new Map(previous.attempts.filter(a => a.outcome).map(a => [a.id, a]));
  }
  const attempts = rows.map(row => {
    if (typeof row !== 'string') return row;
    const attempt = finished?.get(row);
    if (!attempt) throw Error('Missing finished attempt in checkpoint.');
    return attempt;
  });
  const record = { ...run, attempts };
  await store.saveRun(record, revision);
  previousWrites.set(store, record);
}

function cpuTimes() {
  return cpus().reduce((sum, { times }) => ({
    idle: sum.idle + times.idle,
    total: sum.total + Object.values(times).reduce((a, b) => a + b, 0),
  }), { idle: 0, total: 0 });
}

// Sample the interval between admissions, keeping host telemetry out of model inputs.
function createCapacityProbe() {
  let previous = cpuTimes();
  let idleFraction = 1;
  return () => {
    const current = cpuTimes();
    const elapsed = current.total - previous.total;
    if (elapsed > 0) {
      idleFraction = (current.idle - previous.idle) / elapsed;
      previous = current;
    }
    const available = process.availableMemory() || freemem();
    return available >= 512 * 1024 * 1024 && idleFraction >= 0.1;
  };
}

export function dispatchCommand(raw: unknown, runner: LiveRunner, store: RunHistoryStore & EvidenceReader,
  hasComputeHeadroom = createCapacityProbe(), demo?: DemoRunner, decisions?: DecisionTransport) {
  const { method, args } = envelope.parse(raw);
  const id = z.uuid();
  if (demo) {
    switch (method) {
      case 'openDemo': {
        const [session, url, sound] = z.tuple([id, gameUrlSchema, z.boolean().optional()]).parse(args);
        return demo.openDemo(session, url, sound);
      }
      case 'demoFrame': return demo.demoFrame(...z.tuple([id, z.number().int().nonnegative()]).parse(args));
      case 'demoInput': return demo.demoInput(...z.tuple([id, demoInputSchema]).parse(args));
      case 'finishDemo': return demo.finishDemo(...z.tuple([id]).parse(args));
      case 'closeDemo': return demo.closeDemo(...z.tuple([id]).parse(args));
    }
  }
  switch (method) {
    case 'decideMove': {
      if (args.length !== 1) return null;
      const request = args[0];
      if (request && typeof request === 'object' && 'diagnostics' in request && request.diagnostics === true) {
        return decisions?.decideDetailed(request) ?? { reason: 'not-configured', sent: false };
      }
      return decisions?.decideMove(request) ?? null;
    }
    case 'cancelDecision': {
      const parsed = z.tuple([id]).safeParse(args);
      if (parsed.success) return decisions?.cancelDecision(...parsed.data);
      return;
    }
    case 'readHostCounters':
      z.tuple([]).parse(args);
      return Promise.resolve(runner.availableBytes?.()).catch(() => undefined).then(availableBytes =>
        ({ ...cpuTimes(), freeMemory: freemem(), totalMemory: totalmem(), runnerRss: process.memoryUsage.rss(), availableBytes }));
    case 'hasComputeHeadroom':
      z.tuple([]).parse(args);
      return hasComputeHeadroom();
    case 'setGameMuted': return runner.setGameMuted(...z.tuple([runId, z.boolean()]).parse(args));
    case 'openAttempt': return runner.openAttempt(...z.tuple([open]).parse(args));
    case 'capture': return runner.capture(...z.tuple([attemptId]).parse(args));
    case 'execute': return runner.execute(...z.tuple([execute]).parse(args));
    case 'closeAttempt': return runner.closeAttempt(...z.tuple([attemptId]).parse(args));
    case 'loadGameLessons': return store.loadGameLessons?.(...z.tuple([gameUrlSchema]).parse(args)) ?? null;
    case 'previousResults': {
      const [id] = z.tuple([runId]).parse(args);
      return store.previousResults?.(id) ?? null;
    }
    case 'listRunSummaries':
      z.tuple([]).parse(args);
      return store.listRunSummaries?.() ?? store.listRuns().then(runs => runs.map(summarizeRun));
    case 'listRuns':
      z.tuple([]).parse(args);
      return store.listRuns();
    case 'deleteRuns': {
      previousWrites.delete(store);
      return store.deleteRuns(...z.tuple([z.array(runId)]).parse(args));
    }
    case 'loadRun': return store.loadRun(...z.tuple([runId]).parse(args));
    case 'saveRun': {
      const record = typeof args[0] === 'string' ? JSON.parse(args[0]) : args[0];
      return saveCheckpoint(store, ...z.tuple([snapshot, z.number().int().nonnegative().nullable()]).parse([record, ...args.slice(1)]));
    }
    case 'evidenceUrl': return store.evidenceUrl(...z.tuple([runId, recordId('evidence')]).parse(args));
    default: throw new Error('Unknown controller command.');
  }
}

export async function installControllerBinding(page: Page, url: URL, runner: LiveRunner, store: RunHistoryStore & EvidenceReader, demo?: DemoRunner,
  waitForDocumentCleanup?: () => Promise<void>, decisions?: DecisionTransport) {
  const hasComputeHeadroom = createCapacityProbe();
  await page.exposeBinding(CONTROLLER_BRIDGE_BINDING, (source, raw: unknown) => {
    const caller = URL.parse(source.frame.url());
    if (source.page !== page || source.frame !== page.mainFrame() || caller?.origin !== url.origin ||
        caller.pathname !== url.pathname) throw new Error('Only the top-level controller can use the bridge.');
    const dispatch = () => dispatchCommand(raw, runner, store, hasComputeHeadroom, demo, decisions);
    if (!waitForDocumentCleanup) return dispatch();
    const cleanup = waitForDocumentCleanup();
    return cleanup.then<unknown>(() => {
      if (cleanup !== waitForDocumentCleanup()) throw new Error('The controller document changed.');
      return dispatch();
    });
  });
}
