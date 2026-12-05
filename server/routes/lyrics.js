import { Router } from 'express';
import { one, run } from '../db/database.js';
import { sha256Hex } from '../utils/crypto.js';

// Exact allowlist of BASA 2.0 lyrics & translation hosts
const ALLOWED_LYRIC_HOSTS = new Set([
  'lrc.red',
  'lyrics-api.binimum.org',
  'lyrics-api.boidu.dev',
  'unison.boidu.dev',
  'lyrics.paxsenix.org',
  'api.paxsenix.org',
  'lyricsplus.prjktla.my.id',
  'lyricsplus.binimum.org',
  'lrclib.net',
  'mobileservice.kugou.com',
  'lyrics.kugou.com',
  'apic.musixmatch.com',
  'www.musixmatch.com',
  'genius.com',
  'music.apple.com',
  'amp-api.music.apple.com',
  'www.simpmusic.org',
  'api-lyrics.simpmusic.org',
  'translate.googleapis.com',
  'inputtools.google.com',
]);

const LYRIC_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

function allowedLyricUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (!ALLOWED_LYRIC_HOSTS.has(u.hostname.toLowerCase())) return null;
  return u;
}

export function createLyricsRouter() {
  const router = Router();

  router.post('/fetch', async (req, res) => {
    const target = allowedLyricUrl(req.body?.url);
    if (!target) {
      return res.status(403).json({ error: 'forbidden_host', message: 'Host not on BASA lyrics allowlist' });
    }
    const headers = new Headers({
      Accept: 'application/json, text/plain, */*',
      'User-Agent': 'BASA/2.0 (https://github.com/sengodisachinbb-glitch/BASA2.0)',
    });
    if (req.body?.headers && typeof req.body.headers === 'object') {
      for (const [k, v] of Object.entries(req.body.headers)) {
        if (typeof v === 'string' && !['host', 'content-length'].includes(k.toLowerCase())) {
          headers.set(k, v);
        }
      }
    }
    const host = target.hostname.toLowerCase();
    if (host.includes('music.apple.com')) {
      headers.set('Origin', 'https://music.apple.com');
      headers.set('Referer', 'https://music.apple.com/');
    }
    if (host.includes('musixmatch.com')) {
      const existingCookie = headers.get('Cookie');
      if (!existingCookie) headers.set('Cookie', 'mxm_bab=AB');
    }

    const cacheKey = sha256Hex(`${target.toString()}::${headers.get('Authorization') || ''}`);
    if (!req.body?.noCache) {
      const cached = await one('SELECT payload_json, fetched_at FROM cached_lyrics WHERE cache_key = ?', [cacheKey]);
      if (cached && Date.now() - cached.fetched_at < LYRIC_CACHE_TTL_MS) {
        return res.json(JSON.parse(cached.payload_json));
      }
    }

    try {
      const upstream = await fetch(target, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      const text = await upstream.text();
      const payload = {
        status: upstream.status,
        ok: upstream.ok,
        url: upstream.url || target.toString(),
        body: text,
      };
      if (upstream.ok && text.length > 0 && text.length < 512_000) {
        await run(
          `INSERT INTO cached_lyrics (cache_key, provider, payload_json, fetched_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (cache_key) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at`,
          [cacheKey, host, JSON.stringify(payload), Date.now()],
        );
      }
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: 'lyrics_fetch_failed', message: String(err?.message || err) });
    }
  });

  // SimpMusic lyrics lookup endpoint (complements direct providers cleanly)
  router.get('/simpmusic', async (req, res) => {
    const videoId = typeof req.query.videoId === 'string' ? req.query.videoId.trim() : '';
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      return res.status(400).json({ error: 'invalid_video_id', message: 'Invalid videoId' });
    }
    try {
      const resp = await fetch(`https://api-lyrics.simpmusic.org/v1/${encodeURIComponent(videoId)}`, {
        headers: { 'User-Agent': 'SimpMusic/1.0', Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) return res.json({ data: null });
      const data = await resp.json();
      res.json({ data });
    } catch {
      res.json({ data: null });
    }
  });

  // Multi-language lyrics translation + romanization matching LyricsTranslation.kt
  router.post('/translate', async (req, res) => {
    const lines = Array.isArray(req.body?.lines) ? req.body.lines.map(String).slice(0, 400) : [];
    const targetLang = typeof req.body?.targetLang === 'string' ? req.body.targetLang.trim() : 'en';
    const includeRomanization = req.body?.romanize !== false;
    if (!lines.length) return res.json({ translations: [], romanizations: [] });

    // Batch using \n join with marker separator as LyricsTranslation.kt does
    const joined = lines.join('\n');
    const params = new URLSearchParams({
      client: 'gtx',
      sl: 'auto',
      tl: targetLang,
      q: joined,
    });
    params.append('dt', 't');
    if (includeRomanization) params.append('dt', 'rm');

    try {
      const resp = await fetch(`https://translate.googleapis.com/translate_a/single?${params.toString()}`, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(12_000),
      });
      if (!resp.ok) return res.status(resp.status).json({ error: 'translate_failed' });
      const raw = await resp.json();
      const segs = Array.isArray(raw?.[0]) ? raw[0] : [];
      const translatedText = segs.map((s) => (typeof s?.[0] === 'string' ? s[0] : '')).join('');
      const romanizedText = segs.map((s) => (typeof s?.[3] === 'string' ? s[3] : '')).filter(Boolean).join('\n');

      const translatedLines = translatedText.split('\n');
      const romanizedLines = romanizedText ? romanizedText.split('\n') : [];
      res.json({
        targetLang,
        detectedLang: typeof raw?.[2] === 'string' ? raw[2] : null,
        translations: lines.map((_, i) => (translatedLines[i] ?? '').trim()),
        romanizations: lines.map((_, i) => (romanizedLines[i] ?? '').trim()),
      });
    } catch (err) {
      res.status(502).json({ error: 'translate_error', message: String(err?.message || err) });
    }
  });

  return router;
}
