// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {fetchAndNormalizeImage} from './media.js';
import {callZernioMcp, hasSecondaryZernio, verifyAdminPin} from './zernio.js';
import {DISCORD_COLORS, isDiscordConfigured, platformColor, sendDiscordEmbed} from './discord.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_PATH = process.env.AUTOPILOT_DB_PATH || path.join(ROOT, 'data', 'autopilot.db');
const OCR_SCRIPT = path.join(ROOT, 'tesseract_ocr_tool.py');

/** @param {string | undefined} raw */
function parseModelList(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const FALLBACK_KEYS = /** @type {const} */ ([
  'fallback_1', 'fallback_2', 'fallback_3', 'fallback_4', 'fallback_5',
  'fallback_6', 'fallback_7', 'fallback_8', 'fallback_9', 'fallback_10',
]);

/** @param {string | undefined} id */
function isComboModel(id) {
  return /combo/i.test(String(id || ''));
}

/** @param {string | undefined} id */
function supportsTemperature(id) {
  return !/(?:^|[\/_-])(gpt-5|o1|o3|o4)(?:$|[\/._-])/i.test(String(id || ''));
}

/**
 * Build deduplicated fallback chain:
 * Primary -> Fallback 1..10 -> remaining *combo* models -> remaining NINE_ROUTER_MODELS.
 * When an image is attached, Vision Adapter models are tried first before the text chain.
 * @param {{
 *   primaryModel?: string,
 *   fallback1?: string,
 *   fallback2?: string,
 *   fallbacks?: string[],
 *   envModels?: string[],
 *   visionModels?: string[],
 *   hasImage?: boolean,
 * }} opts
 */
export function buildAiFallbackChain(opts) {
  const envModels = (opts.envModels || []).filter(Boolean);
  const envCombos = envModels.filter((m) => isComboModel(m));
  const envRest = envModels.filter((m) => !isComboModel(m));
  const explicitFallbacks = Array.isArray(opts.fallbacks)
    ? opts.fallbacks
    : [opts.fallback1, opts.fallback2];
  const textChain = [
    opts.primaryModel,
    ...explicitFallbacks,
    ...envCombos,
    ...envRest,
  ].map((s) => String(s || '').trim()).filter(Boolean);
  const visionPool = (opts.visionModels || []).map((s) => String(s || '').trim()).filter(Boolean);
  return [...new Set(opts.hasImage && visionPool.length ? [...visionPool, ...textChain] : textChain)];
}

/**
 * Extract reply text from either standard JSON or SSE (text/event-stream) chat completion payload.
 * @param {string} rawBody
 */
function extractChatCompletionText(rawBody) {
  const trimmed = String(rawBody || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:')) {
    let acc = '';
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const chunk = JSON.parse(payload);
        const part = chunk?.choices?.[0]?.delta?.content ?? chunk?.choices?.[0]?.message?.content ?? '';
        if (typeof part === 'string') acc += part;
      } catch {
        // Ignore malformed SSE keep-alive lines
      }
    }
    return acc.trim();
  }
  const json = JSON.parse(trimmed);
  const content = json?.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content.trim() : '';
}

/** Dynamically build allowed model options purely from environment variables (zero hardcoded private IDs). */
export function getConfiguredModels() {
  const listed = parseModelList(process.env.NINE_ROUTER_MODELS);
  const vision = parseModelList(process.env.NINE_ROUTER_VISION_MODELS);
  const defaults = [
    process.env.NINE_ROUTER_MODEL,
    ...FALLBACK_KEYS.map((_, i) => process.env[`NINE_ROUTER_FALLBACK_${i + 1}`]),
  ].map((s) => String(s || '').trim()).filter(Boolean);
  const merged = [...new Set([...defaults, ...listed, ...vision])];
  const visionSet = new Set(vision);
  return merged.map((id) => ({
    id,
    label: visionSet.has(id) ? `${id} (Vision Adapter)` : id,
    vision: visionSet.has(id),
  }));
}

function getDefaultSettings() {
  const configured = parseModelList(process.env.NINE_ROUTER_MODELS);
  const primary = String(process.env.NINE_ROUTER_MODEL || configured[0] || '').trim();
  const used = new Set(primary ? [primary] : []);
  /** @type {Record<string, string>} */
  const fallbacks = {};
  for (let i = 0; i < FALLBACK_KEYS.length; i++) {
    const key = FALLBACK_KEYS[i];
    const fromEnv = String(process.env[`NINE_ROUTER_FALLBACK_${i + 1}`] || '').trim();
    const val = fromEnv || configured.find((m) => !used.has(m)) || '';
    fallbacks[key] = val;
    if (val) used.add(val);
  }
  return {
    autopilot_primary: true,   // Auto-balas komentar utama (DEFAULT ON)
    autopilot_subreply: false, // Auto-balas pereply / sub-komentar (DEFAULT OFF)
    autopilot_ig: true,        // Aktif di Instagram Reels (DEFAULT ON)
    autopilot_tiktok: true,    // Aktif di TikTok Business (DEFAULT ON)
    autopilot_youtube: true,   // Aktif di YouTube Shorts (DEFAULT ON)
    autopilot_facebook: true,  // Aktif di Facebook Page Reels (DEFAULT ON)
    auto_love_primary: true,   // Auto-love (IG/TikTok) & Auto-like (Facebook) komentar utama (DEFAULT ON)
    xray_autopilot: true,      // Sub-Opsi B2: Auto-balas foto rontgen dgn guardrail klinis ketat (DEFAULT ON)
    xray_review_queue: true,   // Sub-Opsi B1: Simpan antrean Review 1-Klik / audit rontgen (DEFAULT ON)
    ocr_enricher: true,        // Jalankan tesseract_ocr_tool.py lokal sebagai enricher teks gambar (DEFAULT ON)
    discord_enabled: true,     // Master ON/OFF Notifikasi Discord Realtime (DEFAULT ON)
    discord_new_comment: true, // Notif komentar baru IG & TikTok
    discord_dm: true,          // Notif chat DM baru IG & TikTok
    discord_ai_reply: true,    // Notif balasan AI terkirim / review / error
    discord_post_events: true, // Notif video tayang / gagal tayang / akun terputus
    discord_red_flag: true,    // Alert khusus tanda bahaya klinis & foto rontgen
    comment_to_dm_enabled: false, // Comment-to-DM Funnel Otomatis IG (DEFAULT OFF sesuai permintaan user)
    comment_to_dm_keyword: 'FAKTA',
    comment_to_dm_message: 'Halo kak, terima kasih sudah berkomentar di @faktagigi.id. Ini info edukasi lengkapnya ya.',
    model: primary,
    fallback_1: fallbacks.fallback_1 || '',
    fallback_2: fallbacks.fallback_2 || '',
    fallback_3: fallbacks.fallback_3 || '',
    fallback_4: fallbacks.fallback_4 || '',
    fallback_5: fallbacks.fallback_5 || '',
    fallback_6: fallbacks.fallback_6 || '',
    fallback_7: fallbacks.fallback_7 || '',
    fallback_8: fallbacks.fallback_8 || '',
    fallback_9: fallbacks.fallback_9 || '',
    fallback_10: fallbacks.fallback_10 || '',
  };
}

/** @type {any} */
let _db = null;

/** @returns {any} */
export function getDb() {
  if (_db) return _db;
  const {DatabaseSync} = require('node:sqlite');
  fs.mkdirSync(path.dirname(DB_PATH), {recursive: true});
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS replies_log (
      comment_id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      comment_kind TEXT NOT NULL DEFAULT 'primary',
      parent_comment_id TEXT,
      category TEXT NOT NULL DEFAULT 'keluhan_tanya',
      author TEXT NOT NULL DEFAULT '',
      comment_text TEXT NOT NULL DEFAULT '',
      image_url TEXT,
      ocr_text TEXT,
      ai_reply TEXT,
      model_used TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      error_msg TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_replies_status ON replies_log(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_replies_post ON replies_log(post_id, comment_kind);
    CREATE TABLE IF NOT EXISTS liked_comments (
      comment_id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      status TEXT NOT NULL,
      error_msg TEXT,
      liked_at TEXT NOT NULL
    );
  `);
  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(getDefaultSettings())) {
    ins.run(k, String(v));
  }
  _db = db;
  return db;
}

/** @returns {ReturnType<typeof getDefaultSettings>} */
export function getSettings() {
  const db = getDb();
  const defs = getDefaultSettings();
  const rows = /** @type {Array<{key: string, value: string}>} */ (
    db.prepare('SELECT key, value FROM settings').all()
  );
  /** @type {Record<string, string>} */
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  return {
    autopilot_primary: map.autopilot_primary !== 'false',
    autopilot_subreply: map.autopilot_subreply === 'true',
    autopilot_ig: map.autopilot_ig !== 'false',
    autopilot_tiktok: map.autopilot_tiktok !== 'false',
    autopilot_youtube: map.autopilot_youtube !== 'false',
    autopilot_facebook: map.autopilot_facebook !== 'false',
    auto_love_primary: map.auto_love_primary !== 'false',
    xray_autopilot: map.xray_autopilot !== 'false',
    xray_review_queue: map.xray_review_queue !== 'false',
    ocr_enricher: map.ocr_enricher !== 'false',
    discord_enabled: map.discord_enabled !== 'false',
    discord_new_comment: map.discord_new_comment !== 'false',
    discord_dm: map.discord_dm !== 'false',
    discord_ai_reply: map.discord_ai_reply !== 'false',
    discord_post_events: map.discord_post_events !== 'false',
    discord_red_flag: map.discord_red_flag !== 'false',
    comment_to_dm_enabled: map.comment_to_dm_enabled === 'true',
    comment_to_dm_keyword: map.comment_to_dm_keyword || defs.comment_to_dm_keyword,
    comment_to_dm_message: map.comment_to_dm_message || defs.comment_to_dm_message,
    model: map.model || defs.model,
    fallback_1: map.fallback_1 || defs.fallback_1,
    fallback_2: map.fallback_2 || defs.fallback_2,
    fallback_3: map.fallback_3 || defs.fallback_3,
    fallback_4: map.fallback_4 || defs.fallback_4,
    fallback_5: map.fallback_5 || defs.fallback_5,
    fallback_6: map.fallback_6 || defs.fallback_6,
    fallback_7: map.fallback_7 || defs.fallback_7,
    fallback_8: map.fallback_8 || defs.fallback_8,
    fallback_9: map.fallback_9 || defs.fallback_9,
    fallback_10: map.fallback_10 || defs.fallback_10,
  };
}

/** @param {Record<string, any>} patch */
export function updateSettings(patch) {
  const db = getDb();
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const boolKeys = [
    'autopilot_primary', 'autopilot_subreply',
    'autopilot_ig', 'autopilot_tiktok', 'autopilot_youtube', 'autopilot_facebook',
    'auto_love_primary',
    'xray_autopilot', 'xray_review_queue', 'ocr_enricher',
    'discord_enabled', 'discord_new_comment', 'discord_dm',
    'discord_ai_reply', 'discord_post_events', 'discord_red_flag',
    'comment_to_dm_enabled',
  ];
  for (const k of boolKeys) {
    if (typeof patch[k] === 'boolean') up.run(k, String(patch[k]));
  }
  for (const mk of ['model', ...FALLBACK_KEYS]) {
    if (typeof patch[mk] === 'string' && patch[mk].trim()) {
      up.run(mk, patch[mk].trim().slice(0, 120));
    }
  }
  if (typeof patch.comment_to_dm_keyword === 'string') {
    up.run('comment_to_dm_keyword', patch.comment_to_dm_keyword.trim().slice(0, 60));
  }
  if (typeof patch.comment_to_dm_message === 'string') {
    up.run('comment_to_dm_message', patch.comment_to_dm_message.trim().slice(0, 600));
  }
  return getSettings();
}

export const MANDATORY_CTA = 'Jangan lupa follow faktagigi.id untuk konten edukasi selanjutnya kak.';

const EMOTE_ONLY_OPENERS = [
  'Makasih sudah mampir kak.',
  'Makasih sudah nonton sampai habis kak.',
  'Terima kasih sudah menyimak kak.',
  'Mantap kak, makasih sudah mampir.',
  'Salam sehat selalu kak, makasih sudah nonton.',
];

/**
 * Deterministic varied short CTA reply for emote-only / laugh / tag-only primary comments (0 LLM cost, 0 emoji).
 * @param {string} seed
 */
export function buildEmoteOnlyReply(seed) {
  let h = 0;
  const s = String(seed || '0');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  const opener = EMOTE_ONLY_OPENERS[h % EMOTE_ONLY_OPENERS.length];
  return `${opener} ${MANDATORY_CTA}`;
}

/**
 * Strip all Unicode emojis, emoticons, markdown & excess whitespace,
 * and guarantee the mandatory CTA appears cleanly once at the end.
 * @param {string} raw
 * @param {boolean} [appendCta]
 */
export function sanitizeReplyText(raw, appendCta = true) {
  let s = String(raw || '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\uFE0E\uFE0F\u200D\u20E3]/gu, '')
    .replace(/(?:[:;=]-?[)(DPp/|\\]|\^\^|<3)/g, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!appendCta) return s.slice(0, 340).trim();

  // Strip any partial/duplicate CTA the model wrote so server appends exact canonical CTA once
  s = s
    .replace(/\s*jangan lupa follow\s+@?faktagigi\.?id[\s\S]*$/i, '')
    .replace(/\s*follow\s+@?faktagigi\.?id[\s\S]*$/i, '')
    .trim();

  const maxBody = 250;
  if (s.length > maxBody) {
    const cut = s.slice(0, maxBody);
    const lastEnd = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('?'));
    s = lastEnd > 100 ? cut.slice(0, lastEnd + 1).trim() : cut.trim();
  }
  if (s && !/[.!?]$/.test(s)) s += '.';
  return s ? `${s} ${MANDATORY_CTA}` : MANDATORY_CTA;
}

/**
 * Classify comment into actionable dental-education category.
 * @param {{message?: string, imageUrl?: string | null, kind?: string}} input
 * @returns {'rontgen' | 'spam_tag' | 'pereply' | 'keluhan_tanya' | 'cerita'}
 */
export function classifyComment({message = '', imageUrl = null, kind = 'primary'}) {
  const text = String(message || '').trim();
  if (imageUrl && /^https:\/\//i.test(imageUrl)) return 'rontgen';

  // Strip emojis, punctuation, and @mentions to test if there is actual content
  const noEmoji = text.replace(/\p{Extended_Pictographic}/gu, '').replace(/[\uFE0E\uFE0F\u200D]/gu, '').trim();
  const noMentions = noEmoji.replace(/@[\w.]+/g, '').trim();
  const alnum = noMentions.replace(/[^a-zA-Z0-9]/g, '');
  if (alnum.length < 3 || /^(wkwk+|haha+|hehe+|hihi+|lol+|ok+|oke+|iya+|sip+|mantap+|gas+|wow+)$/i.test(alnum)) {
    return 'spam_tag';
  }

  if (kind === 'subreply') return 'pereply';

  if (
    /\?/.test(text) ||
    /\b(sakit|ngilu|cabut|bengkak|bolong|lubang|rontgen|rotgen|impaksi|operasi|op|dok|kak|kenapa|gimana|perlu|boleh|aman|sariawan|kering|darah|karang|scaling|psa|saluran|akar|saraf|goyang|miring|tambal|behel|crown|gusi|rahang|telinga|kepala|kaku|nyeri|obat|parah|hancur)\b/i.test(
      noEmoji,
    )
  ) {
    return 'keluhan_tanya';
  }

  return 'cerita';
}

/**
 * Run local tesseract_ocr_tool.py as parallel text enricher for X-ray labels / radiology reports / screenshots.
 * Never throws if tesseract binary is absent; returns clean text only when meaningful (>= 12 alnum chars).
 * @param {Buffer} buf
 * @param {string} ct
 * @returns {Promise<string>}
 */
export async function runTesseractOcr(buf, ct) {
  if (!fs.existsSync(OCR_SCRIPT)) return '';
  const ext = ct.includes('png') ? '.png' : ct.includes('webp') ? '.webp' : '.jpg';
  const tmpFile = path.join(os.tmpdir(), `fg-ocr-${crypto.randomBytes(6).toString('hex')}${ext}`);
  try {
    fs.writeFileSync(tmpFile, buf);
    const out = await new Promise((resolve) => {
      execFile(
        'python3',
        [OCR_SCRIPT, tmpFile, '--lang', 'ind+eng', '--psm', '6'],
        {timeout: 12000, maxBuffer: 512 * 1024},
        (err, stdout) => {
          if (err) { resolve(''); return; }
          resolve(String(stdout || ''));
        },
      );
    });
    const cleaned = String(out || '').replace(/\s+/g, ' ').trim();
    const alnumCount = cleaned.replace(/[^a-zA-Z0-9]/g, '').length;
    return alnumCount >= 12 ? cleaned.slice(0, 600) : '';
  } catch {
    return '';
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

/**
 * Generate a human, empathetic, concise, emote-free dental education reply via AI Gateway (Vision Adapter + OCR).
 * @param {{
 *   postCaption: string,
 *   platform: string,
 *   author: string,
 *   commentText: string,
 *   commentKind: 'primary' | 'subreply',
 *   parentCommentText?: string,
 *   parentAuthor?: string,
 *   imageUrl?: string | null,
 *   model?: string,
 *   useOcr?: boolean,
 * }} ctx
 */
export async function generateAiReply(ctx) {
  const baseUrl = String(process.env.NINE_ROUTER_BASE_URL || '').replace(/\/+$/, '');
  const apiKey = String(process.env.NINE_ROUTER_API_KEY || '').trim();
  if (!baseUrl || !apiKey) {
    throw new Error('Konfigurasi endpoint/API key AI belum diatur di Environment Variables');
  }

  const settings = getSettings();
  const defs = getDefaultSettings();
  const primaryModel = ctx.model || settings.model || defs.model;
  const envModels = parseModelList(process.env.NINE_ROUTER_MODELS);
  const visionPool = parseModelList(process.env.NINE_ROUTER_VISION_MODELS);

  let dataUri = '';
  let ocrText = '';
  if (ctx.imageUrl && /^https:\/\//i.test(ctx.imageUrl)) {
    try {
      const {buf, ct} = await fetchAndNormalizeImage(ctx.imageUrl);
      const mime = ct === 'image/png' || ct === 'image/webp' ? ct : 'image/jpeg';
      dataUri = `data:${mime};base64,${buf.toString('base64')}`;
      if (ctx.useOcr !== false && settings.ocr_enricher) {
        ocrText = await runTesseractOcr(buf, mime);
      }
    } catch {
      // Proceed gracefully with text-only context if CDN expired
    }
  }

  // Fallback chain: Primary -> Fallback 1..10 -> remaining *combo* models -> remaining NINE_ROUTER_MODELS
  const fallbackChain = buildAiFallbackChain({
    primaryModel,
    fallbacks: FALLBACK_KEYS.map((k) => settings[k] || defs[k]),
    envModels,
    visionModels: visionPool,
    hasImage: Boolean(dataUri),
  });
  if (!fallbackChain.length) {
    throw new Error('Daftar model AI belum diatur di Environment Variables');
  }

  const isSub = ctx.commentKind === 'subreply';
  const hasImg = Boolean(dataUri);
  const isRedFlag = /\b(demam|bengkak\s*(parah|gede|besar|pipi|leher)|susah\s*(telan|nelan|buka\s*mulut)|darah\s*(terus|ga\s*berhenti|tidak\s*berhenti)|nyeri\s*(parah|hebat|ga\s*bisa\s*tidur|tidak\s*bisa\s*tidur)|nanah|dry\s*socket)\b/i.test(
    ctx.commentText || '',
  );

  const systemPrompt = [
    'Kamu adalah admin edukasi kesehatan gigi @faktagigi.id di Instagram & TikTok.',
    'Gaya jawaban WAJIB: simpati, edukatif, ringkas, hangat, natural seperti manusia sungguhan (like a human).',
    'ATURAN WAJIB SISTEMATIS:',
    '1. STRUKTUR 3 LANGKAH: (a) 1 kalimat simpati/validasi natural sesuai isi komentar, (b) 1 kalimat edukasi inti berbasis bukti yang akurat & relevan, (c) tutup WAJIB persis dengan kalimat: "Jangan lupa follow faktagigi.id untuk konten edukasi selanjutnya kak."',
    '2. PANJANG: Bagian isi inti 1-2 kalimat singkat (100-220 karakter) ditambah CTA penutup wajib di akhir. Langsung ke inti, DILARANG membuka dengan "Terima kasih atas pertanyaannya", "Halo Kak", atau "Sebagai AI".',
    '3. NOL EMOTE & MARKDOWN: DILARANG memakai emoji, emotikon (:), ^^, <3), bold/markdown, atau tanda kutip pembungkus.',
    '4. LARANGAN MEDIS: DILARANG menyebut "ditinjau dokter gigi", dilarang memberi resep/dosis obat spesifik, dan dilarang memberi diagnosis pasti.',
    hasImg
      ? '5. GUARDRAIL FOTO RONTGEN: Jika terlihat foto rontgen gigi, akui secara empatik gambaran umumnya saja (misal gigi belakang tampak miring/berimpitan jika memang jelas terlihat) TANPA memvonis pasti "wajib cabut", "pasti aman", atau "kena saraf". Jelaskan singkat keputusan pasti perlu evaluasi rontgen asli dan pemeriksaan langsung dokter gigi/Sp.BM.'
      : isRedFlag
        ? '5. TRIASE TANDA BAHAYA: Komentar menunjukkan keluhan akut/berat. Validasi rasa sakitnya, tegaskan ini sebaiknya tidak ditunggu sembuh sendiri, dan anjurkan segera periksa langsung ke dokter gigi atau IGD terdekat.'
        : '5. KONTEN EDUKASI: Berikan 1 poin edukasi berbasis bukti yang nyambung ke topik video & komentar, lalu anjurkan kontrol dokter gigi bila keluhan menetap.',
    isSub
      ? '6. KONTEKS PEREPLY (SUB-KOMENTAR): Tanggapi pernyataan pereply secara sopan dan suportif. Jika pereply memberi anggapan kurang tepat, luruskan lembut dan edukatif tanpa menyerang.'
      : '6. KONTEKS KOMENTAR UTAMA: Tanggapi langsung keluhan atau cerita audiens dengan hangat.',
  ].join('\n');

  const textLines = [
    `Platform: ${ctx.platform}`,
    `Topik/Caption Video: ${String(ctx.postCaption || '').replace(/\s+/g, ' ').slice(0, 420)}`,
    isSub && ctx.parentCommentText
      ? `Komentar Utama (@${ctx.parentAuthor || 'user'}): ${ctx.parentCommentText.slice(0, 260)}`
      : '',
    `${isSub ? 'Sub-komentar (Pereply)' : 'Komentar Utama'} dari @${ctx.author || 'user'}: ${ctx.commentText || '(hanya melampirkan foto)'}`,
    ocrText ? `Teks OCR terdeteksi pada gambar: ${ocrText}` : '',
    'Tulis HANYA teks balasan final (tanpa awalan, tanpa emoji, tanpa tanda kutip):',
  ].filter(Boolean).join('\n');

  /** @type {any} */
  const userContent = dataUri
    ? [
        {type: 'text', text: textLines},
        {type: 'image_url', image_url: {url: dataUri}},
      ]
    : textLines;

  const perModelTimeoutMs = Math.max(5000, Number(process.env.NINE_ROUTER_TIMEOUT_MS) || 15000);
  /** @type {string[]} */
  const errors = [];
  for (const model of fallbackChain) {
    try {
      /** @type {Record<string, any>} */
      const reqBody = {
        model,
        stream: false,
        max_tokens: 260,
        messages: [
          {role: 'system', content: systemPrompt},
          {role: 'user', content: userContent},
        ],
      };
      if (supportsTemperature(model)) reqBody.temperature = 0.55;
      const resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        signal: AbortSignal.timeout(perModelTimeoutMs),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(reqBody),
      });
      if (!resp.ok) {
        const errBody = (await resp.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120);
        errors.push(`${model} HTTP ${resp.status}: ${errBody}`);
        continue;
      }
      const rawBody = await resp.text();
      const rawReply = extractChatCompletionText(rawBody);
      const clean = sanitizeReplyText(rawReply);
      if (clean.length >= 12 && clean !== MANDATORY_CTA) {
        return {reply: clean, modelUsed: model, ocrText, usedVision: Boolean(dataUri)};
      }
      errors.push(`${model}: balasan kosong/terlalu pendek`);
    } catch (e) {
      errors.push(`${model}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const summary = errors.length ? errors.join(' | ').slice(0, 600) : 'Tidak ada model yang merespons';
  throw new Error(`Semua model AI gagal (${summary})`);
}

/**
 * Fetch ALL pages of comments for a post via cursor pagination.
 * @param {string} postId
 * @param {string} accountId
 */
export async function fetchAllPostComments(postId, accountId) {
  /** @type {any[]} */
  const all = [];
  let cursor = null;
  for (let page = 0; page < 6; page++) {
    /** @type {Record<string, any>} */
    const args = {post_id: postId, account_id: accountId, limit: 40, view: 'full'};
    if (cursor) args.cursor = cursor;
    const res = await callZernioMcp('comments_get_inbox_post_comments', args);
    const list = Array.isArray(res?.comments) ? res.comments : Array.isArray(res?.data) ? res.data : [];
    for (const c of list) {
      if (!all.some((x) => x.id === c.id)) all.push(c);
    }
    const nextCursor = res?.pagination?.cursor || res?.pagination?.nextCursor || null;
    if (!nextCursor || !res?.pagination?.hasMore || list.length === 0) break;
    cursor = nextCursor;
  }
  return all;
}

/** @param {any} c */
function isOwnerComment(c) {
  const u = String(c?.from?.username || c?.from?.name || '');
  return Boolean(c?.from?.isOwner || /faktagigi/i.test(u));
}

/** @param {any} c */
function hasOwnerReplyOnThread(c) {
  if (isOwnerComment(c)) return true;
  return Array.isArray(c?.replies) && c.replies.some((/** @type {any} */ r) => isOwnerComment(r));
}

/**
 * Like/Love a primary comment via official Zernio API:
 * - TikTok Business & Instagram (Facebook Login): Love/Like
 * - Facebook Page: Like (jempol) via secondary Zernio workspace
 * - YouTube: unsupported by YouTube API (skipped cleanly)
 * Graceful & non-blocking: records unsupported errors cleanly without failing replies.
 * @param {{postId: string, accountId: string, commentId: string, platform: string}} target
 */
export async function likePrimaryComment(target) {
  const plat = String(target.platform || '').toLowerCase();
  if (plat === 'youtube') {
    return {action: 'unsupported', error: 'youtube tidak mendukung API like komentar'};
  }
  const db = getDb();
  const existing = /** @type {{status: string} | undefined} */ (
    db.prepare('SELECT status FROM liked_comments WHERE comment_id = ?').get(target.commentId)
  );
  if (existing && existing.status === 'liked') return {action: 'already_liked'};

  const now = new Date().toISOString();
  const save = db.prepare(`
    INSERT INTO liked_comments (comment_id, post_id, account_id, platform, status, error_msg, liked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(comment_id) DO UPDATE SET status=excluded.status, error_msg=excluded.error_msg, liked_at=excluded.liked_at
  `);
  try {
    /** @type {Record<string, any>} */
    const mcpArgs = {
      post_id: target.postId,
      account_id: target.accountId,
      comment_id: target.commentId,
    };
    if (plat === 'facebook') mcpArgs.workspace = 'ytb_fb';
    await callZernioMcp('comments_like_inbox_comment', mcpArgs);
    save.run(target.commentId, target.postId, target.accountId, target.platform, 'liked', null, now);
    return {action: 'liked'};
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isUnsupported = /facebook_login|PLATFORM_LIMITATION|not_supported|403|400/i.test(msg);
    save.run(
      target.commentId, target.postId, target.accountId, target.platform,
      isUnsupported ? 'unsupported' : 'error', msg.slice(0, 260), now,
    );
    return {action: isUnsupported ? 'unsupported' : 'error', error: msg};
  }
}

/** Background Love-All job state (single runner at a time). */
export const loveState = {
  running: false,
  startedAt: '',
  finishedAt: '',
  scannedPosts: 0,
  totalCandidates: 0,
  processed: 0,
  liked: 0,
  skipped: 0,
  unsupported: 0,
  errors: 0,
  lastItem: '',
};

/**
 * Scan all commented posts (IG + TikTok) and Love every unliked primary comment one-by-one.
 * @param {{delayMs?: number, postIdFilter?: string}} [opts]
 */
export async function runLoveAllPrimaryComments(opts = {}) {
  if (loveState.running) return {started: false, state: loveState};
  loveState.running = true;
  loveState.startedAt = new Date().toISOString();
  loveState.finishedAt = '';
  loveState.scannedPosts = 0;
  loveState.totalCandidates = 0;
  loveState.processed = 0;
  loveState.liked = 0;
  loveState.skipped = 0;
  loveState.unsupported = 0;
  loveState.errors = 0;
  loveState.lastItem = 'Memuat daftar konten…';

  const delayMs = Math.max(800, Number(opts.delayMs) || 1200);
  try {
    const postsRes = await callZernioMcp('comments_list_inbox_comments', {
      limit: 50,
      sort_by: 'comments',
      sort_order: 'desc',
      view: 'full',
    });
    const posts = (Array.isArray(postsRes?.data) ? postsRes.data : Array.isArray(postsRes) ? postsRes : [])
      .filter((/** @type {any} */ p) => (
        (p.commentCount || 0) > 0 &&
        String(p.platform || '').toLowerCase() !== 'youtube' &&
        (!opts.postIdFilter || p.id === opts.postIdFilter)
      ));

    /** @type {Array<{postId: string, accountId: string, commentId: string, platform: string, author: string}>} */
    const queue = [];
    for (const post of posts) {
      loveState.scannedPosts += 1;
      const comments = await fetchAllPostComments(post.id, post.accountId);
      for (const c of comments) {
        if (isOwnerComment(c)) continue;
        if (c.isLiked || c.liked) continue;
        queue.push({
          postId: String(post.id),
          accountId: String(post.accountId),
          commentId: String(c.id),
          platform: String(post.platform || 'tiktok'),
          author: String(c.from?.username || c.from?.name || 'pengguna'),
        });
      }
    }
    loveState.totalCandidates = queue.length;
    for (const item of queue) {
      loveState.lastItem = `@${item.author} (${item.platform})`;
      const r = await likePrimaryComment(item);
      loveState.processed += 1;
      if (r.action === 'liked') {
        loveState.liked += 1;
        await sleep(delayMs);
      } else if (r.action === 'already_liked') {
        loveState.skipped += 1;
      } else if (r.action === 'unsupported') {
        loveState.unsupported += 1;
      } else {
        loveState.errors += 1;
        await sleep(600);
      }
    }
  } catch (err) {
    loveState.errors += 1;
    loveState.lastItem = 'Error: ' + (err instanceof Error ? err.message : String(err));
  } finally {
    loveState.running = false;
    loveState.finishedAt = new Date().toISOString();
  }
  return {started: true, state: loveState};
}

/**
 * Process a single comment (from webhook or backfill) respecting all ON/OFF toggles & SQLite dedup.
 * @param {{
 *   commentId: string,
 *   postId: string,
 *   accountId: string,
 *   platform: string,
 *   postCaption: string,
 *   commentKind: 'primary' | 'subreply',
 *   parentCommentId?: string | null,
 *   parentCommentText?: string,
 *   parentAuthor?: string,
 *   author: string,
 *   commentText: string,
 *   imageUrl?: string | null,
 *   forceSend?: boolean,
 * }} item
 */
export async function processCommentAutopilot(item) {
  const db = getDb();
  const settings = getSettings();
  const now = new Date().toISOString();

  // Dedup check: never reply twice to the same comment_id
  const existing = /** @type {{status: string, ai_reply: string} | undefined} */ (
    db.prepare('SELECT status, ai_reply FROM replies_log WHERE comment_id = ?').get(item.commentId)
  );
  if (existing && (existing.status === 'sent' || existing.status === 'skipped')) {
    return {action: 'already_handled', status: existing.status};
  }

  // Auto-Love primary comment (non-blocking; works on TikTok Business and IG Facebook Login)
  let loveOutcome = 'off';
  if (item.commentKind === 'primary' && settings.auto_love_primary) {
    const lr = await likePrimaryComment({
      postId: item.postId,
      accountId: item.accountId,
      commentId: item.commentId,
      platform: item.platform,
    }).catch(() => ({action: 'error'}));
    loveOutcome = lr.action || 'error';
  }

  // Respect per-platform toggles (IG / TikTok / YouTube / Facebook)
  const platKey = String(item.platform || '').toLowerCase();
  if (!item.forceSend) {
    if (platKey === 'instagram' && !settings.autopilot_ig) return {action: 'toggle_off', reason: 'autopilot_ig OFF'};
    if (platKey === 'tiktok' && !settings.autopilot_tiktok) return {action: 'toggle_off', reason: 'autopilot_tiktok OFF'};
    if (platKey === 'youtube' && !settings.autopilot_youtube) return {action: 'toggle_off', reason: 'autopilot_youtube OFF'};
    if (platKey === 'facebook' && !settings.autopilot_facebook) return {action: 'toggle_off', reason: 'autopilot_facebook OFF'};
  }

  // Respect primary vs subreply toggles
  if (item.commentKind === 'primary' && !settings.autopilot_primary && !item.forceSend) {
    return {action: 'toggle_off', reason: 'autopilot_primary OFF'};
  }
  if (item.commentKind === 'subreply' && !settings.autopilot_subreply && !item.forceSend) {
    return {action: 'toggle_off', reason: 'autopilot_subreply OFF'};
  }

  const category = classifyComment({
    message: item.commentText,
    imageUrl: item.imageUrl,
    kind: item.commentKind,
  });

  const upsert = db.prepare(`
    INSERT INTO replies_log (
      comment_id, post_id, account_id, platform, comment_kind, parent_comment_id,
      category, author, comment_text, image_url, ocr_text, ai_reply, model_used,
      status, error_msg, created_at, sent_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(comment_id) DO UPDATE SET
      category=excluded.category, ocr_text=excluded.ocr_text, ai_reply=excluded.ai_reply,
      model_used=excluded.model_used, status=excluded.status, error_msg=excluded.error_msg,
      sent_at=COALESCE(excluded.sent_at, replies_log.sent_at)
  `);

  // Emote-only / laugh / tag-only primary comments: reply with concise warm follow CTA (no awkward dental lecture, 0 LLM cost)
  if (category === 'spam_tag') {
    const emoteReply = buildEmoteOnlyReply(item.commentId);
    const replyTargetId = item.commentKind === 'subreply' && item.parentCommentId
      ? item.parentCommentId
      : item.commentId;
    const msgToSend = item.commentKind === 'subreply' && item.author
      ? `@${item.author.replace(/^@/, '')} ${emoteReply}`
      : emoteReply;
    try {
      await callZernioMcp('comments_reply_to_inbox_post', {
        post_id: item.postId,
        account_id: item.accountId,
        comment_id: replyTargetId,
        message: msgToSend,
        idempotency_key: `fg-emote-${item.commentId}`,
      });
      const sentAt = new Date().toISOString();
      upsert.run(
        item.commentId, item.postId, item.accountId, item.platform, item.commentKind,
        item.parentCommentId || null, category, item.author, item.commentText, item.imageUrl || null,
        '', msgToSend, 'cta-emote-fast', 'sent', null, now, sentAt,
      );
      if (settings.discord_enabled && settings.discord_ai_reply) {
        sendDiscordEmbed({
          title: `Balasan CTA Otomatis Terkirim (${item.platform.toUpperCase()})`,
          color: DISCORD_COLORS.ai_reply_sent,
          fields: [
            {name: 'Pengirim', value: `@${item.author || 'user'} (${item.commentKind})`, inline: true},
            {name: 'Kategori', value: `Emote/Tag · ${platKey === 'facebook' ? 'Auto-Like' : 'Auto-Love'}: ` + loveOutcome, inline: true},
            {name: 'Komentar', value: item.commentText || '(emote)'},
            {name: 'Balasan Terkirim', value: msgToSend},
          ],
        }).catch(() => {});
      }
      return {action: 'sent', category, reply: msgToSend, modelUsed: 'cta-emote-fast'};
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      upsert.run(
        item.commentId, item.postId, item.accountId, item.platform, item.commentKind,
        item.parentCommentId || null, category, item.author, item.commentText, item.imageUrl || null,
        '', msgToSend, 'cta-emote-fast', 'error', errMsg.slice(0, 300), now, null,
      );
      return {action: 'error', category, error: errMsg};
    }
  }

  const isXray = category === 'rontgen';

  try {
    const ai = await generateAiReply({
      postCaption: item.postCaption,
      platform: item.platform,
      author: item.author,
      commentText: item.commentText,
      commentKind: item.commentKind,
      parentCommentText: item.parentCommentText,
      parentAuthor: item.parentAuthor,
      imageUrl: item.imageUrl,
    });

    // Sub-Opsi B1 vs B2 logic:
    // - If photo/X-ray AND xray_autopilot is OFF -> queue for 1-click Review (B1)
    // - If photo/X-ray AND xray_autopilot is ON -> send automatically with strict clinical guardrail (B2)
    //   and record cleanly in replies_log (visible in Audit/Review panel when xray_review_queue is ON)
    const shouldAutoSend = !isXray || settings.xray_autopilot || Boolean(item.forceSend);
    if (!shouldAutoSend) {
      upsert.run(
        item.commentId, item.postId, item.accountId, item.platform, item.commentKind,
        item.parentCommentId || null, category, item.author, item.commentText, item.imageUrl || null,
        ai.ocrText, ai.reply, ai.modelUsed, 'review', null, now, null,
      );
      if (settings.discord_enabled && (settings.discord_ai_reply || settings.discord_red_flag)) {
        sendDiscordEmbed({
          title: `Antrean Review 1-Klik (${item.platform.toUpperCase()})`,
          color: DISCORD_COLORS.ai_review,
          fields: [
            {name: 'Pengirim', value: `@${item.author || 'user'}`, inline: true},
            {name: 'Kategori', value: category, inline: true},
            {name: 'Komentar', value: item.commentText || '(foto rontgen)'},
            {name: 'Draft AI (Menunggu Approve)', value: ai.reply},
          ],
        }).catch(() => {});
      }
      return {action: 'queued_review', category, reply: ai.reply, modelUsed: ai.modelUsed};
    }

    // Send reply to Zernio with deterministic Idempotency-Key (never double-posts!)
    const replyTargetId = item.commentKind === 'subreply' && item.parentCommentId
      ? item.parentCommentId
      : item.commentId;
    const messageToSend = item.commentKind === 'subreply' && item.author
      ? `@${item.author.replace(/^@/, '')} ${ai.reply}`
      : ai.reply;

    await callZernioMcp('comments_reply_to_inbox_post', {
      post_id: item.postId,
      account_id: item.accountId,
      comment_id: replyTargetId,
      message: messageToSend,
      idempotency_key: `fg-auto-${item.commentId}`,
    });

    const sentAt = new Date().toISOString();
    upsert.run(
      item.commentId, item.postId, item.accountId, item.platform, item.commentKind,
      item.parentCommentId || null, category, item.author, item.commentText, item.imageUrl || null,
      ai.ocrText, messageToSend, ai.modelUsed, 'sent', null, now, sentAt,
    );
    if (settings.discord_enabled && settings.discord_ai_reply) {
      sendDiscordEmbed({
        title: `Balasan AI Terkirim (${item.platform.toUpperCase()})`,
        color: isXray ? DISCORD_COLORS.ai_review : DISCORD_COLORS.ai_reply_sent,
        fields: [
          {name: 'Pengirim', value: `@${item.author || 'user'} (${item.commentKind})`, inline: true},
          {name: 'Kategori & Model', value: `${category} · ${ai.modelUsed}${ai.usedVision ? ' (Vision)' : ''}`, inline: true},
          {name: platKey === 'facebook' ? 'Auto-Like' : 'Auto-Love', value: loveOutcome, inline: true},
          {name: 'Komentar Asli', value: item.commentText || '(lampiran gambar)'},
          {name: 'Balasan AI', value: messageToSend},
        ],
      }).catch(() => {});
    }
    return {action: 'sent', category, reply: messageToSend, modelUsed: ai.modelUsed};
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    upsert.run(
      item.commentId, item.postId, item.accountId, item.platform, item.commentKind,
      item.parentCommentId || null, category, item.author, item.commentText, item.imageUrl || null,
      '', '', '', 'error', errMsg.slice(0, 300), now, null,
    );
    if (settings.discord_enabled && settings.discord_ai_reply) {
      sendDiscordEmbed({
        title: `Gagal Balas AI (${item.platform.toUpperCase()})`,
        color: DISCORD_COLORS.alert_error,
        fields: [
          {name: 'Pengirim', value: `@${item.author || 'user'}`, inline: true},
          {name: 'Error', value: errMsg.slice(0, 400)},
        ],
      }).catch(() => {});
    }
    return {action: 'error', category, error: errMsg};
  }
}

/** Background backfill job state (single runner at a time). */
export const backfillState = {
  running: false,
  startedAt: '',
  finishedAt: '',
  scannedPosts: 0,
  totalCandidates: 0,
  processed: 0,
  sent: 0,
  review: 0,
  skipped: 0,
  errors: 0,
  lastItem: '',
};

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Scan all commented posts across IG + TikTok and auto-reply every unanswered comment one-by-one.
 * @param {{includeSubreplies?: boolean, delayMs?: number, postIdFilter?: string}} [opts]
 */
export async function runBackfillAllUnanswered(opts = {}) {
  if (backfillState.running) return {started: false, state: backfillState};
  backfillState.running = true;
  backfillState.startedAt = new Date().toISOString();
  backfillState.finishedAt = '';
  backfillState.scannedPosts = 0;
  backfillState.totalCandidates = 0;
  backfillState.processed = 0;
  backfillState.sent = 0;
  backfillState.review = 0;
  backfillState.skipped = 0;
  backfillState.errors = 0;
  backfillState.lastItem = 'Memuat daftar konten…';

  const settings = getSettings();
  const includeSubs = opts.includeSubreplies ?? settings.autopilot_subreply;
  const delayMs = Math.max(1200, Number(opts.delayMs) || 2600);

  try {
    const postsRes = await callZernioMcp('comments_list_inbox_comments', {
      limit: 50,
      sort_by: 'comments',
      sort_order: 'desc',
      view: 'full',
    });
    const posts = (Array.isArray(postsRes?.data) ? postsRes.data : Array.isArray(postsRes) ? postsRes : [])
      .filter((/** @type {any} */ p) => (p.commentCount || 0) > 0 && (!opts.postIdFilter || p.id === opts.postIdFilter));

    /** @type {Array<Parameters<typeof processCommentAutopilot>[0]>} */
    const queue = [];

    for (const post of posts) {
      backfillState.scannedPosts += 1;
      const comments = await fetchAllPostComments(post.id, post.accountId);
      for (const c of comments) {
        if (c.canReply === false || isOwnerComment(c)) continue;
        const author = c.from?.username || c.from?.name || 'pengguna';
        if (!hasOwnerReplyOnThread(c)) {
          queue.push({
            commentId: String(c.id),
            postId: String(post.id),
            accountId: String(post.accountId),
            platform: String(post.platform || 'tiktok'),
            postCaption: String(post.content || ''),
            commentKind: 'primary',
            author,
            commentText: String(c.message || ''),
            imageUrl: c.attachment?.imageUrl || null,
          });
        }
        if (includeSubs && Array.isArray(c.replies)) {
          for (const r of c.replies) {
            if (isOwnerComment(r)) continue;
            const rAuthor = r.from?.username || r.from?.name || 'pengguna';
            // Skip if owner already replied mentioning this sub-replier
            const alreadyMentioned = c.replies.some(
              (/** @type {any} */ x) => isOwnerComment(x) && String(x.message || '').toLowerCase().includes('@' + rAuthor.toLowerCase()),
            );
            if (alreadyMentioned) continue;
            queue.push({
              commentId: String(r.id),
              postId: String(post.id),
              accountId: String(post.accountId),
              platform: String(post.platform || 'tiktok'),
              postCaption: String(post.content || ''),
              commentKind: 'subreply',
              parentCommentId: String(c.id),
              parentCommentText: String(c.message || ''),
              parentAuthor: author,
              author: rAuthor,
              commentText: String(r.message || ''),
              imageUrl: r.attachment?.imageUrl || null,
            });
          }
        }
      }
    }

    backfillState.totalCandidates = queue.length;

    for (const item of queue) {
      backfillState.lastItem = `@${item.author} (${item.platform})`;
      const res = await processCommentAutopilot(item);
      backfillState.processed += 1;
      if (res.action === 'sent') {
        backfillState.sent += 1;
        await sleep(delayMs);
      } else if (res.action === 'queued_review') {
        backfillState.review += 1;
      } else if (res.action === 'skipped' || res.action === 'already_handled' || res.action === 'toggle_off') {
        backfillState.skipped += 1;
      } else {
        backfillState.errors += 1;
        await sleep(1000);
      }
    }
  } catch (err) {
    backfillState.errors += 1;
    backfillState.lastItem = 'Error: ' + (err instanceof Error ? err.message : String(err));
  } finally {
    backfillState.running = false;
    backfillState.finishedAt = new Date().toISOString();
  }
  return {started: true, state: backfillState};
}

/**
 * Verify optional HMAC-SHA256 webhook signature from Zernio.
 * @param {string} rawBody
 * @param {string} sigHeader
 */
function verifyWebhookSignature(rawBody, sigHeader) {
  const secret = String(process.env.ZERNIO_WEBHOOK_SECRET || '').trim();
  if (!secret) return true;
  if (!sigHeader) return false;
  const cleanSig = sigHeader.replace(/^sha256=/i, '').trim();
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(cleanSig, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}

/**
 * Resolve exact commenter username, owner status, and parent comment author from Zernio when webhook omits them.
 * @param {string} postId
 * @param {string} accountId
 * @param {string} commentId
 * @param {string | null} parentId
 * @param {string} fallbackAuthor
 */
async function resolveCommentMeta(postId, accountId, commentId, parentId, fallbackAuthor) {
  let author = String(fallbackAuthor || '').replace(/^@/, '').trim();
  let isOwner = /faktagigi/i.test(author);
  let parentAuthor = '';
  let postCaption = '';

  const needsLookup = !author || /^(user|pengguna|unknown)$/i.test(author) || Boolean(parentId);
  if (!needsLookup || !postId || !accountId) {
    return {author: author || 'pengguna', isOwner, parentAuthor, postCaption};
  }
  try {
    const res = await callZernioMcp('comments_get_inbox_post_comments', {
      post_id: postId,
      account_id: accountId,
      limit: 50,
      view: 'full',
    });
    const list = Array.isArray(res?.comments) ? res.comments : Array.isArray(res?.data) ? res.data : [];
    for (const c of list) {
      const cAuthor = String(c?.from?.username || c?.from?.name || c?.author?.username || c?.author?.name || '').replace(/^@/, '').trim();
      if (String(c.id) === String(commentId)) {
        if (cAuthor) author = cAuthor;
        if (c?.from?.isOwner || /faktagigi/i.test(author)) isOwner = true;
      }
      if (parentId && String(c.id) === String(parentId) && cAuthor) {
        parentAuthor = cAuthor;
      }
      if (Array.isArray(c.replies)) {
        for (const r of c.replies) {
          if (String(r.id) === String(commentId)) {
            const rAuthor = String(r?.from?.username || r?.from?.name || r?.author?.username || r?.author?.name || '').replace(/^@/, '').trim();
            if (rAuthor) author = rAuthor;
            if (r?.from?.isOwner || /faktagigi/i.test(author)) isOwner = true;
            if (cAuthor && !parentAuthor) parentAuthor = cAuthor;
          }
        }
      }
    }
  } catch {}
  return {author: author || 'pengguna', isOwner, parentAuthor, postCaption};
}

/**
 * Resolve DM sender username/name from Zernio conversations if webhook omits senderName.
 * @param {string} convId
 * @param {string} fallbackName
 */
async function resolveDmSender(convId, fallbackName) {
  const clean = String(fallbackName || '').replace(/^@/, '').trim();
  if (clean && !/^(user|pengguna|unknown)$/i.test(clean)) return clean;
  if (!convId) return clean || 'pengguna';
  try {
    const res = await callZernioMcp('messages_list_inbox_conversations', {limit: 25, sort_order: 'desc'});
    const list = Array.isArray(res?.data) ? res.data : Array.isArray(res?.conversations) ? res.conversations : [];
    const hit = list.find((/** @type {any} */ c) => String(c.id || c._id || c.conversationId) === String(convId));
    const resolved = String(hit?.participantUsername || hit?.participantName || hit?.participant?.username || hit?.participant?.name || '').replace(/^@/, '').trim();
    if (resolved) return resolved;
  } catch {}
  return clean || 'pengguna';
}

/**
 * Zernio 24/7 Webhook Receiver (`POST /api/webhook/zernio`).
 * @param {any} req
 * @param {any} res
 */
export async function webhookHandler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') {
    res.status(200).json({ok: true});
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({error: 'Method not allowed'});
    return;
  }

  const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
  const sig = String(
    req.headers?.['x-zernio-signature'] ||
    req.headers?.['x-webhook-signature'] ||
    req.headers?.['x-hub-signature-256'] || '',
  );
  if (!verifyWebhookSignature(rawBody, sig)) {
    res.status(401).json({error: 'Invalid webhook signature'});
    return;
  }

  /** @type {any} */
  let payload = {};
  try {
    payload = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  } catch {
    res.status(400).json({error: 'Invalid JSON'});
    return;
  }

  const event = String(payload.event || payload.type || '');
  if (event === 'webhook.test' || event === 'ping') {
    res.status(200).json({ok: true, pong: true});
    return;
  }

  const d = payload.data || payload;
  const settings = getSettings();

  // 1. DM / Chat Masuk (message.received)
  if (event === 'message.received' || event === 'inbox.message.received') {
    res.status(200).json({ok: true, received: true, event});
    const msg = d.message || d;
    const sender = d.sender || msg.sender || {};
    const convId = String(d.conversationId || msg.conversationId || d.conversation?.id || '');
    const rawSender = String(
      sender.username || sender.displayName || sender.name ||
      msg.senderName || d.senderName || d.from?.username || d.from?.name ||
      d.participant?.username || d.participant?.name || '',
    );
    const isOutbound = Boolean(msg.direction === 'outbound' || msg.direction === 'outgoing' || msg.isFromOwner || /faktagigi/i.test(rawSender));
    if (settings.discord_enabled && settings.discord_dm) {
      const plat = String(d.platform || msg.platform || d.conversation?.platform || 'instagram').toUpperCase();
      const text = String(msg.text || msg.message || msg.body || msg.content || '(lampiran media/stiker)');
      resolveDmSender(convId, rawSender).then((resolvedName) => {
        sendDiscordEmbed({
          title: isOutbound ? `Balasan DM Admin (${plat})` : `Chat DM Baru (${plat})`,
          color: isOutbound ? DISCORD_COLORS.ai_reply_sent : DISCORD_COLORS.dm_received,
          fields: [
            {name: 'Pengirim', value: isOutbound ? '@faktagigi.id (Admin)' : `@${resolvedName}`, inline: true},
            {name: 'Platform', value: plat, inline: true},
            {name: isOutbound ? 'Balasan Admin' : 'Isi Pesan DM', value: text},
          ],
        }).catch(() => {});
      }).catch(() => {});
    }
    return;
  }

  // 2. Video Tayang / Gagal Tayang / Akun Putus
  if (event === 'post.published' || event === 'post.failed' || event === 'post.partial' || event === 'account.disconnected') {
    res.status(200).json({ok: true, received: true, event});
    if (settings.discord_enabled && settings.discord_post_events) {
      const isErr = event !== 'post.published';
      const titleMap = {
        'post.published': 'Video Berhasil Tayang',
        'post.failed': 'ALERT: Jadwal Video Gagal Tayang',
        'post.partial': 'ALERT: Video Sebagian Gagal Tayang',
        'account.disconnected': 'ALERT: Akun Sosial Media Terputus',
      };
      const postObj = d.post || d;
      const platUrl = String(postObj.platformPostUrl || postObj.url || d.platforms?.[0]?.platformPostUrl || '');
      sendDiscordEmbed({
        title: titleMap[event] || event,
        description: String(postObj.title || postObj.content || d.reason || d.error || '').slice(0, 320),
        color: isErr ? DISCORD_COLORS.alert_error : DISCORD_COLORS.post_published,
        url: platUrl,
        fields: [
          {name: 'Event', value: event, inline: true},
          ...(d.platform ? [{name: 'Platform', value: String(d.platform).toUpperCase(), inline: true}] : []),
          ...(d.error || d.errorMessage ? [{name: 'Detail Error', value: String(d.error || d.errorMessage).slice(0, 350)}] : []),
        ],
      }).catch(() => {});
    }
    return;
  }

  // 3. Komentar Baru (comment.received)
  const comment = d.comment || d;
  const post = d.post || {};
  const commentId = String(comment.id || comment.commentId || d.commentId || '');
  const postId = String(post.id || d.postId || comment.postId || '');
  const accountId = String(d.accountId || d.account?.id || post.accountId || '');
  const platform = String(d.platform || post.platform || comment.platform || 'instagram');
  const rawAuthor = String(
    comment.author?.username || comment.author?.handle || comment.authorUsername || comment.username ||
    comment.from?.username || comment.from?.displayName || comment.from?.name ||
    comment.author?.name || comment.authorName || d.author?.username || d.sender?.username || '',
  );
  const message = String(comment.text || comment.message || '');
  const parentId = comment.parentId || comment.parentCommentId || d.parentCommentId || null;
  const imageUrl = comment.attachment?.imageUrl || comment.imageUrl || d.imageUrl || null;

  // Respond 200 immediately so Zernio never times out, then resolve real username + notify Discord + process autopilot
  res.status(200).json({ok: true, received: true, event, commentId});

  if (!commentId || !postId || !accountId) return;

  (async () => {
    const meta = await resolveCommentMeta(postId, accountId, commentId, parentId ? String(parentId) : null, rawAuthor);
    const author = meta.author;
    const isOwner = Boolean(meta.isOwner || comment.from?.isOwner || comment.author?.isOwner || /faktagigi/i.test(author));
    const platUpper = platform.toUpperCase();

    // If admin/owner replied manually, notify Discord cleanly with real @faktagigi.id label and DO NOT run AI autopilot on ourselves!
    if (isOwner) {
      if (settings.discord_enabled && settings.discord_new_comment) {
        await sendDiscordEmbed({
          title: `Balasan Admin Manual (${platUpper})`,
          color: DISCORD_COLORS.ai_reply_sent,
          fields: [
            {name: 'Pengirim', value: `@${author} (Admin Manual)`, inline: true},
            ...(meta.parentAuthor ? [{name: 'Membalas ke', value: `@${meta.parentAuthor}`, inline: true}] : []),
            {name: 'Tipe', value: parentId ? 'Balasan Komentar' : 'Komentar Baru', inline: true},
            {name: 'Isi Balasan', value: message || '(lampiran)'},
          ],
        }).catch(() => {});
      }
      return;
    }

    const isRedFlag = /\b(demam|bengkak\s*(parah|gede|besar|pipi|leher)|susah\s*(telan|nelan|buka\s*mulut)|darah\s*(terus|ga\s*berhenti|tidak\s*berhenti)|nyeri\s*(parah|hebat|ga\s*bisa\s*tidur|tidak\s*bisa\s*tidur)|nanah|dry\s*socket)\b/i.test(message);
    const cat = classifyComment({message, imageUrl: imageUrl ? String(imageUrl) : null, kind: parentId ? 'subreply' : 'primary'});

    if (settings.discord_enabled && (settings.discord_new_comment || (settings.discord_red_flag && (isRedFlag || cat === 'rontgen')))) {
      const title = isRedFlag
        ? `ALERT KLINIS: Komentar Akut (${platUpper})`
        : cat === 'rontgen'
          ? `Komentar + Foto Rontgen Baru (${platUpper})`
          : parentId
            ? `Balasan Pereply Baru (${platUpper})`
            : `Komentar Baru (${platUpper})`;
      const roleTag = parentId ? 'Pereply' : 'Komentar Utama';
      await sendDiscordEmbed({
        title,
        color: isRedFlag ? DISCORD_COLORS.red_flag : cat === 'rontgen' ? DISCORD_COLORS.ai_review : platformColor(platform, DISCORD_COLORS.new_comment),
        fields: [
          {name: 'Pengirim', value: `@${author} (${roleTag})`, inline: true},
          ...(meta.parentAuthor ? [{name: 'Membalas ke', value: `@${meta.parentAuthor}`, inline: true}] : []),
          {name: 'Kategori', value: isRedFlag ? 'Tanda Bahaya / Akut' : cat, inline: true},
          {name: 'Isi Komentar', value: message || '(hanya melampirkan foto)'},
        ],
      }).catch(() => {});
    }

    const delayMs = 20000 + Math.floor(Math.random() * 25000);
    setTimeout(() => {
      processCommentAutopilot({
        commentId,
        postId,
        accountId,
        platform,
        postCaption: String(post.content || post.caption || meta.postCaption || ''),
        commentKind: parentId ? 'subreply' : 'primary',
        parentCommentId: parentId ? String(parentId) : null,
        parentAuthor: meta.parentAuthor || undefined,
        author,
        commentText: message,
        imageUrl: imageUrl ? String(imageUrl) : null,
      }).catch(() => {});
    }, delayMs);
  })().catch(() => {});
}

/**
 * Admin PIN-protected Autopilot API (`GET` / `POST /api/autopilot`).
 * On Vercel serverless (read-only FS, no persistent SQLite), transparently proxies to the 24/7 VPS.
 * @param {any} req
 * @param {any} res
 */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  if (!verifyAdminPin(req, res)) return;

  // On Vercel serverless, forward directly to the persistent 24/7 VPS Autopilot backend configured via env
  if (process.env.VERCEL === '1' || process.env.VPS_AUTOPILOT_URL) {
    const vpsBase = String(process.env.VPS_AUTOPILOT_URL || '').replace(/\/+$/, '');
    if (!vpsBase) {
      res.status(503).json({error: 'VPS_AUTOPILOT_URL belum diatur di Environment Variables Vercel.'});
      return;
    }
    try {
      const rawBody = req.method === 'POST'
        ? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}))
        : undefined;
      const upstream = await fetch(`${vpsBase}/api/autopilot`, {
        method: req.method || 'GET',
        signal: AbortSignal.timeout(45000),
        headers: {
          'Content-Type': 'application/json',
          'x-admin-pin': String(req.headers?.['x-admin-pin'] || ''),
        },
        body: rawBody,
      });
      const text = await upstream.text();
      let parsed;
      try { parsed = JSON.parse(text); } catch { parsed = {error: text.slice(0, 200) || `VPS HTTP ${upstream.status}`}; }
      res.status(upstream.status).json(parsed);
      return;
    } catch (err) {
      res.status(502).json({error: `Gagal menghubungkan Vercel ke VPS Autopilot: ${err instanceof Error ? err.message : String(err)}`});
      return;
    }
  }

  const db = getDb();

  if (req.method === 'GET') {
    const settings = getSettings();
    const counts = /** @type {Array<{status: string, n: number}>} */ (
      db.prepare('SELECT status, COUNT(*) as n FROM replies_log GROUP BY status').all()
    );
    const stats = {sent: 0, review: 0, skipped: 0, error: 0};
    for (const c of counts) {
      if (c.status in stats) /** @type {any} */ (stats)[c.status] = c.n;
    }
    const likedRow = /** @type {{n: number} | undefined} */ (
      db.prepare('SELECT COUNT(*) as n FROM liked_comments WHERE status = ?').get('liked')
    );
    const reviewQueue = db
      .prepare('SELECT * FROM replies_log WHERE status = ? ORDER BY created_at DESC LIMIT 30')
      .all('review');
    const recentLogs = db
      .prepare('SELECT * FROM replies_log ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 40')
      .all();
    res.status(200).json({
      ok: true,
      settings,
      models: getConfiguredModels(),
      visionModelsCount: parseModelList(process.env.NINE_ROUTER_VISION_MODELS).length,
      discordConfigured: isDiscordConfigured(),
      dualWorkspace: hasSecondaryZernio(),
      stats: {...stats, liked: likedRow?.n || 0},
      backfill: backfillState,
      loveAll: loveState,
      reviewQueue,
      recentLogs,
    });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({error: 'Method not allowed'});
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const action = String(body?.action || '');

  try {
    if (action === 'save_settings') {
      const updated = updateSettings(body?.settings || {});
      res.status(200).json({ok: true, settings: updated});
      return;
    }

    if (action === 'draft') {
      const p = body || {};
      const cat = classifyComment({message: p.comment_text, imageUrl: p.image_url, kind: p.comment_kind || 'primary'});
      if (cat === 'spam_tag') {
        const reply = buildEmoteOnlyReply(String(p.comment_text || p.author || Date.now()));
        res.status(200).json({
          ok: true,
          category: cat,
          reply,
          modelUsed: 'cta-emote-fast',
          ocrText: '',
          usedVision: false,
        });
        return;
      }
      const ai = await generateAiReply({
        postCaption: String(p.post_caption || ''),
        platform: String(p.platform || 'tiktok'),
        author: String(p.author || 'pengguna'),
        commentText: String(p.comment_text || ''),
        commentKind: p.comment_kind === 'subreply' ? 'subreply' : 'primary',
        parentCommentText: String(p.parent_comment_text || ''),
        parentAuthor: String(p.parent_author || ''),
        imageUrl: p.image_url ? String(p.image_url) : null,
        model: p.model ? String(p.model) : undefined,
      });
      res.status(200).json({
        ok: true,
        category: cat,
        reply: ai.reply,
        modelUsed: ai.modelUsed,
        ocrText: ai.ocrText,
        usedVision: ai.usedVision,
      });
      return;
    }

    if (action === 'draft_dm') {
      const p = body || {};
      const ai = await generateAiReply({
        postCaption: 'Percakapan Direct Message (DM) 1-on-1 dengan pengikut @faktagigi.id',
        platform: String(p.platform || 'instagram'),
        author: String(p.author || 'kak'),
        commentText: String(p.message_text || ''),
        commentKind: 'primary',
        imageUrl: p.image_url ? String(p.image_url) : null,
        model: p.model ? String(p.model) : undefined,
      });
      res.status(200).json({
        ok: true,
        reply: sanitizeReplyText(ai.reply, false),
        modelUsed: ai.modelUsed,
        ocrText: ai.ocrText,
        usedVision: ai.usedVision,
      });
      return;
    }

    if (action === 'approve_send') {
      const commentId = String(body?.comment_id || '').trim();
      const customMessage = body?.message ? sanitizeReplyText(String(body.message)) : '';
      const row = /** @type {any} */ (db.prepare('SELECT * FROM replies_log WHERE comment_id = ?').get(commentId));
      if (!row) {
        res.status(404).json({error: 'Item review tidak ditemukan'});
        return;
      }
      const finalMsg = customMessage || row.ai_reply;
      if (!finalMsg) {
        res.status(400).json({error: 'Pesan balasan kosong'});
        return;
      }
      const targetId = row.comment_kind === 'subreply' && row.parent_comment_id ? row.parent_comment_id : row.comment_id;
      await callZernioMcp('comments_reply_to_inbox_post', {
        post_id: row.post_id,
        account_id: row.account_id,
        comment_id: targetId,
        message: finalMsg,
        idempotency_key: `fg-review-${row.comment_id}`,
      });
      const sentAt = new Date().toISOString();
      db.prepare('UPDATE replies_log SET ai_reply=?, status=?, sent_at=?, error_msg=NULL WHERE comment_id=?')
        .run(finalMsg, 'sent', sentAt, commentId);
      res.status(200).json({ok: true, comment_id: commentId, message: finalMsg, sent_at: sentAt});
      return;
    }

    if (action === 'dismiss_review') {
      const commentId = String(body?.comment_id || '').trim();
      db.prepare('UPDATE replies_log SET status=?, error_msg=? WHERE comment_id=?')
        .run('skipped', 'Dilewati admin', commentId);
      res.status(200).json({ok: true, comment_id: commentId});
      return;
    }

    if (action === 'test_discord') {
      const r = await sendDiscordEmbed({
        title: 'Tes Koneksi Notifikasi Realtime 4-Platform Aktif',
        description: 'Dashboard FaktaGigi.id + Autopilot 24/7 sudah terhubung ke channel Discord ini. Notifikasi komentar baru (IG/TikTok/YouTube/Facebook), DM (IG/TikTok/FB Messenger), balasan AI 9Router, video tayang/gagal, dan alert klinis siap dikirim otomatis.',
        color: DISCORD_COLORS.ai_reply_sent,
        fields: [
          {name: 'Status', value: 'ONLINE 24/7', inline: true},
          {name: 'Platform Aktif', value: hasSecondaryZernio() ? 'IG + TikTok + YouTube + Facebook' : 'Instagram + TikTok', inline: true},
        ],
      });
      res.status(r.ok ? 200 : 502).json(r);
      return;
    }

    if (action === 'like_comment') {
      const resLike = await likePrimaryComment({
        postId: String(body?.post_id || ''),
        accountId: String(body?.account_id || ''),
        commentId: String(body?.comment_id || ''),
        platform: String(body?.platform || 'tiktok'),
      });
      res.status(200).json({ok: resLike.action === 'liked' || resLike.action === 'already_liked', ...resLike});
      return;
    }

    if (action === 'love_all') {
      if (loveState.running) {
        res.status(200).json({ok: true, started: false, loveAll: loveState});
        return;
      }
      runLoveAllPrimaryComments({
        postIdFilter: body?.post_id ? String(body.post_id) : undefined,
      }).catch(() => {});
      res.status(200).json({ok: true, started: true, loveAll: loveState});
      return;
    }

    if (action === 'backfill') {
      if (backfillState.running) {
        res.status(200).json({ok: true, started: false, backfill: backfillState});
        return;
      }
      // Run async in background so HTTP responds immediately
      runBackfillAllUnanswered({
        includeSubreplies: typeof body?.include_subreplies === 'boolean' ? body.include_subreplies : undefined,
        postIdFilter: body?.post_id ? String(body.post_id) : undefined,
      }).catch(() => {});
      res.status(200).json({ok: true, started: true, backfill: backfillState});
      return;
    }

    res.status(400).json({error: `Action tidak dikenal: ${action}`});
  } catch (err) {
    res.status(502).json({error: err instanceof Error ? err.message : 'Gagal menjalankan Autopilot AI'});
  }
}
