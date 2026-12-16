import assert from 'node:assert/strict';
import test from 'node:test';
// @ts-expect-error The release script runs standalone without installation.
import { inspectTree } from '../../scripts/source-release.mjs';

test('release inspection rejects credentials, recordings, profile data and symlinks even when tracked', () => {
  const meta = '100644 blob ' + 'e'.repeat(40);
  for (const name of ['.env', '.env.local', 'docs/.env.example', 'runs/clip.png', 'nested/.first-five/state',
    'public/service-account.json', 'media/match.webm', 'logs/store.sqlite']) {
    assert.throws(() => inspectTree([meta + '\t' + name]), /prohibited entry/);
  }
  assert.throws(() => inspectTree(['120000 blob ' + 'a'.repeat(40) + '\t' + 'src/link']), /prohibited/);
  assert.throws(() => inspectTree([meta + '\t.env.example']), /Missing release file/);
});
