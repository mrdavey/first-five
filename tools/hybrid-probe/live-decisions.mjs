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
      latency, machine, fixtures, revision, failure, folder };
  }));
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
    await writeFile(join(root, 'results.json'), JSON.stringify({ protocolHash, completed }, null, 2));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
