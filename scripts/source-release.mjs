import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const required = ['LICENSE', 'package-lock.json', '.env.example', 'docs/submission/third-party-notices.md',
  'docs/source-releases.md', 'src/contracts/portable.ts', 'examples/beacon.test.json', 'examples/beacon.request.json'];

export function inspectTree(entries) {
  const names = new Set();
  for (const entry of entries) {
    const [meta, name] = entry.split('\t');
    if (!name || !/^100(?:644|755) blob [a-f0-9]+$/.test(meta) || !/^[\w./ -]+$/.test(name) ||
        name.split('/').some(part => /^(?:\.{1,2}|\.first-five|live-campaign-home|runs|node_modules|dist|coverage|\.git|\.playwright)$/i.test(part) ||
          /^\.env(?:$|\.)/i.test(part) && name !== '.env.example') ||
        /(?:^|\/)(?:credentials|service[-_]?account)(?:[-_.]|$)|\.(?:pem|p12|sqlite|webm|mp4)$/i.test(name)) {
      throw Error('Source release contains a prohibited entry: ' + (name ?? 'unknown'));
    }
    names.add(name);
  }
  for (const file of required) if (!names.has(file)) throw Error('Missing release file ' + file);
  return names;
}

export async function archiveSource(out, revision = 'HEAD') {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trimEnd();
  const commit = git('rev-parse', '--verify', '--end-of-options', revision + '^{commit}');
  const entries = git('ls-tree', '-rz', commit).split('\0').filter(Boolean);
  const files = inspectTree(entries);
  const manifest = JSON.parse(git('show', commit + ':package.json'));
  if (manifest.private !== true) throw Error('Registry publication must stay disabled.');
  await mkdir(out, { recursive: true });
  const stage = await mkdtemp(join(out, '.stage-'));
  const prefix = 'first-five-' + commit.slice(0, 12);
  try {
    const archive = join(stage, prefix + '.tar.gz');
    git('archive', '--format=tar.gz', '--prefix=' + prefix + '/', '--output=' + archive, commit);
    const contents = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trimEnd().split('\n');
    const actual = contents.filter(path => !path.endsWith('/'));
    if (actual.length !== files.size || actual.some(path => !path.startsWith(prefix + '/') || !files.has(path.slice(prefix.length + 1)))) {
      throw Error('Source archive differs from the inspected Git tree.');
    }
    const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
    const receipt = { commit, sha256, archive: basename(archive), files: actual.length, node: process.version, git: git('--version'),
      verification: 'Inspected tracked file types, required files, archive listing and checksum.' };
    await writeFile(join(stage, 'source.json'), JSON.stringify(receipt, null, 2) + '\n');
    await writeFile(join(stage, 'SHA256SUMS'), sha256 + '  ' + basename(archive) + '\n');
    await rename(stage, join(out, prefix));
    return receipt;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw Error('Usage: node scripts/source-release.mjs OUTPUT_DIRECTORY [REVISION]');
  console.log(JSON.stringify(await archiveSource(resolve(process.argv[2]), process.argv[3])));
}
