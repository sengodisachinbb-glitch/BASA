import { Router } from 'express';

const COMMUNITY_CANVAS_URL = 'https://vivimusicanvas.mkmdevilmi.workers.dev/canvas.json';
let communityCache = { at: 0, entries: [] };

async function fetchCommunityCanvas(title, artist) {
  try {
    if (Date.now() - communityCache.at > 30 * 60_000) {
      const resp = await fetch(COMMUNITY_CANVAS_URL, { signal: AbortSignal.timeout(6000) });
      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data)) communityCache = { at: Date.now(), entries: data };
      }
    }
    const normTitle = String(title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const normArtist = String(artist || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const hit = communityCache.entries.find((e) => {
      const et = String(e.title || e.song || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const ea = String(e.artist || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      return et && normTitle.includes(et) && (!normArtist || !ea || normArtist.includes(ea) || ea.includes(normArtist));
    });
    return hit?.canvasUrl || hit?.url || null;
  } catch {
    return null;
  }
}

async function fetchTidalCanvas(title, artist) {
  try {
    const q = encodeURIComponent(`${title} ${artist}`.trim());
    const resp = await fetch(`https://api.tidal.com/v1/search/tracks?query=${q}&limit=5&countryCode=US`, {
      headers: { 'x-tidal-token': 'vNVdglQOjFJJGG2U' },
      signal: AbortSignal.timeout(6000),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const hit = (data?.items || []).find((it) => it?.album?.videoCover);
    if (!hit?.album?.videoCover) return null;
    const uuid = String(hit.album.videoCover).replace(/-/g, '/');
    return `https://resources.tidal.com/videos/${uuid}/1280x1280.mp4`;
  } catch {
    return null;
  }
}

export function createCanvasRouter() {
  const router = Router();

  router.get('/lookup', async (req, res) => {
    const title = typeof req.query.title === 'string' ? req.query.title.trim() : '';
    const artist = typeof req.query.artist === 'string' ? req.query.artist.trim() : '';
    if (!title) return res.json({ url: null, kind: null });

    const [tidal, community] = await Promise.all([
      fetchTidalCanvas(title, artist),
      fetchCommunityCanvas(title, artist),
    ]);
    if (tidal) return res.json({ url: tidal, kind: 'mp4', provider: 'tidal' });
    if (community) return res.json({ url: community, kind: /\.m3u8/i.test(community) ? 'hls' : 'mp4', provider: 'community' });
    res.json({ url: null, kind: null });
  });

  // Safe allowlisted Apple Music page/API fetcher for public artist art & motion artwork
  router.get('/apple-public', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    let u;
    try {
      u = new URL(rawUrl);
    } catch {
      return res.status(400).json({ error: 'invalid_url' });
    }
    const host = u.hostname.toLowerCase();
    if (u.protocol !== 'https:' || !['music.apple.com', 'amp-api.music.apple.com', 'itunes.apple.com'].includes(host)) {
      return res.status(403).json({ error: 'forbidden_host' });
    }
    try {
      const headers = new Headers({
        Accept: 'application/json, text/html, application/javascript, */*',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Origin: 'https://music.apple.com',
        Referer: 'https://music.apple.com/',
      });
      if (typeof req.headers['x-apple-auth'] === 'string') {
        headers.set('Authorization', req.headers['x-apple-auth']);
      }
      const upstream = await fetch(u, { headers, signal: AbortSignal.timeout(10_000) });
      const body = await upstream.text();
      res.status(upstream.status).send(body);
    } catch (err) {
      res.status(502).json({ error: 'apple_fetch_failed', message: String(err?.message || err) });
    }
  });

  return router;
}
