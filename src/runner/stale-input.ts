import { PNG } from 'pngjs';
import type { GameAction } from '../contracts/index.ts';

/** Compare the specific pointer target or look for a large scene change before delayed keyboard input. */
export function viewportTargetChanged(before: Buffer, current: Buffer, action: GameAction, pixels?: PNG): boolean {
  if (action.type === 'wait' || before.equals(current)) return false;
  const a = pixels ?? PNG.sync.read(before), b = PNG.sync.read(current);
  if (a.width !== b.width || a.height !== b.height) return true;
  if (action.type === 'key') return changedRegion(a, b);
  if (changedRegion(a, b, action)) return true;
  return (action.type === 'drag' || action.type === 'move') && changedRegion(a, b, { x: action.toX, y: action.toY });
}

function changedRegion(a: PNG, b: PNG, pointer?: { x: number; y: number }) {
  const x = pointer ? Math.round(pointer.x * (a.width - 1)) : 0;
  const y = pointer ? Math.round(pointer.y * (a.height - 1)) : 0;
  // For a click even a small displacement matters. Keys tolerate ongoing movement and minor HUD changes.
  const radius = 12;
  const left = pointer ? Math.max(0, x - radius) : 0;
  const top = pointer ? Math.max(0, y - radius) : 0;
  const right = pointer ? Math.min(a.width, x + radius + 1) : a.width;
  const bottom = pointer ? Math.min(a.height, y + radius + 1) : a.height;
  const step = pointer ? 1 : Math.max(1, Math.floor(Math.min(a.width, a.height) / 32));
  let samples = 0, changed = 0;
  for (let row = top; row < bottom; row += step) for (let col = left; col < right; col += step) {
    const i = 4 * (row * a.width + col);
    const difference = Math.abs(a.data[i]! - b.data[i]!) + Math.abs(a.data[i + 1]! - b.data[i + 1]!) +
      Math.abs(a.data[i + 2]! - b.data[i + 2]!);
    if (difference > (pointer ? 54 : 210)) changed++;
    samples++;
  }
  return changed / samples > (pointer ? 0.12 : 0.75);
}
