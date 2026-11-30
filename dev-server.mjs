#!/usr/bin/env node
// Local realtime dev server for Insight faktagigiV2.html (zero dependencies).
// Usage: node dev-server.mjs  (then open http://localhost:3456)
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import zernioHandler from './api/zernio.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3456);

// Load .env.local if present
const envPath = path.join(ROOT, '.env.local');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const server = http.createServer(async (req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);

  if (urlPath === '/api/zernio') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    req.body = raw;
    const wrappedRes = {
      setHeader: (k, v) => res.setHeader(k, v),
      status: (code) => ({
        json: (obj) => {
          res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8'});
          res.end(JSON.stringify(obj));
        },
      }),
    };
    await zernioHandler(req, wrappedRes);
    return;
  }

  const target = urlPath === '/' ? 'Insight faktagigiV2.html' : urlPath.replace(/^\/+/, '');
  const full = path.resolve(ROOT, target);
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Not found');
    return;
  }
  const ext = path.extname(full);
  res.writeHead(200, {'Content-Type': MIME[ext] || 'application/octet-stream'});
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Insight faktagigi V2 realtime server running at http://localhost:${PORT}`);
});
