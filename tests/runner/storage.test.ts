import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import { summarizeRun } from '../../src/contracts/index.ts';
import { installEvidenceRoute, LocalRunStore } from '../../src/runner/storage.ts';

test('checkpoints survive reopening and competing writers cannot replace a newer revision', async t => {
  const root = await mkdtemp(join(tmpdir(), 'first-five-checkpoints-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = new LocalRunStore(root);
  const second = new LocalRunStore(root);
  const run = RUN_EXAMPLES.setup;
  try {
    assert.equal(await first.loadRun(run.id), null);
    await first.saveRun(run, null);
    await assert.rejects(second.saveRun(run, null), /conflict/);
    const outcomes = await Promise.allSettled([
      first.saveRun({ ...run, phase: 'discovery', revision: 1 }, 0),
      second.saveRun({ ...run, phase: 'stopped', revision: 1 }, 0),
    ]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    await assert.rejects(second.saveRun({ ...run, revision: 4 }, 1), /revision/);
  } finally {
    first.close();
    second.close();
  }
  const reopened = new LocalRunStore(root);
  try {
    const saved = await reopened.loadRun(run.id);
    assert.equal(saved?.revision, 1);
    assert.equal(saved?.phase, 'discovery');
    assert.deepEqual(await reopened.listRuns(), [saved]);
  } finally {
    reopened.close();
  }
});

test('compact history migrates old checkpoints and tracks revisions, report comparisons and deletion atomically', async t => {
  const root = await mkdtemp(join(tmpdir(), 'first-five-history-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'checkpoints.sqlite');
  const candidate = structuredClone(RUN_EXAMPLES.completed);
  const legacy = new DatabaseSync(path);
  legacy.exec('CREATE TABLE runs(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated_at TEXT NOT NULL, snapshot TEXT NOT NULL)');
  legacy.prepare('INSERT INTO runs VALUES (?,?,?,?)').run(candidate.id, candidate.revision, candidate.updatedAt, JSON.stringify(candidate));
  legacy.close();
  const current = { ...RUN_EXAMPLES.setup, id: 'run_current' as const, createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z' };
  const early = { ...candidate, id: 'run_early' as const, revision: 0, endedEarly: true,
    report: { ...candidate.report!, completedAt: '2026-12-01T00:00:00.000Z' } };
  const store = new LocalRunStore(root);
  try {
    assert.deepEqual(await store.listRunSummaries(), [summarizeRun(candidate)]);
    await store.saveRun(early, null);
    await store.saveRun(current, null);
    assert.equal((await store.previousResults(current.id))?.runId, candidate.id);
    await store.saveRun({ ...early, endedEarly: false, revision: 1 }, 0);
    assert.equal((await store.previousResults(current.id))?.runId, early.id);
    assert.deepEqual(await store.listRunSummaries(), (await store.listRuns()).map(summarizeRun));
    const database = new DatabaseSync(path);
    database.exec("CREATE TRIGGER reject_summary BEFORE INSERT ON run_history WHEN NEW.id='run_current' BEGIN SELECT RAISE(ABORT,'summary write failed'); END");
    try {
      await assert.rejects(store.saveRun({ ...current, revision: 1, phase: 'stopped' }, 0), /summary write failed/);
      assert.deepEqual(await store.loadRun(current.id), current);
      assert.deepEqual((await store.listRunSummaries()).find(r => r.id === current.id), summarizeRun(current));
    } finally {
      database.exec('DROP TRIGGER reject_summary');
      database.close();
    }
  } finally { store.close(); }
  const olderWriter = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  const stopped = { ...current, revision: 1, phase: 'stopped' as const };
  try {
    olderWriter.prepare('UPDATE runs SET revision=?, snapshot=? WHERE id=?')
      .run(stopped.revision, JSON.stringify(stopped), current.id);
    olderWriter.prepare('DELETE FROM runs WHERE id=?').run(early.id);
  } finally { olderWriter.close(); }
  const reopened = new LocalRunStore(root);
  try {
    assert.deepEqual(await reopened.listRunSummaries(), [summarizeRun(stopped), summarizeRun(candidate)]);
    assert.equal((await reopened.previousResults(current.id))?.runId, candidate.id);
    await reopened.deleteRuns([candidate.id]);
    assert.equal(await reopened.previousResults(current.id), null);
    assert.deepEqual(await reopened.listRunSummaries(), [summarizeRun(stopped)]);
  } finally { reopened.close(); }
});

test('evidence URLs address a file within one run, including when its checkpoint is pending', async t => {
  const root = await mkdtemp(join(tmpdir(), 'first-five-media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalRunStore(root);
  try {
    await mkdir(join(root, 'run_first', 'media'), { recursive: true });
    await writeFile(join(root, 'run_first', 'media', 'evidence_recording.webm'), 'sample');
    const url = await store.evidenceUrl('run_first', 'evidence_recording');
    assert.match(url, /^\/[^/]/);
    await assert.rejects(store.evidenceUrl('run_second', 'evidence_recording'), /unavailable/);
    await assert.rejects(store.evidenceUrl('run_..', 'evidence_recording'), /Invalid/);
    await assert.rejects(store.evidenceUrl('run_first', 'evidence_../../private'), /Invalid/);
  } finally {
    store.close();
  }
});

test('the controller can request a recording by byte range and reopen it for seeking', async t => {
  const root = await mkdtemp(join(tmpdir(), 'first-five-range-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalRunStore(root);
  t.after(() => store.close());
  await mkdir(join(root, 'run_first', 'media'), { recursive: true });
  await writeFile(join(root, 'run_first', 'media', 'evidence_v.webm'), '0123456789');
  const controller = 'http://127.0.0.1:4173/controller';
  const mediaUrl = new URL(await store.evidenceUrl('run_first', 'evidence_v'), controller);
  const frame = {};
  let current = controller;
  type Route = import('playwright').Route;
  let handle!: (route: Route) => Promise<void>;
  const page = {
    url: () => current,
    mainFrame: () => frame,
    context: () => ({
      route: (match: (url: URL) => boolean, handler: typeof handle) => {
        assert.equal(match(mediaUrl), true);
        assert.equal(match(new URL('/game', controller)), false);
        handle = handler;
      },
    }),
  } as unknown as import('playwright').Page;
  await installEvidenceRoute(page, store, controller);
  async function request(range: string, caller = frame) {
    let result!: NonNullable<Parameters<Route['fulfill']>[0]>;
    const route = {
      request: () => ({
        serviceWorker: () => null, frame: () => caller, method: () => 'GET',
        url: () => mediaUrl.href, headers: () => ({ range }),
      }),
      fulfill: (response: typeof result) => { result = response; },
    };
    await handle(route as unknown as Route);
    return result;
  }
  const middle = await request('bytes=3-5');
  assert.equal(middle.status, 206);
  assert.equal(middle.headers?.['content-range'], 'bytes 3-5/10');
  assert.equal(String(middle.body), '345');
  assert.equal(String((await request('bytes=-2')).body), '89');
  assert.equal((await request('bytes=10-')).status, 416);
  assert.equal((await request('bytes=0-2', {})).status, 403);
  current = new URL('/away', controller).href;
  assert.equal((await request('bytes=0-2')).status, 403);
});

test('game lessons survive a restart, isolate game URLs and update together with the report checkpoint', async t => {
  const root = await mkdtemp(join(tmpdir(), 'first-five-lessons-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = structuredClone(RUN_EXAMPLES.completed);
  run.revision = 0;
  run.knowledge = { controls: ['Key K — move'], objectives: [], triedPaths: [], limitations: [], clarifications: ['K moves left.'] };
  const store = new LocalRunStore(root);
  try {
    await store.saveRun(run, null);
    await assert.rejects(store.saveRun({ ...run, knowledge: { ...run.knowledge, controls: ['invented'] } }, null), /conflict/);
  } finally { store.close(); }
  const reopened = new LocalRunStore(root);
  try {
    assert.deepEqual((await reopened.loadGameLessons(run.input.gameUrl))?.controls, ['Key K — move']);
    assert.deepEqual((await reopened.loadRun(run.id))?.report, run.report);
    assert.equal(await reopened.loadGameLessons('https://another-game.test/'), null);
    const newer = { ...run, id: 'run_next' as const, knowledge: { ...run.knowledge, controls: ['Key K — jump'] } };
    await reopened.saveRun(newer, null);
    const learned = await reopened.loadGameLessons(run.input.gameUrl);
    assert.deepEqual(learned?.controls, ['Key K — jump']);
    assert.deepEqual(learned?.clarifications, ['K moves left.']);
  } finally { reopened.close(); }
});

test('bulk deletion removes selected checkpoints and folders and preserves shared lessons across restarts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'first-five-delete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalRunStore(root);
  const run = { ...RUN_EXAMPLES.completed, revision: 0 };
  const ids = ['run_first', 'run_second', 'run_keep'] as const;
  try {
    for (const id of ids) {
      await store.saveRun({ ...run, id }, null);
      await mkdir(join(root, id, 'media'), { recursive: true });
      await writeFile(join(root, id, 'media', 'evidence_sample.webm'), 'sample');
    }
    await assert.rejects(store.deleteRuns([ids[0], 'run_../bad']), /Invalid/);
    assert.equal((await store.listRuns()).length, 3);
    await mkdir(join(root, 'run_unsaved', 'media'), { recursive: true });
    await writeFile(join(root, 'run_unsaved', 'media', 'evidence_sample.webm'), 'sample');
    assert.equal(await store.deleteRuns([ids[0], ids[1], ids[0], 'run_unsaved']), 0);
    assert.equal(await store.deleteRuns([ids[0], ids[1]]), 0);
    assert.ok(await store.findMedia('run_unsaved', 'evidence_sample'));
    await assert.rejects(store.saveRun({ ...run, id: ids[0], revision: 1 }, 0), /conflict/);
  } finally { store.close(); }
  const reopened = new LocalRunStore(root);
  try {
    assert.deepEqual((await reopened.listRuns()).map(item => item.id), [ids[2]]);
    assert.equal(await reopened.findMedia(ids[0], 'evidence_sample'), null);
    assert.equal(await reopened.findMedia(ids[1], 'evidence_sample'), null);
    assert.ok(await reopened.findMedia(ids[2], 'evidence_sample'));
    await reopened.deleteRuns([ids[2]]);
    assert.ok(run.knowledge);
    assert.deepEqual(await reopened.loadGameLessons(run.input.gameUrl), run.knowledge);
  } finally { reopened.close(); }
});

test('restart finishes queued deletions and deleting legacy checkpoints retains the newest game lessons', async t => {
  const root = await mkdtemp(join(tmpdir(), 'first-five-legacy-delete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalRunStore(root);
  const old = { ...RUN_EXAMPLES.completed, revision: 0 };
  const latest = { ...old, id: 'run_latest' as const, updatedAt: '2027-01-01T00:00:00Z',
    knowledge: { ...old.knowledge!, objectives: ['Latest objective'] } };
  try {
    await store.saveRun(old, null);
    await store.saveRun(latest, null);
  } finally { store.close(); }
  const lessons = new DatabaseSync(join(root, 'game-lessons.sqlite'));
  lessons.exec('DELETE FROM games');
  lessons.close();
  const checkpoints = new DatabaseSync(join(root, 'checkpoints.sqlite'));
  checkpoints.prepare('INSERT INTO pending_folder_deletions VALUES (?)').run('run_interrupted');
  checkpoints.close();
  await mkdir(join(root, 'run_interrupted', 'media'), { recursive: true });
  await writeFile(join(root, 'run_interrupted', 'media', 'evidence_frame.png'), 'sample');
  const reopened = new LocalRunStore(root);
  try {
    assert.equal(await reopened.findMedia('run_interrupted', 'evidence_frame'), null);
    await reopened.deleteRuns([old.id, latest.id]);
    assert.deepEqual(await reopened.loadGameLessons(old.input.gameUrl), latest.knowledge);
  } finally { reopened.close(); }
});
