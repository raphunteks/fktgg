// @ts-check
import crypto from 'node:crypto';

const PUBLIC_TOOLS = new Set([
  'accounts_get_all_accounts_health',
  'accounts_list',
  'analytics_get_daily_metrics',
  'analytics_get_analytics',
  'analytics_get_best_time_to_post',
  'accounts_get_follower_stats',
  'posts_list',
]);

const PIN_TOOLS = new Set([
  'comments_list_inbox_comments',
  'comments_get_inbox_post_comments',
  'comments_reply_to_inbox_post',
]);

// Lightweight per-instance rate limit for failed PIN attempts (10 tries / 5 min per IP)
const pinFails = new Map();
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const FAIL_MAX = 10;

/** @param {any} req */
function clientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

/** @param {string} ip */
function isRateLimited(ip) {
  const now = Date.now();
  const entry = pinFails.get(ip);
  if (!entry || now > entry.resetAt) return false;
  return entry.count >= FAIL_MAX;
}

/** @param {string} ip */
function recordPinFail(ip) {
  const now = Date.now();
  const entry = pinFails.get(ip);
  if (!entry || now > entry.resetAt) {
    pinFails.set(ip, {count: 1, resetAt: now + FAIL_WINDOW_MS});
  } else {
    entry.count += 1;
  }
}

/** @param {string} ip */
function clearPinFail(ip) {
  pinFails.delete(ip);
}

/**
 * @param {string} a
 * @param {string} b
 */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** @param {string} raw */
function parseSseOrJson(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  for (const line of trimmed.split('\n')) {
    if (line.startsWith('data: ')) {
      try { return JSON.parse(line.slice(6)); } catch {}
    }
  }
  throw new Error('Unexpected response format from Zernio MCP');
}

/** @param {any} rpc */
function unwrapMcpResult(rpc) {
  if (rpc?.error) throw new Error(rpc.error.message || 'Zernio MCP error');
  let p = rpc?.result ?? rpc;
  if (p?.isError) {
    const msg = Array.isArray(p.content) ? p.content.map((/** @type {any} */ c) => c.text).join(' ') : 'Zernio tool error';
    throw new Error(msg);
  }
  for (let i = 0; i < 4; i++) {
    if (typeof p === 'string') {
      try { p = JSON.parse(p); continue; } catch { break; }
    }
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      if (p.accounts || p.dailyData || p.posts || p.slots || p.totals || p.overview || p.comments || p.data) break;
      if (Array.isArray(p.content) && typeof p.content[0]?.text === 'string') {
        p = p.content[0].text;
        continue;
      }
      if (p.structuredContent?.result !== undefined) {
        p = p.structuredContent.result;
        continue;
      }
    }
    break;
  }
  return p;
}

/**
 * @param {string} tool
 * @param {any} args
 */
function sanitizeArgs(tool, args) {
  const a = args && typeof args === 'object' ? args : {};
  if (tool === 'comments_reply_to_inbox_post') {
    const post_id = String(a.post_id || '').trim();
    const account_id = String(a.account_id || '').trim();
    const message = String(a.message || '').trim();
    const comment_id = a.comment_id ? String(a.comment_id).trim() : null;
    if (!post_id || post_id.length > 128) throw new Error('post_id tidak valid');
    if (!account_id || account_id.length > 128) throw new Error('account_id tidak valid');
    if (!message || message.length > 1000) throw new Error('Pesan balasan harus 1–1000 karakter');
    /** @type {Record<string, any>} */
    const clean = {post_id, account_id, message};
    if (comment_id && comment_id.length <= 128) clean.comment_id = comment_id;
    return clean;
  }
  if (tool === 'comments_get_inbox_post_comments') {
    const post_id = String(a.post_id || '').trim();
    const account_id = String(a.account_id || '').trim();
    if (!post_id || !account_id) throw new Error('post_id dan account_id wajib diisi');
    return {post_id, account_id, limit: Math.min(50, Math.max(1, Number(a.limit) || 30))};
  }
  if (tool === 'comments_list_inbox_comments') {
    /** @type {Record<string, any>} */
    const clean = {
      limit: Math.min(50, Math.max(1, Number(a.limit) || 30)),
      sort_by: a.sort_by === 'comments' ? 'comments' : 'date',
      sort_order: a.sort_order === 'asc' ? 'asc' : 'desc',
    };
    if (a.platform && ['instagram', 'tiktok'].includes(a.platform)) clean.platform = a.platform;
    if (a.account_id && String(a.account_id).length <= 128) clean.account_id = String(a.account_id);
    if (a.profile_id && String(a.profile_id).length <= 128) clean.profile_id = String(a.profile_id);
    return clean;
  }
  return a;
}

/**
 * @param {any} req
 * @param {any} res
 */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  if (req.method !== 'POST') {
    res.status(405).json({error: 'Method not allowed'});
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const {tool, args = {}} = body || {};

  // PIN verification gate for protected comment tools & verify_pin
  const needsPin = tool === 'verify_pin' || PIN_TOOLS.has(tool);
  if (needsPin) {
    const expectedPin = String(process.env.ADMIN_PASSCODE || '').trim();
    if (!expectedPin) {
      res.status(503).json({error: 'ADMIN_PASSCODE belum diatur di Environment Variables (.env / Vercel).'});
      return;
    }
    const ip = clientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({error: 'Terlalu banyak percobaan PIN salah. Tunggu 5 menit lalu coba lagi.'});
      return;
    }
    const providedPin = String(req.headers?.['x-admin-pin'] || '').trim();
    if (!providedPin || !safeEqual(providedPin, expectedPin)) {
      recordPinFail(ip);
      res.status(401).json({error: 'PIN salah. Akses tab Komentar ditolak.'});
      return;
    }
    clearPinFail(ip);
    if (tool === 'verify_pin') {
      res.status(200).json({ok: true, verified: true});
      return;
    }
  }

  if (!tool || (!PUBLIC_TOOLS.has(tool) && !PIN_TOOLS.has(tool))) {
    res.status(400).json({error: `Tool tidak diizinkan: ${String(tool || '')}`});
    return;
  }

  const apiKey = process.env.ZERNIO_API_KEY;
  if (!apiKey) {
    res.status(500).json({error: 'ZERNIO_API_KEY belum diatur di Environment Variables Vercel / .env.local'});
    return;
  }

  let cleanArgs;
  try {
    cleanArgs = sanitizeArgs(tool, args);
  } catch (err) {
    res.status(400).json({error: err instanceof Error ? err.message : 'Argumen tidak valid'});
    return;
  }

  try {
    const upstream = await fetch('https://mcp.zernio.com/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: {name: tool, arguments: cleanArgs},
      }),
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      res.status(upstream.status).json({error: `Zernio HTTP ${upstream.status}`});
      return;
    }
    const rpc = parseSseOrJson(text);
    const data = unwrapMcpResult(rpc);
    res.status(200).json({ok: true, data});
  } catch (err) {
    res.status(502).json({error: err instanceof Error ? err.message : 'Gagal menghubungi Zernio MCP'});
  }
}
