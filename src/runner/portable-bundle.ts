import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  evidenceBundle, isRecordId, MAX_MEDIA_BYTES, parsePortableJson, verifyEvidenceBundle,
  type EvidenceBundle, type EvidenceId, type EvidenceMedia, type RunRecord,
} from '../contracts/index.ts';
import { findSavedMedia } from './storage.ts';

const execute = promisify(execFile);
const MAX_MANIFEST = 32 * 1024 * 1024;
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function regularDirectory(path: string) {
  if (!(await lstat(path)).isDirectory()) throw Error('Expected a directory without symbolic links.');
}

export async function readBounded(path: string, maximum: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > maximum) throw Error('Invalid file type, link or size.');
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(data, offset, info.size - offset);
      if (!bytesRead) throw Error('Truncated file.');
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== info.size) throw Error('File size changed during verification.');
    return data;
  } finally { await handle.close(); }
}

function checkMedia(bytes: Buffer, type: EvidenceMedia['mimeType']) {
  const valid = type === 'image/png' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    : type === 'image/jpeg' ? bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    : type === 'video/mp4' ? bytes.subarray(4, 8).toString() === 'ftyp'
    : bytes.subarray(0, 4).toString('hex') === '1a45dfa3';
  if (!valid) throw Error('Media content does not match its declared type.');
}

async function exactFiles(root: string, names: string[]) {
  await regularDirectory(root);
  const actual = await readdir(root);
  if (actual.length !== names.length || actual.some(name => !names.includes(name))) throw Error('Unexpected or missing bundle files.');
}

/** Verify the entire offline selection before exposing any references. */
export async function readBundle(directory: string): Promise<EvidenceBundle> {
  const root = resolve(directory);
  if ((await lstat(root)).isFile()) {
    const bytes = await readBounded(root, MAX_MANIFEST);
    const bundle = await verifyEvidenceBundle(parsePortableJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    if (bundle.media.length) throw Error('Open the whole directory to verify selected media.');
    return bundle;
  }
  await regularDirectory(root);
  const bytes = await readBounded(join(root, 'manifest.json'), MAX_MANIFEST);
  const digest = await readBounded(join(root, 'manifest.sha256'), 65);
  if (hash(bytes) + '\n' !== digest.toString()) throw Error('Manifest checksum mismatch.');
  const bundle = await verifyEvidenceBundle(parsePortableJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  const names = ['manifest.json', 'manifest.sha256'];
  if (bundle.media.length) {
    names.push('media');
    await exactFiles(join(root, 'media'), bundle.media.map(m => m.path.slice(6)));
  }
  await exactFiles(root, names);
  for (const file of bundle.media) {
    const data = await readBounded(join(root, file.path), file.bytes);
    if (data.length !== file.bytes || hash(data) !== file.sha256) throw Error('Media checksum mismatch.');
    checkMedia(data, file.mimeType);
    if (file.mimeType === 'video/mp4' && (file.endMs! - file.startMs! > movieDurationMs(data))) {
      throw Error('Clip references exceed the available recording.');
    }
  }
  return bundle;
}

export interface MediaSelection { id: EvidenceId; startMs?: number; endMs?: number }

/** Read the movie header from a single, non-fragmented MP4 clip. This
 * keeps offline verification independent of an installed media player. */
function movieDurationMs(bytes: Buffer) {
  function box(start: number, end: number, name: string) {
    for (let at = start; at + 8 <= end;) {
      const length = bytes.readUInt32BE(at);
      if (length < 8 || at + length > end) break;
      if (bytes.toString('ascii', at + 4, at + 8) === name) return { start: at + 8, end: at + length };
      at += length;
    }
    throw Error('Invalid clip header.');
  }
  const movie = box(0, bytes.length, 'moov');
  const header = box(movie.start, movie.end, 'mvhd');
  const version = bytes[header.start];
  const timescale = header.start + (version === 1 ? 20 : 12);
  if ((version !== 0 && version !== 1) || timescale + (version ? 12 : 8) > header.end) throw Error('Invalid clip duration.');
  const ticks = version ? Number(bytes.readBigUInt64BE(timescale + 4)) : bytes.readUInt32BE(timescale + 4);
  const duration = Math.floor(1000 * ticks / bytes.readUInt32BE(timescale));
  if (!Number.isSafeInteger(duration) || duration <= 0) throw Error('Invalid clip timing.');
  return duration;
}

async function clip(source: string, target: string, start: number, end: number) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end - start > 120_000) {
    throw Error('Select a clip of at most 120 seconds with integer millisecond offsets.');
  }
  // The source is an owned local recording. Restrict FFmpeg to that format
  // and strip audio, metadata and chapters from the selected time window.
  const format = source.endsWith('.webm') ? 'matroska' : 'mov';
  const args = ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', format, '-i', source,
    '-ss', String(start / 1000), '-t', String((end - start) / 1000), '-map', '0:v:0', '-an', '-map_metadata', '-1',
    '-map_chapters', '-1', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-fs', String(MAX_MEDIA_BYTES), target];
  await execute('ffmpeg', args, { timeout: 120_000 });
  const duration = movieDurationMs(await readBounded(target, MAX_MEDIA_BYTES));
  if (!Number.isFinite(duration) || duration <= 0 || duration < end - start - 100) throw Error('Clip extends beyond the recording.');
  return Math.min(end, start + duration);
}

/** Preview and handoff share the same verified bytes. Passing no destination
 * builds a temporary preview and leaves no exported files. */
export async function exportBundle(root: string, run: RunRecord, selection: MediaSelection[] = [],
  destination?: string, preview?: (bundle: EvidenceBundle) => void) {
  const bundle = await verifyEvidenceBundle(evidenceBundle(run));
  const parent = destination ? dirname(resolve(destination)) : root;
  if (selection.length > 2048 || new Set(selection.map(s => s.id)).size !== selection.length) throw Error('Invalid media selection.');
  const staging = await mkdtemp(join(parent, '.evidence-'));
  try {
    let remaining = MAX_MEDIA_BYTES;
    if (selection.length) {
      await mkdir(join(staging, 'media'));
      bundle.mediaPolicy = 'selection';
      await regularDirectory(join(root, run.id));
      await regularDirectory(join(root, run.id, 'media'));
    }
    for (const { id, startMs, endMs } of selection) {
      if (!isRecordId('evidence', id)) throw Error('Invalid evidence ID.');
      const owner = run.attempts.find(a => a.evidence.some(file => file.id === id && file.attemptId === a.id));
      const original = owner?.evidence.find(file => file.id === id);
      const source = await findSavedMedia(root, run.id, id);
      if (!owner || !original || !source || source.mime !== original.mimeType || !(await lstat(source.path)).isFile()) {
        throw Error('Missing or unowned media.');
      }
      const frame = owner.observations.find(o => o.frameId === id);
      const video = original.kind === 'video';
      const mimeType = video ? 'video/mp4' : original.mimeType;
      const path = 'media/' + id + (video ? '.mp4' : mimeType === 'image/png' ? '.png' : '.jpg');
      const target = join(staging, path);
      let range = {};
      let eventIds;
      if (video) {
        if (startMs === undefined || endMs === undefined) throw Error('Choose the start and end of the clip.');
        const end = await clip(source.path, target, startMs, endMs);
        range = { startMs, endMs: end };
        eventIds = owner.events.filter(e => e.result === 'applied' && e.videoOffsetMs >= startMs && e.videoOffsetMs < end).map(e => e.id);
      } else {
        if (!frame || startMs !== undefined || endMs !== undefined) throw Error('Invalid frame selection.');
        await writeFile(target, await readBounded(source.path, remaining), { flag: 'wx' });
        eventIds = owner.events.filter(e => e.beforeObservationId === frame.id || e.afterObservationId === frame.id).map(e => e.id);
      }
      const bytes = await readBounded(target, remaining);
      remaining -= bytes.length;
      bundle.media.push({ id, attemptId: owner.id, bytes: bytes.length, path, mimeType, sha256: hash(bytes), eventIds, ...range });
    }
    const manifest = Buffer.from(JSON.stringify(bundle) + '\n');
    if (manifest.length > MAX_MANIFEST) throw Error('Manifest exceeds the 32 MiB limit.');
    await writeFile(join(staging, 'manifest.json'), manifest);
    await writeFile(join(staging, 'manifest.sha256'), hash(manifest) + '\n');
    const verified = await readBundle(staging);
    preview?.(verified);
    if (destination) {
      const exists = await lstat(destination).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (exists) throw Error('Export destination already exists.');
      await rename(staging, destination);
    }
    return verified;
  } finally { await rm(staging, { recursive: true, force: true }); }
}
