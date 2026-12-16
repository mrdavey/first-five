import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { ZodError } from 'zod';
import {
  capabilities, compareEvidence, evidenceBundle, isRecordId, parsePortableJson, resolveRunInput, runRequestSchema,
  summarizeEvidence, testDigest, testSpecSchema, verifyEvidenceBundle, type RunRecord,
} from '../src/contracts/index.ts';
import { dataHome } from '../src/runner/data-home.ts';
import { exportBundle, readBounded, readBundle, type MediaSelection } from '../src/runner/portable-bundle.ts';
import { LocalRunStore } from '../src/runner/storage.ts';
import { DependencyError, RequestConflict, runUnattended } from '../src/runner/unattended.ts';

const help = `First Five
  npm start                                   Open the controller
  node bin/first-five.ts capabilities [--adapter PATH]
  node bin/first-five.ts validate TEST [REQUEST]
  node bin/first-five.ts run TEST REQUEST --adapter PATH
  node bin/first-five.ts resume RUN_ID --adapter PATH
  node bin/first-five.ts export RUN_ID [--frame ID] [--clip ID:START_MS:END_MS] [--out NEW_DIR]
  node bin/first-five.ts inspect DIRECTORY
  node bin/first-five.ts compare DIRECTORY DIRECTORY

Export previews the exact text and file list. Add --out to save the selection.
Use an operator-trusted adapter with player.route set to "adapter".
Exit 0 success, 1 execution error, 2 invalid input, 3 unavailable dependency, 130 interrupted.`;
const print = (value: unknown) => console.log(JSON.stringify(value));
async function read(path: string) {
  return parsePortableJson(new TextDecoder('utf-8', { fatal: true }).decode(await readBounded(path, 512 * 1024)));
}
function selection(frames: string[] = [], clips: string[] = []): MediaSelection[] {
  const frame = (id: string) => {
    if (!isRecordId('evidence', id)) throw Error('Invalid evidence ID.');
    return { id };
  };
  return [...frames.map(frame), ...clips.map(value => {
    const [id, start, end, ...extra] = value.split(':');
    if (!id || !start || !end || extra.length || !/^\d+$/.test(start) || !/^\d+$/.test(end)) throw Error('Use ID:START_MS:END_MS.');
    return { ...frame(id), startMs: Number(start), endMs: Number(end) };
  })];
}
export async function cli(args: string[]) {
  let status = 2;
  let store: LocalRunStore | undefined;
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  try {
    const { positionals: [command, ...files], values } = parseArgs({ args, allowPositionals: true, options: {
      help: { type: 'boolean', short: 'h' }, out: { type: 'string' }, adapter: { type: 'string' },
      frame: { type: 'string', multiple: true }, clip: { type: 'string', multiple: true },
    } });
    if (values.help || command === 'help') { console.log(help); return 0; }
    const usage: Record<string, number[]> = { capabilities: [0], validate: [1, 2], run: [2], resume: [1], export: [1], inspect: [1], compare: [2] };
    if (!command || !Object.hasOwn(usage, command) || !usage[command]!.includes(files.length) ||
        (command !== 'export' && (values.out !== undefined || values.frame || values.clip)) ||
        (values.adapter !== undefined && !['run', 'resume', 'capabilities'].includes(command))) throw Error(help);
    if (command === 'capabilities') {
      if (values.adapter) {
        const { stat } = await import('node:fs/promises');
        if (!await stat(values.adapter).then(s => s.isFile()).catch(() => false)) throw new DependencyError('Adapter file unavailable.');
      }
      print(capabilities(values.adapter ? ['adapter'] : []));
      return 0;
    }
    const [first, second] = files as [string, string];
    if (command === 'inspect' || command === 'compare') {
      const bundle = await readBundle(first);
      print(command === 'inspect' ? { bundle, results: summarizeEvidence(bundle) } : compareEvidence(bundle, await readBundle(second)));
      return 0;
    }
    const root = join(dataHome(), 'runs');
    let saved: RunRecord | null = null;
    if (command === 'resume' || command === 'export') {
      if (!isRecordId('run', first)) throw Error('Invalid run ID.');
      store = new LocalRunStore(root);
      saved = await store.loadRun(first);
      if (!saved?.input.portable) throw Error('No portable checkpoint found for this run.');
      if (command === 'export') {
        if (values.out === undefined) {
          for (const a of saved.attempts) {
            const video = a.evidence.find(e => e.kind === 'video');
            if (video) console.error('Recording for ' + a.id + ' is ' + video.id);
          }
        }
        await exportBundle(root, saved, selection(values.frame, values.clip), values.out, print);
        return 0;
      }
    }
    const spec = saved?.input.portable?.test ?? testSpecSchema.parse(await read(first));
    if (command === 'validate' && !second) {
      print({ testId: spec.testId, revision: spec.revision, testDigest: await testDigest(spec) });
      return 0;
    }
    const request = saved?.input.portable?.request ?? runRequestSchema.parse(await read(second));
    const input = await resolveRunInput(spec, request);
    if (command === 'validate') {
      print({ testId: spec.testId, revision: spec.revision, testDigest: request.testDigest, mode: input.mode,
        limits: input.limits, permissions: request.permissions, player: request.player, viewport: request.viewport });
      return 0;
    }
    process.on('SIGINT', interrupt).on('SIGTERM', interrupt);
    status = 1;
    store ??= new LocalRunStore(root);
    const run = await runUnattended(store, saved?.input.portable ?? input.portable!, values.adapter, !!saved, stop.signal, print);
    const result = await verifyEvidenceBundle(evidenceBundle(run));
    print({ kind: 'result', runId: run.id, revision: run.revision, phase: run.phase, results: summarizeEvidence(result),
      attempts: result.attempts.map(a => ({ id: a.id, conditionId: a.conditionId, stopReason: a.stopReason,
        milestones: a.milestones, failures: a.failures })) });
    if (stop.signal.aborted || run.phase === 'stopped') return 130;
    if (run.phase === 'failed' || run.attempts.some(a => ['model-error', 'browser-error'].includes(a.outcome?.stopReason ?? ''))) return 1;
    return 0;
  } catch (error) {
    if (stop.signal.aborted) return 130;
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT' && 'path' in error && error.path === 'ffmpeg') {
      console.error('Clip selection requires a system ffmpeg with libx264.');
      return 3;
    }
    if (error instanceof ZodError) console.error(error.issues.map(i => i.path.join('.') + ' ' + i.message).join('\n'));
    else console.error(error instanceof Error ? error.message : 'Command failed.');
    return error instanceof DependencyError ? 3 : error instanceof RequestConflict ? 2 : status;
  } finally {
    process.off('SIGINT', interrupt).off('SIGTERM', interrupt);
    store?.close();
  }
}
