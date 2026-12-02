// @ts-check
/**
 * Realtime Discord Webhook Notifier for @faktagigi.id (reads credentials strictly from process.env).
 */

export const DISCORD_COLORS = {
  new_comment: 0x38bdf8,    // Sky blue
  dm_received: 0xa855f7,    // Purple
  ai_reply_sent: 0x2bb89a,  // Mint
  ai_review: 0xf59e0b,      // Amber
  red_flag: 0xef4444,       // Red
  post_published: 0x10b981, // Emerald
  alert_error: 0xdc2626,    // Dark red
};

/** @type {Record<string, number>} */
export const PLATFORM_COLORS = {
  instagram: 0xec4899, // Pink
  tiktok: 0x06b6d4,    // Cyan
  youtube: 0xef4444,   // Red
  facebook: 0x3b82f6,  // Blue
};

/** @param {string} platform @param {number} [fallback] */
export function platformColor(platform, fallback = DISCORD_COLORS.new_comment) {
  const key = String(platform || '').toLowerCase();
  return PLATFORM_COLORS[key] ?? fallback;
}

/** @param {string} s @param {number} max */
function clip(s, max) {
  const clean = String(s || '').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

export function isDiscordConfigured() {
  const url = String(process.env.DISCORD_WEBHOOK_URL || '').trim();
  return /^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//i.test(url);
}

/**
 * Send a rich embed notification to the configured Discord Webhook.
 * Never throws; returns `{ok, status, error}`.
 * @param {{
 *   title: string,
 *   description?: string,
 *   color?: number,
 *   url?: string,
 *   fields?: Array<{name: string, value: string, inline?: boolean}>,
 *   imageUrl?: string | null,
 *   footer?: string,
 * }} opts
 */
export async function sendDiscordEmbed(opts) {
  const webhookUrl = String(process.env.DISCORD_WEBHOOK_URL || '').trim();
  if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//i.test(webhookUrl)) {
    return {ok: false, status: 0, error: 'DISCORD_WEBHOOK_URL belum diatur di Environment Variables'};
  }

  const username = String(process.env.DISCORD_USERNAME || 'FaktaGigi.id Notifier').trim().slice(0, 80);
  const avatarUrl = String(process.env.DISCORD_AVATAR_URL || '').trim();

  /** @type {Record<string, any>} */
  const embed = {
    title: clip(opts.title, 250),
    color: opts.color ?? DISCORD_COLORS.ai_reply_sent,
    timestamp: new Date().toISOString(),
    footer: {text: clip(opts.footer || 'FaktaGigi.id Autopilot 24/7 · WITA', 120)},
  };
  if (opts.description) embed.description = clip(opts.description, 1800);
  if (opts.url && /^https?:\/\//i.test(opts.url)) embed.url = opts.url;
  if (Array.isArray(opts.fields) && opts.fields.length) {
    embed.fields = opts.fields
      .filter((f) => f && f.name && f.value)
      .slice(0, 12)
      .map((f) => ({
        name: clip(f.name, 200),
        value: clip(f.value, 950),
        inline: Boolean(f.inline),
      }));
  }
  if (opts.imageUrl && /^https:\/\//i.test(opts.imageUrl)) {
    embed.thumbnail = {url: opts.imageUrl};
  }

  /** @type {Record<string, any>} */
  const payload = {username, embeds: [embed]};
  if (/^https:\/\//i.test(avatarUrl)) payload.avatar_url = avatarUrl;

  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      return {ok: false, status: resp.status, error: `Discord HTTP ${resp.status}: ${txt.slice(0, 140)}`};
    }
    return {ok: true, status: resp.status};
  } catch (err) {
    return {ok: false, status: 0, error: err instanceof Error ? err.message : String(err)};
  }
}
