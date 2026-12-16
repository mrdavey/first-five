import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  compareEvidence, exampleEvidenceBundle, exampleRunRequest, exampleTestSpec, normalizeRunInput, resolveRunInput,
  type EvidenceBundle,
} from '../../src/contracts/index.ts';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { exportBundle, readBundle } from '../../src/runner/portable-bundle.ts';

test('CLI rejects changed tests and desktop-only routes before loading the operator adapter', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cli-errors-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = join(root, 'never.mjs');
  await writeFile(adapter, 'process.exit(50);');
  const invalid = join(root, 'invalid.json');
  await writeFile(invalid, JSON.stringify({ ...exampleTestSpec, question: 'Changed?' }));
  const cli = (...args: string[]) => spawnSync(process.execPath, ['bin/first-five.ts', ...args], {
    encoding: 'utf8', env: { ...process.env, FIRST_FIVE_HOME: root },
  });
  const bad = cli('run', invalid, 'examples/beacon.request.json', '--adapter', adapter);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /testDigest/);
  assert.deepEqual((await readdir(root)).sort(), ['invalid.json', 'never.mjs']);
  const unavailable = cli('run', 'examples/beacon.test.json', 'examples/beacon.request.json', '--adapter', adapter);
  assert.equal(unavailable.status, 3);
  assert.match(unavailable.stderr, /player.route/);
});

test('an omitted recording remains readable, extra files, missing files and symlinks do not', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bundle-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'out');
  const run = { ...RUN_EXAMPLES.setup, id: 'run_trial-beacon-a-01' as const,
    ...normalizeRunInput(await resolveRunInput(exampleTestSpec, exampleRunRequest)) };
  assert.equal((await exportBundle(root, run)).mediaPolicy, 'omitted');
  assert.deepEqual(await readdir(root), []);
  const original = await exportBundle(root, run, [], target);
  await assert.rejects(exportBundle(root, run, [], target), /already exists/);
  assert.deepEqual(await readBundle(target), original);
  const extra = join(target, 'extra');
  await writeFile(extra, 'x');
  await assert.rejects(readBundle(target), /unexpected/i);
  await rm(extra);
  const manifest = join(target, 'manifest.json');
  await rm(manifest);
  await assert.rejects(readBundle(target));
  const external = join(root, 'external');
  await writeFile(external, JSON.stringify(original) + '\n');
  assert.deepEqual(await readBundle(external), original);
  await symlink(external, manifest);
  await assert.rejects(readBundle(target));
  await rm(manifest);
  await writeFile(manifest, '{}');
  await assert.rejects(readBundle(target), /checksum/);
});

test('build and hint comparisons require one observed difference with a matching protocol and model', () => {
  const bundle: EvidenceBundle = structuredClone(exampleEvidenceBundle);
  bundle.phase = 'completed';
  bundle.request.seed = 'seed1';
  bundle.attempts.push({
    id: 'attempt_1', scenarioId: 'scenario_1', conditionId: 'unaided', stopReason: 'decision-limit', decisions: 1,
    inputs: 1, rejected: 0, milestones: [], failures: [],
    observations: [{ id: 'observation_1', frameId: 'evidence_1', captions: [], gameVersion: 'game1' }],
    events: [{ id: 'event_1', actionId: 'action_1', beforeObservationId: 'observation_1', action: { type: 'key', key: 'Enter' },
      source: 'device', route: 'device-preferred', result: 'applied', videoOffsetMs: 100, model: 'test-v1' }],
  });
  const other = structuredClone(bundle);
  other.request.build.id = 'new';
  assert.equal(compareEvidence(bundle, other).comparison, 'descriptive');
  other.attempts[0]!.observations[0]!.gameVersion = 'game2';
  assert.equal(compareEvidence(bundle, other).comparison, 'build');
  other.request.limits.maxAttemptMs++;
  assert.ok(compareEvidence(bundle, other).issues.includes('changed limits'));
  other.request.limits.maxAttemptMs--;
  other.request.conditionId = other.attempts[0]!.conditionId = 'one-hint';
  assert.equal(compareEvidence(bundle, other).comparison, 'descriptive');
  other.request.build.id = bundle.request.build.id;
  other.attempts[0]!.observations[0]!.gameVersion = 'game1';
  assert.equal(compareEvidence(bundle, other).comparison, 'hint');
  delete other.attempts[0]!.events[0]!.model;
  assert.ok(compareEvidence(bundle, other).issues.includes('missing model version'));
});
