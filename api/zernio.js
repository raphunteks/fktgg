// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
  'plan_sync_live',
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

// Dual-workspace routing maps + 30s public read cache
/** @type {Map<string, 'primary' | 'ytb_fb'>} */
const accountWorkspaceMap = new Map();
/** @type {Set<string>} */
const ytbFbPostIds = new Set();
/** @type {Set<string>} */
const ytbFbConvIds = new Set();
/** @type {Map<string, {exp: number, data: any}>} */
const readCache = new Map();
const CACHE_TTL_MS = 30 * 1000;

/** @returns {boolean} */
export function hasSecondaryZernio() {
  return Boolean(String(process.env.ZERNIO_YTB_FB_API_KEY || '').trim());
}

/** @param {'primary' | 'ytb_fb'} [workspace] */
export function getZernioApiKey(workspace = 'primary') {
  if (workspace === 'ytb_fb') {
    const k = String(process.env.ZERNIO_YTB_FB_API_KEY || '').trim();
    if (!k) throw new Error('ZERNIO_YTB_FB_API_KEY belum diatur di Environment Variables');
    return k;
  }
  const k = String(process.env.ZERNIO_API_KEY || '').trim();
  if (!k) throw new Error('ZERNIO_API_KEY belum diatur di Environment Variables');
  return k;
}

/**
 * Determine which Zernio workspace owns a given account/platform/post/conversation.
 * @param {{account_id?: string, platform?: string, post_id?: string, conversation_id?: string, workspace?: string}} [hint]
 * @returns {'primary' | 'ytb_fb'}
 */
export function resolveWorkspace(hint = {}) {
  if (!hasSecondaryZernio()) return 'primary';
  if (hint.workspace === 'ytb_fb') return 'ytb_fb';
  if (hint.workspace === 'primary') return 'primary';
  const plat = String(hint.platform || '').toLowerCase();
  if (plat === 'youtube' || plat === 'facebook') return 'ytb_fb';
  if (plat === 'instagram' || plat === 'tiktok') return 'primary';
  const acc = String(hint.account_id || '').trim();
  if (acc) {
    if (acc === String(process.env.ZERNIO_YOUTUBE_ACCOUNT_ID || '').trim()) return 'ytb_fb';
    if (acc === String(process.env.ZERNIO_FACEBOOK_ACCOUNT_ID || '').trim()) return 'ytb_fb';
    const mapped = accountWorkspaceMap.get(acc);
    if (mapped) return mapped;
  }
  if (hint.post_id && ytbFbPostIds.has(String(hint.post_id))) return 'ytb_fb';
  if (hint.conversation_id && ytbFbConvIds.has(String(hint.conversation_id))) return 'ytb_fb';
  return 'primary';
}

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

/** @param {string} a @param {string} b */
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
    res.status(401).json({error: 'PIN salah. Akses ditolak.'});
    return false;
  }
  clearPinFail(ip);
  return true;
}

/**
 * Direct server-side Zernio MCP call for a specific workspace ('primary' or 'ytb_fb').
 * @param {string} tool
 * @param {Record<string, any>} args
 * @param {'primary' | 'ytb_fb'} [workspace]
 */
async function callSingleWorkspaceMcp(tool, args = {}, workspace = 'primary') {
  const apiKey = getZernioApiKey(workspace);
  for (let attempt = 0; attempt < 3; attempt++) {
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
      if ((upstream.status === 429 || upstream.status >= 500) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        continue;
      }
      const err = new Error(`Zernio (${workspace}) HTTP ${upstream.status}`);
      /** @type {any} */ (err).statusCode = upstream.status;
      throw err;
    }
    const rpc = parseSseOrJson(text);
    return unwrapMcpResult(rpc);
  }
  throw new Error(`Zernio MCP (${workspace}) tidak merespons`);
}

/**
 * Direct Zernio REST API helper for structured endpoints (posts list/update, DM send).
 * @param {string} method
 * @param {string} apiPath
 * @param {Record<string, any> | null} body
 * @param {'primary' | 'ytb_fb'} [workspace]
 * @param {Record<string, string>} [extraHeaders]
 */
export async function callZernioRest(method, apiPath, body = null, workspace = 'primary', extraHeaders = {}) {
  const apiKey = getZernioApiKey(workspace);
  const resp = await fetch(`https://zernio.com/api${apiPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = {raw: text}; }
  if (!resp.ok) {
    const errText = String(parsed?.error || parsed?.message || text || `Zernio HTTP ${resp.status}`);
    const err = new Error(errText);
    /** @type {any} */ (err).statusCode = resp.status >= 400 && resp.status < 500 ? resp.status : 502;
    throw err;
  }
  return parsed;
}

/** @param {any} a @param {any} b */
function mergeAccountsList(a, b) {
  const listA = (Array.isArray(a?.accounts) ? a.accounts : Array.isArray(a) ? a : [])
    .map((/** @type {any} */ x) => {
      const id = String(x._id || x.id || '');
      if (id) accountWorkspaceMap.set(id, 'primary');
      return {...x, _workspace: 'primary'};
    });
  const listB = (Array.isArray(b?.accounts) ? b.accounts : Array.isArray(b) ? b : [])
    .map((/** @type {any} */ x) => {
      const id = String(x._id || x.id || '');
      if (id) accountWorkspaceMap.set(id, 'ytb_fb');
      return {...x, _workspace: 'ytb_fb'};
    });
  return {accounts: [...listA, ...listB], hasSecondary: hasSecondaryZernio()};
}

/** @param {any} a @param {any} b */
function mergeHealth(a, b) {
  const accA = (Array.isArray(a?.accounts) ? a.accounts : []).map((/** @type {any} */ x) => ({...x, _workspace: 'primary'}));
  const accB = (Array.isArray(b?.accounts) ? b.accounts : []).map((/** @type {any} */ x) => ({...x, _workspace: 'ytb_fb'}));
  const accounts = [...accA, ...accB];
  for (const acc of accounts) {
    const id = String(acc.accountId || acc._id || acc.id || '');
    if (id) accountWorkspaceMap.set(id, acc._workspace);
  }
  const healthy = accounts.filter((x) => x.status === 'healthy').length;
  const warning = accounts.filter((x) => x.status === 'warning').length;
  const error = accounts.filter((x) => x.status === 'error' || x.needsReconnect).length;
  return {
    ...(a || {}),
    summary: {total: accounts.length, healthy, warning, error, needsReconnect: error},
    accounts,
  };
}

/** @param {any} a @param {any} b */
function mergeFollowerStats(a, b) {
  const accA = (Array.isArray(a?.accounts) ? a.accounts : []).map((/** @type {any} */ x) => ({...x, _workspace: 'primary'}));
  const accB = (Array.isArray(b?.accounts) ? b.accounts : []).map((/** @type {any} */ x) => ({...x, _workspace: 'ytb_fb'}));
  return {
    ...(a || {}),
    accounts: [...accA, ...accB],
    stats: {...(a?.stats || {}), ...(b?.stats || {})},
  };
}

/** @param {any} a @param {any} b */
function mergeAnalytics(a, b) {
  const postsA = (Array.isArray(a?.posts) ? a.posts : []).map((/** @type {any} */ p) => ({...p, _workspace: 'primary'}));
  const postsB = (Array.isArray(b?.posts) ? b.posts : []).map((/** @type {any} */ p) => {
    const pid = String(p._id || p.id || p.postId || '');
    if (pid) ytbFbPostIds.add(pid);
    return {...p, _workspace: 'ytb_fb'};
  });
  const posts = [...postsA, ...postsB];
  const oa = a?.overview || {};
  const ob = b?.overview || {};
  const totalPosts = (Number(oa.totalPosts) || 0) + (Number(ob.totalPosts) || 0);
  const totalViews = (Number(oa.totalViews) || 0) + (Number(ob.totalViews) || 0);
  const totalLikes = (Number(oa.totalLikes) || 0) + (Number(ob.totalLikes) || 0);
  const totalComments = (Number(oa.totalComments) || 0) + (Number(ob.totalComments) || 0);
  const totalShares = (Number(oa.totalShares) || 0) + (Number(ob.totalShares) || 0);
  const totalImpressions = (Number(oa.totalImpressions) || 0) + (Number(ob.totalImpressions) || 0);
  const totalReach = (Number(oa.totalReach) || 0) + (Number(ob.totalReach) || 0);
  const engBase = totalViews || totalImpressions || totalReach || 0;
  const avgEngagementRate = engBase > 0 ? Number((((totalLikes + totalComments + totalShares) / engBase) * 100).toFixed(2)) : (Number(oa.avgEngagementRate) || 0);
  return {
    ...(a || {}),
    overview: {
      ...(oa || {}),
      totalPosts,
      publishedPosts: (Number(oa.publishedPosts) || 0) + (Number(ob.publishedPosts) || 0),
      totalViews,
      totalLikes,
      totalComments,
      totalShares,
      totalImpressions,
      totalReach,
      avgEngagementRate,
    },
    posts,
  };
}

/** @param {any} a @param {any} b */
function mergeDailyMetrics(a, b) {
  const byDate = new Map();
  for (const src of [a, b]) {
    const rows = Array.isArray(src?.dailyData) ? src.dailyData : [];
    for (const row of rows) {
      const d = String(row.date || '');
      if (!d) continue;
      const cur = byDate.get(d) || {
        date: d,
        postCount: 0,
        platforms: {},
        metrics: {impressions: 0, reach: 0, likes: 0, comments: 0, shares: 0, saves: 0, clicks: 0, views: 0},
      };
      cur.postCount += Number(row.postCount) || 0;
      for (const [pk, pv] of Object.entries(row.platforms || {})) {
        cur.platforms[pk] = (cur.platforms[pk] || 0) + (Number(pv) || 0);
      }
      for (const mk of Object.keys(cur.metrics)) {
        cur.metrics[mk] += Number(row.metrics?.[mk]) || 0;
      }
      byDate.set(d, cur);
    }
  }
  const dailyData = Array.from(byDate.values()).sort((x, y) => x.date.localeCompare(y.date));
  const totals = dailyData.reduce((acc, row) => {
    acc.postCount += row.postCount || 0;
    for (const mk of Object.keys(acc)) {
      if (mk !== 'postCount') acc[mk] += Number(row.metrics?.[mk]) || 0;
    }
    return acc;
  }, {postCount: 0, impressions: 0, reach: 0, likes: 0, comments: 0, shares: 0, saves: 0, clicks: 0, views: 0});
  return {totals, dailyData, platformBreakdown: [...(a?.platformBreakdown || []), ...(b?.platformBreakdown || [])]};
}

/** @param {any} a @param {any} b */
function mergeBestTime(a, b) {
  const map = new Map();
  for (const src of [a, b]) {
    for (const s of (Array.isArray(src?.slots) ? src.slots : [])) {
      const k = `${s.day_of_week ?? s.dayOfWeek}-${s.hour}`;
      const cur = map.get(k);
      if (!cur) {
        map.set(k, {...s});
      } else {
        const c1 = Number(cur.post_count || cur.postCount || 1);
        const c2 = Number(s.post_count || s.postCount || 1);
        const avg1 = Number(cur.avg_engagement || cur.avgEngagement || 0);
        const avg2 = Number(s.avg_engagement || s.avgEngagement || 0);
        cur.post_count = c1 + c2;
        cur.avg_engagement = Number(((avg1 * c1 + avg2 * c2) / Math.max(1, c1 + c2)).toFixed(2));
      }
    }
  }
  return {slots: Array.from(map.values()).sort((x, y) => (Number(y.avg_engagement) || 0) - (Number(x.avg_engagement) || 0))};
}

/** @param {any} a @param {any} b */
function mergeContentDecay(a, b) {
  const map = new Map();
  for (const src of [a, b]) {
    for (const bk of (Array.isArray(src?.buckets) ? src.buckets : [])) {
      const lbl = String(bk.bucket_label || bk.label || '');
      if (!lbl) continue;
      const cur = map.get(lbl);
      if (!cur) {
        map.set(lbl, {...bk});
      } else {
        const c1 = Number(cur.post_count || 0);
        const c2 = Number(bk.post_count || 0);
        const p1 = Number(cur.avg_pct_of_final || 0);
        const p2 = Number(bk.avg_pct_of_final || 0);
        cur.post_count = c1 + c2;
        cur.avg_pct_of_final = c1 + c2 > 0 ? Number(((p1 * c1 + p2 * c2) / (c1 + c2)).toFixed(1)) : p1;
      }
    }
  }
  return {buckets: Array.from(map.values())};
}

/** Fetch structured posts from BOTH workspaces via official Zernio REST API (preserves full platform + YouTube title + schedule). */
async function fetchDualPostsRest(statusFilter = '') {
  const qs = statusFilter ? `?status=${encodeURIComponent(statusFilter)}&limit=100` : '?limit=100';
  const calls = [
    callZernioRest('GET', `/v1/posts${qs}`, null, 'primary').then((r) => ({ws: 'primary', posts: r?.posts || []})).catch(() => ({ws: 'primary', posts: []})),
  ];
  if (hasSecondaryZernio()) {
    calls.push(
      callZernioRest('GET', `/v1/posts${qs}`, null, 'ytb_fb').then((r) => ({ws: 'ytb_fb', posts: r?.posts || []})).catch(() => ({ws: 'ytb_fb', posts: []})),
    );
  }
  const results = await Promise.all(calls);
  /** @type {any[]} */
  const merged = [];
  for (const r of results) {
    for (const p of r.posts) {
      const pid = String(p._id || p.id || '');
      if (r.ws === 'ytb_fb' && pid) ytbFbPostIds.add(pid);
      merged.push({...p, _workspace: r.ws});
    }
  }
  merged.sort((x, y) => String(x.scheduledFor || x.createdAt || '').localeCompare(String(y.scheduledFor || y.createdAt || '')));
  return {posts: merged, total: merged.length};
}

const PLAN_STOPWORDS = new Set([
  'gigi', 'ke', 'di', 'yang', 'dan', 'atau', 'untuk', 'saat', 'sudah', 'bikin', 'bisa',
  'boleh', 'tidak', 'nggak', 'gak', 'perlu', 'lebih', 'dari', 'sama', 'mana', 'kapan',
  'karena', 'berasal', 'harus', 'sebelum', 'sampai', 'dengan', 'pada', 'itu', 'ini', 'ada',
  'apa', 'kenapa', 'buat', 'jadi', 'juga', 'aja', 'cuma', 'lagi', 'kalau', 'punya', 'orang',
]);

/** @param {string} txt */
function meaningfulTokens(txt) {
  return [...new Set(
    String(txt || '').toLowerCase()
      .replace(/#[a-z0-9_]+/g, ' ')
      .match(/[a-z0-9]{3,}/g) || [],
  )].filter((w) => !PLAN_STOPWORDS.has(w));
}

/**
 * Automatic backend synchronization of bank-topik.json episodes against LIVE Dual-Zernio posts & analytics.
 * Runs deterministically on the server (no manual AI agent edits needed).
 */
async function syncPlanStatusFromZernio() {
  const planPath = path.join(ROOT_DIR, 'data', 'bank-topik.json');
  /** @type {any[]} */
  let plan = [];
  try {
    plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  } catch {
    plan = [];
  }

  const [dualPosts, anaPrimary, anaSecondary] = await Promise.all([
    fetchDualPostsRest('').catch(() => ({posts: []})),
    callSingleWorkspaceMcp('analytics_get_analytics', {limit: 100, sort_by: 'date', order: 'desc'}, 'primary').catch(() => ({posts: []})),
    hasSecondaryZernio()
      ? callSingleWorkspaceMcp('analytics_get_analytics', {limit: 100, sort_by: 'date', order: 'desc'}, 'ytb_fb').catch(() => ({posts: []}))
      : Promise.resolve({posts: []}),
  ]);

  /**
   * Normalize every Zernio post (scheduled, published, failed, or externally published analytics)
   * into flat per-platform entries for exact matching.
   * @type {Array<{postId: string, platform: string, status: 'published' | 'scheduled' | 'failed', whenMs: number, whenIso: string, text: string, url: string}>}
   */
  const entries = [];
  for (const p of (dualPosts.posts || [])) {
    const pid = String(p._id || p.id || '');
    const whenIso = String(p.publishedAt || p.scheduledFor || p.createdAt || '');
    const whenMs = whenIso ? new Date(whenIso).getTime() : NaN;
    const baseSt = String(p.status || 'scheduled').toLowerCase();
    const plats = Array.isArray(p.platforms) && p.platforms.length ? p.platforms : [{platform: p.platform, status: baseSt}];
    for (const pl of plats) {
      const pname = String(pl?.platform || pl || '').toLowerCase();
      if (!['instagram', 'tiktok', 'youtube', 'facebook'].includes(pname)) continue;
      const pStRaw = String(pl?.status || baseSt).toLowerCase();
      /** @type {'published' | 'scheduled' | 'failed'} */
      const normSt = pStRaw === 'published' || baseSt === 'published'
        ? 'published'
        : (pStRaw === 'failed' || baseSt === 'failed')
          ? 'failed'
          : 'scheduled';
      const ytTitle = String(pl?.platformSpecificData?.title || p.title || '');
      entries.push({
        postId: pid,
        platform: pname,
        status: normSt,
        whenMs,
        whenIso,
        text: `${ytTitle} ${p.content || ''}`.toLowerCase(),
        url: String(pl?.platformPostUrl || p.platformPostUrl || ''),
      });
    }
  }

  for (const src of [anaPrimary, anaSecondary]) {
    for (const p of (Array.isArray(src?.posts) ? src.posts : [])) {
      if (p.mediaProductType === 'STORY') continue;
      const pname = String(p.platform || '').toLowerCase();
      if (!['instagram', 'tiktok', 'youtube', 'facebook'].includes(pname)) continue;
      const whenIso = String(p.publishedAt || '');
      const whenMs = whenIso ? new Date(whenIso).getTime() : NaN;
      entries.push({
        postId: String(p._id || p.id || p.postId || ''),
        platform: pname,
        status: 'published',
        whenMs,
        whenIso,
        text: `${p.title || ''} ${p.content || ''}`.toLowerCase(),
        url: String(p.platformPostUrl || ''),
      });
    }
  }

  const RANK = {published: 3, scheduled: 2, failed: 1};
  /** @type {Record<string, any>} */
  const episodes = {};
  const sortedPlan = [...plan].sort((a, b) => Number(a.ep || 0) - Number(b.ep || 0));

  // Reserve explicit post IDs so no other episode can fuzzy-claim them
  /** @type {Map<string, string>} */
  const reservedPostIds = new Map();
  for (const r of sortedPlan) {
    if (r.zernioPostId) reservedPostIds.set(String(r.zernioPostId).trim(), r.id);
    if (r.zernioPostIds && typeof r.zernioPostIds === 'object') {
      for (const id of Object.values(r.zernioPostIds)) {
        const cleanId = String(id || '').trim();
        if (cleanId) reservedPostIds.set(cleanId, r.id);
      }
    }
  }

  /** @type {Set<string>} */
  const usedPostIds = new Set();
  /** @type {Set<string>} */
  const usedUrls = new Set();

  for (const r of sortedPlan) {
    const epNum = Number(r.ep);
    const schedMs = r.jadwal ? new Date(r.jadwal).getTime() : NaN;
    const kwRaw = String(r.keyword || '').trim().toLowerCase();
    const titleTokens = meaningfulTokens(`${r.judul || ''} ${kwRaw}`);

    const legacyPostId = r.zernioPostId ? String(r.zernioPostId).trim() : '';
    /** @type {Record<string, string>} */
    const explicitByPlat = {};
    if (r.zernioPostIds && typeof r.zernioPostIds === 'object') {
      for (const [k, v] of Object.entries(r.zernioPostIds)) {
        const cleanId = String(v || '').trim();
        if (cleanId) explicitByPlat[String(k).toLowerCase()] = cleanId;
      }
    }
    const explicitPlatforms = new Set(Object.keys(explicitByPlat));

    /** @type {Record<string, {status: string, postId: string, url: string, when: string}>} */
    const platMap = {};
    /** @type {Set<string>} */
    const epClaimedIds = new Set();
    /** @type {Set<string>} */
    const epClaimedUrls = new Set();

    /** @param {(typeof entries)[number]} e */
    const recordHit = (e) => {
      const prev = platMap[e.platform];
      if (!prev || RANK[e.status] > RANK[/** @type {'published'|'scheduled'|'failed'} */ (prev.status)] || (!prev.url && e.url)) {
        platMap[e.platform] = {
          status: e.status,
          postId: e.postId,
          url: e.url || prev?.url || '',
          when: e.whenIso || prev?.when || '',
        };
      }
      if (e.postId) epClaimedIds.add(e.postId);
      if (e.url) epClaimedUrls.add(e.url);
    };

    // Priority 1: Exact Post ID match (zernioPostIds per-platform map or legacy zernioPostId)
    for (const e of entries) {
      if (!e.postId) continue;
      const wantPlatId = explicitByPlat[e.platform];
      if ((wantPlatId && e.postId === wantPlatId) || (legacyPostId && e.postId === legacyPostId)) {
        recordHit(e);
      }
    }

    // Priority 2 & 3: #EPS<M> strict tag match & fuzzy fallback (ONLY for platforms not explicitly mapped)
    for (const e of entries) {
      if (explicitPlatforms.has(e.platform)) continue;
      if (e.postId && reservedPostIds.has(e.postId) && reservedPostIds.get(e.postId) !== r.id) continue;
      if ((e.postId && usedPostIds.has(e.postId)) || (e.url && usedUrls.has(e.url))) continue;

      const epTag = e.text.match(/#eps\s*0?(\d+)\b/i);
      if (epTag) {
        if (epNum > 0 && Number(epTag[1]) === epNum) {
          recordHit(e);
        }
        continue;
      }

      let matched = false;
      // Exact scheduled/published timestamp match (±20 min)
      if (!Number.isNaN(schedMs) && !Number.isNaN(e.whenMs) && Math.abs(e.whenMs - schedMs) <= 20 * 60 * 1000) {
        matched = true;
      }
      // Keyword exact substring OR ≥65% meaningful token overlap
      if (!matched) {
        if (kwRaw && kwRaw.length >= 6 && e.text.includes(kwRaw)) {
          matched = true;
        } else if (titleTokens.length >= 2) {
          const hits = titleTokens.filter((tok) => e.text.includes(tok)).length;
          if (hits / titleTokens.length >= 0.65) {
            matched = true;
          }
        }
      }

      if (matched) recordHit(e);
    }

    for (const id of epClaimedIds) usedPostIds.add(id);
    for (const url of epClaimedUrls) usedUrls.add(url);

    const vals = Object.values(platMap);
    const anyPublished = vals.some((v) => v.status === 'published');
    const anyScheduled = vals.some((v) => v.status === 'scheduled' || v.status === 'published');
    const primaryUrl = vals.find((v) => v.status === 'published' && v.url)?.url || '';

    episodes[r.id] = {
      ep: epNum,
      platforms: platMap,
      anyPublished,
      anyScheduled,
      primaryUrl,
    };
  }

  return {syncedAt: new Date().toISOString(), totalEntries: entries.length, episodes};
}

/**
 * Unified Dual-Workspace Zernio invoker (used by HTTP handler AND api/autopilot.js!).
 * Automatically aggregates read/list tools across Primary (IG+TikTok) + Secondary (YouTube+Facebook)
 * and routes single-item write/read tools to the exact owning workspace.
 * @param {string} tool
 * @param {Record<string, any>} args
 */
export async function callZernioMcp(tool, args = {}) {
  const {workspace: explicitWs, _fresh, ...clean} = args || {};
  const secondary = hasSecondaryZernio();

  // Serve short 30s cache for heavy public read endpoints
  const isCacheable = PUBLIC_TOOLS.has(tool) && !_fresh;
  const cacheKey = isCacheable ? `${tool}:${JSON.stringify(clean)}:${explicitWs || ''}` : '';
  if (isCacheable) {
    const hit = readCache.get(cacheKey);
    if (hit && Date.now() < hit.exp) return hit.data;
  } else if (PIN_TOOLS.has(tool) && /reply|like|pin|hide|send|retry|update|edit|publish/i.test(tool)) {
    readCache.clear();
  }

  /** @param {any} val */
  const cacheAndReturn = (val) => {
    if (isCacheable && cacheKey) readCache.set(cacheKey, {exp: Date.now() + CACHE_TTL_MS, data: val});
    return val;
  };

  // Structured REST posts_list / posts_list_failed & live plan_sync_live across BOTH workspaces
  if (tool === 'posts_list') {
    return cacheAndReturn(await fetchDualPostsRest(String(clean.status || '')));
  }
  if (tool === 'posts_list_failed') {
    return cacheAndReturn(await fetchDualPostsRest('failed'));
  }
  if (tool === 'plan_sync_live') {
    return cacheAndReturn(await syncPlanStatusFromZernio());
  }

  // Dual-workspace aggregation for global list / analytics tools
  const scopedSingle = Boolean(explicitWs || clean.account_id || clean.platform);
  if (secondary && !scopedSingle) {
    if (tool === 'accounts_list') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch(() => ({accounts: []})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch(() => ({accounts: []})),
      ]);
      return cacheAndReturn(mergeAccountsList(a, b));
    }
    if (tool === 'accounts_get_all_accounts_health') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch(() => ({accounts: []})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch(() => ({accounts: []})),
      ]);
      return cacheAndReturn(mergeHealth(a, b));
    }
    if (tool === 'accounts_get_follower_stats') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch(() => ({accounts: []})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch(() => ({accounts: []})),
      ]);
      return cacheAndReturn(mergeFollowerStats(a, b));
    }
    if (tool === 'analytics_get_analytics') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch(() => ({overview: {}, posts: []})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch(() => ({overview: {}, posts: []})),
      ]);
      return cacheAndReturn(mergeAnalytics(a, b));
    }
    if (tool === 'analytics_get_daily_metrics') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch(() => ({dailyData: []})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch(() => ({dailyData: []})),
      ]);
      return cacheAndReturn(mergeDailyMetrics(a, b));
    }
    if (tool === 'analytics_get_best_time_to_post') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch(() => ({slots: []})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch(() => ({slots: []})),
      ]);
      return cacheAndReturn(mergeBestTime(a, b));
    }
    if (tool === 'analytics_get_content_decay') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch(() => ({buckets: []})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch(() => ({buckets: []})),
      ]);
      return cacheAndReturn(mergeContentDecay(a, b));
    }
    if (tool === 'comments_list_inbox_comments') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch(() => ({data: []})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch(() => ({data: []})),
      ]);
      const listA = (Array.isArray(a?.data) ? a.data : Array.isArray(a) ? a : []).map((/** @type {any} */ x) => ({...x, _workspace: 'primary'}));
      const listB = (Array.isArray(b?.data) ? b.data : Array.isArray(b) ? b : []).map((/** @type {any} */ x) => {
        if (x.id) ytbFbPostIds.add(String(x.id));
        if (x.accountId) accountWorkspaceMap.set(String(x.accountId), 'ytb_fb');
        return {...x, _workspace: 'ytb_fb'};
      });
      return {data: [...listA, ...listB]};
    }
    if (tool === 'messages_list_inbox_conversations') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch(() => ({data: []})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch(() => ({data: []})),
      ]);
      const listA = (Array.isArray(a?.data) ? a.data : Array.isArray(a?.conversations) ? a.conversations : []).map((/** @type {any} */ x) => ({...x, _workspace: 'primary'}));
      const listB = (Array.isArray(b?.data) ? b.data : Array.isArray(b?.conversations) ? b.conversations : []).map((/** @type {any} */ x) => {
        const cid = String(x.id || x._id || x.conversationId || '');
        if (cid) ytbFbConvIds.add(cid);
        if (x.accountId) accountWorkspaceMap.set(String(x.accountId), 'ytb_fb');
        return {...x, _workspace: 'ytb_fb'};
      });
      const merged = [...listA, ...listB].sort((x, y) => String(y.updatedTime || y.lastMessageAt || '').localeCompare(String(x.updatedTime || x.lastMessageAt || '')));
      return {data: merged};
    }
    if (tool === 'mentions_list_inbox_mentions') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch(() => ({data: []})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch(() => ({data: []})),
      ]);
      const listA = (Array.isArray(a?.data) ? a.data : Array.isArray(a?.mentions) ? a.mentions : []).map((/** @type {any} */ x) => ({...x, _workspace: 'primary'}));
      const listB = (Array.isArray(b?.data) ? b.data : Array.isArray(b?.mentions) ? b.mentions : []).map((/** @type {any} */ x) => ({...x, _workspace: 'ytb_fb'}));
      return {data: [...listA, ...listB]};
    }
    if (tool === 'posts_retry_all_failed') {
      const [a, b] = await Promise.all([
        callSingleWorkspaceMcp(tool, clean, 'primary').catch((e) => ({error: e.message})),
        callSingleWorkspaceMcp(tool, clean, 'ytb_fb').catch((e) => ({error: e.message})),
      ]);
      return {primary: a, ytb_fb: b};
    }
  }

  // Routed single-workspace call
  const targetWs = resolveWorkspace({
    workspace: explicitWs,
    account_id: clean.account_id,
    platform: clean.platform,
    post_id: clean.post_id,
    conversation_id: clean.conversation_id,
  });

  // For posts_update with YouTube title or caption/schedule, support official REST PUT /v1/posts/:id
  if (tool === 'posts_update' && clean.post_id && (clean.title || targetWs === 'ytb_fb')) {
    /** @type {Record<string, any>} */
    const patch = {};
    if (clean.content) patch.content = clean.content;
    if (clean.scheduled_for) patch.scheduledFor = clean.scheduled_for;
    if (clean.title) {
      patch.title = clean.title;
      // Preserve YouTube platformSpecificData.title cleanly
      try {
        const cur = await callZernioRest('GET', `/v1/posts/${encodeURIComponent(clean.post_id)}`, null, targetWs);
        const curPost = cur?.post || cur;
        if (Array.isArray(curPost?.platforms)) {
          patch.platforms = curPost.platforms.map((/** @type {any} */ p) => (
            p.platform === 'youtube'
              ? {...p, platformSpecificData: {...(p.platformSpecificData || {}), title: clean.title}}
              : p
          ));
        }
      } catch {}
    }
    return await callZernioRest('PUT', `/v1/posts/${encodeURIComponent(clean.post_id)}`, patch, targetWs);
  }

  // Single-item call with smart fallback to secondary workspace if primary returns 404/not found
  try {
    const out = await callSingleWorkspaceMcp(tool, clean, targetWs);
    return cacheAndReturn(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (secondary && targetWs === 'primary' && !explicitWs && /404|not found|does not belong|no data|timeline/i.test(msg)) {
      try {
        const out2 = await callSingleWorkspaceMcp(tool, clean, 'ytb_fb');
        if (clean.post_id) ytbFbPostIds.add(String(clean.post_id));
        if (clean.conversation_id) ytbFbConvIds.add(String(clean.conversation_id));
        return cacheAndReturn(out2);
      } catch (err2) {
        if (tool === 'analytics_get_post_timeline') return cacheAndReturn({timeline: []});
        throw err2;
      }
    }
    if (tool === 'analytics_get_post_timeline') return cacheAndReturn({timeline: []});
    throw err;
  }
}

/**
 * @param {string} tool
 * @param {any} args
 */
function sanitizeArgs(tool, args) {
  const a = args && typeof args === 'object' ? args : {};
  /** @type {Record<string, any>} */
  const passthrough = {};
  if (a.workspace === 'primary' || a.workspace === 'ytb_fb') passthrough.workspace = a.workspace;
  if (a._fresh === true) passthrough._fresh = true;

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
    const clean = {...passthrough, post_id, account_id, message};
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
    return {...passthrough, post_id, account_id, comment_id};
  }
  if (tool === 'messages_list_inbox_conversations') {
    /** @type {Record<string, any>} */
    const clean = {
      ...passthrough,
      limit: Math.min(50, Math.max(1, Number(a.limit) || 30)),
      sort_order: a.sort_order === 'asc' ? 'asc' : 'desc',
    };
    // Note: Zernio MCP platform enum omits 'tiktok'; allow instagram/facebook directly, filter tiktok client-side
    if (a.platform === 'instagram' || a.platform === 'facebook') clean.platform = a.platform;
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
      ...passthrough,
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
    const clean = {...passthrough, conversation_id, account_id, message};
    if (a.idempotency_key && String(a.idempotency_key).length <= 200) clean.idempotency_key = String(a.idempotency_key);
    return clean;
  }
  if (tool === 'mentions_list_inbox_mentions') {
    /** @type {Record<string, any>} */
    const clean = {
      ...passthrough,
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
    const clean = {...passthrough, account_id, media_id, message};
    if (a.comment_id && String(a.comment_id).length <= 128) clean.comment_id = String(a.comment_id);
    return clean;
  }
  if (tool === 'analytics_get_post_timeline') {
    const post_id = String(a.post_id || '').trim();
    if (!post_id || post_id.length > 128) throw new Error('post_id tidak valid');
    /** @type {Record<string, any>} */
    const clean = {...passthrough, post_id};
    if (a.from_date && String(a.from_date).length <= 40) clean.from_date = String(a.from_date);
    if (a.to_date && String(a.to_date).length <= 40) clean.to_date = String(a.to_date);
    return clean;
  }
  if (tool === 'analytics_get_content_decay') {
    /** @type {Record<string, any>} */
    const clean = {...passthrough, source: 'all'};
    if (a.platform && ['instagram', 'tiktok', 'youtube', 'facebook'].includes(a.platform)) clean.platform = a.platform;
    if (a.account_id && String(a.account_id).length <= 128) clean.account_id = String(a.account_id);
    if (a.profile_id && String(a.profile_id).length <= 128) clean.profile_id = String(a.profile_id);
    return clean;
  }
  if (tool === 'posts_retry') {
    const post_id = String(a.post_id || '').trim();
    if (!post_id || post_id.length > 128) throw new Error('post_id tidak valid');
    return {...passthrough, post_id};
  }
  if (tool === 'posts_retry_all_failed') {
    return {...passthrough};
  }
  if (tool === 'posts_update') {
    const post_id = String(a.post_id || '').trim();
    if (!post_id || post_id.length > 128) throw new Error('post_id tidak valid');
    /** @type {Record<string, any>} */
    const clean = {...passthrough, post_id};
    if (typeof a.content === 'string' && a.content.trim()) clean.content = a.content.trim().slice(0, 4900);
    if (typeof a.scheduled_for === 'string' && a.scheduled_for.trim()) clean.scheduled_for = a.scheduled_for.trim().slice(0, 40);
    if (typeof a.title === 'string' && a.title.trim()) clean.title = a.title.trim().slice(0, 100);
    return clean;
  }
  if (tool === 'comment_automations_create_comment_automation') {
    const profile_id = String(a.profile_id || '').trim();
    const account_id = String(a.account_id || '').trim();
    const name = String(a.name || '').trim();
    if (!profile_id || !account_id || !name) throw new Error('profile_id, account_id, dan name wajib diisi');
    /** @type {Record<string, any>} */
    const clean = {
      ...passthrough,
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
    const clean = {...passthrough, automation_id};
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
      ...passthrough,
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
      ...passthrough,
      limit: Math.min(50, Math.max(1, Number(a.limit) || 40)),
      sort_by: a.sort_by === 'comments' ? 'comments' : 'date',
      sort_order: a.sort_order === 'asc' ? 'asc' : 'desc',
      view: a.view === 'summary' ? 'summary' : 'full',
    };
    if (a.platform && ['instagram', 'tiktok', 'youtube', 'facebook'].includes(a.platform)) clean.platform = a.platform;
    if (a.account_id && String(a.account_id).length <= 128) clean.account_id = String(a.account_id);
    if (a.profile_id && String(a.profile_id).length <= 128) clean.profile_id = String(a.profile_id);
    if (a.cursor && String(a.cursor).length <= 512) clean.cursor = String(a.cursor);
    return clean;
  }
  return {...a, ...passthrough};
}

/**
 * Direct official Zernio REST API helper for inbox DM sending (IG + TikTok Business + Facebook Messenger).
 * @param {{conversation_id: string, account_id: string, message: string, idempotency_key?: string, workspace?: string}} cleanArgs
 */
async function sendInboxMessageRest(cleanArgs) {
  const ws = resolveWorkspace({
    workspace: cleanArgs.workspace,
    account_id: cleanArgs.account_id,
    conversation_id: cleanArgs.conversation_id,
  });
  const apiKey = getZernioApiKey(ws);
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

  const needsPin = tool === 'verify_pin' || PIN_TOOLS.has(tool);
  if (needsPin) {
    if (!verifyAdminPin(req, res)) return;
    if (tool === 'verify_pin') {
      res.status(200).json({ok: true, verified: true, dualWorkspace: hasSecondaryZernio()});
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
