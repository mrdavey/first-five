import { PNG } from 'pngjs';
import type { VisibleControl } from '../contracts/index.ts';

function colorName(r: number, g: number, b: number) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), range = max - min;
  if (max < 38) return 'black';
  if (range < 22 || range / max < .12) return min > 219 ? 'white' : 'gray';
  const hue = (360 + 60 * (max === r ? (g - b) / range : max === g ? 2 + (b - r) / range : 4 + (r - g) / range)) % 360;
  if (hue < 15 || hue > 345) return 'red';
  if (hue < 43) return 'orange';
  if (hue < 68) return 'yellow';
  if (hue < 165) return 'green';
  if (hue < 194) return 'cyan';
  if (hue < 255) return 'blue';
  if (hue < 292) return 'purple';
  return 'pink';
}

/** Describe visually distinct targets using pixels, including games drawing their own buttons. */
export function describeControlSurfaces(controls: VisibleControl[], screenshot: Buffer): VisibleControl[] {
  if (!controls.length) return controls;
  const { width, height, data } = PNG.sync.read(screenshot);
  return controls.map(control => {
    const x = Math.round(control.x * (width - 1)), y = Math.round(control.y * (height - 1));
    const votes = new Map<string, number>();
    let sampled = 0;
    for (let dy = -9; dy <= 9; dy += 3) for (let dx = -12; dx <= 12; dx += 3) {
      if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue;
      const i = 4 * ((y + dy) * width + x + dx);
      const name = colorName(data[i]!, data[i + 1]!, data[i + 2]!);
      sampled++;
      votes.set(name, (votes.get(name) ?? 0) + 1);
    }
    const dominant = [...votes].sort((a, b) => b[1] - a[1])[0];
    if (!dominant || dominant[1] < 0.5 * sampled) return control;
    return { ...control, color: dominant[0] };
  });
}
