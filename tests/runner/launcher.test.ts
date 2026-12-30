import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CHROME_MODEL_SERVICE_FEATURE,
  chromeModelLaunchArgs,
  PLAYWRIGHT_DEFAULT_DISABLED_FEATURES,
  PLAYWRIGHT_DISABLE_FEATURES_ARG,
  RETAINED_CHROME_DISABLED_FEATURES,
  RETAINED_DISABLE_FEATURES_ARG,
} from '../../src/runner/chrome-args.ts';
import {
  controllerLaunchOptions,
  gameBrowserLaunchOptions,
  launchController,
} from '../../src/runner/launcher.ts';
import { probeLaunchOptions } from '../../tools/hybrid-probe/launch.ts';

test('chromeModelLaunchArgs removes only OptimizationHints from disabled features and allows component downloads', () => {
  assert.ok(PLAYWRIGHT_DEFAULT_DISABLED_FEATURES.includes(CHROME_MODEL_SERVICE_FEATURE));
  assert.equal(RETAINED_CHROME_DISABLED_FEATURES.includes(CHROME_MODEL_SERVICE_FEATURE), false);
  assert.equal(
    RETAINED_CHROME_DISABLED_FEATURES.length,
    PLAYWRIGHT_DEFAULT_DISABLED_FEATURES.length - 1,
  );
  for (const feature of PLAYWRIGHT_DEFAULT_DISABLED_FEATURES) {
    if (feature !== CHROME_MODEL_SERVICE_FEATURE) {
      assert.ok(
        RETAINED_CHROME_DISABLED_FEATURES.includes(feature),
        `expected unrelated disabled feature "${feature}" to remain disabled`,
      );
    }
  }

  const delta = chromeModelLaunchArgs();
  assert.deepEqual(delta.ignoreDefaultArgs, [
    '--disable-component-update',
    '--disable-background-networking',
    PLAYWRIGHT_DISABLE_FEATURES_ARG,
    '--enable-features=CDPScreenshotNewSurface',
  ]);
  assert.ok(delta.args.includes(RETAINED_DISABLE_FEATURES_ARG));
  const enabled = delta.args.find(arg => arg.startsWith('--enable-features='))?.split('=')[1]?.split(',');
  assert.ok(enabled?.includes('AIApiFoundationalModel:model_version/v4'));
  assert.ok(enabled?.includes('OptimizationGuideManifestBroker'));
  assert.equal(enabled?.includes('CDPScreenshotNewSurface'), !process.env.PLAYWRIGHT_LEGACY_SCREENSHOT);
});

test('controller launcher and standalone hybrid probe share the model-startup flags while game browser stays default-hardened', async () => {
  const headedController = controllerLaunchOptions(false);
  assert.equal(headedController.channel, 'chrome');
  assert.equal(headedController.headless, false);
  assert.equal(headedController.chromiumSandbox, true);
  assert.equal(headedController.serviceWorkers, 'block');
  assert.equal(headedController.viewport, null);
  assert.deepEqual(headedController.ignoreDefaultArgs, chromeModelLaunchArgs().ignoreDefaultArgs);
  assert.deepEqual(headedController.args, chromeModelLaunchArgs().args);

  const headlessController = controllerLaunchOptions(true);
  assert.equal(headlessController.headless, true);
  assert.deepEqual(headlessController.ignoreDefaultArgs, chromeModelLaunchArgs().ignoreDefaultArgs);
  assert.deepEqual(headlessController.args, chromeModelLaunchArgs().args);

  const gameBrowser = gameBrowserLaunchOptions(false);
  assert.equal(gameBrowser.channel, 'chrome');
  assert.equal(gameBrowser.executablePath, undefined);
  assert.equal(gameBrowser.headless, false);
  assert.equal(gameBrowser.chromiumSandbox, true);
  assert.equal(gameBrowser.ignoreDefaultArgs, undefined);
  assert.equal(gameBrowser.args, undefined);

  const headedProbe = probeLaunchOptions();
  assert.equal(headedProbe.channel, 'chrome');
  assert.equal(headedProbe.headless, false);
  assert.equal(headedProbe.chromiumSandbox, true);
  assert.deepEqual(headedProbe.viewport, { width: 960, height: 760 });
  assert.deepEqual(headedProbe.ignoreDefaultArgs, chromeModelLaunchArgs().ignoreDefaultArgs);
  assert.deepEqual(headedProbe.args, chromeModelLaunchArgs().args);

  const headlessProbe = probeLaunchOptions({ headless: true });
  assert.equal(headlessProbe.headless, true);
  assert.deepEqual(headlessProbe.ignoreDefaultArgs, chromeModelLaunchArgs().ignoreDefaultArgs);
  assert.deepEqual(headlessProbe.args, chromeModelLaunchArgs().args);

  await assert.rejects(
    launchController({ controllerUrl: 'https://example.com/', root: '/tmp/unused' }),
    /loopback/i,
  );
  await assert.rejects(
    launchController({ controllerUrl: 'http://user:pass@127.0.0.1:4173/', root: '/tmp/unused' }),
    /loopback/i,
  );

  // Verify hybrid-probe run.mjs exposes --device-only and --profile flags for App-Check-independent device runs.
  const runMjs = readFileSync(new URL('../../tools/hybrid-probe/run.mjs', import.meta.url), 'utf8');
  assert.match(runMjs, /--device-only/);
  assert.match(runMjs, /--profile/);
  const tempCheck = mkdtempSync(join(tmpdir(), 'first-five-launcher-unit-'));
  assert.equal(existsSync(tempCheck), true);
  rmSync(tempCheck, { recursive: true, force: true });
});

test('a device-only probe cannot certify the simulated model', () => {
  const probe = spawnSync(process.execPath, ['tools/hybrid-probe/run.mjs', '--device-only'], {
    env: { ...process.env, FIRST_FIVE_PROBE_FAKE: '1' }, timeout: 10_000,
  });
  assert.equal(probe.status, 2, probe.stderr.toString());
});

test('a game executable must be a trusted absolute local path and keeps sandboxing enabled', () => {
  const executablePath = join(tmpdir(), 'game-chrome');
  const install = async () => {};
  const options = gameBrowserLaunchOptions(true, undefined, { executablePath, install });
  assert.equal(options.executablePath, executablePath);
  assert.equal(options.chromiumSandbox, true);
  for (const path of ['', 'relative/game-chrome', 'https://example.com/']) {
    assert.throws(() => gameBrowserLaunchOptions(true, undefined, { executablePath: path, install }), /absolute path/);
  }
});

test('the launcher rejects unsafe Decision 2 deadlines before creating a profile', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'first-five-deadline-'));
  const root = join(directory, 'session');
  try {
    for (const decisionTimeoutMs of [1_199, 1_200.5, 5_001, NaN, Infinity]) {
      await assert.rejects(launchController({ controllerUrl: 'http://127.0.0.1/', root, decisionTimeoutMs }),
        { name: 'RangeError', message: /decisionTimeoutMs/ });
    }
    assert.equal(existsSync(root), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
