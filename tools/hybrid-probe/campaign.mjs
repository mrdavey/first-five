import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { arch, cpus, loadavg, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { seededGames } from '../../tests/fixtures/seeded.ts';
import { createDecisionTransport } from '../../src/runner/decisions.ts';
import { measurePlay, p95 } from '../../src/investigator/performance.ts';
import { ChromeRunner } from '../../src/runner/browser.ts';
import { chromeLaunchEnv } from '../../src/runner/chrome-args.ts';
import { LocalRunStore } from '../../src/runner/storage.ts';
import { installControllerBinding } from '../../src/runner/bridge.ts';
import { auditReport, describePlayCoverage } from '../../src/investigator/play-coverage.ts';
import { scoredRoundResults, scoredOutcomes } from '../../src/investigator/round-results.ts';
import { probeLaunchOptions } from './launch.ts';

const arm = process.argv[2];
if (arm !== undefined && !['full', '500', '1000'].includes(arm)) throw Error('Unknown benchmark arm');
if (arm && !process.env.FIRST_FIVE_DECISIONS_API_KEY) throw Error('Live comparison requires FIRST_FIVE_DECISIONS_API_KEY');
const profile = resolve(process.env.PROBE_PROFILE || '.first-five/benchmark-profile');
const trials = Number(process.env.TRIALS ?? 1);
const firstTrial = Number(process.env.FIRST_TRIAL ?? 0);
if (!Number.isSafeInteger(firstTrial) || firstTrial < 0) throw Error('FIRST_TRIAL must be a nonnegative integer');
const scoredAttempts = Number(process.env.ROUNDS ?? 3);
const variants = (process.env.GAMES ?? 'relay-a,relay-b,keyboard').split(',');
if (new Set(variants).size !== variants.length) throw Error('Select each benchmark game once');
if (variants.some(v => !['relay-a', 'relay-b', 'keyboard', 'tap'].includes(v))) throw Error('Unknown benchmark game');
const players = process.env.PLAYERS ?? '1';
const concurrency = players === 'auto' ? players : Number(players);
if (![trials, scoredAttempts, ...(players === 'auto' ? [] : [concurrency])].every(n => Number.isSafeInteger(n) && n > 0)) {
  throw Error('Provide positive integer trial, round and player counts or PLAYERS=auto');
}
if (!Number.isSafeInteger((firstTrial + trials) * (scoredAttempts + 2) * 76753)) throw Error('Trial range exceeds safe seed precision');
const limits = { concurrency, scoredAttempts, maxDecisionsPerAttempt: 14, maxAttemptMs: 60000, maxFollowUps: 0 };
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
// Include local edits to playable fixtures and ignore unrelated documentation changes.
const sources = await Promise.all(['seeded.ts', 'keyboard/index.html', 'relay/index.html', 'mouse-working/index.html'].map(path =>
  readFile(new URL('../../tests/fixtures/' + path, import.meta.url), 'utf8')));
const fixtures = createHash('sha256').update(JSON.stringify(sources)).digest('hex');
await mkdir('.first-five/benchmarks', { recursive: true });
const root = await mkdtemp(resolve('.first-five/benchmarks/device-'));
console.log(root);
const server = await createServer({ cacheDir: join(root, '.vite'), server: { host: '127.0.0.1', port: 5201, hmr: false } });
let controller, browser;
try {
  await server.listen();
  const url = new URL('/tools/hybrid-probe/campaign.html', server.resolvedUrls.local[0]);
  controller = await chromium.launchPersistentContext(profile, probeLaunchOptions());
  browser = await chromium.launch({ channel: 'chrome', env: chromeLaunchEnv() });
  const metadata = { revision: git('rev-parse', 'HEAD'), changes: git('status', '--short'),
    fixtures, chrome: browser.version(),
    machine: [platform(), release(), arch(), cpus()[0].model], limits, endpoint: 'local audit after play' };
  await writeFile(join(root, 'manifest.json'), JSON.stringify({ ...metadata, firstTrial, trials, variants }, null, 2));
  for (let trial = firstTrial; trial < firstTrial + trials; trial++) {
    const games = await seededGames(trial * (scoredAttempts + 2));
    try {
      for (const game of variants) {
        const folder = join(root, trial + '-' + game);
        await mkdir(folder);
        const initialLoad = loadavg();
        const store = new LocalRunStore(folder);
        const runner = new ChromeRunner(browser, folder);
        const page = await controller.newPage();
        try {
          await page.route('**/*', route => new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
          const decisions = arm && arm !== 'full' ? createDecisionTransport(process.env.FIRST_FIVE_DECISIONS_API_KEY) : undefined;
          await installControllerBinding(page, url, runner, store, undefined, undefined, decisions);
          await page.goto(url.href);
          await page.waitForFunction(() => window.ready);
          const timeout = (scoredAttempts + 2) * 65000 + 60000;
          const input = { gameUrl: games.origin + '/' + game, mode: 'progression', allowCloudFrames: Boolean(arm), ...(decisions && { decisionIntervalMs: Number(arm) }), limits };
          await page.evaluate(job => { window.job = job; }, { timeout, input });
          await page.click('button');
          await page.waitForFunction(() => window.result, null, { timeout: timeout + 30000 });
          const result = await page.evaluate(() => window.result);
          if (result.error) throw Error(result.error);
          const run = await store.loadRun(result.id);
          const report = auditReport(run);
          const scored = scoredOutcomes(scoredRoundResults(run));
          const coverage = describePlayCoverage(run);
          const attempts = run.attempts.filter(a => run.scenarios.some(s => s.id === a.scenarioId && s.kind === 'scored'));
          const failures = attempts.filter(a => a.observations.some(o => /next level could not load/i.test(o.visibleFailure ?? ''))).length;
          const reached = game === 'relay-b' ? failures : scored.wins;
          const detected = game === 'relay-b' && report.findings.some(f => /could not load/i.test(f.title));
          const falseFindings = report.findings.filter(f => game !== 'relay-b' || !/could not load/i.test(f.title)).length;
          const model = await readdir(join(profile, 'OptGuideOnDeviceModel')).catch(() => []);
          const performance = measurePlay(run);
          const latency = values => {
            const ordered = [...values].sort((a, b) => a - b);
            const middle = Math.floor(ordered.length / 2);
            const median = ordered.length ? (ordered[middle] + ordered[Math.floor((ordered.length - 1) / 2)]) / 2 : null;
            return { count: ordered.length, median, p95: p95(ordered) };
          };
          const summary = { ...metadata, arm, performance, latency: { model: latency(performance.model), rule: latency(performance.rule) },
            decisionModel: decisions ? 'gemini-decision-2' : null, model, initialLoad, finalLoad: loadavg(), game, trial, seeds: games.seeds.get('/' + game), id: run.id,
            phase: run.phase, failure: run.failure, scored, reached, detected, falseFindings, coverage, report,
            metrics: run.metrics, calls: result.calls, attempts: attempts.map(a => ({ id: a.id, stop: a.outcome, events: a.events })) };
          await writeFile(join(folder, 'result.json'), JSON.stringify(summary, null, 2));
          console.log(game, run.id, run.phase, scored, reached, detected, falseFindings, run.failure ?? '');
          if (!arm && !run.attempts.some(a => a.events.some(e => e.inference.source === 'device'))) throw Error('No device actions recorded');
        } catch (error) {
          if (!arm) throw error;
          await writeFile(join(folder, 'result.json'), JSON.stringify({ ...metadata, arm, game, trial, phase: 'failed',
            failure: String(error), reached: 0, detected: false, falseFindings: null, seeds: games.seeds.get('/' + game) ?? [] }, null, 2));
        } finally {
          await page.close();
          await runner.shutdown();
          store.close();
        }
      }
    } finally { await games.close(); }
  }
} finally {
  await browser?.close();
  await controller?.close();
  await server.close();
  await rm(join(root, '.vite'), { recursive: true, force: true });
}
