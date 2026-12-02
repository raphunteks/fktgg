// @ts-check
import convert from 'heic-convert';

const ALLOWED_HOST_SUFFIXES = [
  '.tiktokcdn.com',
  '.tiktokcdn-us.com',
  '.tiktokcdn-eu.com',
  '.tiktokv.com',
  '.cdninstagram.com',
  '.fbcdn.net',
];

const PASS_THROUGH_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
]);

const MAX_BYTES = 12 * 1024 * 1024;
const MAX_REDIRECTS = 3;
// Bounded warm-instance cache for converted comment images (avoids repeat HEIC decodes)
/** @type {Map<string, {buf: Buffer, ct: string}>} */
const memCache = new Map();
const MAX_CACHE = 40;

/** @param {string} raw */
function parseAllowedUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== '443') return null;
  const host = u.hostname.toLowerCase();
  const ok = ALLOWED_HOST_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length);
  return ok ? u : null;
}

/**
 * Detect HEIF/HEIC ISO BMFF box signature (`....ftypheic`, `mif1`, etc.).
 * @param {Buffer} buf
 */
function isHeicBuffer(buf) {
  if (buf.length < 12) return false;
  if (buf.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
  const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
  return ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand);
}

/**
 * Fetch image safely while re-checking every redirect hop against the allowlist.
 * @param {URL} startUrl
 */
async function fetchSafeImage(startUrl) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const resp = await fetch(current.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
      headers: {
        Accept: 'image/webp,image/jpeg,image/png,image/*;q=0.8,*/*;q=0.5',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      },
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) throw new Error('Redirect tanpa tujuan');
      const next = parseAllowedUrl(new URL(loc, current).toString());
      if (!next) throw new Error('Host redirect tidak diizinkan');
      current = next;
      continue;
    }
    return resp;
  }
  throw new Error('Terlalu banyak redirect');
}

/**
 * Fetch image safely (SSRF allowlist) and normalize HEIC/HEIF -> JPEG for browser & Vision LLM.
 * @param {string} rawUrl
 * @returns {Promise<{buf: Buffer, ct: string}>}
 */
export async function fetchAndNormalizeImage(rawUrl) {
  const target = parseAllowedUrl(String(rawUrl || '').trim());
  if (!target) {
    const err = new Error('URL media tidak valid atau host tidak diizinkan');
    /** @type {any} */ (err).statusCode = 400;
    throw err;
  }

  const cacheKey = target.toString();
  const cached = memCache.get(cacheKey);
  if (cached) return cached;

  const upstream = await fetchSafeImage(target);
  if (!upstream.ok) {
    const err = new Error(`Media HTTP ${upstream.status}`);
    /** @type {any} */ (err).statusCode = upstream.status === 404 ? 404 : 502;
    throw err;
  }

  const lenHeader = Number(upstream.headers.get('content-length') || 0);
  if (lenHeader > MAX_BYTES) {
    const err = new Error('Ukuran gambar melebihi batas');
    /** @type {any} */ (err).statusCode = 413;
    throw err;
  }

  const buf = Buffer.from(await upstream.arrayBuffer());
  if (buf.length === 0 || buf.length > MAX_BYTES) {
    const err = new Error('Ukuran gambar tidak valid');
    /** @type {any} */ (err).statusCode = 413;
    throw err;
  }

  const rawCt = String(upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const needsHeicConvert = rawCt === 'image/heic' || rawCt === 'image/heif' || isHeicBuffer(buf);

  let outBuf = buf;
  let outCt = rawCt;

  if (needsHeicConvert) {
    const jpeg = await convert({
      buffer: buf,
      format: 'JPEG',
      quality: 0.85,
    });
    outBuf = Buffer.from(jpeg);
    outCt = 'image/jpeg';
  } else if (!PASS_THROUGH_TYPES.has(rawCt)) {
    const err = new Error(`Tipe media tidak didukung: ${rawCt || 'unknown'}`);
    /** @type {any} */ (err).statusCode = 415;
    throw err;
  }

  const finalCt = outCt === 'image/jpg' ? 'image/jpeg' : outCt;
  if (outBuf.length <= 2 * 1024 * 1024) {
    if (memCache.size >= MAX_CACHE) {
      const oldest = memCache.keys().next().value;
      if (oldest) memCache.delete(oldest);
    }
    memCache.set(cacheKey, {buf: outBuf, ct: finalCt});
  }
  return {buf: outBuf, ct: finalCt};
}

/**
 * @param {any} req
 * @param {any} res
 */
export default async function handler(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  if (req.method !== 'GET') {
    res.status(405).json({error: 'Method not allowed'});
    return;
  }

  const rawUrl = typeof req.query?.url === 'string' ? req.query.url.trim() : '';
  try {
    const {buf, ct} = await fetchAndNormalizeImage(rawUrl);
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800');
    res.status(200).send(buf);
  } catch (err) {
    const code = Number(/** @type {any} */ (err)?.statusCode) || 502;
    const msg = err instanceof Error ? err.message : 'Gagal memuat gambar';
    res.status(code).json({error: msg});
  }
}
