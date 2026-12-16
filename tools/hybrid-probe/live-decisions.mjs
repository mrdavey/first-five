import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const games = ['keyboard', 'tap', 'relay-a', 'relay-b'];
const arms = ['full', '500', '1000'];

export function schedule(sample = 20) {
  if (!Number.isSafeInteger(sample) || sample < 1 || sample > 100) throw Error('Use 1 to 100 scored trials.');
  const rows = [];
  for (let i = -1; i < sample; i++) {
    const first = (i + 1) % 3;
    for (let n = 0; n < 3; n++) rows.push({ warmup: i < 0, trial: i < 0 ? 0 : 10000 + i, arm: arms[(first + n) % 3] });
  }
  return rows;
}

async function execute(row) {
  const child = spawn(process.execPath, ['tools/hybrid-probe/campaign.mjs', row.arm], { stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, FIRST_TRIAL: String(row.trial), TRIALS: '1', GAMES: games.join(','), ROUNDS: '3', PLAYERS: '1' } });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; process.stderr.write(chunk); });
  const status = await new Promise((done, fail) => child.once('error', fail).once('close', done));
  const folder = log.split('\n').find(line => line.startsWith(resolve('.first-five/benchmarks/device-')));
  return Promise.all(games.map(async game => {
    const result = folder && await readFile(join(folder, row.trial + '-' + game, 'result.json'), 'utf8').catch(() => null);
    if (!result) return { ...row, game, reached: 0, detected: false, phase: 'failed', failure: 'Campaign exited ' + status };
    const { phase, reached, detected, falseFindings, metrics, seeds, model, decisionModel, chrome, latency, attempts, performance, machine, fixtures, revision, failure } = JSON.parse(result);
    const events = attempts?.flatMap(a => a.events) ?? [];
    const routes = {};
    for (const event of events) {
      const route = event.inference.model || event.inference.source;
      routes[route] = (routes[route] ?? 0) + 1;
    }
    return { ...row, game, phase, reached, detected, falseFindings, missedReachedDefect: game === 'relay-b' && reached > 0 && !detected,
      confirmedQuestions: performance?.questions ?? null, questionsPerMinute: performance?.perMinute ?? null,
      routes, provider: metrics?.decisions, sdkCalls: metrics?.sdkCalls, stops: attempts?.map(a => a.stop?.stopReason), seeds, model, decisionModel, chrome,
      latency, modelSamples: performance?.model ?? [], ruleSamples: performance?.rule ?? [],
      machine, fixtures, revision, failure, folder };
  }));
}

function latency(values) {
  if (!values.length) return { count: 0, median: null, p95: null };
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, median: (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2,
    p95: sorted[Math.ceil(sorted.length * .95) - 1] };
}

export function summarize(protocol, completed) {
  const scored = completed.filter(row => !row.warmup);
  const groups = [];
  for (const game of protocol.games) for (const arm of arms) {
    const rows = scored.filter(row => row.game === game && row.arm === arm);
    const scheduled = protocol.rows.filter(row => !row.warmup && row.arm === arm).length;
    const reviewed = rows.filter(row => Number.isInteger(row.falseFindings));
    const paired = rows.filter(row => {
      const siblings = scored.filter(s => s.game === game && s.trial === row.trial);
      const key = point => JSON.stringify([point.seeds, point.fixtures, point.machine, point.chrome]);
      return new Set(siblings.map(s => s.arm)).size === arms.length && row.seeds?.length === protocol.rounds + 2 &&
        siblings.every(s => key(s) === key(row));
    });
    const attempts = rows.flatMap(row => row.stops ?? []);
    groups.push({ game, arm, scheduled, recorded: rows.length, failed: rows.filter(r => r.phase === 'failed').length,
      missing: scheduled - rows.length, paired: paired.length, reached: rows.filter(r => r.reached > 0).length,
      detected: rows.filter(r => r.detected).length, missedReachedDefects: rows.filter(r => r.missedReachedDefect).length,
      falseFindings: reviewed.reduce((n, r) => n + r.falseFindings, 0), unaudited: scheduled - reviewed.length,
      scoredSlots: scheduled * protocol.rounds, recordedStops: attempts.length,
      testerStops: attempts.filter(reason => reason === 'model-error' || reason === 'browser-error').length,
      modelLatencyMs: latency(rows.flatMap(r => r.modelSamples ?? [])), ruleLatencyMs: latency(rows.flatMap(r => r.ruleSamples ?? [])) });
  }
  return groups;
}

async function main() {
  if (process.argv[2] !== '--live' || !process.env.FIRST_FIVE_DECISIONS_API_KEY) throw Error('Pass --live and configure FIRST_FIVE_DECISIONS_API_KEY in Node.');
  const rows = schedule(Number(process.env.TRIALS ?? 20));
  await mkdir('.first-five/benchmarks', { recursive: true });
  const root = await mkdtemp(resolve('.first-five/benchmarks/paired-'));
  const protocol = { rows, games, rounds: 3, workers: 1, deadlinesMs: [60000, 1200], report: 'local evidence audit',
    promotion: { reach: 0.9, reachedDefectRecall: 0.9, falseFindings: 0, maxStopRateExclusive: 0.05, minimumP95Improvement: 0.25 } };
  const manifest = JSON.stringify(protocol, null, 2);
  await writeFile(join(root, 'protocol.json'), manifest);
  const protocolHash = createHash('sha256').update(manifest).digest('hex');
  console.log(root, protocolHash);
  const completed = [];
  for (const row of rows) {
    completed.push(...await execute(row));
    await writeFile(join(root, 'results.json'), JSON.stringify({ protocolHash, completed, aggregates: summarize(protocol, completed) }, null, 2));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
