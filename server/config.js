import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const SERVER_ROOT = __dirname;
export const WEB_APP_ROOT = path.join(PROJECT_ROOT, 'web', 'app');
export const WEB_DIST_DIR = path.join(WEB_APP_ROOT, 'dist');

// Load .env from project root if present
dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });

function resolveFromRoot(p, fallback) {
  const val = (p || fallback).trim();
  return path.isAbsolute(val) ? val : path.resolve(PROJECT_ROOT, val);
}

export const DATA_DIR = resolveFromRoot(process.env.BASA_DATA_DIR, './server/data');
export const DB_PATH = resolveFromRoot(process.env.BASA_DB_PATH, './server/data/basa.db');
export const UPLOADS_DIR = resolveFromRoot(process.env.BASA_UPLOADS_DIR, './server/uploads');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

function loadOrCreateLocalSecret(filename, envValue, isProd) {
  if (envValue && envValue.trim().length >= 16) return envValue.trim();
  const secretPath = path.join(DATA_DIR, filename);
  if (fs.existsSync(secretPath)) {
    const saved = fs.readFileSync(secretPath, 'utf8').trim();
    if (saved.length >= 16) return saved;
  }
  const generated = crypto.randomBytes(32).toString('hex');
  if (!isProd) {
    try {
      fs.writeFileSync(secretPath, generated, { mode: 0o600 });
    } catch {
      // Ignore write failures in read-only environments
    }
  } else {
    console.warn(`[security] ${filename} secret missing in production; using ephemeral secret for this process.`);
  }
  return generated;
}

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PROD = NODE_ENV === 'production';

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function boolEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

export const config = {
  nodeEnv: NODE_ENV,
  isProd: IS_PROD,
  port: intEnv('PORT', 3000),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || `http://localhost:${intEnv('PORT', 3000)}`).replace(/\/+$/, ''),
  dbPath: DB_PATH,
  uploadsDir: UPLOADS_DIR,
  jwtSecret: loadOrCreateLocalSecret('.jwt_secret', process.env.JWT_SECRET, IS_PROD),
  tokenEncryptionSecret: loadOrCreateLocalSecret('.token_secret', process.env.TOKEN_ENCRYPTION_SECRET, IS_PROD),
  google: {
    clientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
    clientSecret: (process.env.GOOGLE_CLIENT_SECRET || '').trim(),
    redirectUri: (process.env.GOOGLE_REDIRECT_URI || `${(process.env.PUBLIC_BASE_URL || `http://localhost:${intEnv('PORT', 3000)}`).replace(/\/+$/, '')}/api/auth/google/callback`).trim(),
  },
  spotify: {
    clientId: (process.env.SPOTIFY_CLIENT_ID || '').trim(),
    clientSecret: (process.env.SPOTIFY_CLIENT_SECRET || '').trim(),
    redirectUri: (process.env.SPOTIFY_REDIRECT_URI || `${(process.env.PUBLIC_BASE_URL || `http://localhost:${intEnv('PORT', 3000)}`).replace(/\/+$/, '')}/api/auth/spotify/callback`).trim(),
  },
  lastfm: {
    apiKey: (process.env.LASTFM_API_KEY || '').trim(),
    apiSecret: (process.env.LASTFM_API_SECRET || '').trim(),
    apiUrl: (process.env.LASTFM_API_URL || 'https://ws.audioscrobbler.com/2.0/').trim(),
  },
  discord: {
    clientId: (process.env.DISCORD_CLIENT_ID || '1543679166967193620').trim(),
  },
  jam: {
    maxMembers: Math.min(10, Math.max(2, intEnv('JAM_MAX_MEMBERS', 5))),
    stateHeartbeatMs: Math.max(1000, intEnv('JAM_STATE_HEARTBEAT_MS', 5000)),
    playLeadMs: Math.max(0, intEnv('JAM_PLAY_LEAD_MS', 350)),
    disconnectGraceMs: intEnv('JAM_DISCONNECT_GRACE_MS', 45000),
    emptyPartyTtlMs: intEnv('JAM_EMPTY_PARTY_TTL_MS', 120000),
    partyMaxAgeMs: intEnv('JAM_PARTY_MAX_AGE_MS', 43200000),
    controlRatePerSecond: intEnv('JAM_CONTROL_RATE_PER_SECOND', 25),
    frameRatePerSecond: intEnv('JAM_FRAME_RATE_PER_SECOND', 30),
    maxUpcomingQueue: intEnv('JAM_MAX_UPCOMING_QUEUE', 25),
    maxQueueLength: 1 + intEnv('JAM_MAX_UPCOMING_QUEUE', 25),
    maxParties: intEnv('JAM_MAX_PARTIES', 50),
    createRatePerMinute: intEnv('JAM_CREATE_RATE_PER_MINUTE', 2),
    rateLimitMaxEntries: intEnv('JAM_RATE_LIMIT_MAX_ENTRIES', 10000),
    requestMaxBytes: intEnv('JAM_REQUEST_MAX_BYTES', 16384),
    websocketMaxBytes: intEnv('JAM_WEBSOCKET_MAX_BYTES', 16384),
    connectionIdleMs: intEnv('JAM_CONNECTION_IDLE_MS', 900000),
    allowedOrigins: (process.env.JAM_ALLOWED_ORIGINS || 'http://localhost:3000,http://localhost:5173')
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean),
    trustProxy: boolEnv('JAM_TRUST_PROXY', false),
    publicOrigin: (process.env.JAM_PUBLIC_ORIGIN || '').trim().replace(/\/+$/, ''),
    presenceIntervalSec: intEnv('JAM_PRESENCE_INTERVAL_SEC', 300),
    presenceGraceSec: intEnv('JAM_PRESENCE_GRACE_SEC', 90),
    presenceMaxEntries: intEnv('JAM_PRESENCE_MAX_ENTRIES', 200000),
    presencePingsPerMinute: intEnv('JAM_PRESENCE_PINGS_PER_MINUTE', 20),
    presenceRateLimitMaxIps: intEnv('JAM_PRESENCE_RATE_LIMIT_MAX_IPS', 100000),
  },
};
