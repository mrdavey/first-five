import type { ModelImage } from '../contracts/index.ts';

interface FrameChange {
  description: string;
  confinedToPointer: boolean;
}

const identical = { description: 'The before and after frames are identical.', confinedToPointer: true };

async function bitmap(image: ModelImage): Promise<ImageBitmap> {
  const bytes = Uint8Array.from(atob(image.base64), character => character.charCodeAt(0));
  return createImageBitmap(new Blob([bytes], { type: image.mimeType }));
}

/** Describe the extent of a visible change without assigning a cause to it. */
export async function describePointerChange(
  before: ModelImage, after: ModelImage, click: { x: number; y: number },
): Promise<FrameChange | undefined> {
  if (before.base64 === after.base64) return identical;
  const images: ImageBitmap[] = [];
  try {
    images.push(await bitmap(before));
    images.push(await bitmap(after));
    const [first, second] = images;
    if (!first || !second || first.width !== second.width || first.height !== second.height) return;
    const { width, height } = first;
    const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    if (!context) return;
    context.drawImage(first, 0, 0);
    const a = context.getImageData(0, 0, width, height).data;
    context.drawImage(second, 0, 0);
    const b = context.getImageData(0, 0, width, height).data;
    return describeChangedPixels(a, b, width, height, click);
  } catch {
    // The original images still go to the reviewer if pixel comparison is unavailable.
    return undefined;
  } finally {
    for (const image of images) image.close();
  }
}

export function describeChangedPixels(
  a: Uint8ClampedArray, b: Uint8ClampedArray, width: number, height: number, click: { x: number; y: number },
): FrameChange {
  let left = width, top = height, right = -1, bottom = -1, changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2] && a[i + 3] === b[i + 3]) continue;
    const x = (i / 4) % width;
    const y = Math.floor(i / 4 / width);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    changed++;
  }
  if (!changed) return identical;
  const clickX = Math.round(click.x * (width - 1));
  const clickY = Math.round(click.y * (height - 1));
  // A hover or focus effect can alter a small patch even if the requested transition never occurred.
  const radius = Math.min(32, Math.min(width, height) * 0.05);
  const confinedToPointer = left >= clickX - radius && right <= clickX + radius &&
    top >= clickY - radius && bottom <= clickY + radius;
  const description = `${changed} of ${width * height} pixels changed, within a ${right - left + 1} by ${bottom - top + 1} pixel `
    + `rectangle at (${left}, ${top}) on the ${width} by ${height} screen. Everything outside it is identical.`;
  return { description, confinedToPointer };
}

interface ColorRegion {
  count: number;
  x: number;
  y: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

// A compact, similarly sized patch of the same color can ground an observation
// of movement. Exclude background colors, scattered HUD text and scene cuts.
function regions(pixels: Uint8ClampedArray, width: number) {
  const result = new Map<number, ColorRegion>();
  for (let i = 0; i < pixels.length; i += 4) {
    const color = (pixels[i]! >> 5) * 64 + (pixels[i + 1]! >> 5) * 8 + (pixels[i + 2]! >> 5);
    const x = (i / 4) % width, y = Math.floor(i / 4 / width);
    let region = result.get(color);
    if (!region) {
      region = { count: 0, x: 0, y: 0, left: x, right: x, top: y, bottom: y };
      result.set(color, region);
    }
    region.count++;
    region.x += x;
    region.y += y;
    region.left = Math.min(x, region.left);
    region.right = Math.max(x, region.right);
    region.top = Math.min(y, region.top);
    region.bottom = Math.max(y, region.bottom);
  }
  return result;
}

export function describeRegionMotion(before: Uint8ClampedArray, after: Uint8ClampedArray, width: number, height: number) {
  const prior = regions(before, width);
  const current = regions(after, width);
  const compact = (r: ColorRegion) => r.count >= 6 && r.count <= width * height / 8 &&
    r.count >= 0.55 * (1 + r.right - r.left) * (1 + r.bottom - r.top);
  for (const [color, a] of [...prior].sort((left, right) => right[1].count - left[1].count)) {
    const b = current.get(color);
    if (!b || !compact(a) || !compact(b) || Math.abs(b.count / a.count - 1) > 0.2 ||
        Math.abs((a.right - a.left) - (b.right - b.left)) > 2 ||
        Math.abs((a.bottom - a.top) - (b.bottom - b.top)) > 2) continue;
    const dx = b.x / b.count - a.x / a.count, dy = b.y / b.count - a.y / a.count;
    const directions = [];
    if (Math.abs(dx) >= 2) directions.push(dx > 0 ? 'right' : 'left');
    if (Math.abs(dy) >= 2) directions.push(dy > 0 ? 'down' : 'up');
    if (directions.length) return 'A region of matching color and size shifted ' + directions.join(' and ') + '.';
  }
}

export async function measureDemoMotion(before: ModelImage, after: ModelImage): Promise<string | undefined> {
  if (before.base64 === after.base64) return;
  const width = 96;
  const height = 64;
  const images: ImageBitmap[] = [];
  try {
    const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const pixels = [];
    for (const frame of [before, after]) {
      const img = await bitmap(frame);
      images.push(img);
      ctx.drawImage(img, 0, 0, width, height);
      pixels.push(ctx.getImageData(0, 0, width, height).data);
    }
    return describeRegionMotion(pixels[0]!, pixels[1]!, width, height);
  } catch {
    return undefined;
  } finally { for (const image of images) image.close(); }
}
