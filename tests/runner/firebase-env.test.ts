import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readDecisionsApiKey, readPublicFirebaseEnv, viteDefineFromEnv } from '../../scripts/firebase-env.ts';
import { controllerLaunchOptions, gameBrowserLaunchOptions } from '../../src/runner/launcher.ts';
import { probeLaunchOptions } from '../../tools/hybrid-probe/launch.ts';

test('only supported public configuration and Decisions availability reach the Vite define map', async () => {
  const root = await mkdtemp(join(tmpdir(), 'first-five-config-'));
  try {
    assert.equal(await readDecisionsApiKey(root, {}), undefined);
    await writeFile(join(root, '.env'), [
      'FIRST_FIVE_DECISIONS_API_KEY="file-secret" # private key',
      'FIRST_FIVE_APP_CHECK_SITE_KEY=public-site-key',
      'FIRST_FIVE_APP_CHECK_PROVIDER=YOUR_PLACEHOLDER',
      'FIRST_FIVE_UNKNOWN_SECRET=file-unrelated-secret',
      'VITE_FIREBASE_APP_ID=public-app-id',
    ].join('\n'));
    const env = { FIRST_FIVE_DECISIONS_API_KEY: 'env-secret', FIRST_FIVE_FIREBASE_PROJECT_ID: 'public-project-id',
      FIRST_FIVE_UNKNOWN_SECRET: 'env-unrelated-secret', VITE_DECISIONS_API_KEY: 'prefixed-secret' };
    assert.equal(await readDecisionsApiKey(root, env), 'env-secret');
    assert.equal(await readDecisionsApiKey(root, {}), 'file-secret');
    const publicEnv = await readPublicFirebaseEnv(root, env);
    assert.deepEqual([...publicEnv.values()], ['public-project-id', 'public-app-id', 'public-site-key']);
    publicEnv.set('FIRST_FIVE_DECISIONS_API_KEY', 'unfiltered-secret');
    assert.deepEqual(viteDefineFromEnv(publicEnv, true), {
      'import.meta.env.VITE_FIREBASE_PROJECT_ID': '"public-project-id"',
      'import.meta.env.VITE_FIREBASE_APP_ID': '"public-app-id"',
      'import.meta.env.VITE_APP_CHECK_SITE_KEY': '"public-site-key"',
      'import.meta.env.VITE_DECISIONS_ENABLED': '"true"',
    });
    assert.deepEqual(viteDefineFromEnv(new Map()), { 'import.meta.env.VITE_DECISIONS_ENABLED': '"false"' });
    await writeFile(join(root, '.env'), 'FIRST_FIVE_DECISIONS_API_KEY=YOUR_GEMINI_API_KEY\n');
    assert.equal(await readDecisionsApiKey(root, {}), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('controller, game and probe Chrome processes do not inherit the Decisions API key', () => {
  const name = 'FIRST_FIVE_DECISIONS_API_KEY';
  const previous = process.env[name];
  process.env[name] = 'env-secret';
  try {
    for (const options of [controllerLaunchOptions(), gameBrowserLaunchOptions(), probeLaunchOptions()]) {
      assert.ok(options.env, 'omitting env would inherit all of process.env');
      assert.equal(options.env[name], undefined);
    }
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
});

test('a supplied Chrome environment replaces the parent environment and still excludes the Decisions key', () => {
  const env = { LANG: 'en', FIRST_FIVE_DECISIONS_API_KEY: 'test' };
  assert.deepEqual(controllerLaunchOptions(true, env).env, { LANG: 'en' });
  assert.deepEqual(gameBrowserLaunchOptions(true, env).env, { LANG: 'en' });
});
