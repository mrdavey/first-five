import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakeInference } from './fake-inference.ts';

test('fixture labels are checked in instructions, including requests with nested screenshots', async () => {
  const { inference, state } = createFakeInference({});
  const image = { mimeType: 'image/png' as const, base64: 'BUGa' };
  const demonstration = {
    purpose: 'demonstration', route: 'device-preferred', allowCloudFrames: true,
    input: { action: { type: 'key', key: 'x' }, frames: { before: image, after: image } },
  } as const;
  await inference.generate(demonstration);
  await inference.generate({
    purpose: 'play', route: 'device-preferred', allowCloudFrames: true,
    input: { image, beforeFixedMove: image, history: [], scenario: { description: 'Play', observableOutcome: 'Win' } },
  });
  assert.deepEqual(state.leaks, []);
  await inference.generate({ ...demonstration, input: { ...demonstration.input, instructions: 'Find the planted bug.' } });
  assert.deepEqual(state.leaks, ['planted', 'bug']);
});
