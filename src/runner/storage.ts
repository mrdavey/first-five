import { priorRunResults } from '../investigator/round-results.ts';
import { mkdirSync, rmSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page, Route } from 'playwright';
import { canonicalJson, gameUrlSchema, isRecordId, normalizeRunInput, RUN_SCHEMA_VERSION, verifiedStudyTrials, verifyAssignment } from '../contracts/index.ts';
import type { DiscoveryKnowledge, EvidenceId, EvidenceReader, RunId, RunRecord, RunSummary, RunHistoryStore } from '../contracts/index.ts';

const mediaPrefix = '/__first_five_evidence/';
const formats = [
  { ext: 'png', mime: 'image/png' },
  { ext: 'webm', mime: 'video/webm' },
  { ext: 'jpg', mime: 'image/jpeg' },
  { ext: 'jpeg', mime: 'image/jpeg' },
  { ext: 'mp4', mime: 'video/mp4' },
] as const;

function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export async function findSavedMedia(root: string, runId: string, evidenceId: string) {
  if (!isRecordId('run', runId) || !isRecordId('evidence', evidenceId)) return null;
  for (const { ext, mime } of formats) {
    const path = join(root, runId, 'media', evidenceId + '.' + ext);
    try {
      const info = await stat(path);
      if (info.isFile()) return { path, size: info.size, mime };
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return null;
}

function readCheckpoint(snapshot: unknown): RunRecord {
  const run = JSON.parse(String(snapshot)) as RunRecord;
  if (run.schemaVersion !== RUN_SCHEMA_VERSION) throw Error('Unsupported checkpoint version.');
  // Old checkpoints without a saved permission keep their screenshots local on read and retry.
  run.input.allowCloudFrames = run.input.allowCloudFrames === true;
  return run;
}

async function validateStudy(run: RunRecord) {
  const portable = run.input.portable;
  if (!portable) return run;
  const { request, test } = await verifyAssignment(portable);
  const normalized = normalizeRunInput(run.input);
  const seen = new Set<string>();
  if (run.id !== 'run_' + request.requestId || canonicalJson(normalized.input) !== canonicalJson(run.input) ||
      canonicalJson(normalized.limits) !== canonicalJson(run.limits) || run.scenarios.length !== normalized.limits.scoredAttempts ||
      run.scenarios.some((s, index) => {
        if (seen.has(s.id)) return true;
        seen.add(s.id);
        return s.kind !== 'scored' || s.conditionId !== (request.alternate && index % 2 ? test.hint!.conditionId : request.conditionId);
      })) throw Error('Checkpoint conflicts with approved settings or assignments.');
  const evidence = verifiedStudyTrials(run);
  for (const a of run.attempts) {
    const verified = evidence.get(a.id);
    if (!seen.delete(a.scenarioId) || !verified || (a.trial && (
      canonicalJson(a.trial.milestones) !== canonicalJson(verified.milestones) ||
      canonicalJson(a.trial.failures ?? []) !== canonicalJson(verified.failures)))) {
      throw Error('Unverified trial evidence or duplicate assignment.');
    }
  }
  return run;
}

export class LocalRunStore implements RunHistoryStore, EvidenceReader {
  readonly root: string;
  private readonly database: DatabaseSync;

  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(join(root, 'checkpoints.sqlite'));
    this.database.prepare('ATTACH DATABASE ? AS lessons').run(join(root, 'game-lessons.sqlite'));
    this.database.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS lessons.games (url TEXT PRIMARY KEY, knowledge TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_folder_deletions (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        snapshot TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_history (
        id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        url TEXT NOT NULL,
        phase TEXT NOT NULL,
        has_report INTEGER NOT NULL,
        ended_early INTEGER NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS earlier_game_results ON run_history(url, completed_at DESC, id)
        WHERE phase='completed' AND ended_early=0;
      CREATE INDEX IF NOT EXISTS recent_runs ON run_history(updated_at DESC, id);
      DELETE FROM run_history WHERE id NOT IN (SELECT id FROM runs);
      -- Only missing or stale summaries need the full snapshot, including after an older runner wrote to this store.
      INSERT OR REPLACE INTO run_history(id, revision, updated_at, url, phase, has_report, ended_early, completed_at)
        SELECT r.id, r.revision, r.updated_at, json_extract(r.snapshot,'$.input.gameUrl'), json_extract(r.snapshot,'$.phase'),
          json_type(r.snapshot,'$.report') IS 'object', json_extract(r.snapshot,'$.endedEarly') IS 1,
          json_extract(r.snapshot,'$.report.completedAt')
        FROM runs r LEFT JOIN run_history h ON h.id=r.id WHERE h.revision IS NOT r.revision;
    `);
    this.cleanDeletedFolders();
  }

  async saveRun(run: RunRecord, previousRevision: number | null): Promise<void> {
    if (!isRecordId('run', run.id) || run.schemaVersion !== RUN_SCHEMA_VERSION ||
        !Number.isSafeInteger(run.revision) || run.revision < 0 ||
        !(previousRevision === null ? run.revision === 0 :
          Number.isSafeInteger(previousRevision) && previousRevision >= 0 &&
          run.revision === previousRevision + 1)) {
      throw new Error('Invalid run ID, schema version, or checkpoint revision.');
    }
    const independent = run.input.mode === 'independent' || run.input.mode === 'directed';
    const snapshot = JSON.stringify(run);
    if (run.input.portable) run = await validateStudy(readCheckpoint(snapshot));
    this.database.exec('BEGIN IMMEDIATE');
    try {
      if (previousRevision !== null) {
        const prior = this.database.prepare(`SELECT json_extract(snapshot,'$.schemaVersion') AS version,
          json_extract(snapshot,'$.input.portable') AS portable FROM runs WHERE id=?`).get(run.id);
        if (prior && prior.version !== RUN_SCHEMA_VERSION) throw Error('Unsupported checkpoint version.');
        if (prior && (prior.portable || run.input.portable) &&
            canonicalJson(JSON.parse(String(prior.portable))) !== canonicalJson(run.input.portable ?? null)) {
          throw Error('The approved test and request cannot change.');
        }
      }
      const previous = previousRevision === null || !run.knowledge || independent ? undefined :
        this.database.prepare("SELECT json_extract(snapshot,'$.knowledge') AS knowledge FROM runs WHERE id=?").get(run.id);
      const changed = !independent && run.knowledge && previous?.knowledge !== JSON.stringify(run.knowledge);
      const priorLessons = changed ? this.readLessons(gameUrlSchema.parse(run.input.gameUrl)) : undefined;
      const result = previousRevision === null
        ? this.database.prepare(`
            INSERT INTO runs(id, revision, updated_at, snapshot) SELECT ?, ?, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM pending_folder_deletions WHERE id=?)
            ON CONFLICT(id) DO NOTHING
          `).run(run.id, run.revision, run.updatedAt, snapshot, run.id)
        : this.database.prepare(`
            UPDATE runs SET revision=?, updated_at=?, snapshot=? WHERE id=? AND revision=?
          `).run(run.revision, run.updatedAt, snapshot, run.id, previousRevision);
      if (result.changes !== 1) throw new Error('Run checkpoint revision conflict.');
      this.database.prepare(`INSERT OR REPLACE INTO run_history
        (id, revision, updated_at, url, phase, has_report, ended_early, completed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(run.id, run.revision, run.updatedAt, run.input.gameUrl,
          run.phase, Number(Boolean(run.report)), Number(run.endedEarly === true), run.report?.completedAt ?? null);
      if (changed && run.knowledge) {
        const before: DiscoveryKnowledge | undefined = previous?.knowledge ? JSON.parse(String(previous.knowledge)) : undefined;
        const url = gameUrlSchema.parse(run.input.gameUrl);
        const saved = priorLessons ?? { controls: [], objectives: [], triedPaths: [], limitations: [] };
        for (const field of ['controls', 'keys', 'clarifications', 'objectives', 'triedPaths', 'limitations'] as const) {
          if (!run.knowledge[field] && !before?.[field] && !saved[field]) continue;
          const next = run.knowledge[field] ?? [];
          const removed = new Set((before?.[field] ?? []).filter(item => !next.includes(item)));
          const added = next.filter(item => !before?.[field]?.includes(item));
          const replacedBindings = field === 'controls' ? new Set(added.filter(line => line.includes(' — ')).map(line => line.split(' — ')[0])) : new Set();
          if (field === 'limitations') {
            const confirmed = new Set(run.knowledge.controls.filter(line => line.includes(' — ')).map(line => line.split(' — ')[0]));
            for (const item of saved.limitations) {
              if (item.includes(' — ') && !next.includes(item) && confirmed.has(item.split(' — ')[0])) removed.add(item);
            }
          }
          const retained = (saved[field] ?? []).filter(item => !removed.has(item) && !replacedBindings.has(item.split(' — ')[0]));
          saved[field] = [...new Set([...retained, ...added])].slice(-100);
        }
        this.database.prepare('INSERT OR REPLACE INTO lessons.games(url,knowledge) VALUES (?,?)').run(url, JSON.stringify(saved));
      }
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private readLessons(url: string): DiscoveryKnowledge | null {
    const row = this.database.prepare('SELECT knowledge FROM lessons.games WHERE url=?').get(url);
    if (row) return JSON.parse(String(row.knowledge));
    const old = this.database.prepare(`
      SELECT json_extract(r.snapshot,'$.knowledge') AS knowledge FROM run_history h JOIN runs r ON r.id=h.id
      WHERE h.url=? AND json_extract(r.snapshot,'$.knowledge') IS NOT NULL
        AND coalesce(json_extract(r.snapshot,'$.input.mode'),'') NOT IN ('independent','directed')
      ORDER BY h.updated_at DESC, h.id LIMIT 1`).get(url);
    return old ? JSON.parse(String(old.knowledge)) : null;
  }

  async loadGameLessons(url: string) {
    return this.readLessons(gameUrlSchema.parse(url));
  }

  async loadRun(runId: RunId): Promise<RunRecord | null> {
    if (!isRecordId('run', runId)) throw new Error('Invalid run ID.');
    const row = this.database.prepare('SELECT snapshot FROM runs WHERE id=?').get(runId);
    return row ? validateStudy(readCheckpoint(row.snapshot)) : null;
  }

  async previousResults(runId: RunId) {
    const run = await this.loadRun(runId);
    if (!run) return null;
    // Iterate newest first inside the runner. Only the aggregate of one eligible run crosses the bridge.
    const query = this.database.prepare(`SELECT r.snapshot FROM run_history h JOIN runs r ON r.id=h.id
      WHERE h.url=? AND h.phase='completed' AND h.ended_early=0 AND h.completed_at < ?
      ORDER BY h.completed_at DESC, h.id`);
    for (const row of query.iterate(run.input.gameUrl, run.createdAt)) {
      const previous = priorRunResults(run, readCheckpoint(row.snapshot));
      if (previous) return previous;
    }
    return null;
  }

  async listRunSummaries(): Promise<RunSummary[]> {
    const rows = this.database.prepare(`SELECT id, revision, updated_at, url, phase, has_report, ended_early
      FROM run_history ORDER BY updated_at DESC, id`).all();
    return rows.map(row => ({ id: row.id as RunId, revision: Number(row.revision), updatedAt: String(row.updated_at),
      phase: row.phase as RunSummary['phase'], gameUrl: String(row.url), hasReport: row.has_report === 1,
      endedEarly: row.ended_early === 1 }));
  }

  async listRuns(): Promise<RunRecord[]> {
    return Promise.all(this.database.prepare('SELECT snapshot FROM runs ORDER BY updated_at DESC, id').all()
      .map(row => validateStudy(readCheckpoint(row.snapshot))));
  }

  async deleteRuns(runIds: RunId[]): Promise<number> {
    if (!runIds.every(id => isRecordId('run', id))) throw new Error('Invalid run ID.');
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const queue = this.database.prepare('INSERT OR IGNORE INTO pending_folder_deletions SELECT id FROM runs WHERE id=?');
      const remove = this.database.prepare('DELETE FROM runs WHERE id=?');
      // Older installations can have lessons only in their latest checkpoint.
      const legacyGame = this.database.prepare(`
        SELECT json_extract(snapshot,'$.input.gameUrl') AS url FROM runs
        WHERE id=? AND json_extract(snapshot,'$.knowledge') IS NOT NULL
          AND coalesce(json_extract(snapshot,'$.input.mode'),'') NOT IN ('independent','directed')
          AND NOT EXISTS (SELECT 1 FROM lessons.games WHERE url=json_extract(snapshot,'$.input.gameUrl'))`);
      const preserveLessons = this.database.prepare(`
        INSERT INTO lessons.games(url, knowledge)
        SELECT ?, json_extract(snapshot,'$.knowledge') FROM runs
        WHERE json_extract(snapshot,'$.input.gameUrl')=? AND json_extract(snapshot,'$.knowledge') IS NOT NULL
          AND coalesce(json_extract(snapshot,'$.input.mode'),'') NOT IN ('independent','directed')
        ORDER BY updated_at DESC LIMIT 1`);
      for (const id of new Set(runIds)) {
        const game = legacyGame.get(id);
        if (typeof game?.url === 'string') preserveLessons.run(game.url, game.url);
        queue.run(id);
        remove.run(id);
      }
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
    return this.cleanDeletedFolders();
  }

  private cleanDeletedFolders(): number {
    // Keep the cleanup request across restarts if a file is locked or the process exits.
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const queued = this.database.prepare('SELECT id FROM pending_folder_deletions').all();
      const done = this.database.prepare('DELETE FROM pending_folder_deletions WHERE id=?');
      let pending = 0;
      for (const { id } of queued) {
        if (!isRecordId('run', id)) throw new Error('Invalid queued run ID.');
        try {
          rmSync(join(this.root, id), { recursive: true, force: true });
        } catch {
          pending++;
          continue;
        }
        done.run(id);
      }
      this.database.exec('COMMIT');
      return pending;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  async evidenceUrl(runId: RunId, evidenceId: EvidenceId): Promise<string> {
    if (!isRecordId('run', runId) || !isRecordId('evidence', evidenceId)) throw new Error('Invalid evidence ID.');
    if (!(await this.findMedia(runId, evidenceId))) throw new Error('Evidence file unavailable.');
    return mediaPrefix + runId + '/' + evidenceId;
  }

  async findMedia(runId: string, evidenceId: string) {
    return findSavedMedia(this.root, runId, evidenceId);
  }

  close() {
    this.database.close();
  }
}

function parseRange(value: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end ? { start, end } : null;
}

async function serveMedia(route: Route, store: LocalRunStore, controller: URL, page: Page) {
  const request = route.request();
  const document = URL.parse(page.url());
  if (request.serviceWorker() || request.frame() !== page.mainFrame() ||
      document?.origin !== controller.origin || document.pathname !== controller.pathname) {
    return route.fulfill({ status: 403 });
  }
  if (!['GET', 'HEAD'].includes(request.method())) return route.fulfill({ status: 405 });
  const [runId, evidenceId, ...extra] = new URL(request.url()).pathname.slice(mediaPrefix.length).split('/');
  const media = runId && evidenceId && !extra.length && await store.findMedia(runId, evidenceId);
  if (!media) return route.fulfill({ status: 404 });

  const headers = {
    'accept-ranges': 'bytes', 'cache-control': 'private, no-store',
    'content-type': media.mime, 'x-content-type-options': 'nosniff',
  };
  const rangeHeader = request.headers().range;
  const head = request.method() === 'HEAD';
  if (!rangeHeader || head) {
    return route.fulfill({ status: 200, headers: { ...headers, 'content-length': String(media.size) },
      ...(head ? {} : { path: media.path }) });
  }
  const range = parseRange(rangeHeader, media.size);
  if (!range) return route.fulfill({ status: 416, headers: { ...headers, 'content-range': 'bytes */' + media.size } });
  // Chrome commonly asks for bytes=0-. Send a bounded segment so long recordings can seek without buffering in Node.
  const end = Math.min(range.end, range.start + 1024 * 1024 - 1);
  const length = end - range.start + 1;
  const file = await open(media.path, 'r');
  try {
    const bytes = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await file.read(bytes, read, length - read, range.start + read);
      if (!bytesRead) throw new Error('Evidence file ended before the requested range.');
      read += bytesRead;
    }
    await route.fulfill({ status: 206, body: bytes, headers: {
      ...headers, 'content-length': String(length),
      'content-range': 'bytes ' + range.start + '-' + end + '/' + media.size,
    } });
  } finally {
    await file.close();
  }
}

export async function installEvidenceRoute(page: Page, store: LocalRunStore, controllerUrl: string): Promise<void> {
  const controller = new URL(controllerUrl);
  await page.context().route(url => url.origin === controller.origin && url.pathname.startsWith(mediaPrefix), async route => {
    try {
      await serveMedia(route, store, controller, page);
    } catch {
      await route.abort('failed').catch(() => {});
    }
  });
}
