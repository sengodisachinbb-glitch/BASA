import { Readable, PassThrough } from 'node:stream';
import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { all, one, run } from '../db/database.js';
import { assertSafeExternalUrl, decryptSecret, desEcbDecryptBase64, encryptSecret } from '../utils/crypto.js';

const MIN_USABLE_SAAVN_KBPS = 96;

function resolveSaavnStream(encryptedBase64, supports320 = false, highQuality = true) {
  if (!encryptedBase64) return null;
  try {
    let url = (desEcbDecryptBase64(encryptedBase64, '38346591') || '').trim();
    if (!url) return null;
    if (url.startsWith('http://')) url = `https://${url.slice(7)}`;
    const match = url.match(/_(48|96|160|320)\.(mp4|m4a|aac|mp3)(?=[?#]|$)/i);
    if (!match) return { url, kbps: null };
    const offeredKbps = Number(match[1]);
    if (supports320 && highQuality && offeredKbps < 320) {
      const upgraded = url.slice(0, match.index) + `_320.${match[2]}` + url.slice(match.index + match[0].length);
      return { url: upgraded, kbps: 320 };
    }
    return { url, kbps: offeredKbps };
  } catch {
    return null;
  }
}

async function fetchSaavnJson(params) {
  const url = new URL('https://www.jiosaavn.com/api.php');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const resp = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'X-Forwarded-For': '49.36.0.1',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(10_000),
  });
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function qualityParamForAddon(quality) {
  const q = String(quality || 'LOSSLESS').toUpperCase();
  if (q === 'LOW') return 'LOW';
  if (q === 'HIGH' || q === 'MEDIUM') return 'HIGH';
  return 'LOSSLESS';
}

function withBaseQuery(rawUrl, settings = [], extra = {}) {
  const u = new URL(rawUrl);
  for (const s of settings) {
    if (s?.key && s?.default !== undefined && !u.searchParams.has(s.key)) {
      u.searchParams.set(s.key, String(s.default));
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  }
  return u;
}

export function createSourcesRouter() {
  const router = Router();

  router.get('/', async (req, res) => {
    const rows = await all('SELECT * FROM addons_sources WHERE user_id = ? ORDER BY sort_order ASC, updated_at ASC', [
      req.user.id,
    ]);
    res.json({
      sources: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        name: r.name,
        baseUrl: r.base_url,
        config: (() => { try { return JSON.parse(r.config_json); } catch { return {}; } })(),
        hasCredentials: !!r.encrypted_auth,
        enabled: !!r.enabled,
        sortOrder: r.sort_order,
        lastHealth: (() => { try { return r.last_health_json ? JSON.parse(r.last_health_json) : null; } catch { return null; } })(),
        updatedAt: r.updated_at,
      })),
    });
  });

  // Identify Addon / ModuleIndex / WebDAV server
  router.post('/identify', async (req, res) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim().replace(/\/+$/, '') : '';
    let base;
    try {
      base = assertSafeExternalUrl(rawUrl);
    } catch (err) {
      return res.status(400).json({ error: 'invalid_url', message: err.message });
    }

    const baseStr = base.toString().replace(/\/+$/, '');
    const t0 = Date.now();
    // 1. Check /manifest.json (Addon)
    try {
      const mResp = await fetch(`${baseStr}/manifest.json`, { signal: AbortSignal.timeout(8000) });
      if (mResp.ok) {
        const manifest = await mResp.json();
        if (manifest && (manifest.name || manifest.id || manifest.resources)) {
          return res.json({
            kind: 'addon',
            name: manifest.name || base.hostname,
            baseUrl: baseStr,
            manifest,
            latencyMs: Date.now() - t0,
          });
        }
      }
    } catch {}

    // 2. Check /index.json or direct URL for QuickJS ModuleIndex
    try {
      const idxUrl = baseStr.endsWith('.json') ? baseStr : `${baseStr}/index.json`;
      const iResp = await fetch(idxUrl, { signal: AbortSignal.timeout(8000) });
      if (iResp.ok) {
        const index = await iResp.json();
        if (index && typeof index === 'object') {
          return res.json({
            kind: 'module',
            name: index.name || `Modules (${base.hostname})`,
            baseUrl: baseStr,
            index,
            latencyMs: Date.now() - t0,
          });
        }
      }
    } catch {}

    // 3. Check WebDAV OPTIONS / PROPFIND
    try {
      const headers = {};
      if (req.body?.username) {
        const token = Buffer.from(`${req.body.username}:${req.body.password || ''}`).toString('base64');
        headers.Authorization = `Basic ${token}`;
      }
      const wResp = await fetch(baseStr, { method: 'OPTIONS', headers, signal: AbortSignal.timeout(8000) });
      if (wResp.headers.get('dav') || wResp.status === 401 || wResp.status === 200 || wResp.status === 207) {
        return res.json({
          kind: 'webdav',
          name: `WebDAV (${base.hostname})`,
          baseUrl: baseStr,
          davHeader: wResp.headers.get('dav'),
          latencyMs: Date.now() - t0,
        });
      }
    } catch {}

    return res.status(400).json({ error: 'unsupported_source', message: 'Could not identify Addon manifest, Module index, or WebDAV endpoint' });
  });

  router.post('/', async (req, res) => {
    const kind = ['addon', 'module', 'webdav'].includes(req.body?.kind) ? req.body.kind : 'addon';
    const rawUrl = typeof req.body?.baseUrl === 'string' ? req.body.baseUrl.trim().replace(/\/+$/, '') : '';
    let parsed;
    try {
      parsed = assertSafeExternalUrl(rawUrl);
    } catch (err) {
      return res.status(400).json({ error: 'invalid_url', message: err.message });
    }

    const name = typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim().slice(0, 120) : parsed.hostname;
    const configObj = req.body?.config && typeof req.body.config === 'object' ? req.body.config : {};
    const authPayload = req.body?.username
      ? encryptSecret({ username: String(req.body.username), password: String(req.body.password || '') })
      : null;

    const existingRows = await all('SELECT sort_order FROM addons_sources WHERE user_id = ? ORDER BY sort_order DESC LIMIT 1', [req.user.id]);
    const nextOrder = existingRows[0] ? Number(existingRows[0].sort_order) + 1 : 0;
    const id = `src-${uuidv4().slice(0, 10)}`;
    const now = Date.now();

    await run(
      `INSERT INTO addons_sources (id, user_id, kind, name, base_url, config_json, encrypted_auth, enabled, sort_order, last_health_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?)`,
      [id, req.user.id, kind, name, parsed.toString().replace(/\/+$/, ''), JSON.stringify(configObj), authPayload, nextOrder, now],
    );
    res.status(201).json({ id, kind, name, baseUrl: parsed.toString().replace(/\/+$/, ''), enabled: true, sortOrder: nextOrder });
  });

  router.patch('/:id', async (req, res) => {
    const row = await one('SELECT * FROM addons_sources WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'Source not found' });
    const enabled = typeof req.body?.enabled === 'boolean' ? (req.body.enabled ? 1 : 0) : row.enabled;
    const name = typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim().slice(0, 120) : row.name;
    const sortOrder = Number.isInteger(req.body?.sortOrder) ? req.body.sortOrder : row.sort_order;
    await run('UPDATE addons_sources SET enabled = ?, name = ?, sort_order = ?, updated_at = ? WHERE id = ?', [
      enabled,
      name,
      sortOrder,
      Date.now(),
      row.id,
    ]);
    res.json({ ok: true });
  });

  router.delete('/:id', async (req, res) => {
    await run('DELETE FROM addons_sources WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    res.json({ ok: true });
  });

  router.post('/:id/test', async (req, res) => {
    const row = await one('SELECT * FROM addons_sources WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'Source not found' });
    const t0 = Date.now();
    try {
      let ok = false;
      let detail = '';
      if (row.kind === 'addon') {
        const resp = await fetch(`${row.base_url}/manifest.json`, { signal: AbortSignal.timeout(8000) });
        ok = resp.ok;
        const manifest = ok ? await resp.json() : null;
        detail = manifest ? `${manifest.name || row.name} v${manifest.version || '1.0'}` : `HTTP ${resp.status}`;
        if (manifest) {
          const cfg = (() => { try { return JSON.parse(row.config_json); } catch { return {}; } })();
          cfg.manifest = manifest;
          await run('UPDATE addons_sources SET config_json = ? WHERE id = ?', [JSON.stringify(cfg), row.id]);
        }
      } else if (row.kind === 'module') {
        const url = row.base_url.endsWith('.json') ? row.base_url : `${row.base_url}/index.json`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
        ok = resp.ok;
        detail = ok ? 'Module index reachable' : `HTTP ${resp.status}`;
      } else if (row.kind === 'webdav') {
        const creds = row.encrypted_auth ? JSON.parse(decryptSecret(row.encrypted_auth) || '{}') : null;
        const headers = { Depth: '0' };
        if (creds?.username) headers.Authorization = `Basic ${Buffer.from(`${creds.username}:${creds.password || ''}`).toString('base64')}`;
        const resp = await fetch(row.base_url, { method: 'PROPFIND', headers, signal: AbortSignal.timeout(8000) });
        ok = resp.status === 207 || resp.ok;
        detail = ok ? 'WebDAV PROPFIND OK' : `HTTP ${resp.status}`;
      }
      const health = { ok, latencyMs: Date.now() - t0, detail, checkedAt: Date.now() };
      await run('UPDATE addons_sources SET last_health_json = ? WHERE id = ?', [JSON.stringify(health), row.id]);
      res.json(health);
    } catch (err) {
      const health = { ok: false, latencyMs: Date.now() - t0, detail: String(err?.message || err), checkedAt: Date.now() };
      await run('UPDATE addons_sources SET last_health_json = ? WHERE id = ?', [JSON.stringify(health), row.id]);
      res.json(health);
    }
  });

  // Search across configured Addons + optional JioSaavn
  router.get('/search', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const quality = qualityParamForAddon(req.query.quality);
    const includeJioSaavn = req.query.jiosaavn === 'true';
    if (!q) return res.json({ results: [] });

    const rows = await all('SELECT * FROM addons_sources WHERE user_id = ? AND enabled = 1 ORDER BY sort_order ASC', [
      req.user.id,
    ]);
    const results = [];

    await Promise.allSettled(
      rows
        .filter((r) => r.kind === 'addon')
        .map(async (r) => {
          const cfg = (() => { try { return JSON.parse(r.config_json); } catch { return {}; } })();
          const settings = Array.isArray(cfg?.manifest?.settings) ? cfg.manifest.settings : [];
          const url = withBaseQuery(`${r.base_url}/search`, settings, { q, quality, atmos: 'auto' });
          const resp = await fetch(url, { signal: AbortSignal.timeout(10_000) });
          if (!resp.ok) return;
          const data = await resp.json();
          const tracks = Array.isArray(data?.tracks) ? data.tracks : Array.isArray(data) ? data : [];
          for (const t of tracks.slice(0, 30)) {
            if (!t?.id || !t?.title) continue;
            results.push({
              sourceId: r.id,
              sourceKind: 'addon',
              sourceName: r.name,
              videoId: `src:${r.id}::${t.id}`,
              trackId: String(t.id),
              title: String(t.title),
              artists: String(t.artist || '')
                .split(',')
                .map((s) => ({ name: s.trim(), id: null }))
                .filter((a) => a.name),
              album: t.album ? { name: String(t.album), id: null } : null,
              durationSec: typeof t.duration === 'number' ? Math.round(t.duration) : null,
              thumbnail: t.artworkURL || t.albumArtworkURL || null,
              format: t.format || null,
              audioQuality: t.audioQuality || null,
              atmos: !!t.atmos,
              streamUrl: `/api/sources/${r.id}/stream/${encodeURIComponent(String(t.id))}?quality=${quality}`,
            });
          }
        }),
    );

    if (includeJioSaavn) {
      const data = await fetchSaavnJson({
        __call: 'search.getResults',
        _format: 'json',
        _marker: '0',
        ctx: 'web6dot0',
        n: '15',
        p: '1',
        q,
      });
      const list = Array.isArray(data?.results) ? data.results : [];
      for (const item of list) {
        const enc = item?.encrypted_media_url || item?.more_info?.encrypted_media_url;
        const rawTitle = item?.song || item?.title || '';
        if (!item?.id || !rawTitle || !enc) continue;
        const cleanText = (s) =>
          String(s || '')
            .replace(/&quot;/g, '"')
            .replace(/&#039;|&apos;/g, "'")
            .replace(/&amp;/g, '&');
        const primaryArtistsRaw =
          item?.primary_artists ||
          item?.more_info?.artistMap?.primary_artists?.map((a) => a.name).join(', ') ||
          item?.subtitle ||
          '';
        const is320 = String(item?.['320kbps'] ?? item?.more_info?.['320kbps'] ?? '').toLowerCase() === 'true';
        const albumName = item?.album || item?.more_info?.album || null;
        results.push({
          sourceId: 'jiosaavn',
          sourceKind: 'jiosaavn',
          sourceName: 'JioSaavn',
          videoId: `saavn:${item.id}`,
          trackId: String(item.id),
          title: cleanText(rawTitle),
          artists: cleanText(primaryArtistsRaw)
            .split(',')
            .map((s) => ({ name: s.trim(), id: null }))
            .filter((a) => a.name),
          album: albumName ? { name: cleanText(albumName), id: null } : null,
          durationSec: Number(item?.duration ?? item?.more_info?.duration) || null,
          thumbnail: typeof item.image === 'string' ? item.image.replace('150x150', '500x500') : null,
          format: 'AAC / MP4',
          audioQuality: is320 ? 'High Quality (320kbps AAC)' : 'Standard (160kbps AAC)',
          streamUrl: `/api/sources/jiosaavn/stream/${encodeURIComponent(String(item.id))}?hq=${is320 ? '1' : '0'}`,
        });
      }
    }

    res.json({ results });
  });

  // JioSaavn direct DES-decrypted Range stream (must register BEFORE `/:id/stream/:trackId`!)
  router.get('/jiosaavn/stream/:songId', async (req, res) => {
    try {
      const data = await fetchSaavnJson({
        __call: 'song.getDetails',
        _format: 'json',
        cc: 'in',
        pids: req.params.songId,
      });
      const song = data?.[req.params.songId] || data?.songs?.[0];
      const enc = song?.encrypted_media_url || song?.more_info?.encrypted_media_url;
      const supports320 = String(song?.['320kbps'] ?? song?.more_info?.['320kbps'] ?? '').toLowerCase() === 'true';
      const stream = resolveSaavnStream(enc, supports320, req.query.hq !== '0');
      if (!stream?.url) return res.status(404).json({ error: 'saavn_stream_not_found' });
      // Original JioSaavnSource.kt refuses <= 96kbps unless explicitly capped to low data saver
      if (stream.kbps !== null && stream.kbps <= MIN_USABLE_SAAVN_KBPS && req.query.hq !== '0') {
        return res.status(404).json({ error: 'saavn_quality_below_threshold', kbps: stream.kbps });
      }
      if (req.query.meta === '1') {
        return res.json({
          bitrate: stream.kbps ?? 160,
          codec: 'mp4a.40.2',
          container: 'mp4',
          sampleRate: 44100,
          lossless: false,
        });
      }

      const mediaUrl = assertSafeExternalUrl(stream.url);
      const headers = {};
      if (req.headers.range) headers.Range = req.headers.range;
      const mediaResp = await fetch(mediaUrl, { headers, signal: AbortSignal.timeout(20_000) });
      res.status(mediaResp.status);
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const val = mediaResp.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      res.setHeader('Access-Control-Expose-Headers', 'X-Basa-Client, X-Basa-Codec, X-Basa-Bitrate');
      res.setHeader('X-Basa-Client', 'JIOSAAVN');
      res.setHeader('X-Basa-Codec', 'mp4a.40.2');
      res.setHeader('X-Basa-Bitrate', String(stream.kbps ?? 160));

      if (!mediaResp.body) return res.end();
      const s = Readable.fromWeb(mediaResp.body);
      s.pipe(res);
    } catch (err) {
      if (!res.headersSent) res.status(502).json({ error: 'saavn_failed', message: String(err?.message || err) });
    }
  });

  // Resolve and stream an Addon track safely by registered sourceId
  router.get('/:id/stream/:trackId', async (req, res) => {
    const row = await one('SELECT * FROM addons_sources WHERE id = ? AND user_id = ? AND kind = ?', [
      req.params.id,
      req.user.id,
      'addon',
    ]);
    if (!row) return res.status(404).json({ error: 'source_not_found' });

    const cfg = (() => { try { return JSON.parse(row.config_json); } catch { return {}; } })();
    const settings = Array.isArray(cfg?.manifest?.settings) ? cfg.manifest.settings : [];
    const quality = qualityParamForAddon(req.query.quality);
    const streamReqUrl = withBaseQuery(`${row.base_url}/stream/${encodeURIComponent(req.params.trackId)}`, settings, {
      quality,
      atmos: 'auto',
    });

    try {
      const resp = await fetch(streamReqUrl, { signal: AbortSignal.timeout(12_000) });
      if (!resp.ok) return res.status(resp.status).json({ error: 'addon_stream_error' });
      const payload = await resp.json();
      if (payload?.encrypted) return res.status(403).json({ error: 'encrypted_stream_unsupported' });
      if (payload?.error) return res.status(502).json({ error: 'addon_error', message: payload.error });

      // Metadata-only probe
      if (req.query.meta === '1') return res.json(payload);

      if (payload?.manifest && !payload?.url) {
        res.setHeader('Content-Type', 'application/dash+xml');
        return res.send(payload.manifest);
      }
      if (!payload?.url) return res.status(404).json({ error: 'no_stream_url' });

      const mediaUrl = assertSafeExternalUrl(payload.url);
      const headers = {};
      if (req.headers.range) headers.Range = req.headers.range;
      if (payload.headers && typeof payload.headers === 'object') {
        for (const [k, v] of Object.entries(payload.headers)) {
          if (typeof v === 'string') headers[k] = v;
        }
      }
      const mediaResp = await fetch(mediaUrl, { headers, signal: AbortSignal.timeout(25_000) });
      res.status(mediaResp.status);
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const val = mediaResp.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      res.setHeader('Access-Control-Expose-Headers', 'X-Basa-Client, X-Basa-Bitrate, X-Basa-Sample-Rate, X-Basa-Bit-Depth, X-Basa-Codec');
      res.setHeader('X-Basa-Client', `ADDON:${row.name}`);
      if (payload.codec || payload.format) res.setHeader('X-Basa-Codec', String(payload.codec || payload.format));
      if (payload.bitrate) res.setHeader('X-Basa-Bitrate', String(payload.bitrate));
      if (payload.sampleRate) res.setHeader('X-Basa-Sample-Rate', String(payload.sampleRate));
      if (payload.bitDepth) res.setHeader('X-Basa-Bit-Depth', String(payload.bitDepth));

      if (!mediaResp.body) return res.end();
      const pass = new PassThrough();
      const s = Readable.fromWeb(mediaResp.body);
      req.on('close', () => { try { s.destroy(); pass.destroy(); } catch {} });
      s.pipe(pass).pipe(res);
    } catch (err) {
      if (!res.headersSent) res.status(502).json({ error: 'addon_proxy_failed', message: String(err?.message || err) });
    }
  });

  // WebDAV folder browser & Range stream for registered sourceId
  router.get('/webdav/:id/files', async (req, res) => {
    const row = await one('SELECT * FROM addons_sources WHERE id = ? AND user_id = ? AND kind = ?', [
      req.params.id,
      req.user.id,
      'webdav',
    ]);
    if (!row) return res.status(404).json({ error: 'not_found' });
    const creds = row.encrypted_auth ? JSON.parse(decryptSecret(row.encrypted_auth) || '{}') : null;
    const headers = { Depth: '1', Accept: 'application/xml' };
    if (creds?.username) headers.Authorization = `Basic ${Buffer.from(`${creds.username}:${creds.password || ''}`).toString('base64')}`;

    const subPath = typeof req.query.path === 'string' ? req.query.path.replace(/^\/+/, '') : '';
    const targetUrl = subPath ? `${row.base_url}/${subPath}` : row.base_url;
    try {
      const resp = await fetch(targetUrl, {
        method: 'PROPFIND',
        headers,
        signal: AbortSignal.timeout(12_000),
      });
      if (!resp.ok && resp.status !== 207) return res.status(resp.status).json({ error: 'webdav_error' });
      const xml = await resp.text();
      const hrefs = [...xml.matchAll(/<(?:[a-z0-9]+:)?href[^>]*>([^<]+)<\/(?:[a-z0-9]+:)?href>/gi)]
        .map((m) => decodeURIComponent(m[1]))
        .filter((h) => /\.(flac|alac|mp3|m4a|wav|opus|ogg|aac)$/i.test(h));
      const files = hrefs.map((href) => {
        const cleanName = href.split('/').filter(Boolean).pop() || href;
        const title = cleanName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
        return {
          videoId: `webdav:${row.id}:${Buffer.from(href).toString('base64url')}`,
          title,
          artists: [{ name: row.name, id: null }],
          album: { name: 'WebDAV Library', id: null },
          durationSec: null,
          explicit: false,
          thumbnail: null,
          index: null,
          plays: null,
          streamUrl: `/api/sources/webdav/${row.id}/stream?href=${encodeURIComponent(href)}`,
        };
      });
      res.json({ files });
    } catch (err) {
      res.status(502).json({ error: 'webdav_failed', message: String(err?.message || err) });
    }
  });

  router.get('/webdav/:id/stream', async (req, res) => {
    const row = await one('SELECT * FROM addons_sources WHERE id = ? AND user_id = ? AND kind = ?', [
      req.params.id,
      req.user.id,
      'webdav',
    ]);
    if (!row) return res.status(404).end();
    const href = typeof req.query.href === 'string' ? req.query.href : '';
    const base = new URL(row.base_url);
    const mediaUrl = href.startsWith('http://') || href.startsWith('https://') ? new URL(href) : new URL(href, base.origin);
    if (mediaUrl.origin !== base.origin) return res.status(403).end();

    const creds = row.encrypted_auth ? JSON.parse(decryptSecret(row.encrypted_auth) || '{}') : null;
    const headers = {};
    if (creds?.username) headers.Authorization = `Basic ${Buffer.from(`${creds.username}:${creds.password || ''}`).toString('base64')}`;
    if (req.headers.range) headers.Range = req.headers.range;

    try {
      const mediaResp = await fetch(mediaUrl, { headers, signal: AbortSignal.timeout(25_000) });
      res.status(mediaResp.status);
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const val = mediaResp.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      res.setHeader('X-Basa-Client', `WEBDAV:${row.name}`);
      if (!mediaResp.body) return res.end();
      Readable.fromWeb(mediaResp.body).pipe(res);
    } catch {
      if (!res.headersSent) res.status(502).end();
    }
  });

  return router;
}
