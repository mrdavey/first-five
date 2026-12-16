import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, LaunchOptions } from 'playwright';
import { installControllerBinding } from './bridge.ts';
import { createDecisionTransport } from './decisions.ts';
import { createDemoRunner } from './demonstration.ts';
import { loadGameAudio } from './game-audio.ts';
import { gameExecutable, type GamePolicy } from './game-page.ts';
import { ChromeRunner } from './browser.ts';
import { chromeLaunchEnv, chromeModelLaunchArgs } from './chrome-args.ts';
import { installEvidenceRoute, LocalRunStore } from './storage.ts';

export { chromeModelLaunchArgs } from './chrome-args.ts';

type PersistentLaunchOptions = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

export interface ControllerOptions {
  /** An explicitly trusted controller, served locally. Game URLs enter through openAttempt. */
  controllerUrl: string;
  /** Private application data, separate from the directory served over HTTP. */
  root: string;
  headless?: boolean;
  decisionsApiKey?: string;
  decisionTimeoutMs?: number;
  chromeEnv?: NodeJS.ProcessEnv;
  gamePolicy?: GamePolicy;
}

export function gameBrowserLaunchOptions(headless = false, env?: NodeJS.ProcessEnv, policy?: GamePolicy): LaunchOptions {
  return {
    ...gameExecutable(policy), headless, chromiumSandbox: true, env: chromeLaunchEnv(env),
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
  };
}

export function controllerLaunchOptions(headless = false, env?: NodeJS.ProcessEnv): PersistentLaunchOptions {
  return {
    ...gameBrowserLaunchOptions(headless, env),
    serviceWorkers: 'block',
    viewport: null,
    // Leave OptimizationHints and component downloads available to Chrome's on-device model.
    ...chromeModelLaunchArgs(),
  };
}

export async function launchController({
  controllerUrl, root, headless = false, decisionsApiKey, decisionTimeoutMs, chromeEnv, gamePolicy,
}: ControllerOptions) {
  const url = new URL(controllerUrl);
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username || url.password) throw new Error('Serve the trusted controller on a loopback HTTP(S) address.');
  const decisions = createDecisionTransport(decisionsApiKey, fetch, decisionTimeoutMs);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const runs = join(root, 'runs');
  const store = new LocalRunStore(runs);
  let controller: BrowserContext | undefined;
  let games: Browser | undefined;
  let runner: ChromeRunner | undefined;
  const demo = createDemoRunner(chromeEnv, gamePolicy);
  let cleanup = Promise.resolve();
  let closing: Promise<void> | undefined;
  function close() {
    closing ??= (async () => {
      decisions.cancelAll();
      try {
        await Promise.all([cleanup, runner?.shutdown(), demo.shutdown()]);
      } finally {
        try {
          await Promise.all([games?.close(), controller?.close()]);
        } finally {
          store.close();
        }
      }
    })();
    return closing;
  }
  try {
    controller = await chromium.launchPersistentContext(
      join(root, 'profile'),
      controllerLaunchOptions(headless, chromeEnv),
    );
    // A native context menu in a headed game window can hold Chrome's event loop
    // during teardown. The controller shows live frames, so only it needs a window.
    games = await chromium.launch({ ...gameBrowserLaunchOptions(true, chromeEnv, gamePolicy),
      ignoreDefaultArgs: ['--disable-extensions', '--mute-audio'],
      args: ['--enable-unsafe-extension-debugging', ...(gamePolicy?.args ?? [])],
    });
    runner = new ChromeRunner(games, runs, await loadGameAudio(games), gamePolicy);
    const page = controller.pages()[0] ?? await controller.newPage();
    await installEvidenceRoute(page, store, url.href);
    const documentSession = await controller.newCDPSession(page);
    await documentSession.send('Page.enable');
    const gameRunner = runner;
    function releaseDocument() {
      decisions.cancelAll();
      cleanup = Promise.allSettled([cleanup, gameRunner.closeActiveAttempts(), demo.shutdown()]).then(results => {
        for (const result of results) if (result.status === 'rejected') {
          console.error('Could not finish controller cleanup:', result.reason);
        }
      });
    }
    // Chrome emits a separate event for same-document history changes, which keep their active games.
    documentSession.on('Page.frameNavigated', ({ frame }) => { if (!frame.parentId) releaseDocument(); });
    page.on('crash', releaseDocument);
    page.on('close', releaseDocument);
    await installControllerBinding(page, url, runner, store, demo, () => cleanup, decisions);
    const response = await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    const loaded = new URL(page.url());
    if (!response?.ok() || loaded.origin !== url.origin || loaded.pathname !== url.pathname) {
      throw new Error('The trusted controller did not load at its configured URL.');
    }
    return { page, close };
  } catch (error) {
    await close();
    throw error;
  }
}
