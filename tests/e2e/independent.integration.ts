import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { chromium } from 'playwright';
import { createCampaign } from '../../src/campaign/index.ts';
import { exampleRunRequest, resolveReplayEvidence, resolveRunInput, type TestSpec } from '../../src/contracts/index.ts';
import { studyResults } from '../../src/investigator/study.ts';
import { ChromeRunner } from '../../src/runner/browser.ts';
import { LocalRunStore } from '../../src/runner/storage.ts';
import { testDigest } from '../../src/contracts/index.ts';

const { createFixtureServer } = createRequire(import.meta.url)('../fixtures/server.mjs') as { createFixtureServer(): Server };
const spec: TestSpec = {
  schema: 'TestSpec', version: 1, testId: 'track', revision: 1, question: 'Can a player accelerate?',
  milestones: [
    { id: 'entry', evidence: 'observation', condition: 'Starting line' },
    { id: 'fast', evidence: 'input-effect', condition: 'Sustained acceleration', key: 'Shift',
      beforeText: 'Starting line', visibleText: 'Fast pace sustained', failureText: 'Pace stayed slow', after: 'entry' },
  ],
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'independent-track-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = createFixtureServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const runner = new ChromeRunner(browser, root);
  const store = new LocalRunStore(root);
  t.after(async () => { await browser.close(); store.close(); });
  return { store, runner, base: 'http://127.0.0.1:' + address.port };
}

test('Chrome pairs sustained movement and visible speed on both tracks, ignoring Shift alone', async t => {
  const { store, runner, base } = await fixture(t);
  const player = createCampaign({ runner, store, inference: {
    async prepareDevice() { return { state: 'ready' }; },
    async generate(request) {
      assert.equal(request.purpose, 'play');
      const move = request.input.history.length;
      return { trace: { source: 'device', route: request.route, durationMs: 0 }, output:
        { type: 'act', expectedChange: 'Move', action: { type: 'key', key: 'Shift', holdMs: 400, ...(move ? { withKey: 'ArrowRight' } : {}) } } };
    },
  } });
  for (const variant of ['a', 'b']) {
    const input = await resolveRunInput(spec, { ...exampleRunRequest, requestId: 'track-' + variant,
      testDigest: await testDigest(spec), gameUrl: base + '/track-' + variant,
      limits: { ...exampleRunRequest.limits, maxDecisionsPerAttempt: 2 } });
    const run = await player.start(input, { signal: new AbortController().signal });
    assert.equal(run.phase, 'completed', run.failure?.message);
    const attempt = run.attempts[0]!;
    const row = studyResults(run)[0]!;
    assert.equal(row.reached, 1, JSON.stringify(attempt.outcome));
    assert.equal(row.attempted, 1);
    assert.equal(row.verified, variant === 'a' ? 1 : 0);
    assert.equal(row.failed, variant === 'a' ? 0 : 1);
    const proof = variant === 'a' ? attempt.trial!.milestones[1]! : attempt.trial!.failures![0]!;
    assert.equal(proof.eventId, attempt.events[1]!.id);
    assert.equal(resolveReplayEvidence(run, proof.eventId!)?.attemptId, attempt.id);
    assert.deepEqual(studyResults((await store.loadRun(run.id))!), [row]);
  }
});

if (process.env.FIRST_FIVE_LONG_TRIAL === '1') test('a real five-minute play passes 100 decisions and stops at the deadline', async t => {
  const { store, runner, base } = await fixture(t);
  const campaign = createCampaign({ runner, store, inference: {
    async prepareDevice() { return { state: 'ready' }; },
    async generate(request) {
      return { trace: { source: 'device', route: request.route, durationMs: 0 }, output:
        { type: 'act', expectedChange: 'Observe the track', action: { type: 'wait', durationMs: 1500 } } };
    },
  } });
  const run = await campaign.start({ mode: 'independent', gameUrl: base + '/track-a', limits: { scoredAttempts: 1 } },
    { signal: new AbortController().signal });
  const attempt = run.attempts[0]!;
  t.diagnostic(JSON.stringify({ decisions: attempt.decisions, elapsedMs: attempt.trial?.elapsedMs, reason: attempt.outcome?.stopReason }));
  assert.equal(attempt.outcome?.stopReason, 'time-limit');
  assert.ok(attempt.decisions > 100);
  assert.ok(attempt.trial!.elapsedMs >= 299_995 && attempt.trial!.elapsedMs < 302_000);
});
