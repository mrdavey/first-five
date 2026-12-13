import assert from 'node:assert/strict';
import { seededGames } from '../fixtures/seeded.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { createCampaign } from '../../src/campaign/index.ts';
import type { InferenceAdapter, InferenceRequest, RunRecord } from '../../src/contracts/index.ts';
import { createMemoryRunStore } from '../../src/controller/bridge.ts';
import { createCloudInvestigator } from '../../src/investigator/index.ts';
import { FirebaseInferenceAdapter, firebaseAIBinding } from '../../src/inference/index.ts';
import type { FirebaseApp } from 'firebase/app';
import { ChromeRunner } from '../../src/runner/browser.ts';

// A deterministic stand-in reads the rendered green pad. It receives the production
// player's request, without the seed, URL, defect variant or fixture state.
function choose(request: InferenceRequest): unknown {
  if (request.purpose === 'plan') return Array.from({ length: request.input.count }, (_, i) => ({
    description: 'Deliver the capsule through the relays, route ' + (request.input.existing.length + i + 1),
    observableOutcome: 'The delivery receipt appears or the transfer visibly fails.',
  }));
  if (request.purpose === 'follow-up') return null;
  if (request.purpose === 'report') return { summary: 'Relay sessions recorded.', findings: [], leads: [], limitations: [] };
  if (request.purpose === 'learn-moves') return [];
  if (request.purpose !== 'play') throw new Error('Unexpected benchmark request ' + request.purpose);
  const { image, visibleControls } = request.input;
  const pixels = PNG.sync.read(Buffer.from(image.base64, 'base64'));
  let left = pixels.width, right = 0, top = pixels.height, bottom = 0;
  for (let y = 0; y < pixels.height; y += 2) for (let x = 0; x < pixels.width; x += 2) {
    const i = (y * pixels.width + x) * 4;
    if (pixels.data[i] !== 44 || pixels.data[i + 1] !== 214 || pixels.data[i + 2] !== 124) continue;
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  const pad = right > left ? { x: (left + right) / (2 * pixels.width), y: (top + bottom) / (2 * pixels.height) } : undefined;
  const retry = visibleControls?.find(c => /try again/i.test(c.label));
  const target = pad ?? retry;
  return { state: pad ? 'playing' : retry ? 'menu' : 'blocked', seen: pad ? 'A green relay is lit.' : 'The transfer stopped.',
    move: target ? 'click' : 'wait', then: 'observe', advance: !!pad, ...(target && { x: target.x, y: target.y }) };
}

for (const selector of [false, true]) test((selector ? 'SDK selector' : 'Pixel player') + ' fresh randomized layouts reach the late mechanic and distinguish a broken transfer from a healthy ending', { timeout: 120_000 }, async t => {
  const games = await seededGames();
  t.after(games.close);
  const root = await mkdtemp(join(tmpdir(), 'first-five-relay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const browser = await chromium.launch({ channel: 'chrome' });
  const runner = new ChromeRunner(browser, root);
  t.after(async () => { await runner.shutdown(); await browser.close(); });
  let receivedConditionalLesson = false;
  const adapter = new FirebaseInferenceAdapter({
    config: { apiKey: 'local', projectId: 'test', appId: 'fixture', authDomain: 'localhost' },
    binding: { ...firebaseAIBinding, initializeApp: () => ({} as FirebaseApp), createAI: () => ({}),
      createModel: () => ({
        async initializeDeviceModel() {},
        async generateContent(parts) {
          const prompt = parts[0]!.text!;
          const rows = JSON.parse(prompt.split('Controls [id,label,color,x,y]: ')[1]!.split('\n')[0]!) as [string, string, string][];
          const answer = rows.find(([, , color]) => color === 'green')?.[0] ?? '0';
          return { response: { text: () => answer, inferenceSource: 'on_device' } };
        },
      }),
    },
  });
  const inference: InferenceAdapter = {
    prepareDevice: (notify, signal) => adapter.prepareDevice(notify, signal),
    async generate(request) {
      if (request.purpose === 'play' && !request.input.discovery && request.input.progression?.memory.includes('If you find')) {
        receivedConditionalLesson = true;
      }
      if (selector && request.purpose === 'play' && request.input.visibleControls?.some(c => c.color === 'green')) {
        return adapter.generate(request);
      }
      return { output: choose(request), trace: { route: request.route,
        source: request.route === 'cloud-only' ? 'cloud' : 'device', durationMs: 1 } };
    },
  };
  const results: RunRecord[] = [];
  for (const variant of ['a', 'b']) {
    receivedConditionalLesson = false;
    const store = createMemoryRunStore();
    const campaign = createCampaign({ inference, runner, store });
    const options = { signal: new AbortController().signal };
    const played = await campaign.start({ gameUrl: games.origin + '/relay-' + variant,
      limits: { scoredAttempts: 3, concurrency: 1, maxDecisionsPerAttempt: 10, maxAttemptMs: 20000 } }, options);
    assert.equal(played.phase, 'investigating', played.failure?.message);
    const result = await createCloudInvestigator({ inference, store, runner,
      player: async ({ run, attemptId }) => (await campaign.playFollowUp(run, options)).attempts.find(a => a.id === attemptId)!,
    }).investigate(played, options);
    assert.equal(result.phase, 'completed', result.failure?.message);
    assert.ok(receivedConditionalLesson, 'later players receive earlier input consequences when the layout changes');
    results.push(result);
  }
  for (const [i, result] of results.entries()) {
    const scored = result.attempts.filter(a => result.scenarios.find(s => s.id === a.scenarioId)?.kind === 'scored');
    const deep = scored.filter(a => a.events.filter(e => e.result === 'applied' && e.action.type === 'click').length >= 3);
    assert.equal(deep.length, 3);
    assert.ok(scored.every(a => a.actionLessons?.some(l => a.events.some(e =>
      e.id === l.eventId && e.afterObservationId === l.afterObservationId && e.beforeObservationId === l.beforeObservationId))));
    assert.ok(scored.every(a => a.events.filter(e => e.recovery).every(e => e.playState === 'other')));
    if (selector) {
      const clicks = scored[0]!.events.filter(e => e.action.type === 'click' && !e.recovery);
      assert.deepEqual(clicks.map(e => e.inference.source), ['device', 'rule', 'rule']);
      assert.equal(clicks[1]!.learnedFromEvent, clicks[0]!.id);
      assert.equal(clicks[2]!.learnedFromEvent, clicks[1]!.id);
      assert.ok(scored.slice(1).every(a => a.events.every(e => e.inference.source !== 'rule' || e.inference.rule !== 'repeat')),
        'exploration and reproduction still inspect each layout independently');
      assert.ok(scored.every(a => a.actionLessons?.some(l => /Relay/.test(l.input) && /Fuel station|Launch deck/.test(l.consequence))));
    }
    assert.ok(result.scenarios.filter(s => s.kind === 'scored').every(s => s.questionKey));
    assert.equal(new Set(scored.map(a => JSON.stringify(a.events[0]?.action))).size, 3);
    const wins = scored.filter(a => a.outcome?.stopReason === 'completed').length;
    const failures = scored.filter(a => a.observations.some(o => o.visibleFailure)).length;
    assert.deepEqual([wins, failures], i === 0 ? [3, 0] : [0, 3]);
    const findings = result.report!.findings;
    if (i === 0) assert.equal(findings.length, 0);
    else assert.ok(findings.some(f => f.eventIds.length && /load/i.test(f.title + f.description)), JSON.stringify(findings));
    t.diagnostic((i ? 'Faulty' : 'Healthy') + ' build: ' + deep.length + '/3 reached late mechanic, ' + failures + '/3 visible failures, ' + findings.length + ' findings.');
  }
});
