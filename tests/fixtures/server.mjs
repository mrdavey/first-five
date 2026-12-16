import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Neutral, player-facing URLs. The mapping to defect status stays in this file and the handoff doc. */
export const FIXTURE_URLS = Object.freeze({
  keyboard: '/keyboard',
  mouseWorking: '/tap-a',
  mouseBroken: '/tap-b',
});

const ROUTES = new Map([
  ['/track-a', path.join(HERE, 'track', 'index.html')],
  ['/track-b', path.join(HERE, 'track', 'index.html')],
  ['/relay-a', path.join(HERE, 'relay', 'index.html')],
  ['/relay-b', path.join(HERE, 'relay', 'index.html')],
  ['/drag', path.join(HERE, 'drag', 'index.html')],
  ['/keyboard', path.join(HERE, 'keyboard', 'index.html')],
  ['/tap-a', path.join(HERE, 'mouse-working', 'index.html')],
  ['/tap-b', path.join(HERE, 'mouse-broken', 'index.html')],
]);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/** Static server with no dependencies. Each fixture is also a standalone index.html servable on its own. */
export function createFixtureServer() {
  return http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }
    pathname = pathname.replace(/\/+$/, '') || '/';
    const file = ROUTES.get(pathname);
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
  });
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const port = Number(process.env.PORT || 4173);
  const server = createFixtureServer();
  server.listen(port, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    console.log(`Fixture server ready at ${base}`);
    console.log('  /track-a, /track-b    compare sprint behavior');
    console.log('  /drag      move a tile to a dock');
    console.log('  /keyboard  keyboard movement, reset-sensitive state, ordinary loss');
    console.log('  /tap-a     mouse game, Help close works');
    console.log('  /tap-b     mouse game, Help close stays open');
  });
}
