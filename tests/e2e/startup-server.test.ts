import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { test } from 'node:test';

import { withStartupServer } from './startup-server.ts';

const helperUrl = new URL('./startup-server.ts', import.meta.url).href;

function assertClosed(baseUrl: string): Promise<void> {
  const url = new URL(baseUrl);
  return new Promise<void>((resolve, reject) => {
    const socket = connect({ host: url.hostname, port: Number(url.port) });
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error('the startup server still accepts connections after failed setup'));
    });
    socket.once('error', (error) => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve();
      else reject(error);
    });
  });
}

test('a rejected setup closes the startup server and rethrows the original error', async () => {
  let started = '';
  const rejection = new Error('verified launch rejection');
  await assert.rejects(
    withStartupServer((_request, response) => response.writeHead(200).end('ok'), async (baseUrl) => {
      started = baseUrl;
      throw rejection;
    }),
    (error: unknown) => error === rejection,
  );
  assert.match(started, /^http:\/\/127\.0\.0\.1:\d+$/);
  await assertClosed(started);
});

test('a failed setup lets Node exit promptly with the original error', async () => {
  const script = `
    const { withStartupServer } = await import(${JSON.stringify(helperUrl)});
    try {
      await withStartupServer((_request, response) => response.writeHead(200).end('ok'), async () => {
        throw new Error('verified launch rejection');
      });
    } catch (error) {
      console.error('ORIGINAL_EXCEPTION: ' + error.message);
      process.exitCode = 1;
    }
  `;
  const started = Date.now();
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
    setTimeout(() => {
      child.kill();
      reject(new Error('Node did not exit promptly after failed setup'));
    }, 8_000).unref();
  });
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /ORIGINAL_EXCEPTION: verified launch rejection/);
  assert.ok(Date.now() - started < 8_000, 'Node exited promptly after failed setup');
});
