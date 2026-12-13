import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { LocalRunStore } from '../../src/runner/storage.ts';

test('paired benchmarks reject mismatched layouts, missing trials and citations without media', async t => {
  const root = await mkdtemp(join(tmpdir(), 'first-five-paired-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = ['before', 'after'].map(version => join(root, version));
  const run = structuredClone(RUN_EXAMPLES.investigating);
  run.revision = 0;
  const result = {
    id: run.id, limits: run.limits, game: 'relay-a', trial: 50, seeds: [1, 2, 3, 4], phase: run.phase,
    model: ['local'], machine: ['same host'], chrome: '159', fixtures: 'same fixtures', endpoint: 'local',
    scored: { rounds: 2, testerStops: 0, losses: 0 }, reached: 1, falseFindings: 0, attempts: run.attempts,
    report: { findings: [] },
  };
  for (const dir of paths) {
    const folder = join(dir, '50-relay-a');
    await mkdir(folder, { recursive: true });
    const store = new LocalRunStore(folder);
    try { await store.saveRun(run, null); } finally { store.close(); }
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ variants: ['relay-a'], firstTrial: 50, trials: 1 }));
    await writeFile(join(folder, 'result.json'), JSON.stringify(result));
  }
  const compare = () => spawnSync(process.execPath, ['tools/hybrid-probe/results.mjs', '--paired', ...paths], { encoding: 'utf8' });
  const valid = compare();
  assert.equal(valid.status, 0, valid.stderr);
  const after = join(paths[1]!, '50-relay-a', 'result.json');
  await writeFile(after, JSON.stringify({ ...result, seeds: [1, 2, 3, 5] }));
  assert.match(compare().stderr, /Unmatched/);
  await writeFile(after, JSON.stringify({ ...result, fixtures: undefined }));
  assert.match(compare().stderr, /Incomplete benchmark/);
  await writeFile(after, JSON.stringify({ ...result, report: { findings: [{ eventIds: ['event_help_close'] }] } }));
  assert.match(compare().stderr, /ENOENT.*media/);
  await rm(after);
  const incomplete = compare();
  assert.notEqual(incomplete.status, 0);
  assert.match(incomplete.stderr, /Incomplete campaign/);
});
