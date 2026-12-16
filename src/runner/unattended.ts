import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { createCampaign } from '../campaign/index.ts';
import { withRunMetrics } from '../controller/metrics.ts';
import {
  canonicalJson, capabilities, checkpointProgress, CONTROLLER_BRIDGE_VERSION, negotiate, portableRunInput, verifyAssignment,
  type ControllerBridge, type InferenceAdapter, type PortableAssignment, type ProgressEvent, type RunRecord,
} from '../contracts/index.ts';
import { dispatchCommand } from './bridge.ts';
import { ChromeRunner } from './browser.ts';
import { gameBrowserLaunchOptions } from './launcher.ts';
import { LocalRunStore } from './storage.ts';

export class DependencyError extends Error {}
export class RequestConflict extends Error {}

/** The operator picks trusted local code separately from the untrusted test
 * and request. Never import a provider or executable named in those files. */
async function loadAdapter(path: string, cloudText: boolean): Promise<InferenceAdapter> {
  const adapter = await import(pathToFileURL(resolve(path)).href).then(module => module.default)
    .catch(() => { throw new DependencyError('Could not load the specified inference adapter.'); });
  if (typeof adapter?.prepareDevice !== 'function' || typeof adapter.generate !== 'function') {
    throw new DependencyError('The adapter must default-export an InferenceAdapter.');
  }
  return {
    prepareDevice: adapter.prepareDevice.bind(adapter),
    generate(request, signal, observe, onSdkCall) {
      return adapter.generate({ ...request, allowCloudText: cloudText }, signal, observe, onSdkCall);
    },
  };
}

function localPorts(runner: ChromeRunner, store: LocalRunStore) {
  // Exercise the same command validation, telemetry and checkpoint contract as
  // the controller. Authorize only the ports used by an independent campaign.
  const methods = ['readHostCounters', 'hasComputeHeadroom', 'openAttempt', 'capture', 'execute',
    'closeAttempt', 'saveRun', 'loadRun', 'listRuns'] as const;
  return Object.fromEntries(methods.map(method => [method, async (...args: unknown[]) =>
    dispatchCommand({ version: CONTROLLER_BRIDGE_VERSION, method, args }, runner, store)])) as Pick<ControllerBridge, typeof methods[number]>;
}

export async function runUnattended(
  store: LocalRunStore, value: PortableAssignment, path: string | undefined, resume: boolean, signal: AbortSignal,
  emit: (event: ProgressEvent) => void,
): Promise<RunRecord> {
  const assignment = await verifyAssignment(value);
  const request = assignment.request;
  const id = `run_${request.requestId}` as const;
  const load = async () => {
    const prior = await store.loadRun(id);
    if (prior && canonicalJson(prior.input.portable?.request ?? null) !== canonicalJson(request)) {
      throw new RequestConflict('Conflicting request ID. Change requestId to start a different run.');
    }
    return prior;
  };
  const existing = await load();
  if (existing && (!resume || existing.phase === 'completed')) return existing;
  if (resume && !existing) throw new RequestConflict('No saved assignment to resume.');
  try { negotiate(request, capabilities(path ? ['adapter'] : [])); }
  catch (error) { throw new DependencyError(error instanceof Error ? error.message : 'Adapter unavailable.'); }
  const locks = join(store.root, '.writers');
  await mkdir(locks, { recursive: true });
  // The OS releases this per-run SQLite reservation even on process death.
  const lease = new DatabaseSync(join(locks, id + '.sqlite'));
  try {
    try { lease.exec('PRAGMA busy_timeout=1500; BEGIN IMMEDIATE'); }
    catch {
      const running = await load();
      if (running && !resume) return running;
      throw new RequestConflict('A writer already owns this run.');
    }
    const previous = await load();
    if (previous && (!resume || previous.phase === 'completed')) return previous;
    const model = await loadAdapter(path!, request.permissions.cloudText);
    signal.throwIfAborted();
    const browser = await chromium.launch(gameBrowserLaunchOptions(true))
      .catch(() => { throw new DependencyError('Headless desktop Chrome could not start.'); });
    const runner = new ChromeRunner(browser, store.root);
    try {
      const options = { signal, onCheckpoint: checkpointProgress(emit, previous ?? undefined) };
      return await withRunMetrics(localPorts(runner, store), model, options, (ports, inference, active) => {
        const campaign = createCampaign({ runner: ports, store: ports, hasComputeHeadroom: ports.hasComputeHeadroom, inference });
        return previous ? campaign.resume(previous, active) : campaign.start(portableRunInput(assignment), active);
      }, previous ? 'retry' : 'start');
    } finally {
      try { await runner.shutdown(); } finally { await browser.close(); }
    }
  } finally { lease.close(); }
}
