import { Router } from 'express';
import { PassThrough, Readable } from 'node:stream';
import ytdl from '@distube/ytdl-core';
import { Innertube, Platform, UniversalCache } from 'youtubei.js';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const ALLOWED_BRIDGE_RULES = [
  { host: 'music.youtube.com', prefix: '/youtubei/' },
  { host: 'music.youtube.com', prefix: '/sw.js_data' },
  { host: 'music.youtube.com', prefix: '/s/player/' },
  { host: 'www.youtube.com', prefix: '/youtubei/' },
  { host: 'www.youtube.com', prefix: '/iframe_api' },
  { host: 'www.youtube.com', prefix: '/embed/' },
  { host: 'www.youtube.com', prefix: '/sw.js_data' },
  { host: 'www.youtube.com', prefix: '/s/player/' },
  { host: 'www.youtube.com', prefix: '/api/jnn/' },
  { host: 'www.gstatic.com', prefix: '/youtube/' },
];

function isAllowedBridgeUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  const ok = ALLOWED_BRIDGE_RULES.some((r) => host === r.host && u.pathname.startsWith(r.prefix));
  return ok ? u : null;
}

let ytPromise = null;

async function getServerInnertube() {
  if (!ytPromise) {
    Platform.shim.eval = async (data, env) => {
      const properties = [];
      if (env.n) properties.push(`n: exportedVars.nFunction(${JSON.stringify(env.n)})`);
      if (env.sig) properties.push(`sig: exportedVars.sigFunction(${JSON.stringify(env.sig)})`);
      // eslint-disable-next-line no-new-func
      return new Function(`${data.output}\nreturn { ${properties.join(', ')} }`)();
    };
    ytPromise = Innertube.create({
      cache: new UniversalCache(false),
      retrieve_player: true,
    }).catch((err) => {
      ytPromise = null;
      throw err;
    });
  }
  return ytPromise;
}

const resolvedStreamCache = new Map();
const CACHE_TTL_MS = 2 * 60 * 60 * 1000;

function pickBestAudioFormat(formats, quality = 'HIGH') {
  const audioOnly = formats.filter((f) => f.has_audio && !f.has_video && (f.url || f.signature_cipher || f.cipher));
  if (!audioOnly.length) return null;
  const noDrc = audioOnly.filter((f) => !f.is_drc);
  const pool = noDrc.length ? noDrc : audioOnly;
  const q = String(quality || 'HIGH').toUpperCase();

  const sortedAsc = [...pool].sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));
  if (q === 'LOW') {
    return sortedAsc.find((f) => (f.bitrate || 0) >= 48_000) || sortedAsc[0];
  }
  if (q === 'MEDIUM') {
    const mid = pool.filter((f) => (f.bitrate || 0) <= 150_000).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    return mid[0] || sortedAsc[0];
  }
  // Prefer Opus/WebM or MP4A highest bitrate for HIGH / LOSSLESS YouTube fallback
  return [...pool].sort((a, b) => {
    const aOpus = /opus/i.test(a.mime_type || '') ? 1 : 0;
    const bOpus = /opus/i.test(b.mime_type || '') ? 1 : 0;
    if (aOpus !== bOpus) return bOpus - aOpus;
    return (b.bitrate || 0) - (a.bitrate || 0);
  })[0];
}

function pickBestVideoFormat(formats) {
  const wide = (f) => !f.width || !f.height || f.width / f.height >= 1.2;
  const mp4Video = formats.filter(
    (f) => f.has_video && wide(f) && /mp4/i.test(f.mime_type || '') && (f.url || f.signature_cipher || f.cipher),
  );
  const muxed = mp4Video.filter((f) => f.has_audio);
  const pool = muxed.length ? muxed : mp4Video.length ? mp4Video : formats.filter((f) => f.has_video && wide(f) && (f.url || f.signature_cipher || f.cipher));
  if (pool.length) {
    return [...pool].sort((a, b) => Math.abs((b.height || 720) - 720) - Math.abs((a.height || 720) - 720)).reverse()[0];
  }
  return null;
}

async function resolveYoutubeMedia(videoId, quality = 'HIGH', mode = 'audio') {
  const cacheKey = `${videoId}:${quality}:${mode}`;
  const cached = resolvedStreamCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached;

  const yt = await getServerInnertube();
  const clients = mode === 'video' ? ['VISIONOS', 'ANDROID_VR', 'MWEB', 'YTMUSIC', 'WEB'] : ['VISIONOS', 'YTMUSIC', 'WEB', 'MWEB'];

  for (const client of clients) {
    try {
      const resp = await yt.actions.execute('/player', {
        videoId,
        client,
        contentCheckOk: true,
        racyCheckOk: true,
      });
      const data = resp?.data || {};
      const status = data.playabilityStatus?.status;
      if (status !== 'OK') continue;
      const streamingData = data.streamingData;
      if (!streamingData) continue;

      const rawFormats = [
        ...(streamingData.adaptiveFormats || []),
        ...(mode === 'video' ? streamingData.formats || [] : []),
      ];
      const normalized = rawFormats.map((f) => ({
        itag: f.itag,
        url: f.url,
        signature_cipher: f.signatureCipher,
        cipher: f.cipher,
        mime_type: f.mimeType || (f.hasVideo ? 'video/mp4' : 'audio/webm'),
        bitrate: Number(f.bitrate) || 0,
        audio_sample_rate: Number(f.audioSampleRate) || null,
        audio_channels: Number(f.audioChannels) || 2,
        content_length: Number(f.contentLength) || null,
        has_audio: !!f.audioQuality || /audio/i.test(f.mimeType || ''),
        has_video: !!f.width || /video/i.test(f.mimeType || ''),
        width: Number(f.width) || 0,
        height: Number(f.height) || 0,
        is_drc: !!f.isDrc,
      }));

      const chosen =
        mode === 'video' ? pickBestVideoFormat(normalized) : pickBestAudioFormat(normalized, quality);
      if (!chosen) continue;

      let directUrl = chosen.url || null;
      if (!directUrl && (chosen.signature_cipher || chosen.cipher) && yt.session.player) {
        directUrl = await yt.session.player.decipher(
          undefined,
          chosen.signature_cipher || chosen.cipher,
          undefined,
        );
      }
      if (!directUrl) continue;

      // For video mode, verify upstream CDN accepts Range requests without 403 before reporting videoAvailable
      if (mode === 'video') {
        const probe = await fetch(directUrl, {
          headers: {
            Range: 'bytes=0-1',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          },
          signal: AbortSignal.timeout(5000),
        }).catch(() => null);
        if (!probe || (!probe.ok && probe.status !== 206)) continue;
      }

      const loudnessDb = data.playerConfig?.audioConfig?.loudnessDb ?? null;
      const details = data.videoDetails || {};
      const entry = {
        videoId,
        url: directUrl,
        client,
        itag: chosen.itag,
        mimeType: String(chosen.mime_type).split(';')[0] || 'audio/webm',
        fullMimeType: chosen.mime_type,
        bitrateKbps: Math.round((chosen.bitrate || 0) / 1000),
        sampleRate: chosen.audio_sample_rate || 48000,
        channels: chosen.audio_channels || 2,
        contentLength: chosen.content_length,
        loudnessDb: typeof loudnessDb === 'number' ? loudnessDb : null,
        title: details.title || '',
        author: details.author || '',
        thumbnails: Array.isArray(details.thumbnail?.thumbnails) ? details.thumbnail.thumbnails : [{ url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, width: 480, height: 360 }],
        aspect: chosen.width && chosen.height ? chosen.width / chosen.height : 16 / 9,
        durationSec: Number(details.lengthSeconds) || 0,
        at: Date.now(),
      };
      if (resolvedStreamCache.size > 200) resolvedStreamCache.clear();
      resolvedStreamCache.set(cacheKey, entry);
      return entry;
    } catch {
      // Try next client in cascade
    }
  }

  // Fallback via @distube/ytdl-core
  const info = await ytdl.getInfo(`https://www.youtube.com/watch?v=${videoId}`);
  const formats = mode === 'video'
    ? info.formats.filter((f) => f.hasVideo && f.url && (!f.width || !f.height || f.width / f.height >= 1.2))
    : info.formats.filter((f) => f.hasAudio && !f.hasVideo && f.url);
  if (!formats.length) {
    throw new Error('No playable stream returned by YouTube clients');
  }
  const sorted = [...formats].sort((a, b) => (b.audioBitrate || b.bitrate || 0) - (a.audioBitrate || a.bitrate || 0));
  let f = quality === 'LOW' ? sorted[sorted.length - 1] : sorted[0];
  if (mode === 'video') {
    let validVideo = null;
    for (const cand of sorted) {
      const probe = await fetch(cand.url, {
        headers: {
          Range: 'bytes=0-1',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(4500),
      }).catch(() => null);
      if (probe && (probe.ok || probe.status === 206)) {
        validVideo = cand;
        break;
      }
    }
    if (!validVideo) throw new Error('No accessible video stream available');
    f = validVideo;
  }
  const entry = {
    videoId,
    url: f.url,
    client: 'YTDL',
    itag: f.itag,
    mimeType: (f.mimeType || 'audio/webm').split(';')[0],
    fullMimeType: f.mimeType || 'audio/webm',
    bitrateKbps: f.audioBitrate || Math.round((f.bitrate || 128000) / 1000),
    sampleRate: Number(f.audioSampleRate) || 48000,
    channels: f.audioChannels || 2,
    contentLength: Number(f.contentLength) || null,
    loudnessDb: info.player_response?.playerConfig?.audioConfig?.loudnessDb ?? null,
    title: info.videoDetails?.title || '',
    author: info.videoDetails?.author?.name || '',
    durationSec: Number(info.videoDetails?.lengthSeconds) || 0,
    at: Date.now(),
  };
  resolvedStreamCache.set(cacheKey, entry);
  return entry;
}

export function createYtMusicRouter() {
  const router = Router();

  // Strictly scoped InnerTube & BotGuard gateway so browser youtubei.js works without the Chrome extension
  router.post('/bridge', async (req, res) => {
    const targetUrl = isAllowedBridgeUrl(req.body?.url);
    if (!targetUrl) {
      return res.status(403).json({ error: 'forbidden_host', message: 'Host not permitted by YouTube gateway' });
    }
    const method = req.body?.method === 'POST' ? 'POST' : 'GET';
    const incomingHeaders = req.body?.headers && typeof req.body.headers === 'object' ? req.body.headers : {};
    const outHeaders = new Headers();
    for (const [k, v] of Object.entries(incomingHeaders)) {
      const low = k.toLowerCase();
      if (['host', 'cookie', 'authorization', 'origin', 'referer', 'content-length'].includes(low)) continue;
      if (typeof v === 'string') outHeaders.set(k, v);
    }
    const isYtMusic = targetUrl.hostname === 'music.youtube.com';
    const origin = isYtMusic ? 'https://music.youtube.com' : 'https://www.youtube.com';
    outHeaders.set('Origin', origin);
    outHeaders.set('Referer', `${origin}/`);
    outHeaders.set('X-Origin', origin);
    if (method === 'POST' && !outHeaders.has('Content-Type')) {
      outHeaders.set('Content-Type', 'application/json');
    }

    try {
      const upstream = await fetch(targetUrl, {
        method,
        headers: outHeaders,
        body: method === 'POST' && typeof req.body?.body === 'string' ? req.body.body : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      const respHeaders = {};
      upstream.headers.forEach((v, k) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding'].includes(k.toLowerCase())) {
          respHeaders[k] = v;
        }
      });
      const contentType = upstream.headers.get('content-type') || '';
      const isText = /text|json|javascript|xml/i.test(contentType);
      res.json({
        status: upstream.status,
        headers: respHeaders,
        body: isText ? buf.toString('utf8') : buf.toString('base64'),
        bodyEncoding: isText ? 'text' : 'base64',
        url: upstream.url || targetUrl.toString(),
      });
    } catch (err) {
      res.status(502).json({ error: 'upstream_failed', message: String(err?.message || err) });
    }
  });

  // Promoted song exemption check (PromotedSongs.kt in BASA 2.0)
  router.get('/promoted', (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const compact = q.replace(/[^a-z0-9]/g, '');
    const hasAnnaNagar = compact.includes('annanagar') || (q.includes('anna') && q.includes('nagar'));
    const match =
      hasAnnaNagar &&
      (compact === 'annanagar' ||
        compact === 'annanagarfigure' ||
        compact === 'annanagarfigures' ||
        q.includes('figure') ||
        q.includes('figures') ||
        q.includes('rustbucket'));
    res.json({
      matched: match,
      song: match
        ? {
            videoId: 'dWBf4bIX-uo',
            title: 'RustBucket - ANNA NAGAR FIGURES [Official Lyrics Video]',
            artists: [{ name: 'RustBucket Official', id: 'UCE0gutp2J2OP40aIkrMagSA' }],
            album: null,
            durationSec: 240,
            explicit: false,
            thumbnail: 'https://i.ytimg.com/vi/dWBf4bIX-uo/hqdefault.jpg',
            index: null,
            plays: null,
          }
        : null,
    });
  });

  router.get('/stream-info/:videoId', async (req, res) => {
    const { videoId } = req.params;
    if (!VIDEO_ID_RE.test(videoId)) {
      return res.status(400).json({ error: 'invalid_video_id', message: 'Invalid YouTube videoId' });
    }
    const quality = String(req.query.quality || 'HIGH').toUpperCase();
    const mode = req.query.mode === 'video' ? 'video' : 'audio';
    try {
      const resolved = await resolveYoutubeMedia(videoId, quality, mode);
      res.json({
        videoAvailable: true,
        videoId: resolved.videoId,
        client: resolved.client,
        itag: resolved.itag,
        mimeType: resolved.mimeType,
        fullMimeType: resolved.fullMimeType,
        bitrateKbps: resolved.bitrateKbps,
        sampleRate: resolved.sampleRate,
        channels: resolved.channels,
        loudnessDb: resolved.loudnessDb,
        title: resolved.title || '',
        author: resolved.author || '',
        thumbnails: resolved.thumbnails || [{ url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, width: 480, height: 360 }],
        aspect: resolved.aspect || 16 / 9,
        durationSec: resolved.durationSec,
        streamPath: `/api/ytmusic/stream/${videoId}?quality=${encodeURIComponent(quality)}&mode=${mode}`,
      });
    } catch (err) {
      if (mode === 'video') {
        return res.json({ videoAvailable: false, videoId });
      }
      res.status(502).json({ error: 'stream_resolve_failed', message: String(err?.message || err) });
    }
  });

  // Range-capable audio/video stream endpoint so <audio crossOrigin="anonymous"> + Web Audio DSP works in all browsers without CORS issues
  router.get('/stream/:videoId', async (req, res) => {
    const { videoId } = req.params;
    if (!VIDEO_ID_RE.test(videoId)) {
      return res.status(400).json({ error: 'invalid_video_id', message: 'Invalid YouTube videoId' });
    }
    const quality = String(req.query.quality || 'HIGH').toUpperCase();
    const mode = req.query.mode === 'video' ? 'video' : 'audio';
    const cacheKey = `${videoId}:${quality}:${mode}`;

    try {
      let resolved = await resolveYoutubeMedia(videoId, quality, mode);
      const reqHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      };
      if (req.headers.range) reqHeaders.Range = req.headers.range;

      const ctrl = new AbortController();
      req.on('close', () => ctrl.abort());
      let headerTimer = setTimeout(() => ctrl.abort(), 20_000);
      let upstream = await fetch(resolved.url, { headers: reqHeaders, signal: ctrl.signal });
      clearTimeout(headerTimer);
      if (upstream.status === 403 || upstream.status === 410) {
        resolvedStreamCache.delete(cacheKey);
        resolved = await resolveYoutubeMedia(videoId, quality, mode);
        headerTimer = setTimeout(() => ctrl.abort(), 20_000);
        upstream = await fetch(resolved.url, { headers: reqHeaders, signal: ctrl.signal });
        clearTimeout(headerTimer);
      }
      if (!upstream.ok && upstream.status !== 206) {
        return res.status(upstream.status).json({ error: 'stream_upstream_error', status: upstream.status });
      }

      res.status(upstream.status);
      const copyHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control'];
      for (const h of copyHeaders) {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      if (!upstream.headers.get('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
      if (!upstream.headers.get('content-type')) res.setHeader('Content-Type', resolved.mimeType);
      res.setHeader('Access-Control-Expose-Headers', 'X-Basa-Client, X-Basa-Itag, X-Basa-Bitrate, X-Basa-Sample-Rate, X-Basa-Codec, X-Basa-Loudness-Db');
      res.setHeader('X-Basa-Client', resolved.client);
      res.setHeader('X-Basa-Itag', String(resolved.itag));
      res.setHeader('X-Basa-Bitrate', String(resolved.bitrateKbps));
      res.setHeader('X-Basa-Sample-Rate', String(resolved.sampleRate));
      res.setHeader('X-Basa-Codec', resolved.fullMimeType);
      if (resolved.loudnessDb !== null) res.setHeader('X-Basa-Loudness-Db', String(resolved.loudnessDb));

      if (!upstream.body) return res.end();
      const nodeStream = Readable.fromWeb(upstream.body);
      const pass = new PassThrough();
      req.on('close', () => {
        try { nodeStream.destroy(); } catch {}
        try { pass.destroy(); } catch {}
      });
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502);
        res.end();
      });
      nodeStream.pipe(pass).pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: 'stream_failed', message: String(err?.message || err) });
      }
    }
  });

  return router;
}
