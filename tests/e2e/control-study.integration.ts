import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createCampaign } from '../../src/campaign/index.ts';
import { createId, pairedEffect } from '../../src/contracts/index.ts';
import type { InferenceAdapter } from '../../src/contracts/index.ts';
import { createMemoryRunStore } from '../../src/controller/bridge.ts';
import { ChromeRunner } from '../../src/runner/browser.ts';

test('Chrome compares movement with waiting and reacts to the current prompt before a slow review', { timeout: 45_000 }, async t => {
  let visit = 0;
  const server = createServer((req, res) => {
    if (req.url !== '/') return res.writeHead(404).end();
    const n = ++visit;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><body>
      <p>ArrowUp Move forward · J/L Steer · K Jump · E Interact</p>
      <p id="distance"></p><p id="cue">${n === 3 ? '2s · K Jump' : n > 3 ? '4s · E Inspect' : ''}</p>
      <script>
        const start = performance.now();
        const cue = document.querySelector('#cue');
        setInterval(() => document.querySelector('#distance').textContent =
          'Distance: ' + Math.round((performance.now() - start) / 4) + ' m', 16);
        if (${n} > 3) setTimeout(() => cue.textContent = '', 650);
        document.addEventListener('keydown', e => {
          if (${n} < 3) return;
          if (e.key === 'k' && cue.textContent.includes('Jump') && performance.now() - start < 2000) {
            cue.textContent = '4s · E ends run';
          } else if (e.key === 'j' && cue.textContent.includes('ends run')) {
            document.body.innerHTML = '<h1>Victory!</h1><button>Play again</button>';
          } else document.body.innerHTML = '<h1>Game over</h1><button>Play again</button>';
        });
      </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const gameUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/';
  const root = await mkdtemp(join(tmpdir(), 'first-five-discovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const browser = await chromium.launch({ channel: 'chrome' });
  const runner = new ChromeRunner(browser, root);
  t.after(async () => { await runner.shutdown(); await browser.close(); });
  const reviews: string[][] = [];
  const inference: InferenceAdapter = {
    async prepareDevice() { return { state: 'ready' }; },
    async generate(request) {
      const trace = { route: request.route, source: 'device' as const, durationMs: 10 };
      if (request.purpose === 'plan') return { trace, output: [0] };
      if (request.purpose !== 'play') throw Error('Unexpected inference ' + request.purpose);
      if (!request.input.discovery) {
        reviews.push(request.input.progression!.controls);
        if (request.input.visibleText?.some(s => s.includes('2s · K Jump'))) await delay(2_200);
      }
      return { trace, output: { state: 'playing', move: 'j', then: 'observe', seen: '', advance: false } };
    },
  };
  const campaign = createCampaign({ runner, inference, store: createMemoryRunStore() });
  const run = await campaign.start({ gameUrl, allowCloudFrames: false, allowCloudText: false,
    limits: { scoredAttempts: 1, maxDecisionsPerAttempt: 5, concurrency: 1 } }, { signal: new AbortController().signal });
  assert.equal(run.phase, 'completed', run.failure?.message);
  const [first, second, scored] = run.attempts;
  assert.ok(first && second && scored);
  assert.deepEqual(first.events.map(e => e.action.type === 'key' ? e.action.key : e.action.type),
    ['wait', 'ArrowUp', 'j', 'l', 'k']);
  assert.ok(first.events.every(e => e.inference.source === 'rule' && e.inference.rule === 'probe' &&
    e.result === 'applied' && e.afterObservationId && e.playState === 'gameplay'));
  assert.ok(first.controlEffects?.every(e => pairedEffect(first, e)));
  assert.equal(first.controlEffects?.find(e => e.key === 'ArrowUp')?.effect, 'automatic');
  assert.equal(second.events[1]?.action.type === 'key' && second.events[1].action.key, 'e');
  assert.equal(scored.outcome?.stopReason, 'completed', JSON.stringify(scored.outcome));
  assert.deepEqual(scored.events.map(e => e.action.type === 'key' && e.action.key), ['k', 'j']);
  assert.deepEqual(reviews, [['j', 'l', 'k']], 'the warning blocks E and fresh OCR cannot restore passive movement');
  const jump = scored.events[0]!;
  assert.ok(jump.inference.source === 'rule' && jump.inference.rule === 'cue');
  assert.ok(jump.observationToInputMs < 2_000);
  t.diagnostic('Jump applied ' + jump.observationToInputMs + ' ms after capture.');
  // A prompt can vanish before its advertised deadline without a large scene change.
  const attemptId = createId('attempt');
  await runner.openAttempt({ gameUrl, attemptId, runId: run.id, readResultScreen: true });
  const before = await runner.capture(attemptId);
  assert.ok(before.visibleText?.includes('4s · E Inspect'));
  await delay(750);
  const late = await runner.execute({ attemptId, actionId: createId('action'), beforeObservationId: before.observation.id,
    action: { type: 'key', key: 'e' } });
  assert.equal(late.result, 'stale');
  const after = await runner.capture(attemptId);
  assert.equal(after.observation.result, undefined);
  await runner.closeAttempt(attemptId);
  assert.ok(!run.knowledge?.keys?.includes('ArrowUp'));
});
