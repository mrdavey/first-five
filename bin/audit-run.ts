import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { classifyVisibleFailure, isRecordId } from '../src/contracts/index.ts';
import type { RunRecord } from '../src/contracts/index.ts';
import { visibleGameKeys } from '../src/game-controls.ts';
import { findSavedMedia } from '../src/runner/storage.ts';
import { ScreenTextReader } from '../src/runner/screen-text.ts';
import { auditReport, describePlayCoverage } from '../src/investigator/play-coverage.ts';

const [id, directory] = process.argv.slice(2);
if (!isRecordId('run', id) || process.argv.length > 4) throw new Error('Usage: node bin/audit-run.ts <run-id> [runs-directory]');
const root = resolve(directory ?? '.first-five/runs');
const db = new DatabaseSync(join(root, 'checkpoints.sqlite'), { readOnly: true });
let run: RunRecord;
try {
  const row = db.prepare('SELECT snapshot FROM runs WHERE id=?').get(id);
  if (!row) throw new Error('Unknown saved run.');
  run = JSON.parse(String(row.snapshot));
} finally {
  db.close();
}
if (run.id !== id || run.schemaVersion !== 1) throw new Error('Unsupported checkpoint.');
const reader = new ScreenTextReader();
let scanned = 0, unavailable = 0;
try {
  for (const attempt of run.attempts) {
    const readable = [];
    for (const evidence of attempt.evidence) {
      if (!isRecordId('evidence', evidence.id) || evidence.attemptId !== attempt.id) continue;
      const file = await findSavedMedia(root, id, evidence.id);
      if (!file?.size || !file.mime.startsWith(evidence.kind === 'video' ? 'video/' : 'image/')) { unavailable++; continue; }
      if (evidence.kind === 'video') {
        readable.push(evidence);
        continue;
      }
      const observation = attempt.observations.find(o => o.frameId === evidence.id);
      if (!observation) continue;
      const bytes = await readFile(file.path).catch(() => undefined);
      if (!bytes?.length) { unavailable++; continue; }
      if (observation.visibleFailure) { readable.push(evidence); continue; }
      const lines = await reader.read(bytes, observation.width, observation.height);
      if (!lines) { unavailable++; continue; }
      readable.push(evidence);
      const captions = lines.map(c => c.label);
      observation.visibleFailure = classifyVisibleFailure(captions);
      for (const line of captions) {
        if (!visibleGameKeys([line]).length) continue;
        attempt.taughtControls ??= [];
        if (attempt.taughtControls.length < 8 && !attempt.taughtControls.includes(line)) attempt.taughtControls.push(line);
      }
      scanned++;
    }
    // Missing files must never become citations in the independent local audit.
    attempt.evidence = readable;
  }
} finally {
  await reader.close();
}
const coverage = describePlayCoverage(run);
const report = auditReport(run);
if (unavailable) report.limitations.push(`${unavailable} media items could not be checked.`);
console.log(JSON.stringify({ runId: id, scannedFrames: scanned, ...report, coverage }, null, 2));
