import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

const PREFIX = 'FIRST_FIVE_';
const PUBLIC_NAMES = [
  'FIREBASE_API_KEY', 'FIREBASE_AUTH_DOMAIN', 'FIREBASE_PROJECT_ID', 'FIREBASE_APP_ID',
  'FIREBASE_MESSAGING_SENDER_ID', 'FIREBASE_STORAGE_BUCKET',
  'APP_CHECK_PROVIDER', 'APP_CHECK_SITE_KEY', 'APP_CHECK_DEBUG_TOKEN',
];

async function readDotEnv(root: string): Promise<Record<string, string | undefined>> {
  try {
    return parseEnv(await readFile(resolve(root, '.env'), 'utf8'));
  } catch {
    return {};
  }
}

export async function readDecisionsApiKey(root: string, env = process.env): Promise<string | undefined> {
  const name = 'FIRST_FIVE_DECISIONS_API_KEY';
  const key = (env[name]?.trim() || (await readDotEnv(root))[name]?.trim());
  return key && !key.startsWith('YOUR_') ? key : undefined;
}

/**
 * Read the public web configuration documented in .env.example. Vite only exposes
 * VITE_* names to the browser, so the launcher maps these documented names into
 * `import.meta.env` at build time. Placeholder-only values are ignored.
 */
export async function readPublicFirebaseEnv(root: string, env = process.env): Promise<Map<string, string>> {
  const file = await readDotEnv(root);
  const values = new Map<string, string>();
  for (const suffix of PUBLIC_NAMES) {
    const name = `${PREFIX}${suffix}`;
    const publicAlias = `VITE_${suffix}`;
    const value = [env[name], env[publicAlias], file[name], file[publicAlias]].find(entry => entry && !entry.startsWith('YOUR_'));
    if (value) values.set(name, value);
  }
  return values;
}

export function viteDefineFromEnv(values: Map<string, string>, decisionsEnabled = false): Record<string, string> {
  const define: Record<string, string> = {};
  for (const suffix of PUBLIC_NAMES) {
    const value = values.get(`${PREFIX}${suffix}`);
    if (value) define[`import.meta.env.VITE_${suffix}`] = JSON.stringify(value);
  }
  define['import.meta.env.VITE_DECISIONS_ENABLED'] = JSON.stringify(String(decisionsEnabled));
  return define;
}
