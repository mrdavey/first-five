import type { Page } from 'playwright';
import { z } from 'zod';
import {
  CONTROLLER_BRIDGE_BINDING, CONTROLLER_BRIDGE_VERSION, gameActionSchema, gameUrlSchema, isRecordId,
} from '../contracts/index.ts';
import type { BrowserRunner, EvidenceReader, RunRecord, RunStore } from '../contracts/index.ts';

const recordId = <K extends Parameters<typeof isRecordId>[0]>(kind: K) =>
  z.custom<`${K}_${string}`>(id => isRecordId(kind, id), `Invalid ${kind} ID.`);
const attemptId = recordId('attempt');
const runId = recordId('run');
const open = z.strictObject({ runId, attemptId, gameUrl: gameUrlSchema, readResultScreen: z.boolean().optional() });
const execute = z.strictObject({
  attemptId, actionId: recordId('action'), beforeObservationId: recordId('observation'), action: gameActionSchema,
});
const envelope = z.strictObject({ version: z.literal(CONTROLLER_BRIDGE_VERSION), method: z.string(), args: z.array(z.unknown()) });
const snapshot = z.custom<RunRecord>(value => typeof value === 'object' && value !== null &&
  'id' in value && isRecordId('run', value.id) && 'schemaVersion' in value && value.schemaVersion === 1 &&
  'revision' in value && Number.isSafeInteger(value.revision) &&
  'attempts' in value && Array.isArray(value.attempts) && 'scenarios' in value && Array.isArray(value.scenarios));

export function dispatchCommand(raw: unknown, runner: BrowserRunner, store: RunStore & EvidenceReader) {
  const { method, args } = envelope.parse(raw);
  switch (method) {
    case 'openAttempt': return runner.openAttempt(...z.tuple([open]).parse(args));
    case 'capture': return runner.capture(...z.tuple([attemptId]).parse(args));
    case 'execute': return runner.execute(...z.tuple([execute]).parse(args));
    case 'closeAttempt': return runner.closeAttempt(...z.tuple([attemptId]).parse(args));
    case 'listRuns':
      z.tuple([]).parse(args);
      return store.listRuns();
    case 'loadRun': return store.loadRun(...z.tuple([runId]).parse(args));
    case 'saveRun': return store.saveRun(...z.tuple([snapshot, z.number().int().nonnegative().nullable()]).parse(args));
    case 'evidenceUrl': return store.evidenceUrl(...z.tuple([runId, recordId('evidence')]).parse(args));
    default: throw new Error('Unknown controller command.');
  }
}

export async function installControllerBinding(page: Page, url: URL, runner: BrowserRunner, store: RunStore & EvidenceReader) {
  await page.exposeBinding(CONTROLLER_BRIDGE_BINDING, (source, raw: unknown) => {
    const caller = URL.parse(source.frame.url());
    if (source.page !== page || source.frame !== page.mainFrame() || caller?.origin !== url.origin ||
        caller.pathname !== url.pathname) throw new Error('Only the top-level controller can use the bridge.');
    return dispatchCommand(raw, runner, store);
  });
}
