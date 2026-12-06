import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';
import { all, DEFAULT_USER_ID, one, run } from '../db/database.js';
import { signSessionToken } from '../middleware/auth.js';
import { decryptSecret, encryptSecret, md5Hex, randomHex } from '../utils/crypto.js';
import { setSessionCookie } from './auth.js';

const pendingStates = new Map();
const oauthExchanges = new Map();

function sanitizeReturnTo(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return fallback;
  return trimmed.slice(0, 200);
}

function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function savePendingState(userId, provider, extra = {}) {
  const state = randomHex(16);
  const { codeVerifier, codeChallenge } = generatePkcePair();
  pendingStates.set(state, { userId, provider, codeVerifier, createdAt: Date.now(), ...extra });
  for (const [k, v] of pendingStates.entries()) {
    if (Date.now() - v.createdAt > 15 * 60_000) pendingStates.delete(k);
  }
  return { state, codeChallenge };
}

function issueOAuthExchange(token, provider) {
  const code = randomHex(24);
  oauthExchanges.set(code, { token, provider, createdAt: Date.now() });
  for (const [k, v] of oauthExchanges.entries()) {
    if (Date.now() - v.createdAt > 90_000) oauthExchanges.delete(k);
  }
  return code;
}

function isoDurationToSec(iso) {
  if (typeof iso !== 'string') return null;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(iso.trim());
  if (!m) return null;
  const sec = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}

const YOUTUBE_READONLY_SCOPES = new Set([
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/youtube',
  'https://www.googleapis.com/auth/youtube.force-ssl',
]);

const YOUTUBE_WRITE_SCOPES = new Set([
  'https://www.googleapis.com/auth/youtube',
  'https://www.googleapis.com/auth/youtube.force-ssl',
]);

const SPOTIFY_PLAYLIST_ID_RE = /^[A-Za-z0-9]{22}$/;

function isSpotifyHost(host) {
  const clean = String(host || '').toLowerCase();
  return clean === 'spotify.com' || clean.endsWith('.spotify.com');
}

function extractSpotifyPlaylistId(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;
  if (SPOTIFY_PLAYLIST_ID_RE.test(trimmed)) return trimmed;
  if (trimmed.startsWith('spotify:playlist:')) {
    const id = trimmed.slice('spotify:playlist:'.length).split('?')[0].split('/')[0].trim();
    return SPOTIFY_PLAYLIST_ID_RE.test(id) ? id : null;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return null;
  if (!isSpotifyHost(parsed.hostname)) return null;
  const segments = parsed.pathname.split('/').filter(Boolean);
  const idx = segments.indexOf('playlist');
  if (idx === -1 || idx + 1 >= segments.length) return null;
  const candidate = segments[idx + 1];
  return SPOTIFY_PLAYLIST_ID_RE.test(candidate) ? candidate : null;
}

function parseGrantedScopes(scopeStr) {
  return String(scopeStr || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function hasYoutubeReadonlyScope(scopeStr) {
  const scopes = parseGrantedScopes(scopeStr);
  if (scopes.includes('youtube.readonly')) return true; // Legacy stored shorthand fallback from prior versions
  return scopes.some((s) => YOUTUBE_READONLY_SCOPES.has(s));
}

function hasYoutubeWriteScope(scopeStr) {
  return parseGrantedScopes(scopeStr).some((s) => YOUTUBE_WRITE_SCOPES.has(s));
}

function isScopeExplicitlyMissingYoutube(scopeStr) {
  const scopes = parseGrantedScopes(scopeStr);
  if (!scopes.length) return false;
  return !hasYoutubeReadonlyScope(scopeStr);
}

async function parseGoogleApiError(endpoint, resp) {
  const rawText = await resp.text().catch(() => '');
  let parsedJson = null;
  try {
    parsedJson = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsedJson = null;
  }
  const errObj = parsedJson?.error;
  const firstErr = Array.isArray(errObj?.errors) ? errObj.errors[0] : null;
  const firstDetail = Array.isArray(errObj?.details) ? errObj.details[0] : null;
  const reason = String(firstErr?.reason || firstDetail?.reason || errObj?.status || `http_${resp.status}`);
  const upstreamMessage = String(firstErr?.message || errObj?.message || rawText.slice(0, 300) || `Google returned HTTP ${resp.status}`);

  let category = 'provider_restriction';
  let friendlyMessage = upstreamMessage;
  if (resp.status === 401 || reason === 'authError' || reason === 'invalidCredentials' || errObj?.status === 'UNAUTHENTICATED') {
    category = 'expired_authorization';
    friendlyMessage = 'Google authorization expired or was revoked. Reconnect your Google account.';
  } else if (
    reason === 'accessNotConfigured' ||
    reason === 'SERVICE_DISABLED' ||
    /has not been used in project|API has not been used|is disabled/i.test(upstreamMessage)
  ) {
    category = 'api_disabled';
    friendlyMessage =
      'YouTube Data API v3 is disabled for this Google Cloud OAuth project. Enable youtube.googleapis.com in Google Cloud Console, or use Playlist Link / Google Takeout import below.';
  } else if (
    reason === 'insufficientPermissions' ||
    reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' ||
    reason === 'insufficientScopes' ||
    /insufficient authentication scopes|insufficient permission/i.test(upstreamMessage)
  ) {
    category = 'insufficient_permissions';
    friendlyMessage =
      'The connected Google session is missing the youtube.readonly permission. Reauthorize Google and ensure "See your YouTube account" is checked.';
  } else if (
    reason === 'youtubeSignupRequired' ||
    reason === 'channelNotFound' ||
    reason === 'accountDisabled' ||
    reason === 'accountSuspended'
  ) {
    category = 'channel_missing_or_mismatch';
    friendlyMessage =
      'This Google identity does not have an active YouTube channel, or your YouTube Music playlists live under a different Brand channel. Reconnect and pick the right YouTube channel, or import by link / Takeout.';
  } else if (
    reason === 'quotaExceeded' ||
    reason === 'dailyLimitExceeded' ||
    reason === 'rateLimitExceeded' ||
    reason === 'userRateLimitExceeded' ||
    resp.status === 429
  ) {
    category = 'quota_exceeded';
    friendlyMessage =
      'YouTube Data API daily quota or rate limit was exceeded. Try again later or import playlists via link / Google Takeout.';
  } else if (resp.status === 404 || reason === 'playlistNotFound') {
    category = 'not_found';
    friendlyMessage = 'Requested YouTube playlist or video resource was not found or is private to another channel.';
  } else if (resp.status >= 500) {
    category = 'upstream_network_error';
    friendlyMessage = `YouTube Data API upstream error (HTTP ${resp.status}). Try again shortly.`;
  }

  // Sanitized diagnostic log: zero access tokens, refresh tokens, secrets, or Authorization headers
  console.warn(
    `[google-youtube] endpoint=${endpoint} httpStatus=${resp.status} category=${category} reason=${reason} message=${JSON.stringify(upstreamMessage)}`,
  );

  return {
    httpStatus: resp.status,
    category,
    reason,
    message: upstreamMessage,
    friendlyMessage,
  };
}

function parseTakeoutPlaylistCsv(csvText) {
  const lines = String(csvText || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (!lines.length) return [];

  const splitCsvLine = (line) => {
    const cols = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        cols.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());
    return cols;
  };

  const firstCols = splitCsvLine(lines[0]).map((c) => c.toLowerCase());
  const idIdx = firstCols.findIndex((c) => c === 'video id' || c === 'video_id' || c === 'id');
  const titleIdx = firstCols.findIndex((c) => c === 'title' || c === 'video title' || c === 'song title');
  const artistIdx = firstCols.findIndex((c) => c === 'artist' || c === 'channel' || c === 'channel title');
  const hasHeader = idIdx >= 0 || firstCols.some((c) => c.includes('video') || c.includes('timestamp'));
  const startRow = hasHeader ? 1 : 0;
  const colIdx = idIdx >= 0 ? idIdx : 0;

  const out = [];
  const seen = new Set();
  for (let i = startRow; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    const rawId = (cols[colIdx] || '').trim();
    const idMatch = /(?:[?&]v=|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(rawId) || /^([A-Za-z0-9_-]{11})$/.exec(rawId);
    if (!idMatch) continue;
    const videoId = idMatch[1];
    if (seen.has(videoId)) continue;
    seen.add(videoId);
    out.push({
      videoId,
      title: titleIdx >= 0 && cols[titleIdx] ? cols[titleIdx] : '',
      artist: artistIdx >= 0 && cols[artistIdx] ? cols[artistIdx] : '',
    });
  }
  return out;
}

async function resolveOAuthTargetUser(entryUserId, { provider, providerUserId, email, displayName, avatarUrl }) {
  if (entryUserId && entryUserId !== DEFAULT_USER_ID) {
    const u = await one('SELECT * FROM users WHERE id = ?', [entryUserId]);
    if (u) return u;
  }
  if (!config.isProd) {
    const localUser = await one('SELECT * FROM users WHERE id = ?', [DEFAULT_USER_ID]);
    if (localUser) return localUser;
  }
  const existingAccount = await one(
    'SELECT user_id FROM connected_accounts WHERE provider = ? AND provider_user_id = ? LIMIT 1',
    [provider, providerUserId],
  );
  if (existingAccount?.user_id && existingAccount.user_id !== DEFAULT_USER_ID) {
    const existingUser = await one('SELECT * FROM users WHERE id = ?', [existingAccount.user_id]);
    if (existingUser) return existingUser;
  }
  if (email) {
    const byEmail = await one('SELECT * FROM users WHERE email = ?', [email.toLowerCase()]);
    if (byEmail) return byEmail;
  }
  const now = Date.now();
  const id = uuidv4();
  await run(
    'INSERT INTO users (id, email, password_hash, display_name, avatar_url, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)',
    [id, email ? email.toLowerCase() : null, displayName || 'BASA Listener', avatarUrl || null, now, now],
  );
  return (await one('SELECT * FROM users WHERE id = ?', [id])) || { id, email: email || null, display_name: displayName };
}

async function markAccountReconnectRequired(acc, reason) {
  let meta = {};
  try {
    meta = JSON.parse(acc.metadata_json || '{}');
  } catch {
    meta = {};
  }
  await run('UPDATE connected_accounts SET metadata_json = ?, updated_at = ? WHERE id = ?', [
    JSON.stringify({ ...meta, needsReconnect: true, lastError: reason || 'Authorization expired. Reconnect required.' }),
    Date.now(),
    acc.id,
  ]);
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
      let metadata = {};
      try {
        metadata = JSON.parse(r.metadata_json || '{}');
      } catch {
        metadata = {};
      }
      byProvider[r.provider] = {
        connected: true,
        providerUserId: r.provider_user_id,
        displayName: r.display_name,
        avatarUrl: r.avatar_url,
        scope: r.scope,
        needsReconnect: !!metadata.needsReconnect,
        lastError: metadata.lastError || null,
        metadata:
          r.provider === 'google'
            ? { ...metadata, hasYoutubeScope: hasYoutubeReadonlyScope(r.scope), hasYoutubeWriteScope: hasYoutubeWriteScope(r.scope) }
            : metadata,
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

  // Exchange short-lived single-use OAuth redirect code for a Bearer/cookie session (cross-origin Vercel <-> Railway support)
  router.post('/oauth/exchange', (req, res) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const entry = code ? oauthExchanges.get(code) : null;
    if (code) oauthExchanges.delete(code);
    if (!entry || Date.now() - entry.createdAt > 90_000) {
      return res.status(400).json({ error: 'invalid_exchange_code', message: 'OAuth session exchange expired. Please sign in again.' });
    }
    setSessionCookie(res, entry.token);
    res.json({ ok: true, token: entry.token, provider: entry.provider });
  });

  // ---- Google OAuth 2.0 (YouTube Data API v3) ----
  router.get('/google/auth-url', (req, res) => {
    if (!config.google.clientId || !config.google.clientSecret) {
      return res.status(400).json({
        error: 'not_configured',
        message: 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend environment variables to enable Google OAuth 2.0.',
      });
    }
    const returnTo = sanitizeReturnTo(req.query.returnTo, '/settings/youtube');
    const requestWrite = req.query.write === '1' || req.query.write === 'true';
    const { state, codeChallenge } = savePendingState(req.user.id, 'google', { returnTo });
    const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    u.searchParams.set('client_id', config.google.clientId);
    u.searchParams.set('redirect_uri', config.google.redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('access_type', 'offline');
    u.searchParams.set('prompt', 'select_account consent');
    u.searchParams.set(
      'scope',
      requestWrite
        ? 'openid profile email https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.force-ssl'
        : 'openid profile email https://www.googleapis.com/auth/youtube.readonly',
    );
    if (requestWrite) u.searchParams.set('include_granted_scopes', 'true');
    u.searchParams.set('code_challenge', codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
    u.searchParams.set('state', state);
    res.json({ url: u.toString() });
  });

  router.get('/google/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const oauthErr = typeof req.query.error === 'string' ? req.query.error : '';
    const entry = pendingStates.get(state);
    pendingStates.delete(state);
    const returnTo = entry?.returnTo || '/settings/youtube';
    if (oauthErr) {
      return res.redirect(frontendUrlFor(`${returnTo}?oauth=google_error&detail=${encodeURIComponent(oauthErr)}`));
    }
    if (!code || !entry || entry.provider !== 'google' || Date.now() - entry.createdAt > 15 * 60_000) {
      return res.redirect(frontendUrlFor(`${returnTo}?oauth=google_error`));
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
          code_verifier: entry.codeVerifier,
          grant_type: 'authorization_code',
        }),
      });
      const tokens = await tokenResp.json();
      if (!tokenResp.ok || !tokens.access_token) return res.redirect(frontendUrlFor(`${returnTo}?oauth=google_token_error`));

      const profileResp = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      });
      const profile = await profileResp.json();
      const providerUserId = String(profile.id || profile.email || 'google');
      const displayName = profile.name || profile.email || 'Google Account';
      const targetUser = await resolveOAuthTargetUser(entry.userId, {
        provider: 'google',
        providerUserId,
        email: profile.email || null,
        displayName,
        avatarUrl: profile.picture || null,
      });

      const grantedScope = typeof tokens.scope === 'string' ? tokens.scope : '';
      const hasYoutubeScope = hasYoutubeReadonlyScope(grantedScope);

      await upsertAccount(targetUser.id, 'google', {
        providerUserId,
        displayName,
        avatarUrl: profile.picture || null,
        scope: grantedScope,
        tokens: {
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token || null,
          expires_at: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
        },
        metadata: {
          email: profile.email || null,
          grantedScopes: parseGrantedScopes(grantedScope),
          hasYoutubeScope,
          hasYoutubeWriteScope: hasYoutubeWriteScope(grantedScope),
          needsReconnect: false,
          lastError: null,
          connectedAt: Date.now(),
        },
      });

      const sessionToken = signSessionToken(targetUser);
      setSessionCookie(res, sessionToken);
      const exchange = issueOAuthExchange(sessionToken, 'google');
      res.redirect(frontendUrlFor(`${returnTo}?oauth=google_connected&exchange=${encodeURIComponent(exchange)}`));
    } catch {
      res.redirect(frontendUrlFor(`${returnTo}?oauth=google_error`));
    }
  });

  async function validGoogleAccessToken(userId) {
    const acc = await getAccount(userId, 'google');
    if (!acc?.encrypted_tokens) return null;
    const tokens = JSON.parse(decryptSecret(acc.encrypted_tokens) || '{}');
    if (tokens.expires_at && Date.now() > tokens.expires_at - 60_000) {
      if (!tokens.refresh_token || !config.google.clientId) {
        await markAccountReconnectRequired(acc, 'Google access token expired and no refresh token is available.');
        return null;
      }
      try {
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
        const refreshed = await r.json().catch(() => ({}));
        if (!r.ok || !refreshed.access_token) {
          console.warn(`[google-oauth] token refresh failed httpStatus=${r.status} error=${refreshed.error || 'unknown'}`);
          await markAccountReconnectRequired(acc, refreshed.error_description || refreshed.error || 'Google session expired.');
          return null;
        }
        tokens.access_token = refreshed.access_token;
        if (refreshed.refresh_token) tokens.refresh_token = refreshed.refresh_token;
        tokens.expires_at = Date.now() + (Number(refreshed.expires_in) || 3600) * 1000;
        const nextScope = typeof refreshed.scope === 'string' && refreshed.scope ? refreshed.scope : acc.scope;
        let meta = {};
        try { meta = JSON.parse(acc.metadata_json || '{}'); } catch {}
        await run('UPDATE connected_accounts SET scope = ?, encrypted_tokens = ?, metadata_json = ?, updated_at = ? WHERE id = ?', [
          nextScope,
          encryptSecret(tokens),
          JSON.stringify({
            ...meta,
            grantedScopes: parseGrantedScopes(nextScope),
            hasYoutubeScope: hasYoutubeReadonlyScope(nextScope),
            needsReconnect: false,
            lastError: null,
          }),
          Date.now(),
          acc.id,
        ]);
      } catch {
        return null;
      }
    }
    return tokens.access_token || null;
  }

  async function fetchGoogleChannelInfo(accessToken) {
    try {
      const resp = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails,status&mine=true', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!resp.ok) {
        return { channel: null, totalChannels: 0, error: await parseGoogleApiError('channels.list', resp) };
      }
      const data = await resp.json();
      const items = Array.isArray(data.items) ? data.items : [];
      const first = items[0] || null;
      const channel = first
        ? {
            id: first.id,
            title: first.snippet?.title || 'YouTube Channel',
            customUrl: first.snippet?.customUrl || null,
            thumbnailUrl: first.snippet?.thumbnails?.default?.url || first.snippet?.thumbnails?.medium?.url || null,
            likesPlaylistId: first.contentDetails?.relatedPlaylists?.likes || null,
            totalChannels: items.length,
          }
        : null;
      return { channel, totalChannels: items.length, error: null };
    } catch (err) {
      console.warn(`[google-youtube] endpoint=channels.list httpStatus=0 category=upstream_network_error message=${JSON.stringify(String(err?.message || err))}`);
      return {
        channel: null,
        totalChannels: 0,
        error: {
          httpStatus: 502,
          category: 'upstream_network_error',
          reason: 'network_error',
          message: String(err?.message || err),
          friendlyMessage: 'Network error while verifying your YouTube channel.',
        },
      };
    }
  }

  async function fetchVideoDurations(accessToken, videoIds) {
    const durations = new Map();
    const snippets = new Map();
    for (let i = 0; i < videoIds.length; i += 50) {
      const chunk = videoIds.slice(i, i + 50);
      try {
        const vResp = await fetch(
          `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&id=${encodeURIComponent(chunk.join(','))}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        if (!vResp.ok) continue;
        const vData = await vResp.json();
        for (const v of vData.items || []) {
          durations.set(v.id, isoDurationToSec(v.contentDetails?.duration));
          snippets.set(v.id, v.snippet || null);
        }
      } catch {
        // Non-fatal duration/metadata enrichment fallback
      }
    }
    return { durations, snippets };
  }

  async function fetchGooglePlaylistItemsWithDurations(accessToken, playlistId, maxPages = 25) {
    const tracks = [];
    let pageToken = '';
    for (let page = 0; page < maxPages; page++) {
      const u = new URL('https://www.googleapis.com/youtube/v3/playlistItems');
      u.searchParams.set('part', 'snippet,contentDetails,status');
      u.searchParams.set('playlistId', playlistId);
      u.searchParams.set('maxResults', '50');
      if (pageToken) u.searchParams.set('pageToken', pageToken);
      const resp = await fetch(u, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!resp.ok) {
        return { tracks, error: await parseGoogleApiError('playlistItems.list', resp) };
      }
      const data = await resp.json();
      const pageItems = (data.items || []).filter(
        (it) => it.contentDetails?.videoId && it.snippet?.title !== 'Deleted video' && it.snippet?.title !== 'Private video',
      );
      const videoIds = pageItems.map((it) => it.contentDetails.videoId);
      const { durations } = videoIds.length ? await fetchVideoDurations(accessToken, videoIds) : { durations: new Map() };
      for (const it of pageItems) {
        const vid = it.contentDetails.videoId;
        const channel = it.snippet?.videoOwnerChannelTitle || it.snippet?.channelTitle || 'YouTube';
        tracks.push({
          videoId: vid,
          title: it.snippet?.title || vid,
          artists: [{ name: String(channel).replace(/ - Topic$/, ''), id: it.snippet?.videoOwnerChannelId || null }],
          album: null,
          durationSec: durations.get(vid) ?? null,
          explicit: false,
          thumbnail: it.snippet?.thumbnails?.high?.url || it.snippet?.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          index: null,
          plays: null,
        });
      }
      pageToken = data.nextPageToken || '';
      if (!pageToken) break;
    }
    return { tracks, error: null };
  }

  async function fetchAllGooglePlaylists(accessToken, maxPages = 20) {
    const playlists = [];
    let pageToken = '';
    let pagesFetched = 0;
    try {
      for (let page = 0; page < maxPages; page++) {
        const u = new URL('https://www.googleapis.com/youtube/v3/playlists');
        u.searchParams.set('part', 'snippet,contentDetails,status');
        u.searchParams.set('mine', 'true');
        u.searchParams.set('maxResults', '50');
        if (pageToken) u.searchParams.set('pageToken', pageToken);
        const resp = await fetch(u, { headers: { Authorization: `Bearer ${accessToken}` } });
        if (!resp.ok) {
          return {
            playlists,
            pagesFetched,
            error: await parseGoogleApiError('playlists.list', resp),
          };
        }
        const data = await resp.json();
        pagesFetched++;
        for (const p of data.items || []) {
          if (!p?.id) continue;
          playlists.push({
            id: p.id,
            browseId: `VL${p.id}`,
            title: p.snippet?.title || 'Untitled',
            description: p.snippet?.description || '',
            privacyStatus: p.status?.privacyStatus || 'private',
            artworkUrl: p.snippet?.thumbnails?.high?.url || p.snippet?.thumbnails?.medium?.url || p.snippet?.thumbnails?.default?.url || null,
            trackCount: Number(p.contentDetails?.itemCount || 0),
          });
        }
        pageToken = data.nextPageToken || '';
        if (!pageToken) break;
      }
      return { playlists, pagesFetched, error: null };
    } catch (err) {
      console.warn(`[google-youtube] endpoint=playlists.list httpStatus=0 category=upstream_network_error message=${JSON.stringify(String(err?.message || err))}`);
      return {
        playlists,
        pagesFetched,
        error: {
          httpStatus: 502,
          category: 'upstream_network_error',
          reason: 'network_error',
          message: String(err?.message || err),
          friendlyMessage: 'Network error while fetching YouTube playlists.',
        },
      };
    }
  }

  async function fetchGoogleLikedVideos(accessToken, { maxPages = 1, fallbackLikesPlaylistId = null } = {}) {
    const tracks = [];
    let pageToken = '';
    let source = 'videos.myRating';
    try {
      for (let page = 0; page < maxPages; page++) {
        const u = new URL('https://www.googleapis.com/youtube/v3/videos');
        u.searchParams.set('part', 'snippet,contentDetails');
        u.searchParams.set('myRating', 'like');
        u.searchParams.set('maxResults', '50');
        if (pageToken) u.searchParams.set('pageToken', pageToken);
        const resp = await fetch(u, { headers: { Authorization: `Bearer ${accessToken}` } });
        if (!resp.ok) {
          return {
            tracks,
            source,
            error: await parseGoogleApiError('videos.list(myRating=like)', resp),
          };
        }
        const data = await resp.json();
        for (const v of data.items || []) {
          tracks.push({
            videoId: v.id,
            title: v.snippet?.title || 'Unknown Title',
            artists: [{ name: (v.snippet?.channelTitle || 'YouTube').replace(/ - Topic$/, ''), id: v.snippet?.channelId || null }],
            album: null,
            durationSec: isoDurationToSec(v.contentDetails?.duration),
            explicit: false,
            thumbnail: v.snippet?.thumbnails?.high?.url || v.snippet?.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
            index: null,
            plays: null,
          });
        }
        pageToken = data.nextPageToken || '';
        if (!pageToken) break;
      }
      if (tracks.length === 0 && fallbackLikesPlaylistId) {
        const llRes = await fetchGooglePlaylistItemsWithDurations(accessToken, fallbackLikesPlaylistId, maxPages);
        if (!llRes.error && llRes.tracks.length > 0) {
          return { tracks: llRes.tracks, source: 'playlist.LL', error: null };
        }
      }
      return { tracks, source, error: null };
    } catch (err) {
      console.warn(`[google-youtube] endpoint=videos.list httpStatus=0 category=upstream_network_error message=${JSON.stringify(String(err?.message || err))}`);
      return {
        tracks,
        source,
        error: {
          httpStatus: 502,
          category: 'upstream_network_error',
          reason: 'network_error',
          message: String(err?.message || err),
          friendlyMessage: 'Network error while fetching YouTube liked videos.',
        },
      };
    }
  }

  router.get('/google/library', async (req, res) => {
    const acc = await getAccount(req.user.id, 'google');
    if (!acc) {
      return res.json({
        connected: false,
        needsReconnect: false,
        hasYoutubeScope: false,
        status: 'not_connected',
        channel: null,
        playlists: [],
        likedVideos: [],
        playlistsSection: null,
        likesSection: null,
      });
    }

    const grantedScopes = parseGrantedScopes(acc.scope);
    const hasYoutubeScope = hasYoutubeReadonlyScope(acc.scope);
    if (isScopeExplicitlyMissingYoutube(acc.scope)) {
      console.warn(`[google-youtube] endpoint=google/library httpStatus=403 category=insufficient_permissions grantedScopes=${JSON.stringify(grantedScopes)}`);
      return res.status(403).json({
        error: 'insufficient_permissions',
        category: 'insufficient_permissions',
        reason: 'insufficientPermissions',
        httpStatus: 403,
        message: 'Google login succeeded, but the youtube.readonly permission was not granted. Reauthorize Google and grant "See your YouTube account".',
        connected: true,
        needsReconnect: false,
        hasYoutubeScope: false,
        grantedScopes,
        channel: null,
        playlists: [],
        likedVideos: [],
      });
    }

    const accessToken = await validGoogleAccessToken(req.user.id);
    if (!accessToken) {
      return res.status(401).json({
        error: 'reconnect_required',
        category: 'expired_authorization',
        message: 'Google authorization expired or was revoked. Reconnect your Google account.',
        connected: true,
        needsReconnect: true,
        hasYoutubeScope,
        grantedScopes,
        channel: null,
        playlists: [],
        likedVideos: [],
      });
    }

    const channelRes = await fetchGoogleChannelInfo(accessToken);
    if (channelRes.error?.category === 'expired_authorization') {
      await markAccountReconnectRequired(acc, channelRes.error.friendlyMessage);
      return res.status(401).json({
        error: 'reconnect_required',
        category: 'expired_authorization',
        message: channelRes.error.friendlyMessage,
        connected: true,
        needsReconnect: true,
        hasYoutubeScope,
        grantedScopes,
        channel: null,
        playlists: [],
        likedVideos: [],
      });
    }

    const [plRes, likesRes] = await Promise.all([
      fetchAllGooglePlaylists(accessToken, 20),
      fetchGoogleLikedVideos(accessToken, { maxPages: 1, fallbackLikesPlaylistId: channelRes.channel?.likesPlaylistId || null }),
    ]);

    if (plRes.error?.category === 'expired_authorization' || likesRes.error?.category === 'expired_authorization') {
      await markAccountReconnectRequired(acc, 'Google rejected authorization token. Please reconnect.');
      return res.status(401).json({
        error: 'reconnect_required',
        category: 'expired_authorization',
        message: 'Google rejected authorization token. Please reconnect.',
        connected: true,
        needsReconnect: true,
        hasYoutubeScope,
        grantedScopes,
        channel: channelRes.channel,
        playlists: [],
        likedVideos: [],
      });
    }

    const playlistsSection = {
      status: plRes.error ? 'error' : plRes.playlists.length > 0 ? 'ok' : 'empty',
      total: plRes.playlists.length,
      pagesFetched: plRes.pagesFetched,
      error: plRes.error,
    };
    const likesSection = {
      status: likesRes.error ? 'error' : likesRes.tracks.length > 0 ? 'ok' : 'empty',
      total: likesRes.tracks.length,
      source: likesRes.source,
      isGeneralYouTubeLikes: true,
      caveat: 'YouTube Data API v3 returns YouTube Liked Videos for the authorized channel (which includes general videos alongside music and may differ from YouTube Music audio-only Liked Music).',
      error: likesRes.error,
    };
    const channelSection = {
      status: channelRes.error ? 'error' : channelRes.channel ? 'ok' : 'empty',
      totalChannels: channelRes.totalChannels,
      warning:
        !channelRes.error && !channelRes.channel
          ? 'This Google identity has no active YouTube channel. If your playlists live on a Brand Account or separate channel, click Switch Channel to authorize that channel, or import by link / Google Takeout.'
          : null,
      error: channelRes.error,
    };

    const anyOk = playlistsSection.status !== 'error' || likesSection.status !== 'error';
    const anyErr = playlistsSection.status === 'error' || likesSection.status === 'error' || channelSection.status === 'error';
    const overallStatus = !anyOk ? 'error' : anyErr ? 'partial' : 'ok';

    const primaryError = channelRes.error || plRes.error || likesRes.error || null;
    if (overallStatus === 'error' && primaryError) {
      const httpCode =
        primaryError.httpStatus && primaryError.httpStatus >= 400 && primaryError.httpStatus < 600
          ? primaryError.httpStatus
          : 502;
      return res.status(httpCode).json({
        error: primaryError.category,
        category: primaryError.category,
        reason: primaryError.reason,
        httpStatus: primaryError.httpStatus,
        message: primaryError.friendlyMessage,
        upstreamMessage: primaryError.message,
        connected: true,
        needsReconnect: false,
        hasYoutubeScope,
        grantedScopes,
        status: 'error',
        channel: channelRes.channel,
        channelSection,
        playlistsSection,
        likesSection,
        playlists: [],
        likedVideos: [],
      });
    }

    res.json({
      connected: true,
      needsReconnect: false,
      hasYoutubeScope,
      grantedScopes,
      status: overallStatus,
      channel: channelRes.channel,
      channelSection,
      playlistsSection,
      likesSection,
      playlists: plRes.playlists,
      likedVideos: likesRes.tracks,
    });
  });

  router.get('/google/playlists/:id/tracks', async (req, res) => {
    const acc = await getAccount(req.user.id, 'google');
    if (!acc) return res.status(401).json({ error: 'google_not_connected', message: 'Google account is not connected.' });
    if (isScopeExplicitlyMissingYoutube(acc.scope)) {
      return res.status(403).json({
        error: 'insufficient_permissions',
        category: 'insufficient_permissions',
        reason: 'insufficientPermissions',
        message: 'Grant the youtube.readonly permission by reconnecting Google.',
      });
    }
    const accessToken = await validGoogleAccessToken(req.user.id);
    if (!accessToken) {
      return res.status(401).json({
        error: 'reconnect_required',
        category: 'expired_authorization',
        message: 'Reconnect your Google account.',
      });
    }

    const rawId = decodeURIComponent(req.params.id || '').replace(/^VL/, '').trim();
    if (!rawId) return res.status(400).json({ error: 'invalid_playlist_id', message: 'Invalid playlist ID.' });

    try {
      if (rawId === 'LM' || rawId === 'LL') {
        const ch = await fetchGoogleChannelInfo(accessToken);
        if (ch.error?.category === 'expired_authorization') {
          await markAccountReconnectRequired(acc, ch.error.friendlyMessage);
          return res.status(401).json({ error: 'reconnect_required', category: 'expired_authorization', message: ch.error.friendlyMessage });
        }
        const liked = await fetchGoogleLikedVideos(accessToken, {
          maxPages: 25,
          fallbackLikesPlaylistId: ch.channel?.likesPlaylistId || (rawId === 'LL' ? 'LL' : null),
        });
        if (liked.error) {
          if (liked.error.category === 'expired_authorization') {
            await markAccountReconnectRequired(acc, liked.error.friendlyMessage);
            return res.status(401).json({ error: 'reconnect_required', category: 'expired_authorization', message: liked.error.friendlyMessage });
          }
          const code = liked.error.httpStatus >= 400 && liked.error.httpStatus < 600 ? liked.error.httpStatus : 502;
          return res.status(code).json({
            error: liked.error.category,
            category: liked.error.category,
            reason: liked.error.reason,
            httpStatus: liked.error.httpStatus,
            message: liked.error.friendlyMessage,
            upstreamMessage: liked.error.message,
          });
        }
        return res.json({
          playlistId: rawId,
          tracks: liked.tracks,
          total: liked.tracks.length,
          source: liked.source,
          likedScopeNote: 'Includes YouTube Liked Videos returned by YouTube Data API v3 on the authorized channel.',
        });
      }

      const itemsRes = await fetchGooglePlaylistItemsWithDurations(accessToken, rawId, 25);
      if (itemsRes.error) {
        if (itemsRes.error.category === 'expired_authorization') {
          await markAccountReconnectRequired(acc, itemsRes.error.friendlyMessage);
          return res.status(401).json({ error: 'reconnect_required', category: 'expired_authorization', message: itemsRes.error.friendlyMessage });
        }
        const code = itemsRes.error.httpStatus >= 400 && itemsRes.error.httpStatus < 600 ? itemsRes.error.httpStatus : 502;
        return res.status(code).json({
          error: itemsRes.error.category,
          category: itemsRes.error.category,
          reason: itemsRes.error.reason,
          httpStatus: itemsRes.error.httpStatus,
          message: itemsRes.error.friendlyMessage,
          upstreamMessage: itemsRes.error.message,
        });
      }
      res.json({ playlistId: rawId, tracks: itemsRes.tracks, total: itemsRes.tracks.length });
    } catch (err) {
      res.status(502).json({
        error: 'upstream_network_error',
        category: 'upstream_network_error',
        message: String(err?.message || err),
      });
    }
  });

  // Authorized alternative: import any public/unlisted/shared YouTube or YTM playlist URL or ID
  router.post('/google/import-playlist-link', async (req, res) => {
    const rawInput = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    let rawId = '';
    try {
      if (/^https?:\/\//i.test(rawInput)) {
        const parsed = new URL(rawInput);
        rawId = (parsed.searchParams.get('list') || '').trim();
      } else {
        rawId = rawInput.replace(/^VL/, '').trim();
      }
    } catch {
      rawId = '';
    }
    if (!rawId || !/^[A-Za-z0-9_-]{8,140}$/.test(rawId)) {
      return res.status(400).json({
        error: 'invalid_playlist_url',
        message: 'Enter a valid YouTube or YouTube Music playlist URL (?list=...) or playlist ID.',
      });
    }

    const acc = await getAccount(req.user.id, 'google');
    const accessToken = acc && !isScopeExplicitlyMissingYoutube(acc.scope) ? await validGoogleAccessToken(req.user.id) : null;
    let lastDataApiErr = null;

    if (accessToken) {
      try {
        const metaResp = await fetch(
          `https://www.googleapis.com/youtube/v3/playlists?part=snippet,contentDetails,status&id=${encodeURIComponent(rawId)}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        if (metaResp.ok) {
          const metaData = await metaResp.json();
          const pl = metaData.items?.[0];
          const itemsRes = await fetchGooglePlaylistItemsWithDurations(accessToken, rawId, 25);
          if (!itemsRes.error && itemsRes.tracks.length > 0) {
            return res.json({
              ok: true,
              method: 'youtube_data_api',
              externalId: rawId,
              title: pl?.snippet?.title || `YouTube Playlist ${rawId}`,
              description: pl?.snippet?.description || 'Imported via YouTube Data API v3',
              artworkUrl: pl?.snippet?.thumbnails?.high?.url || itemsRes.tracks[0]?.thumbnail || null,
              tracks: itemsRes.tracks,
            });
          }
          if (itemsRes.error) lastDataApiErr = itemsRes.error;
        } else {
          lastDataApiErr = await parseGoogleApiError('playlists.list(byId)', metaResp);
        }
      } catch {
        // Fall through cleanly to public/unlisted InnerTube lookup
      }
    }

    try {
      const { Innertube, Platform, UniversalCache } = await import('youtubei.js');
      Platform.shim.eval = async (data, env) => {
        const properties = [];
        if (env.n) properties.push(`n: exportedVars.nFunction(${JSON.stringify(env.n)})`);
        if (env.sig) properties.push(`sig: exportedVars.sigFunction(${JSON.stringify(env.sig)})`);
        // eslint-disable-next-line no-new-func
        return new Function(`${data.output}\nreturn { ${properties.join(', ')} }`)();
      };
      const yt = await Innertube.create({ cache: new UniversalCache(false), retrieve_player: false });
      const pl = await yt.music.getPlaylist(rawId);
      const tracks = [];
      let page = pl;
      for (let i = 0; i < 15 && page; i++) {
        for (const item of page.items || []) {
          const vid = item.id || item.video_id;
          if (!vid || typeof vid !== 'string') continue;
          const artists = Array.isArray(item.artists) && item.artists.length
            ? item.artists.map((a) => ({ name: String(a?.name || ''), id: a?.channel_id ?? null })).filter((a) => a.name)
            : item.author?.name
              ? [{ name: String(item.author.name).replace(/ - Topic$/, ''), id: item.author?.channel_id ?? null }]
              : [{ name: 'YouTube Music', id: null }];
          const thumbs = item.thumbnails || item.thumbnail;
          const thumbUrl = Array.isArray(thumbs) ? thumbs[0]?.url : thumbs?.contents?.[0]?.url;
          tracks.push({
            videoId: vid,
            title: String(item.title?.text || item.title || vid),
            artists,
            album: item.album?.name ? { name: String(item.album.name), id: item.album?.id ?? null } : null,
            durationSec: typeof item.duration?.seconds === 'number' ? item.duration.seconds : null,
            explicit: false,
            thumbnail: thumbUrl || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
            index: null,
            plays: null,
          });
        }
        if (!page.has_continuation) break;
        page = await page.getContinuation();
      }
      if (!tracks.length) {
        return res.status(404).json({
          error: 'playlist_empty_or_private',
          message: lastDataApiErr?.friendlyMessage || 'No public or unlisted tracks could be loaded from that playlist link. Private playlists require owning the authorized YouTube channel or importing via Google Takeout CSV.',
        });
      }
      const headerThumb = pl?.header?.thumbnail?.contents?.[0]?.url || tracks[0]?.thumbnail || null;
      return res.json({
        ok: true,
        method: 'public_innertube',
        externalId: rawId,
        title: String(pl?.header?.title?.text || pl?.header?.title || `YouTube Playlist ${rawId}`),
        description: String(pl?.header?.description?.text || 'Imported from playlist link'),
        artworkUrl: headerThumb,
        tracks,
      });
    } catch (err) {
      return res.status(lastDataApiErr?.httpStatus || 502).json({
        error: lastDataApiErr?.category || 'playlist_link_import_failed',
        message:
          lastDataApiErr?.friendlyMessage ||
          `Could not load playlist (${String(err?.message || err)}). If the playlist is Private, make it Unlisted temporarily or import it with Google Takeout CSV.`,
      });
    }
  });

  // Google Takeout playlist CSV importer (Takeout/YouTube and YouTube Music/playlists/*.csv)
  router.post('/google/takeout-playlist', async (req, res) => {
    const csvText = typeof req.body?.csvText === 'string' ? req.body.csvText : '';
    const title = typeof req.body?.title === 'string' && req.body.title.trim() ? req.body.title.trim().slice(0, 160) : 'Takeout Playlist';
    const entries = parseTakeoutPlaylistCsv(csvText);
    if (!entries.length) {
      return res.status(400).json({
        error: 'empty_takeout_playlist',
        message: 'No YouTube video IDs found in this CSV file. Upload a Takeout YouTube/YouTube Music playlist CSV.',
      });
    }

    const acc = await getAccount(req.user.id, 'google');
    const accessToken = acc && !isScopeExplicitlyMissingYoutube(acc.scope) ? await validGoogleAccessToken(req.user.id) : null;
    const { durations, snippets } = accessToken
      ? await fetchVideoDurations(accessToken, entries.map((e) => e.videoId))
      : { durations: new Map(), snippets: new Map() };

    // Optional oEmbed enrichment for entries missing snippet title when Google Data API isn't available
    const tracks = [];
    for (const entry of entries.slice(0, 1000)) {
      const snip = snippets.get(entry.videoId);
      let trackTitle = entry.title || snip?.title || '';
      let artistName = entry.artist || (snip?.channelTitle ? String(snip.channelTitle).replace(/ - Topic$/, '') : '');
      let thumb = snip?.thumbnails?.high?.url || snip?.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${entry.videoId}/hqdefault.jpg`;

      if (!trackTitle && tracks.length < 40) {
        try {
          const oe = await fetch(
            `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${entry.videoId}`)}&format=json`,
            { signal: AbortSignal.timeout(2500) },
          );
          if (oe.ok) {
            const oj = await oe.json();
            trackTitle = oj.title || '';
            if (!artistName && oj.author_name) artistName = String(oj.author_name).replace(/ - Topic$/, '');
            if (oj.thumbnail_url) thumb = oj.thumbnail_url;
          }
        } catch {
          // Non-fatal oEmbed lookup
        }
      }

      tracks.push({
        videoId: entry.videoId,
        title: trackTitle || entry.videoId,
        artists: [{ name: artistName || 'YouTube Music', id: snip?.channelId || null }],
        album: null,
        durationSec: durations.get(entry.videoId) ?? null,
        explicit: false,
        thumbnail: thumb,
        index: null,
        plays: null,
      });
    }

    res.json({ ok: true, title, tracks, total: tracks.length });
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
    const acc = await getAccount(req.user.id, 'google');
    if (acc?.encrypted_tokens) {
      try {
        const tokens = JSON.parse(decryptSecret(acc.encrypted_tokens) || '{}');
        const revokeToken = tokens.refresh_token || tokens.access_token;
        if (revokeToken) {
          await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(revokeToken)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            signal: AbortSignal.timeout(4000),
          }).catch(() => {});
        }
      } catch {}
    }
    await run('DELETE FROM connected_accounts WHERE user_id = ? AND provider = ?', [req.user.id, 'google']);
    res.json({ ok: true });
  });

  // ---- Spotify OAuth 2.0 (Authorization Code + PKCE S256) + Public Embed Importer ----
  router.get('/spotify/auth-url', (req, res) => {
    if (!config.spotify.clientId) {
      return res.status(400).json({
        error: 'not_configured',
        message: 'Set SPOTIFY_CLIENT_ID in backend environment variables to enable Spotify OAuth 2.0 (or use public playlist link import).',
      });
    }
    const returnTo = sanitizeReturnTo(req.query.returnTo, '/spotify');
    const { state, codeChallenge } = savePendingState(req.user.id, 'spotify', { returnTo });
    const u = new URL('https://accounts.spotify.com/authorize');
    u.searchParams.set('client_id', config.spotify.clientId);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('redirect_uri', config.spotify.redirectUri);
    u.searchParams.set('scope', 'user-read-private user-library-read playlist-read-private playlist-read-collaborative');
    u.searchParams.set('code_challenge_method', 'S256');
    u.searchParams.set('code_challenge', codeChallenge);
    u.searchParams.set('show_dialog', 'true');
    u.searchParams.set('state', state);
    res.json({ url: u.toString() });
  });

  router.get('/spotify/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const entry = pendingStates.get(state);
    pendingStates.delete(state);
    const returnTo = entry?.returnTo || '/spotify';
    if (!code || !entry || entry.provider !== 'spotify' || Date.now() - entry.createdAt > 15 * 60_000) {
      return res.redirect(frontendUrlFor(`${returnTo}?oauth=spotify_error`));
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
          client_id: config.spotify.clientId,
          code_verifier: entry.codeVerifier,
        }),
      });
      const tokens = await tokenResp.json();
      if (!tokenResp.ok || !tokens.access_token) return res.redirect(frontendUrlFor(`${returnTo}?oauth=spotify_token_error`));

      const profileResp = await fetch('https://api.spotify.com/v1/me', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      });
      const profile = await profileResp.json();
      const providerUserId = String(profile.id || 'spotify');
      const displayName = profile.display_name || profile.id || 'Spotify User';
      const avatarUrl = profile.images?.[0]?.url || null;
      const targetUser = await resolveOAuthTargetUser(entry.userId, {
        provider: 'spotify',
        providerUserId,
        email: profile.email || null,
        displayName,
        avatarUrl,
      });

      await upsertAccount(targetUser.id, 'spotify', {
        providerUserId,
        displayName,
        avatarUrl,
        scope: tokens.scope || '',
        tokens: {
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token || null,
          expires_at: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
        },
        metadata: { product: profile.product || null, needsReconnect: false, lastError: null, connectedAt: Date.now() },
      });

      const sessionToken = signSessionToken(targetUser);
      setSessionCookie(res, sessionToken);
      const exchange = issueOAuthExchange(sessionToken, 'spotify');
      res.redirect(frontendUrlFor(`${returnTo}?oauth=spotify_connected&exchange=${encodeURIComponent(exchange)}`));
    } catch {
      res.redirect(frontendUrlFor(`${returnTo}?oauth=spotify_error`));
    }
  });

  async function validSpotifyToken(userId) {
    const acc = await getAccount(userId, 'spotify');
    if (!acc?.encrypted_tokens) return null;
    const tokens = JSON.parse(decryptSecret(acc.encrypted_tokens) || '{}');
    if (tokens.expires_at && Date.now() > tokens.expires_at - 60_000) {
      if (!tokens.refresh_token || !config.spotify.clientId) {
        await markAccountReconnectRequired(acc, 'Spotify access token expired and no refresh token is available.');
        return null;
      }
      try {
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
        const refreshed = await r.json().catch(() => ({}));
        if (!r.ok || !refreshed.access_token) {
          await markAccountReconnectRequired(acc, refreshed.error_description || refreshed.error || 'Spotify session expired.');
          return null;
        }
        tokens.access_token = refreshed.access_token;
        if (refreshed.refresh_token) tokens.refresh_token = refreshed.refresh_token;
        tokens.expires_at = Date.now() + (Number(refreshed.expires_in) || 3600) * 1000;
        let meta = {};
        try { meta = JSON.parse(acc.metadata_json || '{}'); } catch {}
        await run('UPDATE connected_accounts SET encrypted_tokens = ?, metadata_json = ?, updated_at = ? WHERE id = ?', [
          encryptSecret(tokens),
          JSON.stringify({ ...meta, needsReconnect: false, lastError: null }),
          Date.now(),
          acc.id,
        ]);
      } catch {
        return null;
      }
    }
    return tokens.access_token || null;
  }

  router.get('/spotify/playlists', async (req, res) => {
    const acc = await getAccount(req.user.id, 'spotify');
    if (!acc) return res.status(401).json({ error: 'spotify_not_connected' });
    const token = await validSpotifyToken(req.user.id);
    if (!token) return res.status(401).json({ error: 'reconnect_required' });
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const [resp, likedResp] = await Promise.all([
      fetch(`https://api.spotify.com/v1/me/playlists?limit=50&offset=${offset}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      offset === 0
        ? fetch('https://api.spotify.com/v1/me/tracks?limit=1', { headers: { Authorization: `Bearer ${token}` } }).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (resp.status === 401) {
      await markAccountReconnectRequired(acc, 'Spotify authorization expired. Reconnect required.');
      return res.status(401).json({ error: 'reconnect_required' });
    }
    if (!resp.ok) return res.status(resp.status).json({ error: 'spotify_api_error' });
    const data = await resp.json();
    const likedData = likedResp && likedResp.ok ? await likedResp.json().catch(() => null) : null;
    const items = (data.items || [])
      .filter((p) => p && p.id)
      .map((p) => ({
        id: p.id,
        name: p.name || 'Untitled Playlist',
        description: p.description || null,
        owner: p.owner?.display_name || null,
        imageUrl: p.images?.[0]?.url || null,
        total: Number(p.tracks?.total || 0),
        isPublic: typeof p.public === 'boolean' ? p.public : null,
      }));
    if (offset === 0) {
      items.unshift({
        id: 'liked',
        name: 'Liked Songs',
        description: 'Your saved songs on Spotify',
        owner: acc.display_name || null,
        imageUrl: null,
        total: Number(likedData?.total || 0),
        isPublic: false,
      });
    }
    res.json({ items, total: Number(data.total) || items.length, raw: (data.items || []).length });
  });

  router.get('/spotify/playlists/:id', async (req, res) => {
    const acc = await getAccount(req.user.id, 'spotify');
    if (!acc) return res.status(401).json({ error: 'spotify_not_connected' });
    const token = await validSpotifyToken(req.user.id);
    if (!token) return res.status(401).json({ error: 'reconnect_required' });
    const pid = String(req.params.id || '').trim();
    if (!pid) return res.status(400).json({ error: 'invalid_playlist_id' });

    if (pid === 'liked') {
      const resp = await fetch('https://api.spotify.com/v1/me/tracks?limit=1', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.status === 401) {
        await markAccountReconnectRequired(acc, 'Spotify authorization expired.');
        return res.status(401).json({ error: 'reconnect_required' });
      }
      if (!resp.ok) return res.status(resp.status).json({ error: 'spotify_api_error' });
      const data = await resp.json();
      return res.json({
        id: 'liked',
        name: 'Liked Songs',
        description: 'Your saved songs on Spotify',
        owner: acc.display_name || null,
        imageUrl: data.items?.[0]?.track?.album?.images?.[0]?.url || null,
        total: Number(data.total || 0),
        isPublic: false,
      });
    }

    const resp = await fetch(
      `https://api.spotify.com/v1/playlists/${encodeURIComponent(pid)}?fields=id,name,description,public,owner(display_name),images,tracks(total)`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (resp.status === 401) {
      await markAccountReconnectRequired(acc, 'Spotify authorization expired.');
      return res.status(401).json({ error: 'reconnect_required' });
    }
    if (!resp.ok) return res.status(resp.status).json({ error: 'spotify_api_error' });
    const p = await resp.json();
    res.json({
      id: p.id,
      name: p.name || 'Spotify Playlist',
      description: p.description || null,
      owner: p.owner?.display_name || null,
      imageUrl: p.images?.[0]?.url || null,
      total: Number(p.tracks?.total || 0),
      isPublic: typeof p.public === 'boolean' ? p.public : null,
    });
  });

  router.get('/spotify/playlists/:id/tracks', async (req, res) => {
    const acc = await getAccount(req.user.id, 'spotify');
    if (!acc) return res.status(401).json({ error: 'spotify_not_connected' });
    const token = await validSpotifyToken(req.user.id);
    if (!token) return res.status(401).json({ error: 'reconnect_required' });
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const url =
      req.params.id === 'liked'
        ? `https://api.spotify.com/v1/me/tracks?limit=50&offset=${offset}`
        : `https://api.spotify.com/v1/playlists/${encodeURIComponent(req.params.id)}/tracks?limit=50&offset=${offset}`;
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (resp.status === 401) {
      await markAccountReconnectRequired(acc, 'Spotify authorization expired.');
      return res.status(401).json({ error: 'reconnect_required' });
    }
    if (!resp.ok) return res.status(resp.status).json({ error: 'spotify_api_error' });
    const data = await resp.json();
    const rawItems = data.items || [];
    const tracks = rawItems
      .map((entry) => entry?.track)
      .filter((t) => t && t.name && !t.is_local)
      .map((t, idx) => ({
        id: t.id || `sp-${offset + idx}`,
        title: t.name,
        artist: (t.artists || []).map((a) => a.name).join(', '),
        album: t.album?.name || null,
        durationMs: Number(t.duration_ms) || 0,
        imageUrl: t.album?.images?.[0]?.url || null,
        isrc: t.external_ids?.isrc || null,
        explicit: !!t.explicit,
      }));
    res.json({ items: tracks, total: Number(data.total) || tracks.length, raw: rawItems.length });
  });

  // Create a real YouTube playlist and insert videoIds in order (MainViewModel.createPlaylistWithVideoIds)
  router.post('/google/playlists', async (req, res) => {
    const acc = await getAccount(req.user.id, 'google');
    if (!acc) return res.status(401).json({ error: 'google_not_connected', message: 'Connect a Google account first.' });
    if (!hasYoutubeWriteScope(acc.scope)) {
      return res.status(403).json({
        error: 'insufficient_write_permissions',
        category: 'insufficient_permissions',
        reason: 'insufficientWriteScope',
        message: 'YouTube playlist creation requires write permission (youtube.force-ssl). Approve access or save locally instead.',
      });
    }
    const accessToken = await validGoogleAccessToken(req.user.id);
    if (!accessToken) {
      return res.status(401).json({
        error: 'reconnect_required',
        category: 'expired_authorization',
        message: 'Google authorization expired. Reconnect your Google account.',
      });
    }

    const title = typeof req.body?.title === 'string' && req.body.title.trim() ? req.body.title.trim().slice(0, 150) : 'Imported Playlist';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim().slice(0, 1000) : 'Imported from Spotify into BASA';
    const rawPrivacy = String(req.body?.privacy || 'private').toLowerCase();
    const privacyStatus = ['public', 'unlisted', 'private'].includes(rawPrivacy) ? rawPrivacy : 'private';
    const videoIds = Array.isArray(req.body?.videoIds)
      ? req.body.videoIds.filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id.trim())).map((id) => id.trim())
      : [];

    try {
      const createResp = await fetch('https://www.googleapis.com/youtube/v3/playlists?part=snippet,status', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          snippet: { title, description },
          status: { privacyStatus },
        }),
      });
      if (!createResp.ok) {
        const parsedErr = await parseGoogleApiError('playlists.insert', createResp);
        if (parsedErr.category === 'expired_authorization') {
          await markAccountReconnectRequired(acc, parsedErr.friendlyMessage);
        }
        return res.status(parsedErr.httpStatus >= 400 && parsedErr.httpStatus < 600 ? parsedErr.httpStatus : 502).json({
          error: parsedErr.category,
          category: parsedErr.category,
          reason: parsedErr.reason,
          message: parsedErr.friendlyMessage,
          upstreamMessage: parsedErr.message,
        });
      }
      const created = await createResp.json();
      const playlistId = created.id;
      let insertedCount = 0;
      const failedItems = [];

      for (let i = 0; i < videoIds.length; i++) {
        const videoId = videoIds[i];
        try {
          const itemResp = await fetch('https://www.googleapis.com/youtube/v3/playlistItems?part=snippet', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              snippet: {
                playlistId,
                resourceId: { kind: 'youtube#video', videoId },
              },
            }),
          });
          if (itemResp.ok) {
            insertedCount++;
          } else {
            const errInfo = await parseGoogleApiError('playlistItems.insert', itemResp);
            failedItems.push({ index: i, videoId, reason: errInfo.reason, message: errInfo.friendlyMessage });
          }
        } catch (err) {
          failedItems.push({ index: i, videoId, reason: 'network_error', message: String(err?.message || err) });
        }
      }

      res.status(201).json({
        ok: true,
        playlistId,
        browseId: `VL${playlistId}`,
        title,
        privacyStatus,
        totalRequested: videoIds.length,
        insertedCount,
        failedItems,
      });
    } catch (err) {
      res.status(502).json({
        error: 'upstream_network_error',
        category: 'upstream_network_error',
        message: String(err?.message || err),
      });
    }
  });

  // Public open.spotify.com playlist embed importer (SpotifyImporter.kt + >100 pagination + limitation reporting)
  router.get('/spotify/public-playlist', async (req, res) => {
    const rawInput = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const playlistId = extractSpotifyPlaylistId(rawInput);
    if (!playlistId) {
      return res.status(400).json({
        error: 'invalid_playlist_url',
        message: 'Enter a valid Spotify playlist URL, regional URL (/intl-xx/playlist/...), spotify:playlist: URI, or 22-character ID.',
      });
    }
    try {
      const resp = await fetch(`https://open.spotify.com/embed/playlist/${playlistId}`, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(12_000),
      });
      if (!resp.ok) {
        return res.status(resp.status).json({
          error: 'spotify_embed_failed',
          message: `Failed to load Spotify playlist embed (HTTP ${resp.status}). Make sure the playlist is public.`,
        });
      }
      const html = await resp.text();
      const nextDataMatch = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
      if (!nextDataMatch) {
        return res.status(404).json({
          error: 'playlist_data_unavailable',
          message: 'Could not read Spotify playlist metadata. Make sure the playlist is public.',
        });
      }
      const json = JSON.parse(nextDataMatch[1]);
      const pageProps = json?.props?.pageProps || {};
      const entity = pageProps?.state?.data?.entity || pageProps?.entity || {};
      const trackList = Array.isArray(entity.trackList) ? entity.trackList : Array.isArray(entity.tracks) ? entity.tracks : [];
      const coverUrl = entity.coverArt?.sources?.[0]?.url || null;

      let tracks = trackList
        .filter((t) => t?.title || t?.name)
        .map((t, idx) => ({
          id: String(t.uri || `sp-${idx}`).replace(/^spotify:track:/, ''),
          title: String(t.title || t.name || '').trim(),
          artist:
            typeof t.subtitle === 'string'
              ? t.subtitle.trim()
              : Array.isArray(t.artists)
                ? t.artists.map((a) => a?.name || '').filter(Boolean).join(', ')
                : '',
          album: t.album?.name || null,
          durationMs: Number(t.duration ?? t.duration_ms) || 0,
          imageUrl: coverUrl,
          isrc: t.external_ids?.isrc || null,
          explicit: !!t.explicit,
        }))
        .filter((t) => t.title.length > 0);

      let totalCount = Number(entity.totalCount ?? entity.trackCount) || tracks.length;
      let truncated = false;
      let limitationReason = null;

      // Support >100 tracks cleanly without silent truncation:
      // 1) If connected via official Spotify OAuth, paginate full /v1/playlists/{id}/tracks
      // 2) Else try authorized embed session pagination if embed capped at 100 tracks
      if (tracks.length >= 100 || (totalCount > 0 && totalCount > tracks.length)) {
        let paginatedOk = false;
        const oauthToken = await validSpotifyToken(req.user.id).catch(() => null);
        if (oauthToken) {
          try {
            const oauthAll = [];
            let offset = 0;
            while (offset < 2500) {
              const apiResp = await fetch(
                `https://api.spotify.com/v1/playlists/${encodeURIComponent(playlistId)}/tracks?limit=50&offset=${offset}`,
                { headers: { Authorization: `Bearer ${oauthToken}` }, signal: AbortSignal.timeout(10_000) },
              );
              if (!apiResp.ok) break;
              const pageJson = await apiResp.json();
              totalCount = Number(pageJson.total) || totalCount;
              const rawItems = pageJson.items || [];
              for (const entry of rawItems) {
                const t = entry?.track;
                if (!t || !t.name || t.is_local) continue;
                oauthAll.push({
                  id: t.id || `sp-${oauthAll.length}`,
                  title: t.name,
                  artist: (t.artists || []).map((a) => a.name).join(', '),
                  album: t.album?.name || null,
                  durationMs: Number(t.duration_ms) || 0,
                  imageUrl: t.album?.images?.[0]?.url || coverUrl,
                  isrc: t.external_ids?.isrc || null,
                  explicit: !!t.explicit,
                });
              }
              offset += rawItems.length;
              if (rawItems.length === 0 || offset >= totalCount) {
                paginatedOk = true;
                break;
              }
            }
            if (oauthAll.length > tracks.length) {
              tracks = oauthAll;
            }
          } catch {
            // Fall through to embed session pagination check
          }
        }

        const embedToken = pageProps?.state?.settings?.session?.accessToken || null;
        if (!paginatedOk && embedToken && tracks.length >= 100) {
          try {
            const extra = [];
            let offset = tracks.length;
            while (offset < 2500) {
              const variables = JSON.stringify({
                uri: `spotify:playlist:${playlistId}`,
                offset,
                limit: 100,
                enableWatchFeedEntrypoint: false,
              });
              const extensions = JSON.stringify({
                persistedQuery: {
                  version: 1,
                  sha256Hash: '19ff1327c29e99c208c86d7a9d8f1929cfdf3d3202a0ff4253c821f1901aa94d',
                },
              });
              const pUrl = new URL('https://api-partner.spotify.com/pathfinder/v1/query');
              pUrl.searchParams.set('operationName', 'fetchPlaylist');
              pUrl.searchParams.set('variables', variables);
              pUrl.searchParams.set('extensions', extensions);
              const pResp = await fetch(pUrl, {
                headers: {
                  Authorization: `Bearer ${embedToken}`,
                  'App-platform': 'WebPlayer',
                  Accept: 'application/json',
                },
                signal: AbortSignal.timeout(10_000),
              });
              if (!pResp.ok) break;
              const pJson = await pResp.json();
              const content = pJson?.data?.playlistV2?.content;
              const items = Array.isArray(content?.items) ? content.items : [];
              if (!items.length) break;
              totalCount = Number(content?.totalCount) || totalCount;
              for (const item of items) {
                const data = item?.itemV2?.data;
                const title = String(data?.name || '').trim();
                if (!title) continue;
                const artist = Array.isArray(data?.artists?.items)
                  ? data.artists.items.map((a) => a?.profile?.name || '').filter(Boolean).join(', ')
                  : '';
                const uri = String(data?.uri || '');
                extra.push({
                  id: uri.replace(/^spotify:track:/, '') || `sp-${tracks.length + extra.length}`,
                  title,
                  artist,
                  album: data?.albumOfTrack?.name || null,
                  durationMs: Number(data?.trackDuration?.totalMilliseconds) || 0,
                  imageUrl: coverUrl,
                  isrc: null,
                  explicit: false,
                });
              }
              offset += items.length;
              if (offset >= totalCount) {
                paginatedOk = true;
                break;
              }
            }
            if (extra.length > 0) {
              tracks = [...tracks, ...extra];
            }
          } catch {
            // Embed pagination rejected by Spotify; report limitation explicitly below
          }
        }

        if (!paginatedOk && (tracks.length === 100 || totalCount > tracks.length)) {
          truncated = true;
          limitationReason =
            'Spotify’s public embed stops at 100 tracks and did not allow unauthenticated pagination past track 100. Connect a Spotify account or import an Exportify CSV / Spotify data JSON snapshot to import the complete playlist.';
        }
      }

      if (!tracks.length) {
        return res.status(404).json({
          error: 'empty_public_playlist',
          message: 'No tracks found in this public Spotify playlist.',
        });
      }

      res.json({
        id: playlistId,
        name: entity.name || entity.title || 'Spotify Playlist',
        owner: entity.subtitle || null,
        imageUrl: coverUrl,
        tracks,
        retrievedCount: tracks.length,
        totalCount: Math.max(totalCount, tracks.length),
        truncated,
        limitationReason,
      });
    } catch (err) {
      res.status(502).json({ error: 'spotify_import_failed', message: String(err?.message || err) });
    }
  });

  // Subscription-free Exportify CSV / Spotify Account Data JSON snapshot parser fallback
  router.post('/spotify/snapshot', (req, res) => {
    const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName.trim() : 'Spotify Snapshot';
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    if (!content.trim()) {
      return res.status(400).json({ error: 'empty_snapshot', message: 'Upload a Spotify Exportify CSV or Account Data JSON file.' });
    }

    const baseTitle = fileName.replace(/\.(csv|json)$/i, '').replace(/[_-]+/g, ' ').trim() || 'Spotify Snapshot';
    const trimmed = content.trim();

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        const playlistsOut = [];
        const rawPlaylists = Array.isArray(parsed?.playlists)
          ? parsed.playlists
          : Array.isArray(parsed)
            ? [{ name: baseTitle, items: parsed }]
            : parsed?.tracks
              ? [{ name: parsed.name || baseTitle, items: parsed.tracks }]
              : [];

        for (const pl of rawPlaylists) {
          const items = Array.isArray(pl?.items) ? pl.items : Array.isArray(pl?.tracks) ? pl.tracks : [];
          const tracks = [];
          for (let i = 0; i < items.length; i++) {
            const raw = items[i]?.track || items[i];
            const title = String(raw?.trackName || raw?.title || raw?.name || '').trim();
            if (!title) continue;
            const artist = String(
              raw?.artistName ||
                raw?.artist ||
                (Array.isArray(raw?.artists) ? raw.artists.map((a) => a?.name || a).filter(Boolean).join(', ') : ''),
            ).trim();
            const uri = String(raw?.trackUri || raw?.uri || raw?.id || `snap-${i}`);
            tracks.push({
              id: uri.replace(/^spotify:track:/, ''),
              title,
              artist,
              album: raw?.albumName || raw?.album?.name || (typeof raw?.album === 'string' ? raw.album : null),
              durationMs: Number(raw?.durationMs ?? raw?.duration_ms ?? 0) || 0,
              imageUrl: null,
              isrc: raw?.isrc || raw?.external_ids?.isrc || null,
              explicit: !!raw?.explicit,
            });
          }
          if (tracks.length) {
            playlistsOut.push({
              id: `snapshot:${playlistsOut.length}`,
              name: String(pl?.name || baseTitle),
              tracks,
            });
          }
        }
        if (!playlistsOut.length) {
          return res.status(400).json({ error: 'no_tracks_in_json', message: 'No recognizable Spotify tracks found in JSON file.' });
        }
        return res.json({ ok: true, isLiveLibrary: false, playlists: playlistsOut });
      } catch {
        return res.status(400).json({ error: 'invalid_json', message: 'Malformed JSON file.' });
      }
    }

    // Exportify / CSV parser
    const lines = trimmed.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) {
      return res.status(400).json({ error: 'empty_csv', message: 'CSV file must contain a header row and at least one track row.' });
    }
    const splitCsv = (line) => {
      const cols = [];
      let cur = '';
      let q = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (q && line[i + 1] === '"') { cur += '"'; i++; }
          else q = !q;
        } else if (ch === ',' && !q) {
          cols.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      cols.push(cur.trim());
      return cols;
    };
    const header = splitCsv(lines[0]).map((h) => h.toLowerCase());
    const findCol = (...names) => header.findIndex((h) => names.some((n) => h === n || h.includes(n)));
    const titleCol = findCol('track name', 'title', 'song');
    const artistCol = findCol('artist name', 'artist');
    const albumCol = findCol('album name', 'album');
    const durCol = findCol('duration (ms)', 'duration_ms', 'duration');
    const uriCol = findCol('track uri', 'track id', 'spotify id', 'uri');
    const isrcCol = findCol('isrc');
    const explicitCol = findCol('explicit');

    if (titleCol < 0) {
      return res.status(400).json({ error: 'missing_title_column', message: 'CSV must include a Track Name or Title column (e.g., Exportify CSV).' });
    }
    const tracks = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = splitCsv(lines[i]);
      const title = (cols[titleCol] || '').trim();
      if (!title) continue;
      const artist = artistCol >= 0 ? (cols[artistCol] || '').trim() : '';
      const album = albumCol >= 0 ? (cols[albumCol] || '').trim() || null : null;
      const durRaw = durCol >= 0 ? Number(cols[durCol] || 0) : 0;
      const durationMs = Number.isFinite(durRaw) ? (durRaw > 0 && durRaw < 1200 ? durRaw * 1000 : durRaw) : 0;
      const rawUri = uriCol >= 0 ? (cols[uriCol] || '').trim() : '';
      const isrc = isrcCol >= 0 ? (cols[isrcCol] || '').trim() || null : null;
      const explicit = explicitCol >= 0 ? String(cols[explicitCol] || '').toLowerCase() === 'true' : false;
      tracks.push({
        id: rawUri.replace(/^spotify:track:/, '') || `csv-${i}`,
        title,
        artist: artist.replace(/;/g, ', '),
        album,
        durationMs,
        imageUrl: null,
        isrc,
        explicit,
      });
    }
    if (!tracks.length) {
      return res.status(400).json({ error: 'no_tracks_in_csv', message: 'No tracks could be read from that CSV file.' });
    }
    return res.json({
      ok: true,
      isLiveLibrary: false,
      playlists: [{ id: 'snapshot:csv', name: baseTitle, tracks }],
    });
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
