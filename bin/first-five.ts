#!/usr/bin/env node
import { dataHome } from '../src/runner/data-home.ts';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { build, preview } from 'vite';
import type { PreviewServer } from 'vite';
import { launchController } from '../src/runner/launcher.ts';
import { readDecisionsApiKey, readPublicFirebaseEnv, viteDefineFromEnv } from '../scripts/firebase-env.ts';

if (process.argv.length > 2) {
  const { cli } = await import('./cli.ts');
  process.exitCode = await cli(process.argv.slice(2));
} else await launch();

async function launch() {
  const project = fileURLToPath(new URL('../', import.meta.url));
  let server: PreviewServer | undefined;
  let controller: Awaited<ReturnType<typeof launchController>> | undefined;
  try {
    const decisionsApiKey = await readDecisionsApiKey(project);
    let controllerUrl = process.env.FIRST_FIVE_CONTROLLER_URL;
    if (!controllerUrl) {
      await access(resolve(project, 'index.html')).catch(() => {
        throw new Error('Controller index.html is missing. Set FIRST_FIVE_CONTROLLER_URL to a trusted local controller or install the integrated controller.');
      });
      const publicEnv = await readPublicFirebaseEnv(project);
      await build({ root: project, envDir: false, envPrefix: [], define: viteDefineFromEnv(publicEnv, !!decisionsApiKey) });
      server = await preview({ root: project, preview: { host: '127.0.0.1', port: 4173, strictPort: true } });
      controllerUrl = 'http://127.0.0.1:4173/';
    }
    controller = await launchController({
      controllerUrl, root: dataHome(), decisionsApiKey,
    });
    console.log(`First Five opened ${controllerUrl} in Chrome. Close the controller or press Ctrl+C to stop.`);
    if (!controller.page.isClosed()) await Promise.race([
      controller.page.waitForEvent('close', { timeout: 0 }),
      once(process, 'SIGINT'), once(process, 'SIGTERM'), once(process, 'SIGHUP'),
    ]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    try { await controller?.close(); } finally { await server?.close(); }
  }
}
