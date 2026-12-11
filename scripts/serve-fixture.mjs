/**
 * scripts/serve-fixture.mjs — serve tests/fixture over http for manual testing.
 *
 * Usage: node scripts/serve-fixture.mjs [port]
 * Then open http://127.0.0.1:8765/article.html and click the extension.
 *
 * A local origin (not file://) matters: content scripts and host permissions
 * behave the same way they do on a real site.
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2]) || 8765;
const PUBLIC_DIRS = [join(ROOT, 'tests', 'fixture'), ROOT];

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const rel = decodeURIComponent(url.pathname === '/' ? '/article.html' : url.pathname);
    const candidates = PUBLIC_DIRS.map((dir) => normalize(join(dir, rel)));
    let body = null;
    let filePath = '';
    for (const candidate of candidates) {
      if (!candidate.startsWith(ROOT)) continue;
      try {
        body = await readFile(candidate);
        filePath = candidate;
        break;
      } catch {
        /* try next root */
      }
    }
    if (body === null) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(String(err?.message || err));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fixture server: http://127.0.0.1:${PORT}/article.html`);
});
