#!/usr/bin/env node
// @ts-check
// Local realtime dev server for Insight faktagigiV2.html.
// Usage: node dev-server.mjs  (then open http://localhost:3456)
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import zernioHandler from './api/zernio.js';
import mediaHandler from './api/media.js';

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

/** @type {Record<string, string>} */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/** @param {http.ServerResponse} res */
function wrapRes(res) {
  return {
    /** @param {string} k @param {string} v */
    setHeader: (k, v) => res.setHeader(k, v),
    /** @param {number} code */
    status: (code) => ({
      /** @param {any} obj */
      json: (obj) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.writeHead(code);
        res.end(JSON.stringify(obj));
      },
      /** @param {Buffer | string} payload */
      send: (payload) => {
        res.writeHead(code);
        res.end(payload);
      },
    }),
  };
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const urlPath = decodeURIComponent(parsed.pathname);

  if (urlPath === '/api/zernio') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    /** @type {any} */ (req).body = raw;
    await zernioHandler(req, wrapRes(res));
    return;
  }

  if (urlPath === '/api/media') {
    /** @type {any} */ (req).query = Object.fromEntries(parsed.searchParams.entries());
    await mediaHandler(req, wrapRes(res));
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
