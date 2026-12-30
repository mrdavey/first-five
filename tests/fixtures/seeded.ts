import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

/** Pair visits across builds without exposing seeds or expected outcomes to the player. */
export async function seededGames(offset = 0) {
  const relay = await readFile(new URL('./relay/index.html', import.meta.url), 'utf8');
  const keyboard = await readFile(new URL('./keyboard/index.html', import.meta.url), 'utf8');
  const tap = await readFile(new URL('./mouse-working/index.html', import.meta.url), 'utf8');
  const seeds = new Map<string, number[]>();
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    if (!['/relay-a', '/relay-b', '/keyboard', '/tap'].includes(path)) { res.writeHead(404).end(); return; }
    const visits = seeds.get(path) ?? [];
    const seed = 76753 * (offset + visits.length + 1);
    visits.push(seed);
    seeds.set(path, visits);
    const html = path === '/keyboard' || path === '/tap'
      ? (path === '/tap' ? tap : keyboard).replace('Math.floor(Math.random() * 1000000)', String(seed))
      : relay.replace('crypto.getRandomValues(new Uint32Array(1))[0]', String(seed));
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(html);
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  return { origin: 'http://127.0.0.1:' + address.port, seeds,
    close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}
