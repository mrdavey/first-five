/**
 * Reproducible hybrid probe driver: starts Vite, opens installed desktop Chrome
 * with a dedicated profile, performs a real Start click, and collects the result.
 * Usage: node tools/hybrid-probe/run.mjs [--fake=1] [--device-only] [--profile=PATH] [--out=PATH] [--timeout=MS] [--headless]
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { probeLaunchOptions } from './launch.ts';

export { probeLaunchOptions } from './launch.ts';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), '..', '..');
const PUBLIC_ENV_KEYS = [
  'FIRST_FIVE_FIREBASE_API_KEY',
  'FIRST_FIVE_FIREBASE_AUTH_DOMAIN',
  'FIRST_FIVE_FIREBASE_PROJECT_ID',
  'FIRST_FIVE_FIREBASE_APP_ID',
  'FIRST_FIVE_FIREBASE_MESSAGING_SENDER_ID',
  'FIRST_FIVE_FIREBASE_STORAGE_BUCKET',
  'FIRST_FIVE_APP_CHECK_SITE_KEY',
  'FIRST_FIVE_APP_CHECK_DEBUG_TOKEN',
];

function usage() {
  console.log([
    'node tools/hybrid-probe/run.mjs [options]',
    '  --fake=1 | --fake        use the deterministic in-page fake adapter (no network)',
    '  --device-only            run only local device preparation + 10 screenshot inputs (no App Check/cloud)',
    '  --profile=PATH           persistent Chrome user-data-dir to reuse and preserve across runs',
    '  --out=PATH               full JSON result path (default: os.tmpdir())',
    '  --timeout=MS             wait for __probeResult (default: 180000)',
    '  --headless               opt into headless Chrome (default: installed desktop Chrome, visible)',
    '  -h, --help               show this help',
  ].join('\n'));
}

export async function runProbeCli(argv = process.argv.slice(2)) {
  let outFile = '';
  let profileArg = '';
  let fakeFlag = false;
  let deviceOnly = false;
  let headless = false;
  let timeoutMs = 180_000;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      usage();
      return 0;
    } else if (arg === '--fake' || arg === '--fake=1') {
      fakeFlag = true;
    } else if (arg === '--device-only' || arg === '--device-only=1') {
      deviceOnly = true;
    } else if (arg === '--headless') {
      headless = true;
    } else if (arg === '--profile') {
      profileArg = argv[++i] ?? '';
    } else if (arg.startsWith('--profile=')) {
      profileArg = arg.slice('--profile='.length);
    } else if (arg === '--out') {
      outFile = argv[++i] ?? '';
    } else if (arg.startsWith('--out=')) {
      outFile = arg.slice('--out='.length);
    } else if (arg.startsWith('--timeout=')) {
      const parsed = Number(arg.slice('--timeout='.length));
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error('--timeout must be a positive number of milliseconds.');
        return 2;
      }
      timeoutMs = parsed;
    } else {
      console.error(`Unknown argument: ${arg}`);
      usage();
      return 2;
    }
  }
  if (!outFile) outFile = path.join(os.tmpdir(), `first-five-hybrid-probe-${Date.now()}.json`);
  const fake = fakeFlag || process.env.FIRST_FIVE_PROBE_FAKE === '1';
  if (deviceOnly && fake) {
    console.error('The device-only probe needs a real model. Remove --fake and unset FIRST_FIVE_PROBE_FAKE.');
    return 2;
  }

  // Only public web config is injected. Values are never printed.
  const injected = {};
  for (const key of PUBLIC_ENV_KEYS) {
    if (process.env[key] !== undefined) injected[key] = process.env[key];
  }
  function redact(text) {
    let safe = String(text);
    for (const value of Object.values(injected)) {
      if (value && value.length >= 6) safe = safe.split(value).join('[redacted]');
    }
    return safe;
  }

  const preserveProfile = Boolean(profileArg);
  const profileDir = preserveProfile
    ? path.resolve(profileArg)
    : mkdtempSync(path.join(os.tmpdir(), 'first-five-probe-chrome-'));
  if (preserveProfile) mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const prepareTimeoutMs = Math.max(5_000, timeoutMs - 5_000);
  let context;
  let server;
  const pageErrors = [];

  try {
    server = await createServer({
      configFile: path.join(repoRoot, 'vite.config.ts'),
      root: repoRoot,
      server: {
        host: '127.0.0.1',
        port: 0,
        strictPort: false,
        watch: { ignored: ['**/.first-five/**'] },
      },
    });
    await server.listen();
    const address = server.httpServer?.address();
    const port = address && typeof address === 'object' ? address.port : 5173;
    const probeUrl = `http://127.0.0.1:${port}/tools/hybrid-probe/probe.html`;

    context = await chromium.launchPersistentContext(profileDir, probeLaunchOptions({ headless }));
    await context.addInitScript(({ env, isFake, isDeviceOnly, prepTimeout, debugToken }) => {
      window.__probeEnv = env;
      window.__probeFake = isFake;
      window.__probeDeviceOnly = isDeviceOnly;
      window.__probePrepareTimeoutMs = prepTimeout;
      // Must be set before App Check initializes in any page script.
      self.FIREBASE_APPCHECK_DEBUG_TOKEN = debugToken || true;
    }, {
      env: injected,
      isFake: fake,
      isDeviceOnly: deviceOnly,
      prepTimeout: prepareTimeoutMs,
      debugToken: injected.FIRST_FIVE_APP_CHECK_DEBUG_TOKEN,
    });

    const page = context.pages()[0] ?? await context.newPage();
    page.on('pageerror', (error) => pageErrors.push(redact(error.message).slice(0, 300)));
    page.on('console', (message) => {
      if (message.type() === 'error') pageErrors.push(redact(message.text()).slice(0, 300));
    });

    await page.goto(probeUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.click('#start'); // trusted user gesture from installed desktop Chrome
    await page.waitForFunction(() => window.__probeResult !== undefined, null, { timeout: timeoutMs });
    const result = await page.evaluate(() => window.__probeResult);
    writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);

    const round = (value) => Math.round(Number(value) * 100) / 100;
    const summary = {
      fake: result.fake,
      deviceOnly: result.deviceOnly,
      mode: result.mode,
      ok: result.ok,
      deviceAvailability: result.deviceAvailability,
      coldMs: round(result.coldMs),
      prepareDeviceMs: round(result.prepareDeviceMs),
      deviceState: result.deviceStatus?.state ?? null,
      warmCount: result.warm.length,
      observationToInputMs: result.warmObservationToInputMs.map(round),
      sources: [...new Set(result.warm.map((entry) => entry.source))],
      allTilesChanged: result.warm.length === 10 && result.warm.every((entry) => entry.changed),
      cloud: result.cloud
        ? { route: result.cloud.trace.route, source: result.cloud.trace.source,
            model: result.cloud.trace.model ?? null, durationMs: round(result.cloud.trace.durationMs) }
        : null,
      errors: result.errors,
      pageErrorCount: pageErrors.length,
      ...(pageErrors.length > 0 ? { pageErrors: pageErrors.slice(0, 3) } : {}),
      ...(preserveProfile ? { profile: profileDir } : {}),
      out: outFile,
    };
    console.log(JSON.stringify(summary, null, 2));
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`Probe failed: ${redact(error?.stack ?? error)}`);
    if (pageErrors.length > 0) console.error(`Page errors: ${JSON.stringify(pageErrors.slice(0, 3))}`);
    return 1;
  } finally {
    if (context) await context.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    if (!preserveProfile) rmSync(profileDir, { recursive: true, force: true });
  }
}

const invokedDirectly = Boolean(process.argv[1]) && (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(scriptPath);
  } catch {
    return path.resolve(process.argv[1]) === scriptPath;
  }
})();

if (invokedDirectly) {
  process.exitCode = await runProbeCli();
}
