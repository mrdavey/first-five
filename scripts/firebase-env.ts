import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const PREFIX = 'FIRST_FIVE_';

/**
 * Read the public web configuration documented in .env.example. Vite only exposes
 * VITE_* names to the browser, so the launcher maps these documented names into
 * `import.meta.env` at build time. Placeholder-only values are ignored.
 */
export async function readPublicFirebaseEnv(root: string): Promise<Map<string, string>> {
  const values = new Map<string, string>();
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith(PREFIX) && value) values.set(name, value);
  }
  let text = '';
  try {
    text = await readFile(resolve(root, '.env'), 'utf8');
  } catch {
    // A local .env is optional; the controller reports missing configuration.
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(FIRST_FIVE_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match?.[1] || values.has(match[1])) continue;
    const raw = match[2]!.replace(/^(['"])(.*)\1$/, '$2');
    if (raw && !raw.startsWith('YOUR_')) values.set(match[1], raw);
  }
  return values;
}

export function viteDefineFromEnv(values: Map<string, string>): Record<string, string> {
  return Object.fromEntries([...values].map(([name, value]) => [
    `import.meta.env.VITE_${name.slice(PREFIX.length)}`, JSON.stringify(value),
  ]));
}
