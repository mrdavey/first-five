import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clipOffsetMs, exampleRunRequest, exampleTestSpec, progressEventSchema, type RunRequest,
} from '../../src/contracts/index.ts';
import { readBundle } from '../../src/runner/portable-bundle.ts';
import { LocalRunStore } from '../../src/runner/storage.ts';

test('headless CLI seals one assignment, saves partial evidence, resumes unspent slots and reopens an offline selection',
  { timeout: 60_000 }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'portable-trial-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    let navigations = 0;
    let observedBuild = 'v1';
    const server = createServer((req, res) => {
      if (req.url === '/favicon.ico') return res.writeHead(404).end();
      navigations++;
      res.writeHead(200, { 'Content-Type': 'text/html', 'X-Game-Version': observedBuild });
      res.end('<p>' + exampleTestSpec.milestones[0]!.condition + '</p><button onclick="document.querySelector(\'p\').textContent=\'' +
        exampleTestSpec.milestones[1]!.condition + '\'">Activate</button><script>onkeydown=()=>document.querySelector("button").click()</script>');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const adapter = join(home, 'adapter.mjs'), file = join(home, 'request.json');
    const request: RunRequest = { ...exampleRunRequest, player: { style: 'novice', route: 'adapter' },
      gameUrl: 'http://127.0.0.1:' + address.port + '/?token=PRIVATE',
      limits: { ...exampleRunRequest.limits, scoredAttempts: 2, concurrency: 1, maxDecisionsPerAttempt: 2 } };
    await writeFile(file, JSON.stringify(request));
    await writeFile(adapter, `export default {
      async prepareDevice() { return {state:'ready'} },
      async generate(request) {
        if (request.allowCloudText || request.allowCloudFrames) throw Error('Expanded permission');
        return {trace: {source:'device',route:request.route,durationMs:0,model:'stand-in-v1'},
          output: {type:'act',action:{type:'key',key:'Enter',holdMs:300},expectedChange:'Activate'}};
      }
    }`);
    async function cli(args: string[], interrupt = false, expected: number | number[] = 0) {
      const child = spawn(process.execPath, ['bin/first-five.ts', ...args], { env: { ...process.env, FIRST_FIVE_HOME: home } });
      let stdout = '', stderr = '', stopped = false;
      child.stdout.on('data', chunk => {
        stdout += chunk;
        if (interrupt && !stopped && stdout.includes('"kind":"input"')) { stopped = true; child.kill('SIGINT'); }
      });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const code = await new Promise(resolve => child.on('close', resolve));
      assert.ok([expected].flat().includes(Number(code)) && code !== null, 'exit ' + code + ' ' + stderr + stdout.slice(-500));
      assert.doesNotMatch(stdout, /PRIVATE/);
      return stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    }
    const args = ['run', 'examples/beacon.test.json', file, '--adapter', adapter];
    const id = 'run_trial-beacon-a-01';
    const calls = await Promise.all([cli(args, true, [0, 130]), cli(args, true, [0, 130])]);
    const partial = calls.find(rows => rows.length > 1)!;
    assert.equal(calls.filter(rows => rows.length > 1).length, 1);
    assert.equal(partial.at(-1).phase, 'stopped');
    const result = await cli(['resume', id, '--adapter', adapter]);
    assert.equal(result.at(-1).attempts[0].id, partial.at(-1).attempts[0].id);
    assert.equal(result.at(-1).results[0].successes, 2);
    const events = [...partial.slice(0, -1), ...result.slice(0, -1)].map(row => progressEventSchema.parse(row));
    assert.deepEqual(events.map(e => e.sequence), events.map((_, i) => i + 1));
    await cli(args);
    await writeFile(file, JSON.stringify({ ...request, seed: 'changed' }));
    await cli(args, false, 2);
    assert.equal(navigations, 2);
    const store = new LocalRunStore(join(home, 'runs'));
    const run = (await store.loadRun(id))!;
    store.close();
    const owner = run.attempts[1]!;
    const directory = join(home, 'export');
    const frame = owner.observations[0]!.frameId;
    const video = owner.evidence.find(f => f.kind === 'video')!;
    const select = ['--frame', frame];
    const hasFFmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
    const start = Math.max(0, owner.events[0]!.videoOffsetMs - 50);
    if (hasFFmpeg) select.push('--clip', video.id + ':' + start + ':' + (start + 300));
    await cli(['export', id, ...select, '--out', directory]);
    const verified = await readBundle(directory);
    assert.equal(verified.media[0]?.id, frame);
    if (hasFFmpeg) {
      const clip = verified.media[1]!;
      const event = owner.events.find(e => clip.eventIds.includes(e.id))!;
      assert.equal(clipOffsetMs(clip, event), event.videoOffsetMs - start);
    }
    await cli(['inspect', directory]);
    const bytes = await readFile(join(directory, verified.media[0]!.path));
    bytes[10] = bytes[10]! ^ 1;
    await writeFile(join(directory, verified.media[0]!.path), bytes);
    await assert.rejects(readBundle(directory), /checksum/);

    // Compare untouched study criteria across fresh, completed runs on two observed builds.
    const bundles = [];
    for (const version of ['v1', 'v2']) {
      observedBuild = version;
      const requestId = 'retest-' + version;
      await writeFile(file, JSON.stringify({ ...request, requestId, seed: 'fixed-layout',
        limits: { ...request.limits, scoredAttempts: 1 } }));
      const played = (await cli(args)).at(-1);
      assert.equal(played.phase, 'completed');
      const output = join(home, requestId);
      await cli(['export', played.runId, '--out', output]);
      bundles.push(output);
    }
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    const comparison = (await cli(['compare', ...bundles]))[0];
    assert.equal(comparison.comparison, 'build', JSON.stringify(comparison.issues));
    assert.deepEqual(comparison.left.settings.observed, ['v1']);
    assert.deepEqual(comparison.right.settings.observed, ['v2']);
    assert.equal(comparison.left.settings.testDigest, comparison.right.settings.testDigest);
  });
