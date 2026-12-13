import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { locateMarkers } from '../../src/runner/control-appearance.ts';

test('a stray color sample cannot move the player centroid or hide an otherwise clear goal', () => {
  const pixels = new PNG({ width: 240, height: 240 });
  pixels.data.fill(0);
  const paint = (left: number, top: number, channel: number, size = 24) => {
    for (let x = left; x < left + size; x++) for (let y = top; y < top + size; y++) {
      pixels.data[(y * pixels.width + x) * 4 + channel] = 255;
    }
  };
  const read = () => locateMarkers(pixels, ['Move to the red flag.']);
  paint(12, 30, 1);
  paint(178, 130, 0);
  const clean = read();
  assert.ok(clean && clean.x < clean.goalX && clean.y < clean.goalY);
  paint(204, 130, 1, 1);
  paint(8, 20, 0, 1);
  assert.deepEqual(read(), clean);
  paint(120, 40, 1);
  assert.equal(read(), undefined, 'two possible players still need full visual review');
});
