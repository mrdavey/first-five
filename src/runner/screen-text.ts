import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import Tesseract from 'tesseract.js';
import { PNG } from 'pngjs';
import { motionInstruction, visibleGameKeys, visibleKeyLegend } from '../game-controls.ts';
import type { VisibleControl } from '../contracts/index.ts';

const require = createRequire(import.meta.url);

const guideNavigation = /^(?:back|skip tutorial|exit tutorial|continue tutorial|next(?: page| step)?)$/i;
function instruction(label: string) {
  return motionInstruction(label) || visibleKeyLegend(label).length > 0 ||
    (/\b(?:press|hold|tap|use|with|move|steer|keys?)\b/i.test(label) && visibleGameKeys([label]).length > 0);
}

/** Remove broad background fills so sparse lettering on a drawn button reads like printed text. */
function textMask(source: PNG) {
  const image = new PNG({ width: source.width, height: source.height });
  image.data = Buffer.from(source.data);
  const { data, width, height } = image;
  const stride = width + 1;
  const sums = new Uint32Array(stride * (height + 1));
  const gray = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    let sum = 0;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      gray[i] = (data[4 * i]! + 2 * data[4 * i + 1]! + data[4 * i + 2]!) >> 2;
      sum += gray[i]!;
      sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1]! + sum;
    }
  }
  const lightInk = sums.at(-1)! / gray.length < 128;
  const radius = Math.max(4, Math.round(height / 64));
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - radius), bottom = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x++) {
      const left = Math.max(0, x - radius), right = Math.min(width, x + radius + 1);
      const sum = sums[bottom * stride + right]! - sums[top * stride + right]! - sums[bottom * stride + left]! + sums[top * stride + left]!;
      const contrast = gray[y * width + x]! - sum / ((bottom - top) * (right - left));
      const pixel = 4 * (y * width + x);
      const ink = (lightInk ? contrast : -contrast) > 35 ? 0 : 255;
      data.fill(ink, pixel, pixel + 3);
      data[pixel + 3] = 255;
    }
  }
  return PNG.sync.write(image, { deflateLevel: 1, colorType: 0 });
}

/** One local OCR worker across game contexts. Never queue a backlog of stale screenshots. */
export class ScreenTextReader {
  private worker?: Promise<Tesseract.Worker>;
  private active?: { key: string; captions: Promise<VisibleControl[]> };
  private cache = new Map<string, VisibleControl[]>();

  private bands = new Map<string, VisibleControl[]>();
  private priorityWaiting = false;

  async read(png: Buffer, width: number, height: number, pixels?: PNG, priority = false): Promise<VisibleControl[] | undefined> {
    const key = createHash('sha256').update([width, height].join(',')).update(png).digest('hex');
    const cached = this.cache.get(key);
    if (cached) return cached;
    if (this.active?.key === key) return this.active.captions.catch(() => undefined);
    if (this.active && priority && !this.priorityWaiting) {
      this.priorityWaiting = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([this.active.captions.catch(() => undefined),
          new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
      } finally {
        clearTimeout(timer);
        this.priorityWaiting = false;
      }
    }
    if (this.active || this.priorityWaiting) return;
    const captions = this.recognize(png, width, height, pixels);
    this.active = { key, captions };
    try {
      const result = await captions;
      if (this.cache.size >= 16) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, result);
      return result;
    } catch {
      // Visual play still works when image recognition is unavailable.
      return undefined;
    } finally { this.active = undefined; }
  }

  private async recognize(png: Buffer, width: number, height: number, pixels?: PNG) {
    this.worker ??= Tesseract.createWorker('eng', Tesseract.OEM.LSTM_ONLY, {
      langPath: join(dirname(require.resolve('@tesseract.js-data/eng')), '4.0.0_best_int'),
      cacheMethod: 'none', errorHandler() { /* The recognition promise reports worker errors. */ },
    });
    const worker = await this.worker;
    await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SPARSE_TEXT, user_defined_dpi: '150' });
    // Existing runs may store JPEG frames. Tesseract can decode JPEG directly.
    const decoded = pixels ?? (png[0] === 0xff && png[1] === 0xd8 ? undefined : PNG.sync.read(png));
    const image = decoded ? textMask(decoded) : png;
    const captions = async (source: Buffer, rectangle?: Tesseract.Rectangle) => {
      const { data } = await worker.recognize(source, { rectangle }, { blocks: true });
      const result: VisibleControl[] = [];
      for (const block of data.blocks ?? []) for (const paragraph of block.paragraphs) for (const line of paragraph.lines) {
        const label = line.text.trim().replace(/\s+/g, ' ');
        if (!label || label.length > 240 || line.confidence < 65) continue;
        if (rectangle && !instruction(label) && !guideNavigation.test(label)) continue;
        const { x0, x1, y0, y1 } = line.bbox;
        result.push({ label, x: (x0 + x1) / (2 * width), y: (y0 + y1) / (2 * height), source: 'image' });
        if (result.length === 32 && !rectangle) return result;
      }
      // A secondary crop can expose stray words. Keep navigation only next to a binding.
      return rectangle && !result.some(c => instruction(c.label)) ? [] : result;
    };
    const result = await captions(image);
    // A dark HUD over a bright scene can invert the foreground assumed by the full-frame mask.
    // Inspect the original interface bands at native scale with a stricter structural text filter.
    const band = Math.max(1, Math.floor(height / 5));
    for (const top of [height - band, 0]) {
      if (result.some(c => visibleKeyLegend(c.label).length && c.y * height >= top && c.y * height <= top + band)) continue;
      const key = decoded && decoded.width === width && decoded.height === height
        ? createHash('sha256').update([width, height, top].join(',')).update(decoded.data.subarray(
          4 * top * width, 4 * (top + band) * width)).digest('hex') : undefined;
      let lines = key ? this.bands.get(key) : undefined;
      if (!lines) {
        lines = await captions(png, { left: 0, top, width, height: band });
        // Exclude busy scenery beside a centered tutorial panel. Tesseract
        // reports rectangle results in the original image's coordinates.
        if (!top && !lines.length && width >= 480 && band >= 64) {
          const left = Math.floor(width / 4);
          lines = await captions(png, { left, top, width: width - 2 * left, height: band });
        }
        if (key) {
          if (this.bands.size >= 32) this.bands.delete(this.bands.keys().next().value!);
          this.bands.set(key, lines);
        }
      }
      for (const line of lines) if (!result.some(c => c.label === line.label)) result.unshift(line);
    }
    return result.slice(0, 32);
  }

  async close() {
    await this.active?.captions.catch(() => {});
    await (await this.worker?.catch(() => undefined))?.terminate();
    this.cache.clear();
    this.bands.clear();
  }
}
