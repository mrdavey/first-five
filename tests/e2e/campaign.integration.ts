import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { Page } from 'playwright';
import { createServer as createViteServer } from 'vite';
import type { ViteDevServer } from 'vite';
import { launchController } from '../../src/runner/launcher.ts';
import { LocalRunStore } from '../../src/runner/storage.ts';
import { PLANNING_DIAGNOSTIC_EXAMPLE, RUN_EXAMPLES } from '../../src/contracts/examples.ts';
import type { RunRecord } from '../../src/contracts/index.ts';
import type { FakeInferenceState } from './fake-inference.ts';
import { withStartupServer } from './startup-server.ts';

const require = createRequire(import.meta.url);
const { createFixtureServer } = require('../fixtures/server.mjs') as {
  createFixtureServer: () => Server;
};
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

let fixtureUrl = '';
let fixtureServer: Server;
let vite: ViteDevServer;
let controllerBase = '';

before(async () => {
  fixtureServer = createFixtureServer();
  await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
  const address = fixtureServer.address();
  assert.ok(address && typeof address === 'object');
  fixtureUrl = `http://127.0.0.1:${address.port}`;

  vite = await createViteServer({
    configFile: path.join(repoRoot, 'vite.config.ts'),
    root: repoRoot,
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  await vite.listen();
  const viteAddress = vite.httpServer?.address();
  assert.ok(viteAddress && typeof viteAddress === 'object');
  controllerBase = `http://127.0.0.1:${viteAddress.port}/tests/e2e/boot.html`;
});

after(async () => {
  if (vite) await vite.close().catch(() => {});
  if (fixtureServer) await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
});

interface Session {
  page: Page;
  root: string;
  close: () => Promise<void>;
}

async function openSession(query: string): Promise<Session> {
  const root = mkdtempSync(path.join(tmpdir(), 'first-five-e2e-'));
  let session;
  try {
    session = await launchController({
      controllerUrl: `${controllerBase}?${query}`,
      root,
      headless: true,
    });
  } catch (error) {
    // A rejected launch must not leave this attempt's private directory behind.
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    page: session.page,
    root,
    close: async () => {
      await session.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function runPlaytest(page: Page, options: {
  gameUrl: string;
  scored: number;
  direct?: boolean;
  concurrency?: number;
  maxFollowUps?: number;
  instructions?: string;
  allowCloudFrames?: boolean;
}): Promise<void> {
  const next = page.getByRole('button', { name: 'New playtest' });
  if (await next.isVisible()) await next.click();
  await page.getByLabel('Game URL').fill(options.gameUrl);
  await page.locator('summary').filter({ hasText: 'Test settings' }).click();
  await page.getByLabel('Play for progression across attempts').uncheck();
  if (options.concurrency) {
    await page.getByLabel('Concurrent plays', { exact: true }).selectOption('manual');
    await page.getByLabel('Maximum concurrent plays').fill(String(options.concurrency));
  }
  if (options.instructions) {
    await page.locator('textarea[name="instructions"]').fill(options.instructions);
  }
  await page.getByLabel('Scenarios', { exact: true }).fill(String(options.scored));
  if (options.maxFollowUps !== undefined) {
    await page.getByLabel('Maximum follow-ups', { exact: true }).fill(String(options.maxFollowUps));
  }
  if (options.allowCloudFrames !== undefined) {
    await page.locator('summary').filter({ hasText: 'Frame sharing' }).click();
    await page.getByLabel('Share selected game frames with Cloud Gemini').setChecked(options.allowCloudFrames);
  }
  if (options.direct) {
    await page.getByRole('button', { name: 'Start playtest' }).press('Enter');
    return;
  }
  await page.getByRole('button', { name: 'Demonstrate play' }).click();
  await page.getByAltText('Playable game').press('ArrowRight');
  await page.getByRole('button', { name: 'Finished demonstrating', exact: true }).click();
  await page.getByRole('heading', { name: 'What First Five learned' }).waitFor();
  await page.getByRole('button', { name: 'Start playtest' }).click();
}

async function waitForPhase(page: Page, phase: string, timeout = 300_000): Promise<void> {
  await page.waitForFunction((expected) => {
    const badge = document.querySelector('[data-testid="run-phase-badge"]');
    return badge?.textContent?.toLowerCase().includes(expected.toLowerCase()) ?? false;
  }, phase, { timeout });
}

async function readRuns(page: Page): Promise<RunRecord[]> {
  return page.evaluate(() => {
    const bridge = Reflect.get(window, '__firstFiveBridge') as (request: unknown) => Promise<RunRecord[]>;
    return bridge({ version: 1, method: 'listRuns', args: [] });
  });
}

async function latestRun(page: Page): Promise<RunRecord> {
  const runs = await readRuns(page);
  assert.ok(runs.length > 0, 'a run checkpoint was saved');
  return runs[0]!;
}

async function readFakeState(page: Page): Promise<FakeInferenceState> {
  return page.evaluate(() => Reflect.get(window, '__fakeInferenceState') as FakeInferenceState);
}

/** Direct measure of distinct game contexts: one `open` journal line per runner context. */
function contextOpenings(root: string, runId: string): number {
  const directory = path.join(root, 'runs', runId);
  if (!existsSync(directory)) return 0;
  return readdirSync(directory)
    .filter((name) => /^attempt_.*\.jsonl$/.test(name))
    .filter((name) => readFileSync(path.join(directory, name), 'utf8').includes('"type":"open"'))
    .length;
}

async function assertCitedReplayFrame(page: Page): Promise<number> {
  await page.waitForFunction(() => {
    const video = document.querySelector('[data-testid="replay-video"]') as HTMLVideoElement | null;
    return Boolean(video && video.readyState >= 1 && video.currentTime > 0);
  }, null, { timeout: 30_000 });
  const result = await page.evaluate(async () => {
    const video = document.querySelector('[data-testid="replay-video"]') as HTMLVideoElement;
    const beforeImage = document.querySelector('[data-testid="replay-before-img"]') as HTMLImageElement;
    const afterImage = document.querySelector('[data-testid="replay-after-img"]') as HTMLImageElement;
    const grid = (source: string, offset: number | null): Promise<number[]> => {
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 18;
      const ctx = canvas.getContext('2d')!;
      if (offset === null) {
        return (async () => {
          const image = new Image();
          image.src = source;
          await image.decode();
          ctx.drawImage(image, 0, 0, 32, 18);
          return Array.from(ctx.getImageData(0, 0, 32, 18).data);
        })();
      }
      return (async () => {
        const clip = document.createElement('video');
        clip.muted = true;
        clip.preload = 'auto';
        clip.src = source;
        document.body.append(clip);
        try {
          await new Promise<void>((resolve, reject) => {
            clip.addEventListener('loadeddata', () => resolve(), { once: true });
            clip.addEventListener('error', () => reject(new Error('Replay video failed to load.')), { once: true });
          });
          await new Promise<void>((resolve) => {
            clip.addEventListener('seeked', () => resolve(), { once: true });
            clip.currentTime = offset;
          });
          ctx.drawImage(clip, 0, 0, 32, 18);
          return Array.from(ctx.getImageData(0, 0, 32, 18).data);
        } finally {
          clip.removeAttribute('src');
          clip.load();
          clip.remove();
        }
      })();
    };
    const distance = (left: number[], right: number[]) =>
      left.reduce((total, value, index) => total + Math.abs(value - right[index]!), 0) / left.length;
    const source = video.currentSrc || video.src;
    const cited = await grid(source, video.currentTime);
    const before = await grid(beforeImage.src, null);
    const after = await grid(afterImage.src, null);
    return {
      offset: video.currentTime,
      beforeDistance: distance(cited, before),
      afterDistance: distance(cited, after),
    };
  });
  assert.ok(
    Math.min(result.beforeDistance, result.afterDistance) < 60,
    `decoded video frame at ${result.offset}s did not match the cited frames (${result.beforeDistance}, ${result.afterDistance})`,
  );
  return result.offset;
}

test('broken fixture: one autonomous discovery attempt, 20 scored attempts, one follow-up and a cited replay', {
  timeout: 480_000,
}, async () => {
  const session = await openSession('actionDelayMs=160');
  try {
    await runPlaytest(session.page, {
      gameUrl: `${fixtureUrl}/tap-b?seed=1`,
      scored: 20, concurrency: 5, allowCloudFrames: false,
      instructions: 'Close the Help dialog with the visible x button, then click a tile.',
    });
    await waitForPhase(session.page, 'Completed');
    const run = await latestRun(session.page);
    assert.equal(run.phase, 'completed');
    assert.equal(run.attempts.length, 22);
    assert.equal(run.limits.concurrency, 5);
    const intervals = run.attempts.slice(1, -1).map(attempt => {
      const lines = readFileSync(path.join(session.root, 'runs', run.id, attempt.id + '.jsonl'), 'utf8')
        .trim().split('\n').map(line => JSON.parse(line));
      return { firstFrame: lines.find(item => item.type === 'frame').at, close: lines.at(-1).at };
    });
    const peak = Math.max(...intervals.map(({ firstFrame }) =>
      intervals.filter(other => other.firstFrame <= firstFrame && other.close > firstFrame).length));
    assert.equal(peak, 5, 'five recording contexts were simultaneously playing');
    assert.equal(run.report?.coverage.followUpAttempts, 1);
    assert.equal(run.limits.maxFollowUps, 3, 'repeating the first proposal does not spend the remaining budget');
    assert.equal(contextOpenings(session.root, run.id), 22,
      'discovery + scored + follow-up each open exactly one game context');
    assert.equal(run.report?.findings.length, 1);
    assert.match(run.report!.findings[0]!.title, /Help dialog stays open/i);
    const state = await readFakeState(session.page);
    assert.deepEqual(state.leaks, [], 'fixture labels must never enter model inputs');
    assert.equal(state.cloudFrameRequests, 0, 'cloud frames were not shared');
    assert.ok(state.cloudOnlyCalls >= 2, 'cloud investigation and report both ran');
    assert.ok(state.playCalls >= 22 * 3);

    const firstFinding = session.page.getByTestId('select-finding-1');
    await firstFinding.waitFor({ state: 'visible' });
    await firstFinding.click();
    assert.equal(await firstFinding.getAttribute('aria-expanded'), 'true');
    const offset = await assertCitedReplayFrame(session.page);
    const citedEventId = run.report!.findings[0]!.eventIds[0]!;
    const citedEvent = run.attempts.flatMap((attempt) => attempt.events)
      .find((event) => event.id === citedEventId);
    assert.ok(citedEvent, 'the cited event is saved in the run');
    assert.ok(Math.abs(offset * 1000 - citedEvent!.videoOffsetMs) < 250,
      'the replay seeks to the cited event offset');
  } finally {
    await session.close();
  }
});

test('direct start learns the clean twin without a demonstration or control hints and reports ordinary losses correctly', {
  timeout: 240_000,
}, async () => {
  const session = await openSession('actionDelayMs=140');
  try {
    await runPlaytest(session.page, {
      gameUrl: `${fixtureUrl}/tap-a?seed=1`,
      scored: 3, direct: true,
    });
    await waitForPhase(session.page, 'Completed');
    const run = await latestRun(session.page);
    assert.equal(run.phase, 'completed');
    assert.equal(run.demonstration, undefined);
    assert.equal(run.input.instructions, undefined);
    assert.equal(run.scenarios.filter(scenario => scenario.kind === 'discovery').length, 2);
    assert.ok(run.attempts[0]?.observations.length && run.attempts[1]?.observations.length);
    assert.equal(run.report?.findings.length, 0, 'a working Help close produces no finding');
    assert.equal(run.followUp.status, 'skipped');
    assert.ok(!/stays open|stuck|defect/i.test(run.report!.summary));
    assert.equal(contextOpenings(session.root, run.id), 5);
    const state = await readFakeState(session.page);
    assert.equal(run.input.allowCloudFrames, true);
    assert.ok(run.attempts.every(a => a.events.every(e => e.inference.source === 'device')));
    assert.deepEqual(state.leaks, []);
  } finally {
    await session.close();
  }
});

test('reopened run retries cloud reporting with evidence from two budgeted follow-ups and no additional play', {
  timeout: 300_000,
}, async () => {
  const session = await openSession('failReportOnce=1&rejectOnce=1&investigateTile=1&actionDelayMs=120');
  try {
    await runPlaytest(session.page, {
      gameUrl: `${fixtureUrl}/tap-b?seed=1`,
      scored: 2, maxFollowUps: 2,
      instructions: 'Close the Help dialog with the visible x button.',
    });
    await session.page.getByTestId('retry-report-button').waitFor({ state: 'visible', timeout: 240_000 });
    const failed = await latestRun(session.page);
    assert.equal(failed.phase, 'failed');
    assert.equal(failed.failure?.stage, 'report');
    const opened = contextOpenings(session.root, failed.id);
    assert.equal(opened, 5, '1 discovery + 2 scored + 2 saved follow-ups');

    await session.page.getByLabel('Recent runs').selectOption(failed.id);
    await session.page.getByTestId('retry-report-button').click();
    await waitForPhase(session.page, 'Completed');
    const retried = await latestRun(session.page);
    assert.equal(retried.id, failed.id);
    assert.equal(contextOpenings(session.root, retried.id), opened,
      'report retry opens zero additional game contexts');
    assert.equal(retried.report?.findings.length, 1);
    assert.equal(retried.report?.coverage.followUpAttempts, 2);
    assert.equal(retried.report?.inference.source, 'cloud');
    assert.equal(retried.report?.brief?.source, 'device');
    assert.match(retried.report!.brief!.tested, /2 follow-up sessions/);
    const followUp = retried.attempts.find((attempt) =>
      retried.scenarios.find((scenario) => scenario.id === attempt.scenarioId)?.kind === 'follow-up');
    assert.ok(followUp?.outcome, 'the saved follow-up attempt is reused');
    const cited = retried.report!.findings[0]!.eventIds;
    assert.ok(followUp!.events.some((event) => cited.includes(event.id)),
      'the report cites evidence from the saved follow-up attempt');
    assert.ok(retried.attempts.some((attempt) => attempt.decisions > attempt.events.length + 1),
      'a rejected model decision was retried by the player');
    await session.page.getByTestId('select-finding-1').click();
    await assertCitedReplayFrame(session.page);
  } finally {
    await session.close();
  }
});

test('Stop cancels concurrent attempts and saves their partial recordings', {
  timeout: 240_000,
}, async () => {
  const session = await openSession('actionDelayMs=700');
  try {
    await runPlaytest(session.page, {
      gameUrl: `${fixtureUrl}/tap-b?seed=1`,
      scored: 8, concurrency: 3,
      instructions: 'Close the Help dialog with the visible x button.',
    });
    await session.page.waitForFunction(() => document.querySelectorAll('.ff-session img').length === 3);
    await session.page.getByTestId('stop-button').click();
    await waitForPhase(session.page, 'Stopped', 60_000);
    const stopped = await latestRun(session.page);
    assert.equal(stopped.phase, 'stopped');
    assert.equal(stopped.attempts.length, 4);
    for (const attempt of stopped.attempts.slice(1)) {
      assert.equal(attempt.outcome?.stopReason, 'cancelled');
      assert.ok(attempt.evidence.some(item => item.kind === 'video'));
    }
    const atStop = contextOpenings(session.root, stopped.id);
    await session.page.waitForTimeout(500);
    assert.equal(contextOpenings(session.root, stopped.id), atStop,
      'no game context opens after Stop');
  } finally {
    await session.close();
  }
});

test('opted-out frame sharing stays local and the new-run default permits cloud fallback', {
  timeout: 300_000,
}, async () => {
  const session = await openSession('deviceUnavailable=1&actionDelayMs=100');
  try {
    await session.page.setViewportSize({ width: 390, height: 844 });
    await runPlaytest(session.page, {
      gameUrl: `${fixtureUrl}/tap-b?seed=1`, direct: true,
      scored: 1, allowCloudFrames: false,
      instructions: 'Close the Help dialog with the visible x button.',
    });
    await session.page.getByTestId('failure-retry-banner').waitFor();
    const failed = await latestRun(session.page);
    assert.equal(failed.failure?.stage, 'setup');
    assert.equal(failed.attempts.length, 0);
    assert.equal(contextOpenings(session.root, failed.id), 0);
    assert.equal((await readFakeState(session.page)).cloudFrameRequests, 0);
    await session.page.evaluate(() => Reflect.set(window, '__deviceRecovered', true));
    await session.page.getByRole('button', { name: 'Start playtest' }).press('Enter');
    await waitForPhase(session.page, 'Completed');
    const local = await latestRun(session.page);
    assert.deepEqual(local.input, failed.input);
    assert.equal(local.scenarios.filter(s => s.kind === 'discovery').length, 2);
    for (const width of [390, 1280]) {
      await session.page.setViewportSize({ width, height: 844 });
      await session.page.getByRole('button', { name: 'Metrics', exact: true }).press('Enter');
      await session.page.locator('summary').filter({ hasText: 'Recent timings' }).press('Enter');
      await session.page.getByText('Screenshot', { exact: true }).waitFor({ state: 'visible' });
      assert.ok(await session.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await session.page.getByRole('button', { name: 'Overview', exact: true }).press('Enter');
      await session.page.locator('summary').filter({ hasText: 'Gameplay coverage' }).press('Enter');
      await session.page.locator('summary').filter({ hasText: 'Questions answered' }).press('Enter');
      const rows = session.page.locator('details').filter({ has: session.page.locator('summary', { hasText: 'Questions answered' }) }).last();
      assert.equal(await rows.locator('li').count(), local.report?.playCoverage?.answers?.length);
    }
    await session.page.evaluate(() => Reflect.set(window, '__deviceRecovered', false));
    let state = await readFakeState(session.page);
    assert.equal(state.cloudFrameRequests, 0, 'no frame went to the cloud without consent');

    await runPlaytest(session.page, {
      gameUrl: `${fixtureUrl}/tap-b?seed=1`,
      scored: 1,
      instructions: 'Close the Help dialog with the visible x button.',
      // Leave the new-run default unchanged.
    });
    await session.page.waitForFunction(() =>
      document.querySelector('[data-testid="actual-inference-source"]')?.textContent?.includes('Cloud'),
    null, { timeout: 120_000 });
    await waitForPhase(session.page, 'Completed');
    state = await readFakeState(session.page);
    assert.ok(state.cloudFrameRequests > 0, 'consented investigation attached selected frames');
    const cloud = await latestRun(session.page);
    assert.equal(cloud.phase, 'completed');
    assert.equal(cloud.input.allowCloudFrames, true);
  } finally {
    await session.close();
  }
});

test('delayed startup, failed startup and ordinary loss through the controller preserve privacy and fresh contexts', {
  timeout: 240_000,
}, async () => {
  await withStartupServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/delayed-bundle.js') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store' });
        res.end(`
          document.body.style.background = 'rgb(85, 95, 110)';
          const btn = document.getElementById('start-btn');
          btn.hidden = false;
          btn.onclick = () => {
            btn.hidden = true;
            document.body.style.background = 'rgb(235, 240, 245)';
            window.__live = true;
          };
          window.addEventListener('keydown', (e) => {
            if (window.__live && e.key === 'ArrowRight') {
              window.__live = false;
              document.body.style.background = 'rgb(165, 155, 140)';
            }
          });
        `);
      }, 450);
      return;
    }
    if (url === '/missing-engine.wasm') {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Missing bundle');
      return;
    }
    if (url.startsWith('/delayed')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`<!doctype html><html><body style="margin:0;height:100vh;display:grid;place-items:center;background:rgb(10,14,20);color:#fff">
        <button id="start-btn" hidden style="width:280px;height:120px;background:rgb(90,100,115);color:#fff;border:0">Start</button>
        <script>
          window.addEventListener('DOMContentLoaded', () => {
            const s = document.createElement('script');
            s.src = '/delayed-bundle.js';
            document.body.append(s);
          });
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><html><body style="margin:0;height:100vh;background:rgb(10,14,20)">
      <script>
        fetch('/missing-engine.wasm');
        setTimeout(() => { throw new Error('Engine startup failed'); }, 10);
      </script>
    </body></html>`);
  }, async (startupBase) => {
    const session = await openSession('startupMode=1&actionDelayMs=40');
    try {
      await runPlaytest(session.page, {
        gameUrl: `${startupBase}/delayed`, allowCloudFrames: false,
        scored: 1,
        instructions: 'Wait for loading, click Start, then press ArrowRight.',
      });
      await waitForPhase(session.page, 'Completed');
      const delayedRun = await latestRun(session.page);
      assert.equal(delayedRun.phase, 'completed');
      assert.equal(delayedRun.input.allowCloudFrames, false);
      assert.equal(contextOpenings(session.root, delayedRun.id), 2);
      assert.equal(delayedRun.report?.findings.length, 0);
      for (const attempt of delayedRun.attempts) {
        assert.equal(attempt.outcome?.stopReason, 'loss', 'ordinary loss after delayed startup is preserved');
        assert.ok(attempt.events.some((e) => e.action.type === 'wait'), 'waited through loading');
        assert.ok(attempt.events.some((e) => e.action.type === 'click'), 'operated visible Start button');
        assert.ok(attempt.events.some((e) => e.action.type === 'key'), 'applied gameplay input');
      }

      await runPlaytest(session.page, {
        gameUrl: `${startupBase}/broken`, allowCloudFrames: false,
        scored: 1,
        instructions: 'Start the game and move right.',
      });
      await session.page.waitForFunction((prevId) => {
        const select = document.querySelector('select.ff-select') as HTMLSelectElement | null;
        const badge = document.querySelector('[data-testid="run-phase-badge"]');
        return Boolean(
          select && select.value && select.value !== prevId &&
          badge?.textContent?.toLowerCase().includes('completed'),
        );
      }, delayedRun.id, { timeout: 120_000 });

      const brokenRun = await latestRun(session.page);
      assert.notEqual(brokenRun.id, delayedRun.id);
      assert.equal(brokenRun.phase, 'completed');
      assert.equal(contextOpenings(session.root, brokenRun.id), 2);
      for (const attempt of brokenRun.attempts) {
        assert.equal(attempt.outcome?.stopReason, 'blocked', 'failed startup records blocked, never loss');
      }
      assert.ok(brokenRun.knowledge?.limitations.some((item) => /Tester limitation:.*startup/i.test(item)));
      assert.ok(brokenRun.report?.limitations.some((item) => /Tester limitation:.*startup/i.test(item)));

      const state = await readFakeState(session.page);
      assert.equal(state.cloudFrameRequests, 0, 'frame privacy kept all screenshots local');
    } finally {
      await session.close();
    }
  });
});

test('teach in the controller, replay a fresh game and hand cumulative lessons to the first player', {
  timeout: 90_000,
}, async () => {
  let loads = 0;
  await withStartupServer((req, res) => {
    if (req.url !== '/game') { res.writeHead(404).end(); return; }
    loads++;
    res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY' });
    res.end(`<!doctype html><body style="background:#000"><script>
      onkeydown = () => document.body.style.background = '#fff';
      onkeyup = e => { if (e.key === 'j') document.body.style.background = '#0f0'; };
      onpointerdown = () => document.body.style.background = '#00f';
    </script></body>`);
  }, async url => {
    const session = await openSession('');
    const { page } = session;
    try {
      await page.getByLabel('Game URL').fill(url + '/game');
      const initial = 'Watch the square.';
      await page.locator('summary').filter({ hasText: 'Test settings' }).click();
      await page.getByLabel('Control hints (optional)').fill(initial);
      const notes = page.getByRole('textbox', { name: 'Control notes (optional)' });
      await page.evaluate(() => {
        const inference = window.__firstFiveController!.inference!;
        const generate = inference.generate.bind(inference);
        let failOnce = true;
        inference.generate = (request, signal) => {
          if (request.purpose === 'demonstration') {
            Reflect.set(window, '__reviewNotes', request.input.instructions);
            if (!request.input.frames) {
              throw new Error('Missing visible input effect.');
            }
            if (failOnce) { failOnce = false; throw new Error('Try analysis again.'); }
          }
          if (request.purpose === 'play') {
            Reflect.set(window, '__playerKnowledge', request.input.knowledge);
            Reflect.set(window, '__playerNotes', request.input.instructions);
          }
          return generate(request, signal);
        };
      });
      await page.getByRole('button', { name: 'Demonstrate play' }).click();
      const done = page.getByRole('button', { name: 'Finished demonstrating', exact: true });
      await done.click();
      await page.getByRole('alert').filter({ hasText: /at least one control/ }).waitFor();
      const start = page.getByRole('button', { name: 'Start playtest' });
      assert.equal(await start.count(), 0);
      const more = page.getByRole('button', { name: 'Keep demonstrating' });
      await more.click();
      const game = page.getByAltText('Playable game');
      const waitForColor = async (rgb: number[]) => {
        await page.waitForFunction(expected => {
          const image = document.querySelector<HTMLImageElement>('.ff-demo-game');
          if (!image?.complete || !image.naturalWidth) return false;
          const ctx = document.createElement('canvas').getContext('2d')!;
          ctx.drawImage(image, 0, 0, 1, 1);
          const pixel = ctx.getImageData(0, 0, 1, 1).data;
          return expected.every((channel, i) => Math.abs(pixel[i]! - channel) < 8);
        }, rgb);
      };
      await waitForColor([0, 0, 0]);
      await page.getByRole('heading', { name: 'Show First Five how to play' }).waitFor();
      await page.getByRole('button', { name: 'Back to setup' }).click();
      const discard = page.getByRole('dialog', { name: 'Discard this demonstration?' });
      await discard.waitFor();
      await discard.press('Escape');
      await game.press('k');
      await waitForColor([255, 255, 255]);
      await game.press('Tab');
      assert.equal(await done.evaluate(el => el === document.activeElement), true);
      await done.press('Enter');
      await page.getByRole('alert').filter({ hasText: /Try analysis again/ }).waitFor();
      await page.getByRole('button', { name: 'Retry analysis' }).click();
      await page.getByText('Key k — The game changed color.', { exact: true }).waitFor();
      assert.equal(await notes.inputValue(), initial);
      const clarification = initial + ' Hold Shift to sprint.';
      await page.getByLabel('What does this control do during gameplay?').fill('Press Q to rotate the square.');
      await notes.fill(clarification);
      await notes.press('Tab');
      assert.equal(await start.evaluate(el => el === document.activeElement), true);
      await page.setViewportSize({ width: 375, height: 812 });
      await more.click();
      await waitForColor([0, 0, 0]);
      await game.focus();
      await page.keyboard.down('j');
      await waitForColor([255, 255, 255]);
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      await waitForColor([0, 255, 0]);
      await page.keyboard.up('j');
      await game.click({ position: { x: 15, y: 20 } });
      await waitForColor([0, 0, 255]);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await done.click();
      await page.getByText(/^Key j(?: \(hold \d+ ms\))? — The game changed color\.$/).waitFor();
      assert.equal(await page.getByText('Key k — The game changed color.', { exact: true }).count(), 1);
      assert.equal(await notes.inputValue(), clarification);
      assert.equal(await page.evaluate(() => Reflect.get(window, '__reviewNotes')), clarification);
      const finalNotes = clarification + ' Release the key before turning.';
      await notes.fill(finalNotes);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(loads, 3);
      assert.equal((await readRuns(page)).length, 0);
      await start.click();
      await page.waitForFunction(() => Boolean(Reflect.get(window, '__playerKnowledge')));
      const run = await latestRun(page);
      assert.equal(run.input.instructions, finalNotes);
      const received = await page.evaluate(() => Reflect.get(window, '__playerNotes'));
      assert.ok(received.includes(finalNotes) && received.includes('Press Q to rotate the square.'));
      assert.ok(run.knowledge?.clarifications?.some(answer => answer.includes('rotate the square')));
      assert.ok(run.knowledge?.keys?.includes('q'));
      assert.ok((await page.evaluate(() => Reflect.get(window, '__playerKnowledge').keys)).includes('Shift'));
      assert.equal(run.demonstration?.rounds, 2);
      assert.deepEqual(run.demonstration.knowledge.keys, ['k', 'j']);
      assert.ok(run.demonstration.actions.some(a => a.type === 'click'));
      assert.ok(!JSON.stringify(run.demonstration).includes('base64'));
      assert.deepEqual(await page.evaluate(() => Reflect.get(window, '__playerKnowledge').controls), run.demonstration.knowledge.controls);
      await page.getByTestId('stop-button').click();
      await waitForPhase(page, 'Stopped');
      await page.getByRole('button', { name: 'New playtest' }).click();
      await page.getByRole('button', { name: 'Demonstrate play' }).click();
      await waitForColor([0, 0, 0]);
      await game.press('j');
      await waitForColor([0, 255, 0]);
      await page.evaluate(() => {
        const inference = window.__firstFiveController!.inference!;
        const generate = inference.generate.bind(inference);
        inference.generate = async (request, signal) => {
          if (request.purpose === 'review-controls') {
            await new Promise<void>(resolve => Reflect.set(window, '__finishReview', resolve));
          }
          return generate(request, signal);
        };
      });
      await done.click();
      await page.getByRole('progressbar', { name: 'Learning from your demonstration' }).waitFor();
      await page.waitForFunction(() => typeof Reflect.get(window, '__finishReview') === 'function');
      await page.evaluate(() => Reflect.get(window, '__finishReview')());
      await page.getByRole('heading', { name: 'What First Five learned' }).waitFor();
      await page.getByText('Key k — The game changed color.', { exact: true }).waitFor();
      await page.getByText(/Press Q to rotate the square/).first().waitFor();
      await page.getByRole('button', { name: 'Back to setup' }).click();
      await page.getByRole('button', { name: 'Discard and return' }).click();
      await page.getByLabel('Game URL').waitFor();
      assert.equal((await readRuns(page)).length, 1);
    } finally { await session.close(); }
  });
});

test('total run time ticks through cloud reporting and freezes in the reopened metrics screen', { timeout: 90_000 }, async () => {
  const session = await openSession('');
  const { page } = session;
  try {
    await page.evaluate(() => {
      const model = window.__firstFiveController!.inference!;
      const generate = model.generate.bind(model);
      model.generate = async (request, signal) => {
        if (request.purpose === 'report') {
          await new Promise<void>(resolve => Reflect.set(window, '__releaseTimedReport', resolve));
        }
        return generate(request, signal);
      };
    });
    await runPlaytest(page, { gameUrl: fixtureUrl + '/tap-a?seed=1', scored: 1, direct: true });
    await page.waitForFunction(() => typeof Reflect.get(window, '__releaseTimedReport') === 'function');
    await page.getByRole('button', { name: 'Metrics', exact: true }).click();
    const time = page.locator('dt', { hasText: 'Total run time' }).locator('+ dd');
    const initial = await time.innerText();
    assert.match(initial, /\d+s$/);
    await page.waitForFunction(value => Array.from(document.querySelectorAll('dt')).some(dt =>
      dt.textContent === 'Total run time' && dt.nextElementSibling?.textContent !== value), initial);
    await page.evaluate(() => Reflect.get(window, '__releaseTimedReport')());
    await waitForPhase(page, 'Completed');
    const saved = await latestRun(page);
    const { formatRunTime } = await import('../../src/controller/metrics.ts');
    assert.ok(saved.metrics?.elapsedMs && saved.metrics.elapsedMs > 2000);
    const expected = formatRunTime(saved.metrics.elapsedMs);
    assert.equal(await time.innerText(), expected);
    await page.reload();
    await page.getByLabel('Recent runs').selectOption(saved.id);
    await page.getByRole('button', { name: 'Metrics', exact: true }).click();
    assert.equal(await time.innerText(), expected);
  } finally { await session.close(); }
});

test('an early report drains parallel play, retries from saved evidence and reopens in Recent runs', { timeout: 90_000 }, async () => {
  const session = await openSession('actionDelayMs=600&failReportOnce=1');
  const { page } = session;
  try {
    await runPlaytest(page, { gameUrl: fixtureUrl + '/tap-b?seed=2', scored: 12, concurrency: 2, allowCloudFrames: false });
    await page.waitForFunction(() => document.querySelectorAll('.ff-session img').length === 2);
    await page.getByRole('button', { name: 'Metrics', exact: true }).click();
    await page.getByRole('table', { name: 'Model requests by purpose' }).getByRole('rowheader', { name: 'play', exact: true }).waitFor();
    assert.match(await page.locator('.ff-metrics').innerText(), /MiB/);
    const finish = page.getByRole('button', { name: 'Finish and report', exact: true });
    await finish.click();
    const dialog = page.getByRole('dialog', { name: 'Finish this playtest early?' });
    await dialog.getByRole('button', { name: 'Keep playing' }).click();
    assert.equal((await latestRun(page)).endedEarly, undefined);
    await finish.click();
    await dialog.getByRole('button', { name: 'Finish and report' }).click();
    await page.getByRole('button', { name: 'Overview', exact: true }).click();
    await page.getByRole('button', { name: 'Retry report' }).waitFor();
    const partial = await latestRun(page);
    assert.equal(partial.endedEarly, true);
    assert.ok(partial.attempts.every(a => a.outcome));
    assert.equal(partial.followUp.status, 'skipped');
    const opened = contextOpenings(session.root, partial.id);
    await page.getByRole('button', { name: 'Retry report' }).click();
    await waitForPhase(page, 'Completed');
    const completed = await latestRun(page);
    assert.ok(completed.report?.limitations.some(line => line.includes('early')));
    assert.ok(completed.report!.coverage.scoredAttempts < completed.limits.scoredAttempts);
    assert.equal(contextOpenings(session.root, partial.id), opened);
    assert.equal((await readFakeState(page)).cloudFrameRequests, 0);
    await page.reload();
    await page.getByLabel('Recent runs').selectOption(completed.id);
    await page.getByTestId('consolidated-report-section').waitFor();
    await page.getByRole('button', { name: 'Metrics', exact: true }).click();
    assert.ok(completed.metrics!.computeSamples > 1);
    const row = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'report', exact: true }) });
    assert.deepEqual(await row.locator('td').allTextContents(), ['0', '1', '1', '0']);
    assert.ok(completed.metrics!.requests.play!.device > 0);
  } finally { await session.close(); }
});

test('Metrics explains a saved planner fallback and handles older failure counts', async () => {
  const { page, root, close } = await openSession('');
  const store = new LocalRunStore(path.join(root, 'runs'));
  try {
    const run = structuredClone(RUN_EXAMPLES.completed);
    run.revision = 0;
    run.input.mode = 'progression';
    run.attempts.find(a => a.events.length)!.events[0]!.inference.playMode = 'quick-move';
    run.metrics = { partial: false, computeSamples: 0, recentCompute: [],
      requests: { plan: { device: 1, cloud: 0, failed: 1, cancelled: 0, durationMs: 180 } } };
    await store.saveRun(run, null);
    await page.goto(controllerBase + '?runId=' + run.id);
    await page.getByRole('button', { name: 'Metrics', exact: true }).press('Enter');
    await page.getByText('This run saved a planning failure count only.').waitFor();
    await page.getByText('Inputs from fast device choices').waitFor();
    run.revision++;
    run.planningDiagnostics = [{ ...PLANNING_DIAGNOSTIC_EXAMPLE, firstRound: 1, startedAt: run.createdAt }];
    await store.saveRun(run, 0);
    await page.reload();
    await page.getByRole('button', { name: 'Metrics', exact: true }).press('Enter');
    const summary = page.locator('summary').filter({ hasText: 'Planning diagnostics' });
    await summary.press('Enter');
    await page.getByText('Rounds 1–2', { exact: true }).waitFor();
    assert.match(await summary.locator('..').innerText(), /Used grounded default goals[\s\S]*Planning deadline reached\. · 12.00 s/);
    await page.setViewportSize({ width: 375, height: 812 });
    await summary.press('Enter');
    assert.equal(await page.getByText('Rounds 1–2', { exact: true }).isVisible(), false);
  } finally { store.close(); await close(); }
});

test('cloud reporting pins earlier comparable results and exposes a keyboard-accessible comparison after reopening', async () => {
  const { page, root, close } = await openSession('');
  const store = new LocalRunStore(path.join(root, 'runs'));
  try {
    const prior = structuredClone(RUN_EXAMPLES.completed);
    prior.revision = 0;
    await store.saveRun(prior, null);
    const current: RunRecord = { ...structuredClone(prior), id: 'run_compare', revision: 0, phase: 'failed', report: undefined,
      failure: { stage: 'report', message: 'Interrupted', retryable: true }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    for (const a of current.attempts) a.playerStyle = 'explorer';
    assert.equal(current.followUp.status, 'completed');
    current.followUp.request.scenario.stallTrial = { basisAttemptId: 'attempt_help', role: 'open-route' };
    await store.saveRun(current, null);
    await page.goto(controllerBase + '?runId=' + current.id);
    await page.getByTestId('retry-report-button').click();
    await waitForPhase(page, 'Completed');
    const saved = await store.loadRun(current.id);
    assert.equal(saved?.previousResults?.runId, prior.id);
    assert.equal(saved?.previousResults?.rounds, 2);
    await store.deleteRuns([prior.id]);
    await page.reload();
    assert.match(await page.getByRole('region', { name: 'Obstruction checks' }).innerText(), /Inconclusive checks: 1 of 1/);
    const details = page.locator('summary').filter({ hasText: 'Compare with previous run' });
    await details.press('Enter');
    const table = page.getByRole('table', { name: /Scored rounds compared/ });
    assert.match(await table.innerText(), /Wins\s+0\/2\s+0\/2/);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.locator('summary').filter({ hasText: 'Results by player style' }).click();
    await page.getByRole('rowheader', { name: 'explorer' }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally { store.close(); await close(); }
});
