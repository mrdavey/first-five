import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Own a loopback startup server for exactly one setup callback.
 *
 * Cleanup is registered before setup runs: if the browser launch or any other
 * setup step rejects, the server is still closed and cannot keep Node alive.
 * Cleanup never masks the setup error, so the original exception is preserved.
 */
export async function withStartupServer<T>(
  handler: RequestListener,
  setup: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = createServer(handler);
  let listening = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError);
        resolve();
      });
    });
    listening = true;
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return await setup(`http://127.0.0.1:${(address as AddressInfo).port}`);
  } finally {
    if (listening) {
      // A game page may hold keep-alive sockets; drop them so close() cannot wait.
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}
