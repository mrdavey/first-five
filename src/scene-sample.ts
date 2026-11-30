// A transient luminance sample. Ignore individual HUD updates when comparing the playfield.
export const GRID_WIDTH = 32;
export const GRID_HEIGHT = 24;

export function sampleLuminance(data: Uint8Array, width: number, height: number) {
  const sample = new Uint8Array(GRID_WIDTH * GRID_HEIGHT);
  for (let row = 0; row < GRID_HEIGHT; row++) for (let col = 0; col < GRID_WIDTH; col++) {
    let sum = 0;
    for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) {
      const x = Math.floor((col + (dx + 0.5) / 4) * width / GRID_WIDTH);
      const y = Math.floor((row + (dy + 0.5) / 4) * height / GRID_HEIGHT);
      const i = (y * width + x) * 4;
      sum += (data[i]! + 2 * data[i + 1]! + data[i + 2]!) / 4;
    }
    sample[row * GRID_WIDTH + col] = Math.round(sum / 16);
  }
  return sample;
}
