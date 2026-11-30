import { mkdirSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page, Route } from 'playwright';
import { isRecordId, RUN_SCHEMA_VERSION } from '../contracts/index.ts';
import type { EvidenceId, EvidenceReader, RunId, RunRecord, RunStore } from '../contracts/index.ts';

const mediaPrefix = '/__first_five_evidence/';
const formats = [
  { ext: 'png', mime: 'image/png' },
  { ext: 'webm', mime: 'video/webm' },
] as const;

function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export class LocalRunStore implements RunStore, EvidenceReader {
  readonly root: string;
  private readonly database: DatabaseSync;

  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(join(root, 'checkpoints.sqlite'));
    this.database.exec(`
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        snapshot TEXT NOT NULL
      );
    `);
  }

  async saveRun(run: RunRecord, previousRevision: number | null): Promise<void> {
    if (!isRecordId('run', run.id) || run.schemaVersion !== RUN_SCHEMA_VERSION ||
        !Number.isSafeInteger(run.revision) || run.revision < 0 ||
        !(previousRevision === null ? run.revision === 0 :
          Number.isSafeInteger(previousRevision) && previousRevision >= 0 &&
          run.revision === previousRevision + 1)) {
      throw new Error('Invalid run ID, schema version, or checkpoint revision.');
    }
    const snapshot = JSON.stringify(run);
    const result = previousRevision === null
      ? this.database.prepare(`
          INSERT INTO runs(id, revision, updated_at, snapshot) VALUES (?, ?, ?, ?)
          ON CONFLICT(id) DO NOTHING
        `).run(run.id, run.revision, run.updatedAt, snapshot)
      : this.database.prepare(`
          UPDATE runs SET revision=?, updated_at=?, snapshot=? WHERE id=? AND revision=?
        `).run(run.revision, run.updatedAt, snapshot, run.id, previousRevision);
    if (result.changes !== 1) throw new Error('Run checkpoint revision conflict.');
  }

  async loadRun(runId: RunId): Promise<RunRecord | null> {
    if (!isRecordId('run', runId)) throw new Error('Invalid run ID.');
    const row = this.database.prepare('SELECT snapshot FROM runs WHERE id=?').get(runId);
    return row ? JSON.parse(String(row.snapshot)) as RunRecord : null;
  }

  async listRuns(): Promise<RunRecord[]> {
    return this.database.prepare('SELECT snapshot FROM runs ORDER BY updated_at DESC, id').all()
      .map(row => JSON.parse(String(row.snapshot)) as RunRecord);
  }

  async evidenceUrl(runId: RunId, evidenceId: EvidenceId): Promise<string> {
    if (!isRecordId('run', runId) || !isRecordId('evidence', evidenceId)) throw new Error('Invalid evidence ID.');
    if (!(await this.findMedia(runId, evidenceId))) throw new Error('Evidence file unavailable.');
    return mediaPrefix + runId + '/' + evidenceId;
  }

  async findMedia(runId: string, evidenceId: string) {
    if (!isRecordId('run', runId) || !isRecordId('evidence', evidenceId)) return null;
    for (const { ext, mime } of formats) {
      const path = join(this.root, runId, 'media', evidenceId + '.' + ext);
      try {
        const info = await stat(path);
        if (info.isFile()) return { path, size: info.size, mime };
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return null;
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
