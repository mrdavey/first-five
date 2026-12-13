import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildReplayIndex } from '../../src/contracts/index.ts';
import { measurePlay, p95 } from '../../src/investigator/performance.ts';

const paired = process.argv[2] === '--paired';
const roots = process.argv.slice(paired ? 3 : 2);
if (!roots.length || paired && roots.length !== 2) throw Error('Pass benchmark directories or --paired BEFORE AFTER');
const pairKeys = [];
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length ? Math.round((sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2) : null;
}

async function checkFindings(folder, run, report) {
  if (report.findings.some(f => !f.eventIds.length)) throw Error('Uncited finding');
  const ids = new Set(report.findings.flatMap(f => f.eventIds));
  const replays = buildReplayIndex(run, ids);
  const media = new Set();
  for (const id of ids) {
    const replay = replays.get(id);
    if (!replay) throw Error('Missing replay for ' + id);
    for (const item of [replay.before, replay.after, replay.video]) {
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'video/webm': 'webm', 'video/mp4': 'mp4' }[item.mimeType];
      media.add(join(folder, run.id, 'media', item.id + '.' + ext));
    }
  }
  await Promise.all([...media].map(async path => {
    if (!(await stat(path)).size) throw Error('Empty evidence file ' + path);
  }));
  return ids.size;
}

for (const root of roots) {
  const keys = [];
  const groups = new Map();
  const files = await readdir(root);
  const manifest = files.includes('manifest.json') && JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  const expected = manifest ? Array.from({ length: manifest.trials }, (_, i) =>
    manifest.variants.map(game => (manifest.firstTrial ?? 0) + i + '-' + game)).flat() : files;
  for (const name of expected) {
    if (!/^\d+-(?:relay-a|relay-b|keyboard)$/.test(name)) continue;
    const folder = join(root, name);
    const raw = await readFile(join(folder, 'result.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      process.exitCode = 1;
      console.error('Incomplete campaign excluded from totals:', folder);
    });
    if (raw === undefined) continue;
    const result = JSON.parse(raw);
    const db = new DatabaseSync(join(folder, 'checkpoints.sqlite'), { readOnly: true });
    let run;
    try { run = JSON.parse(db.prepare('SELECT snapshot FROM runs WHERE id=?').get(result.id).snapshot); }
    finally { db.close(); }
    if (paired && (!manifest || name !== result.trial + '-' + result.game || !result.seeds?.length ||
        !result.machine?.length || !result.chrome || !result.fixtures || !result.endpoint || !result.model?.length ||
        run.phase !== 'investigating' || result.phase !== run.phase ||
        result.seeds.length !== result.limits.scoredAttempts + 2 || result.scored.rounds !== result.limits.scoredAttempts)) {
      throw Error('Incomplete benchmark for ' + name);
    }
    keys.push(JSON.stringify([name, result.game, result.trial, result.seeds, result.limits, result.machine,
      result.chrome, result.model, result.fixtures, result.endpoint]));
    const citations = await checkFindings(folder, run, result.report);
    const row = { ...result, ...measurePlay(run), citations };
    for (const label of [result.game, 'all']) {
      const group = groups.get(label) ?? [];
      group.push(row);
      groups.set(label, group);
    }
  }
  if (!groups.size) throw Error('No campaigns in ' + root);
  if (paired) {
    if (process.exitCode) throw Error('Incomplete pair');
    pairKeys.push(JSON.stringify(keys.sort()));
    if (pairKeys.at(-1) !== pairKeys[0]) throw Error('Unmatched games, seeds, limits, fixtures, model or host');
  }
  console.log(root);
  for (const [game, rows] of groups) {
    const sum = read => rows.reduce((n, row) => n + read(row), 0);
    const questions = sum(r => r.questions);
    const elapsed = rows.every(r => r.metrics?.elapsedMs > 0) ? sum(r => r.metrics.elapsedMs) : null;
    const model = rows.flatMap(r => r.model), rule = rows.flatMap(r => r.rule);
    const inference = rows.flatMap(r => r.inferenceMs.map(Math.round));
    const calls = rows.every(r => r.calls) ? rows.flatMap(r => r.calls) : null;
    const selectors = calls?.filter(c => c.kind === 'selector' && Number.isFinite(c.ms) && !c.aborted);
    const faults = rows.filter(r => r.game === 'relay-b' && r.reached);
    console.log(JSON.stringify({ game, campaigns: rows.length, rounds: sum(r => r.limits.scoredAttempts),
      reached: sum(r => r.reached), reachedFaultyCampaigns: faults.length, detected: faults.filter(r => r.detected).length,
      citations: sum(r => r.citations), falseFindings: sum(r => r.falseFindings),
      losses: sum(r => r.scored.losses), timeLimits: sum(r => r.attempts.filter(a => a.stop?.stopReason === 'time-limit').length),
      testerStops: sum(r => r.scored.testerStops),
      stale: sum(r => r.stale), timeouts: rows.every(r => r.timeouts !== null) ? sum(r => r.timeouts) : null,
      questions, elapsedMs: elapsed, perMinute: elapsed ? +(questions * 60000 / elapsed).toFixed(2) : null,
      sdkCalls: calls?.length ?? null, selectors: selectors?.length ?? null,
      selectorMedian: median(selectors?.map(c => c.ms) ?? []),
      inferenceMedian: median(inference), inferenceP95: p95(inference),
      modelInputs: model.length, modelMedian: median(model), modelP95: p95(model), ruleInputs: rule.length, ruleP95: p95(rule) }));
  }
}
