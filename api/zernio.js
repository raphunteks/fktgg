const ALLOWED_TOOLS = new Set([
  'accounts_get_all_accounts_health',
  'accounts_list',
  'analytics_get_daily_metrics',
  'analytics_get_analytics',
  'analytics_get_best_time_to_post',
  'accounts_get_follower_stats',
  'posts_list',
]);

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

function unwrapMcpResult(rpc) {
  if (rpc?.error) throw new Error(rpc.error.message || 'Zernio MCP error');
  let p = rpc?.result ?? rpc;
  for (let i = 0; i < 4; i++) {
    if (typeof p === 'string') {
      try { p = JSON.parse(p); continue; } catch { break; }
    }
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      if (p.accounts || p.dailyData || p.posts || p.slots || p.totals || p.overview) break;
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

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.status(405).json({error: 'Method not allowed'});
    return;
  }

  const apiKey = process.env.ZERNIO_API_KEY;
  if (!apiKey) {
    res.status(500).json({error: 'ZERNIO_API_KEY belum diatur di Environment Variables Vercel / .env.local'});
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const {tool, args = {}} = body || {};
  if (!tool || !ALLOWED_TOOLS.has(tool)) {
    res.status(400).json({error: `Tool tidak diizinkan: ${String(tool || '')}`});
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
        params: {name: tool, arguments: args},
      }),
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      res.status(upstream.status).json({error: `Zernio HTTP ${upstream.status}`, detail: text.slice(0, 200)});
      return;
    }
    const rpc = parseSseOrJson(text);
    const data = unwrapMcpResult(rpc);
    res.status(200).json({ok: true, data});
  } catch (err) {
    res.status(502).json({error: err?.message || 'Gagal menghubungi Zernio MCP'});
  }
}
