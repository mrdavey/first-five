import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function dataHome() {
  return resolve(process.env.FIRST_FIVE_HOME ?? fileURLToPath(new URL('../../.first-five/', import.meta.url)));
}
