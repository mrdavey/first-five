import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { measurePlay, p95 } from '../../src/investigator/performance.ts';

if (!process.argv[2]) throw Error('Pass a benchmark directory');
for (const root of process.argv.slice(2)) {
  const groups = new Map();
  const files = await readdir(root);
  const manifest = files.includes('manifest.json') && JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  const expected = manifest ? Array.from({ length: manifest.trials }, (_, i) =>
    manifest.variants.map(game => i + '-' + game)).flat() : files;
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
    const run = JSON.parse(db.prepare('SELECT snapshot FROM runs WHERE id=?').get(result.id).snapshot);
    db.close();
    const row = { ...result, ...measurePlay(run) };
    for (const label of [result.game, 'all']) {
      const group = groups.get(label) ?? [];
      group.push(row);
      groups.set(label, group);
    }
  }
  if (!groups.size) throw Error('No campaigns in ' + root);
  console.log(root);
  for (const [game, rows] of groups) {
    const sum = read => rows.reduce((n, row) => n + read(row), 0);
    const questions = sum(r => r.questions);
    const elapsed = rows.every(r => r.metrics?.elapsedMs > 0) ? sum(r => r.metrics.elapsedMs) : null;
    const model = rows.flatMap(r => r.model), rule = rows.flatMap(r => r.rule);
    const faults = rows.filter(r => r.game === 'relay-b' && r.reached);
    console.log(JSON.stringify({ game, campaigns: rows.length, rounds: sum(r => r.limits.scoredAttempts),
      reached: sum(r => r.reached), reachedFaultyCampaigns: faults.length, detected: faults.filter(r => r.detected).length,
      falseFindings: sum(r => r.falseFindings), testerStops: sum(r => r.scored.testerStops),
      stale: sum(r => r.stale), timeouts: rows.every(r => r.timeouts !== null) ? sum(r => r.timeouts) : null,
      questions, elapsedMs: elapsed, perMinute: elapsed ? +(questions * 60000 / elapsed).toFixed(2) : null,
      modelInputs: model.length, modelP95: p95(model), ruleInputs: rule.length, ruleP95: p95(rule) }));
  }
}
