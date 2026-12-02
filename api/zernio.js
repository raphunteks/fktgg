// @ts-check
import crypto from 'node:crypto';

const PUBLIC_TOOLS = new Set([
  'accounts_get_all_accounts_health',
  'accounts_list',
  'analytics_get_daily_metrics',
  'analytics_get_analytics',
  'analytics_get_best_time_to_post',
  'analytics_get_post_timeline',
  'analytics_get_content_decay',
  'accounts_get_follower_stats',
  'posts_list',
  'posts_list_failed',
]);

const PIN_TOOLS = new Set([
  'comments_list_inbox_comments',
  'comments_get_inbox_post_comments',
  'comments_reply_to_inbox_post',
  'comments_like_inbox_comment',
  'comments_pin_inbox_comment',
  'comments_unpin_inbox_comment',
  'comments_hide_inbox_comment',
  'comments_unhide_inbox_comment',
  'messages_list_inbox_conversations',
  'messages_get_inbox_conversation_messages',
  'messages_send_inbox_message',
  'mentions_list_inbox_mentions',
  'mentions_reply_to_mention',
  'posts_retry',
  'posts_retry_all_failed',
  'posts_update',
  'posts_edit_post',
  'posts_publish_now',
  'comment_automations_list_comment_automations',
  'comment_automations_create_comment_automation',
  'comment_automations_update_comment_automation',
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
      if (
        p.accounts || p.dailyData || p.posts || p.slots || p.totals || p.overview ||
        p.comments || p.data || p.conversations || p.messages || p.mentions ||
        p.timeline || p.buckets || p.automations
      ) break;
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
 * Shared PIN gate for protected admin endpoints.
 * @param {any} req
 * @param {any} res
 * @returns {boolean}
 */
export function verifyAdminPin(req, res) {
  const expectedPin = String(process.env.ADMIN_PASSCODE || '').trim();
  if (!expectedPin) {
    res.status(503).json({error: 'ADMIN_PASSCODE belum diatur di Environment Variables (.env / Vercel).'});
    return false;
  }
  const ip = clientIp(req);
  if (isRateLimited(ip)) {
    res.status(429).json({error: 'Terlalu banyak percobaan PIN salah. Tunggu 5 menit lalu coba lagi.'});
    return false;
  }
  const providedPin = String(req.headers?.['x-admin-pin'] || '').trim();
  if (!providedPin || !safeEqual(providedPin, expectedPin)) {
    recordPinFail(ip);
    res.status(401).json({error: 'PIN salah. Akses tab Komentar ditolak.'});
    return false;
  }
  clearPinFail(ip);
  return true;
}

/**
 * Direct server-side Zernio MCP tool invocation.
 * @param {string} tool
 * @param {Record<string, any>} args
 */
export async function callZernioMcp(tool, args = {}) {
  const apiKey = process.env.ZERNIO_API_KEY;
  if (!apiKey) throw new Error('ZERNIO_API_KEY belum diatur di Environment Variables');
  for (let attempt = 0; attempt < 2; attempt++) {
    const upstream = await fetch('https://mcp.zernio.com/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now() + attempt,
        method: 'tools/call',
        params: {name: tool, arguments: args},
      }),
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      if ((upstream.status === 429 || upstream.status >= 500) && attempt === 0) {
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
      const err = new Error(`Zernio HTTP ${upstream.status}`);
      /** @type {any} */ (err).statusCode = upstream.status;
      throw err;
    }
    const rpc = parseSseOrJson(text);
    return unwrapMcpResult(rpc);
  }
  throw new Error('Zernio MCP tidak merespons');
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
    const idempotency_key = a.idempotency_key ? String(a.idempotency_key).trim() : null;
    if (!post_id || post_id.length > 128) throw new Error('post_id tidak valid');
    if (!account_id || account_id.length > 128) throw new Error('account_id tidak valid');
    if (!message || message.length > 1000) throw new Error('Pesan balasan harus 1–1000 karakter');
    /** @type {Record<string, any>} */
    const clean = {post_id, account_id, message};
    if (comment_id && comment_id.length <= 128) clean.comment_id = comment_id;
    if (idempotency_key && idempotency_key.length <= 200) clean.idempotency_key = idempotency_key;
    return clean;
  }
  if (
    tool === 'comments_like_inbox_comment' ||
    tool === 'comments_pin_inbox_comment' ||
    tool === 'comments_unpin_inbox_comment' ||
    tool === 'comments_hide_inbox_comment' ||
    tool === 'comments_unhide_inbox_comment'
  ) {
    const post_id = String(a.post_id || '').trim();
    const account_id = String(a.account_id || '').trim();
    const comment_id = String(a.comment_id || '').trim();
    if (!post_id || post_id.length > 128) throw new Error('post_id tidak valid');
    if (!account_id || account_id.length > 128) throw new Error('account_id tidak valid');
    if (!comment_id || comment_id.length > 128) throw new Error('comment_id tidak valid');
    return {post_id, account_id, comment_id};
  }
  if (tool === 'messages_list_inbox_conversations') {
    /** @type {Record<string, any>} */
    const clean = {
      limit: Math.min(50, Math.max(1, Number(a.limit) || 30)),
      sort_order: a.sort_order === 'asc' ? 'asc' : 'desc',
    };
    // Note: Zernio MCP platform enum omits 'tiktok'; omit platform to fetch all (incl. TikTok) and filter via account_id/client
    if (a.platform === 'instagram') clean.platform = 'instagram';
    if (a.account_id && String(a.account_id).length <= 128) clean.account_id = String(a.account_id);
    if (a.profile_id && String(a.profile_id).length <= 128) clean.profile_id = String(a.profile_id);
    if (a.cursor && String(a.cursor).length <= 512) clean.cursor = String(a.cursor);
    if (typeof a.unread === 'boolean') clean.unread = a.unread;
    return clean;
  }
  if (tool === 'messages_get_inbox_conversation_messages') {
    const conversation_id = String(a.conversation_id || '').trim();
    if (!conversation_id || conversation_id.length > 200) throw new Error('conversation_id tidak valid');
    /** @type {Record<string, any>} */
    const clean = {
      conversation_id,
      limit: Math.min(50, Math.max(1, Number(a.limit) || 40)),
      sort_order: a.sort_order === 'desc' ? 'desc' : 'asc',
    };
    if (a.account_id && String(a.account_id).length <= 128) clean.account_id = String(a.account_id);
    if (a.cursor && String(a.cursor).length <= 512) clean.cursor = String(a.cursor);
    return clean;
  }
  if (tool === 'messages_send_inbox_message') {
    const conversation_id = String(a.conversation_id || '').trim();
    const account_id = String(a.account_id || '').trim();
    const message = String(a.message || '').trim();
    if (!conversation_id || conversation_id.length > 200) throw new Error('conversation_id tidak valid');
    if (!account_id || account_id.length > 128) throw new Error('account_id tidak valid');
    if (!message || message.length > 1000) throw new Error('Pesan DM harus 1–1000 karakter');
    /** @type {Record<string, any>} */
    const clean = {conversation_id, account_id, message};
    if (a.idempotency_key && String(a.idempotency_key).length <= 200) clean.idempotency_key = String(a.idempotency_key);
    return clean;
  }
  if (tool === 'mentions_list_inbox_mentions') {
    /** @type {Record<string, any>} */
    const clean = {
      limit: Math.min(50, Math.max(1, Number(a.limit) || 30)),
      sort_order: a.sort_order === 'asc' ? 'asc' : 'desc',
    };
    if (a.account_id && String(a.account_id).length <= 128) clean.account_id = String(a.account_id);
    if (a.profile_id && String(a.profile_id).length <= 128) clean.profile_id = String(a.profile_id);
    if (a.cursor && String(a.cursor).length <= 512) clean.cursor = String(a.cursor);
    return clean;
  }
  if (tool === 'mentions_reply_to_mention') {
    const account_id = String(a.account_id || '').trim();
    const media_id = String(a.media_id || '').trim();
    const message = String(a.message || '').trim();
    if (!account_id || account_id.length > 128) throw new Error('account_id tidak valid');
    if (!media_id || media_id.length > 128) throw new Error('media_id tidak valid');
    if (!message || message.length > 1000) throw new Error('Pesan balasan mention harus 1–1000 karakter');
    /** @type {Record<string, any>} */
    const clean = {account_id, media_id, message};
    if (a.comment_id && String(a.comment_id).length <= 128) clean.comment_id = String(a.comment_id);
    return clean;
  }
  if (tool === 'analytics_get_post_timeline') {
    const post_id = String(a.post_id || '').trim();
    if (!post_id || post_id.length > 128) throw new Error('post_id tidak valid');
    /** @type {Record<string, any>} */
    const clean = {post_id};
    if (a.from_date && String(a.from_date).length <= 40) clean.from_date = String(a.from_date);
    if (a.to_date && String(a.to_date).length <= 40) clean.to_date = String(a.to_date);
    return clean;
  }
  if (tool === 'analytics_get_content_decay') {
    /** @type {Record<string, any>} */
    const clean = {source: 'all'};
    if (a.platform && ['instagram', 'tiktok'].includes(a.platform)) clean.platform = a.platform;
    if (a.account_id && String(a.account_id).length <= 128) clean.account_id = String(a.account_id);
    if (a.profile_id && String(a.profile_id).length <= 128) clean.profile_id = String(a.profile_id);
    return clean;
  }
  if (tool === 'posts_retry') {
    const post_id = String(a.post_id || '').trim();
    if (!post_id || post_id.length > 128) throw new Error('post_id tidak valid');
    return {post_id};
  }
  if (tool === 'posts_retry_all_failed') {
    return {};
  }
  if (tool === 'posts_update') {
    const post_id = String(a.post_id || '').trim();
    if (!post_id || post_id.length > 128) throw new Error('post_id tidak valid');
    /** @type {Record<string, any>} */
    const clean = {post_id};
    if (typeof a.content === 'string' && a.content.trim()) clean.content = a.content.trim().slice(0, 2200);
    if (typeof a.scheduled_for === 'string' && a.scheduled_for.trim()) clean.scheduled_for = a.scheduled_for.trim().slice(0, 40);
    if (typeof a.title === 'string' && a.title.trim()) clean.title = a.title.trim().slice(0, 200);
    return clean;
  }
  if (tool === 'comment_automations_create_comment_automation') {
    const profile_id = String(a.profile_id || '').trim();
    const account_id = String(a.account_id || '').trim();
    const name = String(a.name || '').trim();
    if (!profile_id || !account_id || !name) throw new Error('profile_id, account_id, dan name wajib diisi');
    /** @type {Record<string, any>} */
    const clean = {
      profile_id,
      account_id,
      name: name.slice(0, 120),
      trigger: 'comment',
      match_mode: ['exact', 'contains', 'word'].includes(a.match_mode) ? a.match_mode : 'contains',
    };
    if (Array.isArray(a.keywords)) clean.keywords = a.keywords.map((/** @type {any} */ k) => String(k).trim()).filter(Boolean).slice(0, 10);
    if (typeof a.dm_message === 'string' && a.dm_message.trim()) clean.dm_message = a.dm_message.trim().slice(0, 640);
    if (typeof a.comment_reply === 'string' && a.comment_reply.trim()) clean.comment_reply = a.comment_reply.trim().slice(0, 400);
    return clean;
  }
  if (tool === 'comment_automations_update_comment_automation') {
    const automation_id = String(a.automation_id || '').trim();
    if (!automation_id || automation_id.length > 128) throw new Error('automation_id tidak valid');
    /** @type {Record<string, any>} */
    const clean = {automation_id};
    if (typeof a.is_active === 'boolean') clean.is_active = a.is_active;
    if (typeof a.name === 'string' && a.name.trim()) clean.name = a.name.trim().slice(0, 120);
    if (Array.isArray(a.keywords)) clean.keywords = a.keywords.map((/** @type {any} */ k) => String(k).trim()).filter(Boolean).slice(0, 10);
    if (typeof a.dm_message === 'string') clean.dm_message = a.dm_message.trim().slice(0, 640);
    if (typeof a.comment_reply === 'string') clean.comment_reply = a.comment_reply.trim().slice(0, 400);
    return clean;
  }
  if (tool === 'comments_get_inbox_post_comments') {
    const post_id = String(a.post_id || '').trim();
    const account_id = String(a.account_id || '').trim();
    if (!post_id || !account_id) throw new Error('post_id dan account_id wajib diisi');
    /** @type {Record<string, any>} */
    const clean = {
      post_id,
      account_id,
      limit: Math.min(50, Math.max(1, Number(a.limit) || 40)),
      view: a.view === 'summary' ? 'summary' : 'full',
    };
    if (a.cursor && String(a.cursor).length <= 512) clean.cursor = String(a.cursor);
    if (a.comment_id && String(a.comment_id).length <= 128) clean.comment_id = String(a.comment_id);
    return clean;
  }
  if (tool === 'comments_list_inbox_comments') {
    /** @type {Record<string, any>} */
    const clean = {
      limit: Math.min(50, Math.max(1, Number(a.limit) || 40)),
      sort_by: a.sort_by === 'comments' ? 'comments' : 'date',
      sort_order: a.sort_order === 'asc' ? 'asc' : 'desc',
      view: a.view === 'summary' ? 'summary' : 'full',
    };
    if (a.platform && ['instagram', 'tiktok'].includes(a.platform)) clean.platform = a.platform;
    if (a.account_id && String(a.account_id).length <= 128) clean.account_id = String(a.account_id);
    if (a.profile_id && String(a.profile_id).length <= 128) clean.profile_id = String(a.profile_id);
    if (a.cursor && String(a.cursor).length <= 512) clean.cursor = String(a.cursor);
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
    if (!verifyAdminPin(req, res)) return;
    if (tool === 'verify_pin') {
      res.status(200).json({ok: true, verified: true});
      return;
    }
  }

  if (!tool || (!PUBLIC_TOOLS.has(tool) && !PIN_TOOLS.has(tool))) {
    res.status(400).json({error: `Tool tidak diizinkan: ${String(tool || '')}`});
    return;
  }

  let cleanArgs;
  try {
    cleanArgs = sanitizeArgs(tool, args);
  } catch (err) {
    res.status(400).json({error: err instanceof Error ? err.message : 'Argumen tidak valid'});
    return;
  }

/**
 * Direct official Zernio REST API helper for inbox DM sending (supports TikTok Business + Instagram reliably).
 * @param {{conversation_id: string, account_id: string, message: string, idempotency_key?: string}} cleanArgs
 */
async function sendInboxMessageRest(cleanArgs) {
  const apiKey = process.env.ZERNIO_API_KEY;
  if (!apiKey) throw new Error('ZERNIO_API_KEY belum diatur di Environment Variables');
  const url = `https://zernio.com/api/v1/inbox/conversations/${encodeURIComponent(cleanArgs.conversation_id)}/messages`;
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    ...(cleanArgs.idempotency_key ? {'Idempotency-Key': cleanArgs.idempotency_key} : {}),
  };
  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      accountId: cleanArgs.account_id,
      message: cleanArgs.message,
    }),
  });
  const text = await resp.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = {raw: text}; }
  if (!resp.ok) {
    // Retry IG human reply with HUMAN_AGENT tag if outside 24h standard window
    const errText = String(parsed?.error || parsed?.message || text || `Zernio HTTP ${resp.status}`);
    if (resp.status === 400 && /24.?hour|window|outside/i.test(errText)) {
      const retry = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          accountId: cleanArgs.account_id,
          message: cleanArgs.message,
          messagingType: 'MESSAGE_TAG',
          messageTag: 'HUMAN_AGENT',
        }),
      });
      const rText = await retry.text();
      let rParsed;
      try { rParsed = JSON.parse(rText); } catch { rParsed = {raw: rText}; }
      if (retry.ok) return rParsed;
    }
    const err = new Error(errText);
    /** @type {any} */ (err).statusCode = resp.status >= 400 && resp.status < 500 ? resp.status : 502;
    throw err;
  }
  return parsed;
}

  try {
    const data = tool === 'messages_send_inbox_message'
      ? await sendInboxMessageRest(/** @type {any} */ (cleanArgs))
      : await callZernioMcp(tool, cleanArgs);
    res.status(200).json({ok: true, data});
  } catch (err) {
    const code = Number(/** @type {any} */ (err)?.statusCode) || 502;
    res.status(code).json({error: err instanceof Error ? err.message : 'Gagal menghubungi Zernio MCP'});
  }
}
