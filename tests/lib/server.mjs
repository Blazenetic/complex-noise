/**
 * Minimal static file server for the test run.
 *
 * Deliberately dependency-free: the app itself has zero runtime dependencies,
 * and the test harness should not need a package install to serve six static
 * files over http:// (which ES modules require — see the note in index.html).
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/**
 * Serve `root` on an ephemeral port.
 * @param {string} root absolute path to the directory to serve
 * @returns {Promise<{origin: string, close: () => Promise<void>}>}
 */
export function startServer(root) {
  const server = createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const relative = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^(\.\.[/\\])+/, '');
      const filePath = join(root, relative);

      // Refuse anything that escapes the served root.
      if (!filePath.startsWith(root + sep)) {
        res.writeHead(403).end('Forbidden');
        return;
      }

      const body = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': MIME[extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } catch (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500).end(String(err.code || err));
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise(done => server.close(done)),
      });
    });
  });
}

/** Serve a fresh origin so modulepreload, faults and offline use hit a real server. */
export async function startBrowserFixture(page, fault = () => undefined) {
  const origin = new URL(page.url()).origin;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, origin);
      const action = await fault(url.pathname);
      const headers = {
        'Cache-Control': 'no-store',
        'Content-Type': MIME[extname(url.pathname)] || 'application/octet-stream',
      };
      if (action?.status) {
        response.writeHead(action.status, headers).end();
        return;
      }
      const upstream = await globalThis.fetch(url);
      headers['Content-Type'] = upstream.headers.get('Content-Type') || 'application/octet-stream';
      const body = action?.transform
        ? action.transform(await upstream.text())
        : new Uint8Array(await upstream.arrayBuffer());
      response.writeHead(upstream.status, headers).end(body);
    } catch (error) {
      response.writeHead(500).end(error.message);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close: () => server.listening && new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
