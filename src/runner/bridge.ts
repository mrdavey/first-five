import { cpus, freemem, totalmem } from 'node:os';
import type { Page } from 'playwright';
import { z } from 'zod';
import {
  CONTROLLER_BRIDGE_BINDING, CONTROLLER_BRIDGE_VERSION, demoInputSchema, gameActionSchema, gameUrlSchema, isRecordId, summarizeRun,
} from '../contracts/index.ts';
import type { BrowserRunner, ControllerBridge, DemoRunner, EvidenceReader, RunRecord, RunHistoryStore } from '../contracts/index.ts';

type LiveRunner = BrowserRunner & Pick<ControllerBridge, 'setGameMuted'>;

const recordId = <K extends Parameters<typeof isRecordId>[0]>(kind: K) =>
  z.custom<`${K}_${string}`>(id => isRecordId(kind, id), `Invalid ${kind} ID.`);
const attemptId = recordId('attempt');
const runId = recordId('run');
const open = z.strictObject({ runId, attemptId, gameUrl: gameUrlSchema, sound: z.boolean().optional(), readResultScreen: z.boolean().optional() });
const execute = z.strictObject({
  attemptId, actionId: recordId('action'), beforeObservationId: recordId('observation'), action: gameActionSchema,
});
const envelope = z.strictObject({ version: z.literal(CONTROLLER_BRIDGE_VERSION), method: z.string(), args: z.array(z.unknown()) });
const snapshot = z.custom<RunRecord>(value => typeof value === 'object' && value !== null &&
  'id' in value && isRecordId('run', value.id) && 'schemaVersion' in value && value.schemaVersion === 1 &&
  'revision' in value && Number.isSafeInteger(value.revision) &&
  'attempts' in value && Array.isArray(value.attempts) && 'scenarios' in value && Array.isArray(value.scenarios));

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
  hasComputeHeadroom = createCapacityProbe(), demo?: DemoRunner) {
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
    case 'readHostCounters':
      z.tuple([]).parse(args);
      return { ...cpuTimes(), freeMemory: freemem(), totalMemory: totalmem(), runnerRss: process.memoryUsage.rss() };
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
    case 'deleteRuns': return store.deleteRuns(...z.tuple([z.array(runId)]).parse(args));
    case 'loadRun': return store.loadRun(...z.tuple([runId]).parse(args));
    case 'saveRun': return store.saveRun(...z.tuple([snapshot, z.number().int().nonnegative().nullable()]).parse(args));
    case 'evidenceUrl': return store.evidenceUrl(...z.tuple([runId, recordId('evidence')]).parse(args));
    default: throw new Error('Unknown controller command.');
  }
}

export async function installControllerBinding(page: Page, url: URL, runner: LiveRunner, store: RunHistoryStore & EvidenceReader, demo?: DemoRunner,
  waitForDocumentCleanup?: () => Promise<void>) {
  const hasComputeHeadroom = createCapacityProbe();
  await page.exposeBinding(CONTROLLER_BRIDGE_BINDING, (source, raw: unknown) => {
    const caller = URL.parse(source.frame.url());
    if (source.page !== page || source.frame !== page.mainFrame() || caller?.origin !== url.origin ||
        caller.pathname !== url.pathname) throw new Error('Only the top-level controller can use the bridge.');
    const dispatch = () => dispatchCommand(raw, runner, store, hasComputeHeadroom, demo);
    if (!waitForDocumentCleanup) return dispatch();
    const cleanup = waitForDocumentCleanup();
    return cleanup.then<unknown>(() => {
      if (cleanup !== waitForDocumentCleanup()) throw new Error('The controller document changed.');
      return dispatch();
    });
  });
}
