import { Router } from 'express';
import { PassThrough, Readable } from 'node:stream';
import ytdl from '@distube/ytdl-core';
import { Constants, Innertube, Platform, UniversalCache } from 'youtubei.js';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const DEFAULT_WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_MOBILE_WEB_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

export const AUDIO_CLIENT_ORDER = [
  'VISIONOS',
  'IOS',
  'ANDROID_VR',
  'TV_SIMPLY',
  'ANDROID',
  'YTMUSIC',
  'WEB',
  'MWEB',
  'TV',
];

export const VIDEO_CLIENT_ORDER = [
  'VISIONOS',
  'IOS',
  'ANDROID_VR',
  'TV_SIMPLY',
  'ANDROID',
  'MWEB',
  'YTMUSIC',
  'WEB',
];

export function buildClientFetchHeaders(client, rangeHeader = null) {
  const meta = Constants?.CLIENTS?.[client];
  const headers = {};
  if (client === 'VISIONOS') {
    headers['User-Agent'] =
      meta?.USER_AGENT ||
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
  } else if (client === 'IOS' || client === 'ANDROID_VR' || client === 'ANDROID') {
    if (meta?.USER_AGENT) headers['User-Agent'] = meta.USER_AGENT;
  } else if (client === 'TV' || client === 'TV_SIMPLY' || client === 'TV_EMBEDDED') {
    headers['User-Agent'] = meta?.USER_AGENT || 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version';
    headers.Origin = 'https://www.youtube.com';
    headers.Referer = 'https://www.youtube.com/tv';
  } else if (client === 'YTMUSIC') {
    headers['User-Agent'] = DEFAULT_WEB_UA;
    headers.Origin = 'https://music.youtube.com';
    headers.Referer = 'https://music.youtube.com/';
  } else if (client === 'MWEB') {
    headers['User-Agent'] = DEFAULT_MOBILE_WEB_UA;
    headers.Origin = 'https://www.youtube.com';
    headers.Referer = 'https://www.youtube.com/';
  } else {
    headers['User-Agent'] = DEFAULT_WEB_UA;
  }
  if (rangeHeader) headers.Range = rangeHeader;
  return headers;
}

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

export function rankAudioFormats(formats, quality = 'HIGH') {
  const audioOnly = formats.filter((f) => f.has_audio && !f.has_video && (f.url || f.signature_cipher || f.cipher));
  if (!audioOnly.length) return [];
  const noDrc = audioOnly.filter((f) => !f.is_drc);
  const pool = noDrc.length ? noDrc : audioOnly;
  const q = String(quality || 'HIGH').toUpperCase();

  let ranked;
  const sortedAsc = [...pool].sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));
  if (q === 'LOW') {
    const low = sortedAsc.filter((f) => (f.bitrate || 0) >= 48_000);
    ranked = [...low, ...sortedAsc.filter((f) => (f.bitrate || 0) < 48_000)];
  } else if (q === 'MEDIUM') {
    const mid = pool.filter((f) => (f.bitrate || 0) <= 150_000).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    ranked = [...mid, ...sortedAsc.filter((f) => (f.bitrate || 0) > 150_000)];
  } else {
    // Prefer Opus/WebM or MP4A highest bitrate for HIGH / LOSSLESS YouTube fallback
    ranked = [...pool].sort((a, b) => {
      const aOpus = /opus/i.test(a.mime_type || '') ? 1 : 0;
      const bOpus = /opus/i.test(b.mime_type || '') ? 1 : 0;
      if (aOpus !== bOpus) return bOpus - aOpus;
      return (b.bitrate || 0) - (a.bitrate || 0);
    });
  }
  const seen = new Set();
  return ranked.filter((f) => {
    const key = `${f.itag ?? ''}:${f.mime_type ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function pickBestAudioFormat(formats, quality = 'HIGH') {
  return rankAudioFormats(formats, quality)[0] || null;
}

export function rankVideoFormats(formats) {
  const wide = (f) => !f.width || !f.height || f.width / f.height >= 1.2;
  const mp4Video = formats.filter(
    (f) => f.has_video && wide(f) && /mp4/i.test(f.mime_type || '') && (f.url || f.signature_cipher || f.cipher),
  );
  const muxed = mp4Video.filter((f) => f.has_audio);
  const other = formats.filter((f) => f.has_video && wide(f) && (f.url || f.signature_cipher || f.cipher));
  const pool = [...muxed, ...mp4Video.filter((f) => !f.has_audio), ...other];
  const dedup = [];
  const seen = new Set();
  for (const f of pool) {
    const key = `${f.itag ?? ''}:${f.mime_type ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      dedup.push(f);
    }
  }
  return dedup.sort((a, b) => Math.abs((a.height || 720) - 720) - Math.abs((b.height || 720) - 720));
}

async function probeUpstreamCdnUrl(directUrl, client) {
  const headers = buildClientFetchHeaders(client, 'bytes=0-63');
  const probe = await fetch(directUrl, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(4500),
  }).catch(() => null);
  if (!probe || (!probe.ok && probe.status !== 206)) return { ok: false, status: probe?.status || 0 };
  const ctype = (probe.headers.get('content-type') || '').toLowerCase();
  if (ctype.includes('text/html') || ctype.includes('application/json')) {
    return { ok: false, status: probe.status };
  }
  try { await probe.body?.cancel?.(); } catch {}
  return { ok: true, status: probe.status, upstreamHeaders: buildClientFetchHeaders(client) };
}

async function resolveYoutubeMedia(videoId, quality = 'HIGH', mode = 'audio', options = {}) {
  const excluded = new Set(Array.isArray(options.excludeClients) ? options.excludeClients : []);
  const cacheKey = `${videoId}:${quality}:${mode}`;
  if (!excluded.size && !options.bypassCache) {
    const cached = resolvedStreamCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached;
  }

  const yt = await getServerInnertube();
  const baseClients = mode === 'video' ? VIDEO_CLIENT_ORDER : AUDIO_CLIENT_ORDER;
  const clients = baseClients.filter((c) => !excluded.has(c));
  const failures = [];

  for (const client of clients) {
    try {
      const playerArgs = {
        videoId,
        client,
        contentCheckOk: true,
        racyCheckOk: true,
        playbackContext: {
          contentPlaybackContext: {
            signatureTimestamp: yt.session.player?.signature_timestamp,
          },
        },
      };
      if (options.poToken && ['YTMUSIC', 'WEB', 'MWEB'].includes(client)) {
        playerArgs.serviceIntegrityDimensions = { poToken: options.poToken };
      }

      const resp = await yt.actions.execute('/player', playerArgs);
      const data = resp?.data || {};
      const status = data.playabilityStatus?.status;
      if (status !== 'OK') {
        failures.push(`${client}:${status || 'NO_STATUS'}`);
        continue;
      }
      const streamingData = data.streamingData;
      if (!streamingData) {
        failures.push(`${client}:NO_STREAMING_DATA`);
        continue;
      }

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

      const candidates =
        mode === 'video' ? rankVideoFormats(normalized).slice(0, 3) : rankAudioFormats(normalized, quality).slice(0, 3);
      if (!candidates.length) {
        failures.push(`${client}:NO_MATCHING_FORMAT`);
        continue;
      }

      let accepted = null;
      for (const chosen of candidates) {
        let directUrl = chosen.url || null;
        if (!directUrl && (chosen.signature_cipher || chosen.cipher) && yt.session.player) {
          directUrl = await yt.session.player.decipher(
            undefined,
            chosen.signature_cipher || chosen.cipher,
            undefined,
          );
        }
        if (!directUrl) continue;
        if (options.poToken && ['YTMUSIC', 'WEB', 'MWEB'].includes(client)) {
          const u = new URL(directUrl);
          if (!u.searchParams.has('pot')) u.searchParams.set('pot', options.poToken);
          directUrl = u.toString();
        }

        const probe = await probeUpstreamCdnUrl(directUrl, client);
        if (probe.ok) {
          accepted = { chosen, directUrl, upstreamHeaders: probe.upstreamHeaders };
          break;
        }
        failures.push(`${client}:${chosen.itag}:${probe.status}`);
      }
      if (!accepted) continue;

      const { chosen, directUrl, upstreamHeaders } = accepted;
      const loudnessDb = data.playerConfig?.audioConfig?.loudnessDb ?? null;
      const details = data.videoDetails || {};
      const entry = {
        videoId,
        url: directUrl,
        upstreamHeaders,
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
    } catch (err) {
      failures.push(`${client}:${err?.message || 'ERR'}`);
    }
  }

  // Fallback via @distube/ytdl-core (only accept if upstream Range probe passes)
  if (!excluded.has('YTDL')) {
    try {
      const info = await ytdl.getInfo(`https://www.youtube.com/watch?v=${videoId}`);
      const formats = mode === 'video'
        ? info.formats.filter((f) => f.hasVideo && f.url && (!f.width || !f.height || f.width / f.height >= 1.2))
        : info.formats.filter((f) => f.hasAudio && !f.hasVideo && f.url);
      const sorted = [...formats].sort((a, b) => (b.audioBitrate || b.bitrate || 0) - (a.audioBitrate || a.bitrate || 0));
      const pool = quality === 'LOW' ? [...sorted].reverse() : sorted;
      for (const cand of pool.slice(0, 4)) {
        const probe = await probeUpstreamCdnUrl(cand.url, 'WEB');
        if (!probe.ok) {
          failures.push(`YTDL:${cand.itag}:${probe.status}`);
          continue;
        }
        const entry = {
          videoId,
          url: cand.url,
          upstreamHeaders: probe.upstreamHeaders,
          client: 'YTDL',
          itag: cand.itag,
          mimeType: (cand.mimeType || 'audio/webm').split(';')[0],
          fullMimeType: cand.mimeType || 'audio/webm',
          bitrateKbps: cand.audioBitrate || Math.round((cand.bitrate || 128000) / 1000),
          sampleRate: Number(cand.audioSampleRate) || 48000,
          channels: cand.audioChannels || 2,
          contentLength: Number(cand.contentLength) || null,
          loudnessDb: info.player_response?.playerConfig?.audioConfig?.loudnessDb ?? null,
          title: info.videoDetails?.title || '',
          author: info.videoDetails?.author?.name || '',
          thumbnails: [{ url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, width: 480, height: 360 }],
          aspect: 16 / 9,
          durationSec: Number(info.videoDetails?.lengthSeconds) || 0,
          at: Date.now(),
        };
        resolvedStreamCache.set(cacheKey, entry);
        return entry;
      }
    } catch (err) {
      failures.push(`YTDL:${err?.message || 'ERR'}`);
    }
  }

  throw new Error(`No accessible stream (${failures.slice(0, 8).join(', ') || 'all clients refused'})`);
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
    const bust = req.query.bust === '1' || req.query.bust === 'true';
    const excludeClients = typeof req.query.exclude === 'string'
      ? req.query.exclude.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const poToken = typeof req.query.pot === 'string' ? req.query.pot.trim() : null;
    if (bust) resolvedStreamCache.delete(`${videoId}:${quality}:${mode}`);
    try {
      const resolved = await resolveYoutubeMedia(videoId, quality, mode, {
        excludeClients,
        bypassCache: bust,
        poToken,
      });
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
    const bust = req.query.bust === '1' || req.query.bust === 'true';
    const excludeClients = typeof req.query.exclude === 'string'
      ? req.query.exclude.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const poToken = typeof req.query.pot === 'string' ? req.query.pot.trim() : null;
    const cacheKey = `${videoId}:${quality}:${mode}`;

    try {
      if (bust) resolvedStreamCache.delete(cacheKey);
      let resolved = await resolveYoutubeMedia(videoId, quality, mode, {
        excludeClients,
        bypassCache: bust,
        poToken,
      });

      if (req.query.meta === '1') {
        return res.json({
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
          title: resolved.title,
          author: resolved.author,
          durationSec: resolved.durationSec,
        });
      }

      const ctrl = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ctrl.abort();
      });

      let upstream = null;
      const triedClients = [...excludeClients];
      for (let attempt = 0; attempt < 3; attempt++) {
        const reqHeaders = {
          ...(resolved.upstreamHeaders || buildClientFetchHeaders(resolved.client)),
        };
        if (req.headers.range) reqHeaders.Range = req.headers.range;

        const headerTimer = setTimeout(() => ctrl.abort(), 20_000);
        upstream = await fetch(resolved.url, { headers: reqHeaders, redirect: 'follow', signal: ctrl.signal });
        clearTimeout(headerTimer);

        if (upstream.ok || upstream.status === 206) break;
        if (upstream.status === 401 || upstream.status === 403 || upstream.status === 410) {
          try { await upstream.body?.cancel?.(); } catch {}
          resolvedStreamCache.delete(cacheKey);
          triedClients.push(resolved.client);
          if (attempt < 2) {
            try {
              resolved = await resolveYoutubeMedia(videoId, quality, mode, {
                excludeClients: triedClients,
                bypassCache: true,
                poToken,
              });
              continue;
            } catch {
              break;
            }
          }
        }
        break;
      }

      if (!upstream || (!upstream.ok && upstream.status !== 206)) {
        return res.status(upstream?.status || 502).json({
          error: 'stream_upstream_error',
          status: upstream?.status || 502,
          client: resolved?.client || null,
        });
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
      res.on('close', () => {
        if (!res.writableEnded) {
          try { nodeStream.destroy(); } catch {}
          try { pass.destroy(); } catch {}
        }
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
