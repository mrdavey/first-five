import type { PNG } from 'pngjs';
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
export function describeControlSurfaces(controls: VisibleControl[], pixels: PNG): VisibleControl[] {
  if (!controls.length) return controls;
  const { width, height, data } = pixels;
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

/** A directional hint only when a visible objective names a single compact target
 * and there is exactly one other similarly sized marker. Ignore scattered colors. */
export function locateMarkers(pixels: PNG, lines: string[]) {
  const goal = lines.join(' ').match(/\b(?:reach|go to|move to|get to|walk to) (?:the |a )?([a-z]+)\b/i)?.[1]?.toLowerCase();
  if (!goal) return;
  const { width, height, data } = pixels;
  const groups = new Map<string, { x: number; y: number; count: number; left: number; right: number; top: number; bottom: number }>();
  const step = Math.max(2, Math.floor(Math.min(width, height) / 120));
  // A lone antialiased edge pixel can otherwise stretch another marker's
  // bounding box across the screen. Padding keeps neighbors in their row.
  const stride = Math.ceil(width / step) + 2;
  const samples = new Array<string | undefined>(stride * (Math.ceil(height / step) + 2));
  for (let y = 0; y < height; y += step) for (let x = 0; x < width; x += step) {
    const i = (y * width + x) * 4;
    const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!;
    if (Math.max(r, g, b) - Math.min(r, g, b) < 85) continue;
    samples[(y / step + 1) * stride + x / step + 1] = colorName(r, g, b);
  }
  for (let index = stride + 1; index < samples.length - stride; index++) {
    const color = samples[index];
    if (!color || samples[index - 1] !== color && samples[index + 1] !== color &&
        samples[index - stride] !== color && samples[index + stride] !== color) continue;
    const x = (index % stride - 1) * step;
    const y = (Math.floor(index / stride) - 1) * step;
    const group = groups.get(color) ?? { x: 0, y: 0, count: 0, left: x, right: x, top: y, bottom: y };
    group.x += x; group.y += y; group.count++;
    group.left = Math.min(x, group.left); group.right = Math.max(x, group.right);
    group.bottom = y;
    groups.set(color, group);
  }
  const markers = [...groups].filter(([, g]) => g.count >= 12 && g.count * step ** 2 < width * height * 0.05 &&
    g.count * step ** 2 >= (g.right - g.left + step) * (g.bottom - g.top + step) * 0.55);
  const target = markers.find(([color]) => color === goal)?.[1];
  if (!target || markers.length !== 2) return;
  const [color, actor] = markers.find(([color]) => color !== goal)!;
  if (actor.count < target.count * 0.6 || actor.count > target.count * 1.6) return;
  return { color, goal, x: actor.x / actor.count, y: actor.y / actor.count,
    goalX: target.x / target.count, goalY: target.y / target.count, tolerance: step * 2 };
}
