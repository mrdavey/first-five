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
