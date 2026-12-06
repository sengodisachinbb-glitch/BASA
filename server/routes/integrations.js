import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';
import { all, one, run } from '../db/database.js';
import { decryptSecret, encryptSecret, md5Hex, randomHex } from '../utils/crypto.js';

const pendingStates = new Map();

function savePendingState(userId, provider, extra = {}) {
  const state = randomHex(16);
  pendingStates.set(state, { userId, provider, createdAt: Date.now(), ...extra });
  for (const [k, v] of pendingStates.entries()) {
    if (Date.now() - v.createdAt > 15 * 60_000) pendingStates.delete(k);
  }
  return state;
}

// ---- Discord Local IPC RPC Client (connects to local Discord Desktop socket when available) ----
let discordIpcSocket = null;
let discordIpcReady = false;
let discordIpcLastError = null;
let discordIpcUser = null;

function discordPipeCandidates() {
  if (process.platform === 'win32') {
    return Array.from({ length: 10 }, (_, i) => `\\\\.\\pipe\\discord-ipc-${i}`);
  }
  const base = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || os.tmpdir() || '/tmp';
  return Array.from({ length: 10 }, (_, i) => path.join(base, `discord-ipc-${i}`));
}

function sendIpcFrame(socket, op, payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(8);
  header.writeInt32LE(op, 0);
  header.writeInt32LE(data.length, 4);
  socket.write(Buffer.concat([header, data]));
}

async function ensureDiscordIpc() {
  if (discordIpcSocket && discordIpcReady) return true;
  for (const pipePath of discordPipeCandidates()) {
    const ok = await new Promise((resolve) => {
      const sock = net.createConnection(pipePath);
      const timer = setTimeout(() => {
        try { sock.destroy(); } catch {}
        resolve(false);
      }, 600);
      sock.once('connect', () => {
        clearTimeout(timer);
        discordIpcSocket = sock;
        discordIpcLastError = null;
        sock.on('data', (chunk) => {
          if (chunk.length > 8) {
            try {
              const json = JSON.parse(chunk.subarray(8).toString('utf8'));
              if (json?.evt === 'READY') {
                discordIpcReady = true;
                discordIpcUser = json?.data?.user || null;
              }
            } catch {}
          }
        });
        sock.on('close', () => {
          discordIpcReady = false;
          discordIpcSocket = null;
        });
        sock.on('error', () => {
          discordIpcReady = false;
          discordIpcSocket = null;
        });
        sendIpcFrame(sock, 0, { v: 1, client_id: config.discord.clientId });
        resolve(true);
      });
      sock.once('error', () => {
        clearTimeout(timer);
        try { sock.destroy(); } catch {}
        resolve(false);
      });
    });
    if (ok) {
      await new Promise((r) => setTimeout(r, 200));
      return true;
    }
  }
  discordIpcLastError = 'Discord Desktop app is not running locally (or IPC socket not found)';
  return false;
}

// ---- Last.fm Helpers ----
function lastFmSignature(params, secret) {
  const keys = Object.keys(params)
    .filter((k) => k !== 'format' && k !== 'callback')
    .sort();
  let str = '';
  for (const k of keys) str += `${k}${params[k]}`;
  return md5Hex(str + secret);
}

async function getAccount(userId, provider) {
  return one('SELECT * FROM connected_accounts WHERE user_id = ? AND provider = ?', [userId, provider]);
}

async function upsertAccount(userId, provider, { providerUserId, displayName, avatarUrl, scope, tokens, metadata }) {
  const existing = await one('SELECT id FROM connected_accounts WHERE user_id = ? AND provider = ? AND provider_user_id = ?', [
    userId,
    provider,
    providerUserId,
  ]);
  const id = existing?.id || `${provider}-${uuidv4().slice(0, 8)}`;
  const now = Date.now();
  await run(
    `INSERT INTO connected_accounts (id, user_id, provider, provider_user_id, display_name, avatar_url, scope, encrypted_tokens, metadata_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, provider, provider_user_id) DO UPDATE SET
       display_name = excluded.display_name,
       avatar_url = excluded.avatar_url,
       scope = excluded.scope,
       encrypted_tokens = excluded.encrypted_tokens,
       metadata_json = excluded.metadata_json,
       updated_at = excluded.updated_at`,
    [
      id,
      userId,
      provider,
      providerUserId,
      displayName || provider,
      avatarUrl || null,
      scope || '',
      encryptSecret(tokens),
      JSON.stringify(metadata || {}),
      now,
    ],
  );
  return id;
}

function frontendUrlFor(routePath) {
  if (config.frontendUrl && (!config.publicBaseUrl || config.frontendUrl !== config.publicBaseUrl)) {
    return `${config.frontendUrl}${routePath}`;
  }
  return routePath;
}

export function createIntegrationsRouter() {
  const router = Router();

  // ---- Connected Accounts Summary (sanitized: zero tokens exposed) ----
  router.get('/status', async (req, res) => {
    const rows = await all(
      'SELECT id, provider, provider_user_id, display_name, avatar_url, scope, metadata_json, updated_at FROM connected_accounts WHERE user_id = ?',
      [req.user.id],
    );
    const byProvider = {};
    for (const r of rows) {
      byProvider[r.provider] = {
        connected: true,
        providerUserId: r.provider_user_id,
        displayName: r.display_name,
        avatarUrl: r.avatar_url,
        scope: r.scope,
        metadata: (() => { try { return JSON.parse(r.metadata_json || '{}'); } catch { return {}; } })(),
        updatedAt: r.updated_at,
      };
    }
    res.json({
      configured: {
        google: !!(config.google.clientId && config.google.clientSecret),
        spotify: !!config.spotify.clientId,
        lastfm: !!(config.lastfm.apiKey && config.lastfm.apiSecret),
        listenbrainz: true,
        discordIpc: true,
      },
      accounts: byProvider,
      discordIpc: {
        connected: discordIpcReady,
        user: discordIpcUser,
        error: discordIpcLastError,
      },
    });
  });

  // ---- Google OAuth 2.0 (YouTube Data API v3) ----
  router.get('/google/auth-url', (req, res) => {
    if (!config.google.clientId || !config.google.clientSecret) {
      return res.status(400).json({
        error: 'not_configured',
        message: 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env to enable Google OAuth 2.0.',
      });
    }
    const state = savePendingState(req.user.id, 'google');
    const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    u.searchParams.set('client_id', config.google.clientId);
    u.searchParams.set('redirect_uri', config.google.redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('access_type', 'offline');
    u.searchParams.set('prompt', 'consent');
    u.searchParams.set('scope', 'openid profile email https://www.googleapis.com/auth/youtube');
    u.searchParams.set('state', state);
    res.json({ url: u.toString() });
  });

  router.get('/google/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const entry = pendingStates.get(state);
    pendingStates.delete(state);
    if (!code || !entry || entry.provider !== 'google') {
      return res.redirect(frontendUrlFor('/settings?oauth=google_error'));
    }
    try {
      const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: config.google.clientId,
          client_secret: config.google.clientSecret,
          redirect_uri: config.google.redirectUri,
          grant_type: 'authorization_code',
        }),
      });
      const tokens = await tokenResp.json();
      if (!tokenResp.ok || !tokens.access_token) return res.redirect(frontendUrlFor('/settings?oauth=google_token_error'));

      const profileResp = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      });
      const profile = await profileResp.json();

      await upsertAccount(entry.userId, 'google', {
        providerUserId: String(profile.id || profile.email || 'google'),
        displayName: profile.name || profile.email || 'Google Account',
        avatarUrl: profile.picture || null,
        scope: tokens.scope || 'youtube',
        tokens: {
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token || null,
          expires_at: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
        },
        metadata: { email: profile.email || null },
      });
      res.redirect(frontendUrlFor('/settings?oauth=google_connected'));
    } catch {
      res.redirect(frontendUrlFor('/settings?oauth=google_error'));
    }
  });

  async function validGoogleAccessToken(userId) {
    const acc = await getAccount(userId, 'google');
    if (!acc?.encrypted_tokens) return null;
    const tokens = JSON.parse(decryptSecret(acc.encrypted_tokens) || '{}');
    if (tokens.expires_at && Date.now() > tokens.expires_at - 60_000 && tokens.refresh_token && config.google.clientId) {
      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.google.clientId,
          client_secret: config.google.clientSecret,
          refresh_token: tokens.refresh_token,
          grant_type: 'refresh_token',
        }),
      });
      if (r.ok) {
        const refreshed = await r.json();
        tokens.access_token = refreshed.access_token;
        tokens.expires_at = Date.now() + (Number(refreshed.expires_in) || 3600) * 1000;
        await run('UPDATE connected_accounts SET encrypted_tokens = ?, updated_at = ? WHERE id = ?', [
          encryptSecret(tokens),
          Date.now(),
          acc.id,
        ]);
      }
    }
    return tokens.access_token || null;
  }

  router.get('/google/library', async (req, res) => {
    const accessToken = await validGoogleAccessToken(req.user.id);
    if (!accessToken) return res.json({ connected: false, playlists: [], likedVideos: [] });
    try {
      const [plResp, likesResp] = await Promise.all([
        fetch('https://www.googleapis.com/youtube/v3/playlists?part=snippet,contentDetails&mine=true&maxResults=50', {
          headers: { Authorization: `Bearer ${accessToken}` },
        }),
        fetch('https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&myRating=like&maxResults=50', {
          headers: { Authorization: `Bearer ${accessToken}` },
        }),
      ]);
      const plJson = plResp.ok ? await plResp.json() : { items: [] };
      const likesJson = likesResp.ok ? await likesResp.json() : { items: [] };
      res.json({
        playlists: (plJson.items || []).map((p) => ({
          id: `VL${p.id}`,
          title: p.snippet?.title || 'Untitled',
          description: p.snippet?.description || '',
          artworkUrl: p.snippet?.thumbnails?.high?.url || p.snippet?.thumbnails?.medium?.url || null,
          trackCount: p.contentDetails?.itemCount || 0,
        })),
        likedVideos: (likesJson.items || []).map((v) => ({
          videoId: v.id,
          title: v.snippet?.title || '',
          artists: [{ name: (v.snippet?.channelTitle || '').replace(/ - Topic$/, ''), id: v.snippet?.channelId || null }],
          album: null,
          durationSec: null,
          explicit: false,
          thumbnail: v.snippet?.thumbnails?.high?.url || v.snippet?.thumbnails?.medium?.url || null,
          index: null,
          plays: null,
        })),
      });
    } catch (err) {
      res.status(502).json({ error: 'youtube_api_error', message: String(err?.message || err) });
    }
  });

  // Google Takeout watch-history JSON import (official Takeout export from YouTube / YouTube Music)
  router.post('/google/takeout', async (req, res) => {
    const records = Array.isArray(req.body?.history) ? req.body.history : Array.isArray(req.body) ? req.body : [];
    if (!records.length) return res.status(400).json({ error: 'empty_takeout', message: 'Provide Takeout JSON watch history array' });
    let imported = 0;
    for (const item of records.slice(0, 5000)) {
      const titleUrl = typeof item?.titleUrl === 'string' ? item.titleUrl : '';
      const match = /[?&]v=([A-Za-z0-9_-]{11})/.exec(titleUrl);
      if (!match) continue;
      const videoId = match[1];
      const title = String(item.title || '').replace(/^Watched\s+/i, '').trim();
      if (!title) continue;
      const artist = String(item?.subtitles?.[0]?.name || 'YouTube Music').replace(/ - Topic$/, '');
      const startedAt = item.time ? Date.parse(item.time) || Date.now() : Date.now();
      await run(
        `INSERT INTO listening_history
         (id, user_id, video_id, title, artist, album, artwork_url, duration_ms, listened_ms, source_kind, genres_json, completed, started_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, 180000, 180000, 'takeout', '[]', 1, ?)`,
        [uuidv4(), req.user.id, videoId, title, artist, `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, startedAt],
      );
      imported++;
    }
    res.json({ ok: true, imported });
  });

  router.post('/google/disconnect', async (req, res) => {
    await run('DELETE FROM connected_accounts WHERE user_id = ? AND provider = ?', [req.user.id, 'google']);
    res.json({ ok: true });
  });

  // ---- Spotify OAuth 2.0 + Public Embed Importer ----
  router.get('/spotify/auth-url', (req, res) => {
    if (!config.spotify.clientId) {
      return res.status(400).json({
        error: 'not_configured',
        message: 'Set SPOTIFY_CLIENT_ID in .env to enable Spotify OAuth 2.0 (or use public playlist link import).',
      });
    }
    const state = savePendingState(req.user.id, 'spotify');
    const u = new URL('https://accounts.spotify.com/authorize');
    u.searchParams.set('client_id', config.spotify.clientId);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('redirect_uri', config.spotify.redirectUri);
    u.searchParams.set('scope', 'user-read-private user-library-read playlist-read-private playlist-read-collaborative');
    u.searchParams.set('state', state);
    res.json({ url: u.toString() });
  });

  router.get('/spotify/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const entry = pendingStates.get(state);
    pendingStates.delete(state);
    if (!code || !entry || entry.provider !== 'spotify') {
      return res.redirect(frontendUrlFor('/spotify?oauth=spotify_error'));
    }
    try {
      const tokenResp = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          ...(config.spotify.clientSecret
            ? { Authorization: `Basic ${Buffer.from(`${config.spotify.clientId}:${config.spotify.clientSecret}`).toString('base64')}` }
            : {}),
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: config.spotify.redirectUri,
          ...(!config.spotify.clientSecret ? { client_id: config.spotify.clientId } : {}),
        }),
      });
      const tokens = await tokenResp.json();
      if (!tokenResp.ok || !tokens.access_token) return res.redirect(frontendUrlFor('/spotify?oauth=spotify_token_error'));

      const profileResp = await fetch('https://api.spotify.com/v1/me', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      });
      const profile = await profileResp.json();
      await upsertAccount(entry.userId, 'spotify', {
        providerUserId: String(profile.id || 'spotify'),
        displayName: profile.display_name || profile.id || 'Spotify User',
        avatarUrl: profile.images?.[0]?.url || null,
        scope: tokens.scope || '',
        tokens: {
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token || null,
          expires_at: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
        },
        metadata: { product: profile.product || null },
      });
      res.redirect(frontendUrlFor('/spotify?oauth=spotify_connected'));
    } catch {
      res.redirect(frontendUrlFor('/spotify?oauth=spotify_error'));
    }
  });

  async function validSpotifyToken(userId) {
    const acc = await getAccount(userId, 'spotify');
    if (!acc?.encrypted_tokens) return null;
    const tokens = JSON.parse(decryptSecret(acc.encrypted_tokens) || '{}');
    if (tokens.expires_at && Date.now() > tokens.expires_at - 60_000 && tokens.refresh_token && config.spotify.clientId) {
      const r = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          ...(config.spotify.clientSecret
            ? { Authorization: `Basic ${Buffer.from(`${config.spotify.clientId}:${config.spotify.clientSecret}`).toString('base64')}` }
            : {}),
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: config.spotify.clientId,
        }),
      });
      if (r.ok) {
        const refreshed = await r.json();
        tokens.access_token = refreshed.access_token;
        tokens.expires_at = Date.now() + (Number(refreshed.expires_in) || 3600) * 1000;
        await run('UPDATE connected_accounts SET encrypted_tokens = ?, updated_at = ? WHERE id = ?', [
          encryptSecret(tokens),
          Date.now(),
          acc.id,
        ]);
      }
    }
    return tokens.access_token || null;
  }

  router.get('/spotify/playlists', async (req, res) => {
    const token = await validSpotifyToken(req.user.id);
    if (!token) return res.status(401).json({ error: 'spotify_not_connected' });
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const resp = await fetch(`https://api.spotify.com/v1/me/playlists?limit=50&offset=${offset}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) return res.status(resp.status).json({ error: 'spotify_api_error' });
    const data = await resp.json();
    const items = (data.items || []).map((p) => ({
      id: p.id,
      name: p.name,
      owner: p.owner?.display_name || null,
      imageUrl: p.images?.[0]?.url || null,
    }));
    if (offset === 0) items.unshift({ id: 'liked', name: 'Liked Songs', owner: null, imageUrl: null });
    res.json({ items, total: Number(data.total) || items.length, raw: (data.items || []).length });
  });

  router.get('/spotify/playlists/:id/tracks', async (req, res) => {
    const token = await validSpotifyToken(req.user.id);
    if (!token) return res.status(401).json({ error: 'spotify_not_connected' });
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const url =
      req.params.id === 'liked'
        ? `https://api.spotify.com/v1/me/tracks?limit=50&offset=${offset}`
        : `https://api.spotify.com/v1/playlists/${encodeURIComponent(req.params.id)}/tracks?limit=50&offset=${offset}`;
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!resp.ok) return res.status(resp.status).json({ error: 'spotify_api_error' });
    const data = await resp.json();
    const rawItems = data.items || [];
    const tracks = rawItems
      .map((entry) => entry?.track)
      .filter((t) => t && t.id && t.name)
      .map((t) => ({
        id: t.id,
        title: t.name,
        artist: (t.artists || []).map((a) => a.name).join(', '),
        album: t.album?.name || null,
        durationMs: Number(t.duration_ms) || 0,
        imageUrl: t.album?.images?.[0]?.url || null,
      }));
    res.json({ items: tracks, total: Number(data.total) || tracks.length, raw: rawItems.length });
  });

  // Public open.spotify.com playlist/album embed importer (matches SpotifyImporter.kt without needing OAuth secrets)
  router.get('/spotify/public-playlist', async (req, res) => {
    const rawInput = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const m = /(?:open\.spotify\.com\/playlist\/|^)([A-Za-z0-9]{10,40})/.exec(rawInput);
    if (!m) return res.status(400).json({ error: 'invalid_playlist_url', message: 'Enter a valid Spotify playlist URL or ID' });
    const playlistId = m[1];
    try {
      const resp = await fetch(`https://open.spotify.com/embed/playlist/${playlistId}`, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!resp.ok) return res.status(resp.status).json({ error: 'spotify_embed_failed' });
      const html = await resp.text();
      const nextDataMatch = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
      if (!nextDataMatch) return res.status(404).json({ error: 'playlist_data_unavailable' });
      const json = JSON.parse(nextDataMatch[1]);
      const entity = json?.props?.pageProps?.state?.data?.entity || {};
      const trackList = entity.trackList || [];
      const tracks = trackList
        .filter((t) => t?.title)
        .map((t, idx) => ({
          id: String(t.uri || `sp-${idx}`).replace(/^spotify:track:/, ''),
          title: t.title,
          artist: t.subtitle || '',
          album: null,
          durationMs: Number(t.duration) || 0,
          imageUrl: entity.coverArt?.sources?.[0]?.url || null,
        }));
      res.json({
        id: playlistId,
        name: entity.name || entity.title || 'Spotify Playlist',
        owner: entity.subtitle || null,
        imageUrl: entity.coverArt?.sources?.[0]?.url || null,
        tracks,
      });
    } catch (err) {
      res.status(502).json({ error: 'spotify_import_failed', message: String(err?.message || err) });
    }
  });

  router.post('/spotify/disconnect', async (req, res) => {
    await run('DELETE FROM connected_accounts WHERE user_id = ? AND provider = ?', [req.user.id, 'spotify']);
    res.json({ ok: true });
  });

  // ---- Last.fm Scrobbling (matches LastFM.kt) ----
  router.post('/lastfm/connect', async (req, res) => {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const apiKey = (typeof req.body?.apiKey === 'string' && req.body.apiKey.trim()) || config.lastfm.apiKey;
    const apiSecret = (typeof req.body?.apiSecret === 'string' && req.body.apiSecret.trim()) || config.lastfm.apiSecret;
    const apiUrl = (typeof req.body?.apiUrl === 'string' && req.body.apiUrl.trim()) || config.lastfm.apiUrl;

    if (!apiKey || !apiSecret) {
      return res.status(400).json({ error: 'missing_api_keys', message: 'Provide Last.fm API Key and Secret (or configure .env)' });
    }
    if (!username || !password) {
      return res.status(400).json({ error: 'missing_credentials', message: 'Username and password required for mobile session token' });
    }

    const params = {
      method: 'auth.getMobileSession',
      username,
      password,
      api_key: apiKey,
    };
    const api_sig = lastFmSignature(params, apiSecret);
    const body = new URLSearchParams({ ...params, api_sig, format: 'json' });
    try {
      const resp = await fetch(apiUrl, { method: 'POST', body });
      const data = await resp.json();
      if (!resp.ok || data.error || !data.session?.key) {
        return res.status(401).json({ error: 'lastfm_auth_failed', message: data.message || 'Last.fm rejected credentials' });
      }
      await upsertAccount(req.user.id, 'lastfm', {
        providerUserId: data.session.name || username,
        displayName: data.session.name || username,
        avatarUrl: null,
        scope: 'scrobble',
        tokens: { sessionKey: data.session.key, apiKey, apiSecret, apiUrl },
        metadata: { apiUrl },
      });
      res.json({ ok: true, username: data.session.name || username });
    } catch (err) {
      res.status(502).json({ error: 'lastfm_network_error', message: String(err?.message || err) });
    }
  });

  router.post('/lastfm/scrobble', async (req, res) => {
    const acc = await getAccount(req.user.id, 'lastfm');
    if (!acc?.encrypted_tokens) return res.json({ skipped: true, reason: 'not_connected' });
    const creds = JSON.parse(decryptSecret(acc.encrypted_tokens) || '{}');
    if (!creds.sessionKey || !creds.apiKey || !creds.apiSecret) return res.json({ skipped: true });

    const mode = req.body?.mode === 'nowPlaying' ? 'track.updateNowPlaying' : 'track.scrobble';
    const artist = String(req.body?.artist || '').trim();
    const track = String(req.body?.title || '').trim();
    if (!artist || !track) return res.status(400).json({ error: 'invalid_track' });

    const params = {
      method: mode,
      artist,
      track,
      api_key: creds.apiKey,
      sk: creds.sessionKey,
      ...(req.body?.album ? { album: String(req.body.album) } : {}),
      ...(req.body?.durationSec ? { duration: String(Math.round(req.body.durationSec)) } : {}),
      ...(mode === 'track.scrobble' ? { timestamp: String(Math.floor((Number(req.body?.timestampMs) || Date.now()) / 1000)) } : {}),
    };
    const api_sig = lastFmSignature(params, creds.apiSecret);
    try {
      const resp = await fetch(creds.apiUrl || config.lastfm.apiUrl, {
        method: 'POST',
        body: new URLSearchParams({ ...params, api_sig, format: 'json' }),
      });
      const data = await resp.json();
      res.json({ ok: resp.ok && !data.error, response: data });
    } catch (err) {
      res.status(502).json({ error: 'lastfm_scrobble_failed', message: String(err?.message || err) });
    }
  });

  router.post('/lastfm/disconnect', async (req, res) => {
    await run('DELETE FROM connected_accounts WHERE user_id = ? AND provider = ?', [req.user.id, 'lastfm']);
    res.json({ ok: true });
  });

  // ---- ListenBrainz Scrobbling (matches ListenBrainzManager.kt) ----
  router.post('/listenbrainz/connect', async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!token) return res.status(400).json({ error: 'missing_token', message: 'ListenBrainz User Token is required' });
    try {
      const resp = await fetch('https://api.listenbrainz.org/1/validate-token', {
        headers: { Authorization: `Token ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.valid) {
        return res.status(401).json({ error: 'invalid_token', message: data?.message || 'ListenBrainz rejected token' });
      }
      await upsertAccount(req.user.id, 'listenbrainz', {
        providerUserId: data.user_name || 'listenbrainz',
        displayName: data.user_name || 'ListenBrainz User',
        avatarUrl: null,
        scope: 'submit-listens',
        tokens: { token },
        metadata: { userName: data.user_name },
      });
      res.json({ ok: true, username: data.user_name });
    } catch (err) {
      res.status(502).json({ error: 'listenbrainz_error', message: String(err?.message || err) });
    }
  });

  router.post('/listenbrainz/scrobble', async (req, res) => {
    const acc = await getAccount(req.user.id, 'listenbrainz');
    if (!acc?.encrypted_tokens) return res.json({ skipped: true, reason: 'not_connected' });
    const creds = JSON.parse(decryptSecret(acc.encrypted_tokens) || '{}');
    if (!creds.token) return res.json({ skipped: true });

    const listenType = req.body?.mode === 'nowPlaying' ? 'playing_now' : 'single';
    const payload = {
      listen_type: listenType,
      payload: [
        {
          ...(listenType === 'single' ? { listened_at: Math.floor((Number(req.body?.timestampMs) || Date.now()) / 1000) } : {}),
          track_metadata: {
            artist_name: String(req.body?.artist || 'Unknown Artist'),
            track_name: String(req.body?.title || 'Unknown Track'),
            ...(req.body?.album ? { release_name: String(req.body.album) } : {}),
            additional_info: { media_player: 'BASA', submission_client: 'BASA Web', submission_client_version: '2.0.0' },
          },
        },
      ],
    };
    try {
      const resp = await fetch('https://api.listenbrainz.org/1/submit-listens', {
        method: 'POST',
        headers: { Authorization: `Token ${creds.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      res.json({ ok: resp.ok, status: resp.status });
    } catch (err) {
      res.status(502).json({ error: 'listenbrainz_submit_failed', message: String(err?.message || err) });
    }
  });

  router.post('/listenbrainz/disconnect', async (req, res) => {
    await run('DELETE FROM connected_accounts WHERE user_id = ? AND provider = ?', [req.user.id, 'listenbrainz']);
    res.json({ ok: true });
  });

  // ---- Local Discord Desktop IPC Rich Presence ----
  router.post('/discord/presence', async (req, res) => {
    const track = req.body?.track || null;
    const ok = await ensureDiscordIpc();
    if (!ok || !discordIpcSocket) {
      return res.json({ active: false, reason: discordIpcLastError || 'Discord Desktop not detected' });
    }
    try {
      const activity = track
        ? {
            details: track.title || 'Listening on BASA',
            state: track.artist ? `by ${track.artist}` : 'BASA Music',
            type: 2, // Listening
            timestamps:
              typeof track.durationMs === 'number' && track.durationMs > 0
                ? {
                    start: Date.now() - Math.max(0, Number(track.positionMs) || 0),
                    end: Date.now() + Math.max(0, track.durationMs - (Number(track.positionMs) || 0)),
                  }
                : { start: Date.now() },
            assets: {
              large_image: track.artworkUrl || undefined,
              large_text: track.album || track.title || 'BASA',
            },
          }
        : undefined;
      sendIpcFrame(discordIpcSocket, 1, {
        cmd: 'SET_ACTIVITY',
        args: { pid: process.pid, ...(activity ? { activity } : {}) },
        nonce: uuidv4(),
      });
      res.json({ active: true, user: discordIpcUser });
    } catch (err) {
      res.json({ active: false, reason: String(err?.message || err) });
    }
  });

  return router;
}
