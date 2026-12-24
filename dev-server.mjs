#!/usr/bin/env node
// @ts-check
// 24/7 Production & Local Realtime Server for Insight faktagigiV2.html + Autopilot AI.
// Usage: PORT=3460 node dev-server.mjs
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import zernioHandler from './api/zernio.js';
import mediaHandler from './api/media.js';
import autopilotHandler, {
  getSettings,
  runBackfillAllUnanswered,
  webhookHandler,
} from './api/autopilot.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3460);
const HOST = process.env.HOST || '0.0.0.0';

// Load .env.local (or .env) if present
for (const envName of ['.env.local', '.env']) {
  const envPath = path.join(ROOT, envName);
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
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

/** @param {http.IncomingMessage} req */
async function readRawBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2 * 1024 * 1024) break;
  }
  return raw;
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const urlPath = decodeURIComponent(parsed.pathname);

  if (urlPath === '/api/health') {
    wrapRes(res).status(200).json({ok: true, port: PORT, time: new Date().toISOString()});
    return;
  }

  if (urlPath === '/api/zernio') {
    /** @type {any} */ (req).body = await readRawBody(req);
    await zernioHandler(req, wrapRes(res));
    return;
  }

  if (urlPath === '/api/media') {
    /** @type {any} */ (req).query = Object.fromEntries(parsed.searchParams.entries());
    await mediaHandler(req, wrapRes(res));
    return;
  }

  if (urlPath === '/api/autopilot') {
    if (req.method === 'POST') /** @type {any} */ (req).body = await readRawBody(req);
    await autopilotHandler(req, wrapRes(res));
    return;
  }

  if (urlPath === '/api/webhook/zernio') {
    if (req.method === 'POST') /** @type {any} */ (req).body = await readRawBody(req);
    await webhookHandler(req, wrapRes(res));
    return;
  }

  // Block direct static access to sensitive local files or SQLite DB
  const cleanRel = urlPath === '/' ? 'Insight faktagigiV2.html' : urlPath.replace(/^\/+/, '');
  if (
    cleanRel.startsWith('.') ||
    cleanRel.includes('/.') ||
    cleanRel.endsWith('.db') ||
    cleanRel.endsWith('.db-wal') ||
    cleanRel.endsWith('.db-shm') ||
    cleanRel.endsWith('.py') ||
    cleanRel.startsWith('api/')
  ) {
    res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Forbidden');
    return;
  }

  const full = path.resolve(ROOT, cleanRel);
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Not found');
    return;
  }
  const ext = path.extname(full);
  const headers = {'Content-Type': MIME[ext] || 'application/octet-stream'};
  if (ext === '.json' || ext === '.html') headers['Cache-Control'] = 'no-cache, must-revalidate';
  res.writeHead(200, headers);
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`Insight faktagigi V2 server running at http://${HOST}:${PORT}`);
});

// 24/7 Safety-Net Poller (runs every 15 min when ENABLE_POLLER=1 on VPS, catches any delayed webhook)
if (process.env.ENABLE_POLLER === '1') {
  const INTERVAL_MS = Number(process.env.POLLER_INTERVAL_MS || 15 * 60 * 1000);
  setInterval(() => {
    const s = getSettings();
    if (s.autopilot_primary) {
      runBackfillAllUnanswered({delayMs: 3000}).catch(() => {});
    }
  }, INTERVAL_MS);
  console.log(`Autopilot 24/7 safety-net poller active (interval=${Math.round(INTERVAL_MS / 60000)}m)`);
}
