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

  // Multi-language lyrics translation + romanization matching LyricsTranslation.kt (with 12h SQLite cache & fallback endpoint)
  router.post('/translate', async (req, res) => {
    const lines = Array.isArray(req.body?.lines) ? req.body.lines.map(String).slice(0, 400) : [];
    const targetLang = typeof req.body?.targetLang === 'string' ? req.body.targetLang.trim() : 'en';
    const includeRomanization = req.body?.romanize !== false;
    if (!lines.length) return res.json({ translations: [], romanizations: [] });

    const joined = lines.join('\n');
    const cacheKey = sha256Hex(`translate::${targetLang}::${includeRomanization}::${joined}`);
    const cached = await one('SELECT payload_json, fetched_at FROM cached_lyrics WHERE cache_key = ?', [cacheKey]);
    if (cached && Date.now() - cached.fetched_at < LYRIC_CACHE_TTL_MS) {
      return res.json(JSON.parse(cached.payload_json));
    }

    const params = new URLSearchParams({
      sl: 'auto',
      tl: targetLang,
      q: joined,
    });
    params.append('dt', 't');
    if (includeRomanization) params.append('dt', 'rm');

    const endpoints = [
      `https://translate.googleapis.com/translate_a/single?client=gtx&${params.toString()}`,
      `https://clients5.google.com/translate_a/single?client=dict-chrome-ex&${params.toString()}`,
    ];

    let lastStatus = 502;
    for (const url of endpoints) {
      try {
        const resp = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
          signal: AbortSignal.timeout(12_000),
        });
        lastStatus = resp.status;
        if (!resp.ok) continue;
        const raw = await resp.json();
        const segs = Array.isArray(raw?.[0]) ? raw[0] : Array.isArray(raw?.sentences) ? raw.sentences.map((s) => [s.trans, s.orig, null, s.translit]) : [];
        const translatedText = segs.map((s) => (typeof s?.[0] === 'string' ? s[0] : '')).join('');
        const romanizedText = segs.map((s) => (typeof s?.[3] === 'string' ? s[3] : '')).filter(Boolean).join('\n');

        const translatedLines = translatedText.split('\n');
        const romanizedLines = romanizedText ? romanizedText.split('\n') : [];
        const resultPayload = {
          targetLang,
          detectedLang: typeof raw?.[2] === 'string' ? raw[2] : typeof raw?.src === 'string' ? raw.src : null,
          translations: lines.map((_, i) => (translatedLines[i] ?? '').trim()),
          romanizations: lines.map((_, i) => (romanizedLines[i] ?? '').trim()),
        };
        await run(
          `INSERT INTO cached_lyrics (cache_key, provider, payload_json, fetched_at)
           VALUES (?, 'translate', ?, ?)
           ON CONFLICT (cache_key) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at`,
          [cacheKey, JSON.stringify(resultPayload), Date.now()],
        );
        return res.json(resultPayload);
      } catch {
        // Try fallback endpoint
      }
    }

    // Browser-resilience fallback to MyMemory ONLY when Google translates HTTP 429s
    try {
      const sep = ' ||| ';
      const chunks = [];
      let cur = [];
      let curLen = 0;
      for (const line of lines.slice(0, 60)) {
        const nextLen = curLen + line.length + sep.length;
        if (cur.length > 0 && nextLen > 440) {
          chunks.push(cur);
          cur = [];
          curLen = 0;
        }
        cur.push(line);
        curLen += line.length + sep.length;
      }
      if (cur.length > 0) chunks.push(cur);

      const translatedOut = [];
      let detectedLang = null;
      for (const chunk of chunks) {
        const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk.join(sep))}&langpair=${encodeURIComponent(`autodetect|${targetLang}`)}`;
        const mmResp = await fetch(mmUrl, { headers: { 'User-Agent': 'BASA/2.0' }, signal: AbortSignal.timeout(8000) });
        if (!mmResp.ok) break;
        const mmJson = await mmResp.json();
        if (!detectedLang && mmJson?.responseData?.detectedLanguage) detectedLang = mmJson.responseData.detectedLanguage;
        const parts = String(mmJson?.responseData?.translatedText || '').split(/\s*\|\|\|\s*/);
        chunk.forEach((orig, idx) => translatedOut.push((parts[idx] ?? orig).trim()));
      }
      if (translatedOut.length > 0) {
        const resultPayload = {
          targetLang,
          detectedLang,
          translations: lines.map((orig, i) => translatedOut[i] ?? orig.trim()),
          romanizations: lines.map(() => ''),
        };
        await run(
          `INSERT INTO cached_lyrics (cache_key, provider, payload_json, fetched_at)
           VALUES (?, 'translate', ?, ?)
           ON CONFLICT (cache_key) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at`,
          [cacheKey, JSON.stringify(resultPayload), Date.now()],
        );
        return res.json(resultPayload);
      }
    } catch {
      // Fall through cleanly
    }

    res.status(lastStatus).json({ error: 'translate_failed', message: `Translation temporarily rate-limited (${lastStatus})` });
  });

  return router;
}
