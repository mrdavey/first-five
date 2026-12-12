// Pass a benchmark game directory. Copy only its checkpoint into disposable local storage.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { checkpointEncoder, CONTROLLER_BRIDGE_VERSION } from '../../src/contracts/index.ts';
import { LocalRunStore } from '../../src/runner/storage.ts';
import { installControllerBinding } from '../../src/runner/bridge.ts';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(join(process.argv[2], 'checkpoints.sqlite'), { readOnly: true });
const run = JSON.parse(db.prepare('SELECT snapshot FROM runs ORDER BY updated_at DESC LIMIT 1').get().snapshot);
db.close();
const attempt = run.attempts.find(a => run.scenarios.some(s => s.kind === 'scored' && s.id === a.scenarioId));
const scenario = run.scenarios.find(s => s.id === attempt.scenarioId);
const root = await mkdtemp(join(tmpdir(), 'first-five-checkpoints-'));
const store = new LocalRunStore(root);
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage();
  const url = new URL('http://127.0.0.1/measure');
  await page.route(url.href, route => route.fulfill({ body: '<!doctype html>', contentType: 'text/html' }));
  const writes = [];
  const save = store.saveRun.bind(store);
  store.saveRun = async (...args) => {
    const start = performance.now();
    await save(...args);
    writes.push(performance.now() - start);
  };
  await installControllerBinding(page, url, {}, store);
  await page.goto(url.href);
  await page.addScriptTag({ content: 'window.encode = (' + checkpointEncoder.toString() + ')()' });
  for (const count of [20, 100, 200, 500]) {
    writes.length = 0;
    const measurements = await page.evaluate(async ({ run, scenario, attempt, version, count, legacy }) => {
      run.id = 'run_bench_' + count;
      run.attempts = [];
      run.scenarios = [];
      run.limits.scoredAttempts = count;
      for (let i = 0; i < count; i++) {
        const copy = record => JSON.parse(JSON.stringify(record, (_, v) =>
          typeof v === 'string' && /^(?:attempt|scenario|action|observation|event|evidence)_[-\w]+$/.test(v) ? v + '_' + i : v));
        run.attempts.push(copy(attempt));
        run.scenarios.push(copy(scenario));
      }
      const samples = [];
      for (let revision = 0; revision <= 5; revision++) {
        run.revision = revision;
        const start = performance.now();
        const prior = revision ? revision - 1 : null;
        const checkpoint = legacy ? null : window.encode(run, prior);
        await window.__firstFiveBridge({ version, method: 'saveRun', args: [checkpoint?.payload ?? run, prior] });
        checkpoint?.acknowledge();
        if (revision) samples.push(performance.now() - start);
      }
      return { bytes: JSON.stringify(run).length, samples };
    }, { run, attempt, scenario, version: CONTROLLER_BRIDGE_VERSION, count, legacy: process.env.LEGACY === '1' });
    const saved = await store.loadRun('run_bench_' + count);
    if (saved.revision !== 5 || saved.attempts.length !== count) throw Error('Incomplete checkpoint');
    console.log(JSON.stringify({ count, actionsPerAttempt: attempt.events.length, ...measurements, writes: writes.slice(1) }));
  }
} finally {
  await browser.close();
  store.close();
  await rm(root, { recursive: true });
}
