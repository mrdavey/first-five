import assert from 'node:assert/strict';
import test from 'node:test';
import { PNG } from 'pngjs';
import Tesseract from 'tesseract.js';
import { ScreenTextReader } from '../../src/runner/screen-text.ts';

test('a busy worker reads the new confirmation frame and scans only changed legend bands again', async t => {
  const release = Promise.withResolvers<void>();
  let scans = 0, bands = 0;
  const worker = {
    async setParameters() {}, async terminate() {},
    async recognize(_image: Buffer, options: { rectangle?: unknown }) {
      if (options.rectangle) { bands++; return { data: {} }; }
      scans++;
      if (scans === 1) await release.promise;
      return { data: { blocks: [{ paragraphs: [{ lines: [
        { text: 'Score ' + scans, confidence: 99, bbox: { x0: 0, x1: 20, y0: 10, y1: 20 } },
      ] }] }] } };
    },
  };
  t.mock.method(Tesseract, 'createWorker', async () => worker);
  const reader = new ScreenTextReader();
  t.after(() => reader.close());
  const frame = (middle: number, top = 0, priority = false) => {
    const image = new PNG({ width: 40, height: 40 });
    image.data.fill(255);
    image.data[0] = top;
    image.data[40 * 20 * 4] = middle;
    const bytes = PNG.sync.write(image);
    return reader.read(bytes, 40, 40, image, priority).then(result => {
      assert.deepEqual(PNG.sync.write(image), bytes, 'OCR must not change the pixels used by movement and stale checks');
      return result;
    });
  };
  const first = frame(1);
  assert.equal(await frame(2), undefined);
  const terminal = frame(3, 0, true);
  release.resolve();
  assert.equal((await first)?.[0]?.label, 'Score 1');
  assert.equal((await terminal)?.[0]?.label, 'Score 2');
  assert.equal(bands, 2);
  await frame(4, 100);
  assert.equal(bands, 3);
});

test('a centered tutorial scan keeps the original button position and excludes unrelated HUD words', async t => {
  const image = new PNG({ width: 800, height: 500 });
  image.data.fill(255);
  const png = PNG.sync.write(image);
  const worker = {
    async setParameters() {}, async terminate() {},
    async recognize(source: Buffer, { rectangle }: { rectangle?: Tesseract.Rectangle }) {
      if (!rectangle || !source.equals(png)) return { data: {} };
      const labels = rectangle.top ? ['Back'] : rectangle.left ? ['Hold Q to jump.', 'Skip tutorial', 'Buy', 'Play'] : [];
      const lines = labels.map((text, i) => ({
        text, confidence: 95, bbox: { x0: 360, x1: 480, y0: 15 + 20 * i, y1: 25 + 20 * i },
      }));
      return { data: { blocks: [{ paragraphs: [{ lines }] }] } };
    },
  };
  t.mock.method(Tesseract, 'createWorker', async () => worker);
  const reader = new ScreenTextReader();
  t.after(() => reader.close());
  const captions = await reader.read(png, image.width, image.height);
  assert.deepEqual(captions?.map(c => c.label).sort(), ['Hold Q to jump.', 'Skip tutorial']);
  assert.deepEqual(captions?.find(c => c.label === 'Skip tutorial'),
    { label: 'Skip tutorial', x: 420 / 800, y: 40 / 500, source: 'image' });
});
