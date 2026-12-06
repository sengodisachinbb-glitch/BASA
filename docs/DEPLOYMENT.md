# BASA 2.0 — Production Deployment Guide (Vercel Services + Persistent Node.js Backend)

## 1. Why the `[MISSING_SERVICES]` Error Occurred & Architectural Constraints

When your Vercel project's **Framework Preset** is set to `Services`, Vercel requires a top-level `services` map in `vercel.json`. Without `vercel.json`, Vercel fails before installing or building with:

```text
[MISSING_SERVICES] Project framework is set to "services", but no services are declared.
```

At the same time, deploying `@basa/server` as stateless Vercel Serverless Functions would break two core parts of BASA 2.0:

1. **SQLite Persistence (`sql.js` + `basa.db`)**: Vercel Functions use an ephemeral, read-only package filesystem (only `/tmp` is writable, and `/tmp` is wiped across cold starts and never shared across instances). Silently storing permanent playlists, liked tracks, Replay history, connected accounts, and external source configurations in `/tmp` would cause silent data loss. Therefore, `server/db/database.js` explicitly refuses Vercel ephemeral storage (`ERR_VERCEL_EPHEMERAL_SQLITE`).
2. **Listen Together Real-Time WebSockets (`/ws/parties/:code`)**: Active party rooms and `anchorMs` clock state live in an in-memory `PartyStore` attached to Node's HTTP upgrade handler (`ws`). Multi-user rooms require a persistent single-process Node server (or external pub/sub + Redis), whereas stateless serverless invocations cannot reliably hold shared stateful room memory across visitors.
3. **Long Range Audio Proxy Streams**: Proxied `206 Partial Content` audio/lossless streams run reliably on persistent Node servers without serverless execution limits.

### Recommended Architecture (Implemented & Configured)

```text
Browser -> Vercel (`services.web`: React 19 + Vite SPA + PWA)
               |-- HTTPS REST (`VITE_API_BASE_URL`) ---> Railway / Render / Docker / VPS (`node server/index.js`)
               |-- WSS Listen Together (`VITE_WS_BASE_URL` / `/ws/parties/:code`) ---> Persistent `/data/basa.db`
```

---

## 2. Exact Vercel Dashboard Settings (Frontend)

In your Vercel Project (**Settings → Build & Deployment**):

- **Git Repository**: `https://github.com/sengodisachinbb-glitch/BASA` (Production Branch: `main`)
- **Root Directory**: Leave empty (repository root `.`) — `vercel.json` lives at repo root and points `"web"` service `root` to `web/app`.
- **Framework Preset**: `Services` (matches `vercel.json` `services.web`)
- **Install / Build / Output Overrides**: Leave UI overrides toggled **OFF** so Vercel uses `vercel.json`:
  - `services.web.root`: `web/app`
  - `services.web.framework`: `vite`
  - `services.web.installCommand`: `cd ../.. && npm ci --include=dev` (resolves `@basa/shared` npm workspace dependencies and TypeScript/Vite devDependencies cleanly even when `NODE_ENV=production` is set)
  - `services.web.buildCommand`: `cd ../.. && npm run build`
  - `services.web.outputDirectory`: `dist`

### Required Vercel Environment Variables

Set these under **Project Settings → Environment Variables** before triggering a production build (`VITE_*` variables are compiled into the Vite bundle at build time):

| Variable | Example Value | Purpose |
|---|---|---|
| `VITE_API_BASE_URL` | `https://basa-backend.onrender.com` *(or Railway URL)* | Persistent `@basa/server` origin for `/api/*`, OAuth URLs, YouTube bridge, Lyrics proxy, Replay, Library, and Range audio streams |
| `VITE_WS_BASE_URL` | *(Optional, defaults to `VITE_API_BASE_URL`)* | Custom Listen Together WebSocket host if separate from REST |

> **Local development (`npm run dev`)**: Leave `VITE_API_BASE_URL` unset. Everything continues using same-origin `/api`, `/healthz`, and `/ws` transparently via Express + Vite middleware.

---

## 3. Persistent Node.js Backend Deployment (`Railway` / `Render` / `Docker` / `VPS`)

Deploy `@basa/server` using one of the included manifests:

- **Render**: Blueprint [`render.yaml`](../render.yaml) (uses a persistent 1 GB disk at `/data`, `npm ci`, `npm start`, health check `/healthz`).
- **Railway**: Config [`railway.toml`](../railway.toml) (`builder = "DOCKERFILE"`, `dockerfilePath = "Dockerfile"`, `/healthz`). Attach a Railway Volume (e.g. `basa-backend-basa-data`) mounted at **`/data`**. Note: `Dockerfile` intentionally omits Docker `VOLUME` because Railway forbids `VOLUME` directives and manages persistent mounts via Railway Volumes.
- **Docker / VPS / Coolify / Fly.io**: [`Dockerfile`](../Dockerfile) (`node:22-alpine`, `/data` persistent directory, `HEALTHCHECK` on `/healthz`).

### Required Backend Environment Variables

| Variable | Example Value | Required |
|---|---|---|
| `NODE_ENV` | `production` | Yes |
| `PORT` | `3000` *(or host-injected `PORT`)* | Yes |
| `BASA_DATA_DIR` | `/data` | Yes (mounted persistent volume) |
| `BASA_DB_PATH` | `/data/basa.db` | Yes (persistent SQLite file) |
| `PUBLIC_BASE_URL` | `https://your-backend-host.example.com` | Recommended (auto-reads `RENDER_EXTERNAL_URL` / `RAILWAY_PUBLIC_DOMAIN` if omitted) |
| `FRONTEND_URL` | `https://your-app.vercel.app` | Yes (controls split-origin cookies & OAuth post-login redirects) |
| `CORS_ALLOWED_ORIGINS` | `https://your-app.vercel.app` *(comma-separated; preview wildcard like `https://your-app-*.vercel.app` optional)* | Yes |
| `JAM_ALLOWED_ORIGINS` | `https://your-app.vercel.app` | Yes (Listen Together origin allowlist) |
| `JAM_TRUST_PROXY` | `true` | Yes behind reverse proxy / HTTPS termination |
| `JWT_SECRET` | `openssl rand -hex 32` output | **Required in production** |
| `TOKEN_ENCRYPTION_SECRET` | `openssl rand -hex 32` output | **Required in production** |

### Optional OAuth / Integration Variables (Backend)

- **Google OAuth 2.0**: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI=https://<backend-domain>/api/auth/google/callback`
- **Spotify OAuth 2.0**: `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_REDIRECT_URI=https://<backend-domain>/api/auth/spotify/callback`
- **Last.fm**: `LASTFM_API_KEY`, `LASTFM_API_SECRET`
- **Discord**: `DISCORD_CLIENT_ID=1543679166967193620`

---

## 4. Configuring YouTube Music (Google OAuth) & Spotify OAuth 2.0

BASA executes Google and Spotify OAuth 2.0 Authorization Code + PKCE (`S256`) exchanges directly on `@basa/server` (no client secrets in Vite/Vercel and no browser extension required).

### 4.1 Google Cloud Console Setup (YouTube Music Account & Playlist Sync)

1. Open [Google Cloud Console → APIs & Services](https://console.cloud.google.com/apis/dashboard) and select or create a project.
2. Enable **YouTube Data API v3**.
3. Configure **OAuth consent screen**:
   - Application type: **External** (or Internal for Google Workspace).
   - Scopes (minimum required):
     - `openid`
     - `profile`
     - `email`
     - `https://www.googleapis.com/auth/youtube.readonly`
   - While the consent screen is in **Testing** mode, add your Google test user email addresses under **Test users** (or publish for production verification).
4. Create **Credentials → OAuth client ID → Web application**:
   - **Authorized JavaScript origins**: Your Vercel frontend origin (e.g. `https://your-app.vercel.app`) and `http://localhost:3000` for local dev.
   - **Authorized redirect URIs**:
     - Production (Railway): `https://basa-backend-production-04beec12.up.railway.app/api/auth/google/callback`
     - Local development: `http://localhost:3000/api/auth/google/callback`
5. Set these variables on Railway (`basa-backend`):
   - `GOOGLE_CLIENT_ID=<your-client-id>`
   - `GOOGLE_CLIENT_SECRET=<your-client-secret>`
   - `GOOGLE_REDIRECT_URI=https://basa-backend-production-04beec12.up.railway.app/api/auth/google/callback`
   - `FRONTEND_URL=https://<your-vercel-domain>`

**Capabilities, Channel Rules & API Limits**:
- Reads user profile (`displayName`, `email`, `avatar`), active YouTube channel (`channels.list?mine=true`), paginated public/unlisted/private YouTube playlists (`playlists.list?mine=true` + `playlistItems.list`), and channel liked videos (`videos.list?myRating=like` / `playlistItems` for `relatedPlaylists.likes`).
- **Important Google Cloud Prerequisite**: **YouTube Data API v3 (`youtube.googleapis.com`)** MUST be explicitly enabled under **APIs & Services → Enabled APIs & services** for the same Google Cloud project (`184270219323-...`) owning `GOOGLE_CLIENT_ID`. Otherwise Google Sign-In (`openid profile email`) succeeds while YouTube requests fail with `403 accessNotConfigured`.
- **Granular Consent & Brand Channel Selection**: Users must leave `"See your YouTube account"` (`youtube.readonly`) checked on the Google consent screen and pick the Google / Brand Account identity that owns their YouTube Music playlists (`prompt=select_account consent` allows switching channels cleanly).
- **Liked Music vs YouTube Liked Videos**: Google's public YouTube Data API v3 returns YouTube Liked Videos on the authorized channel (which includes general videos alongside music and can differ from YouTube Music's audio-only `LM` auto-playlist).
- **Authorized Alternatives**: When a playlist belongs to another channel, Google Data API is unavailable, or YouTube Music content is private/restricted, users can use **Import by Playlist Link** (`https://music.youtube.com/playlist?list=...`) or **Import Google Takeout Playlist (CSV)** (`Takeout/YouTube and YouTube Music/playlists/*.csv`) without browser cookies or companion extensions.
- **Watch History**: YouTube Data API v3 does **not** expose personal watch-history read or write endpoints; **Import Google Takeout Watch History (JSON)** (`Settings → YouTube Music` or `/settings`) imports historical playback cleanly, while live browser play-history reporting remains strictly gated on the optional BASA Companion Extension.

### 4.2 Spotify Developer Dashboard Setup (OAuth + Library Sync)

1. Open the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) and click **Create app**.
2. Add **Redirect URIs**:
   - Production (Railway): `https://basa-backend-production-04beec12.up.railway.app/api/auth/spotify/callback`
   - Local development: `http://localhost:3000/api/auth/spotify/callback`
3. Check **Web API** under APIs used.
4. Copy **Client ID** and **Client Secret**, and set them on Railway (`basa-backend`):
   - `SPOTIFY_CLIENT_ID=<your-spotify-client-id>`
   - `SPOTIFY_CLIENT_SECRET=<your-spotify-client-secret>`
   - `SPOTIFY_REDIRECT_URI=https://basa-backend-production-04beec12.up.railway.app/api/auth/spotify/callback`
   - `FRONTEND_URL=https://<your-vercel-domain>`
5. **Development Mode Note**: Spotify Development Mode apps restrict logins to emails explicitly added under **User Management** in the Spotify Developer Dashboard (and Spotify may require Extended Quota Mode for wide public distribution). Public Spotify playlist link import (`https://open.spotify.com/playlist/...`) continues working even without OAuth credentials.

**Capabilities & API Limits**:
- Scopes requested: `user-read-private`, `user-library-read`, `playlist-read-private`, `playlist-read-collaborative`.
- BASA retrieves profile metadata, Liked Songs, and public/private/collaborative playlists, then matches tracks by title, artist, album, duration, and ISRC to playable BASA streams. Spotify does not allow third-party web applications to stream lossless DRM Spotify audio.

---

## 5. Third-Party Streaming Permissions & Hosting Notes

- **YouTube / InnerTube & Datacenter IPs**: Cloud/VPS datacenter IPs (AWS, GCP, Render, Railway) are frequently challenged (`Sign in to confirm you're not a bot`) or rate-limited by YouTube compared to residential connections. If cloud audio streaming is throttled by YouTube, BASA users can still use the **BASA Companion Browser Extension** (runs requests in their own residential browser context) or configure their own residential VPS / external sources.
- **CORS & Web Audio DSP (`Equalizer` / `Automix` / `Skip Silence`)**: Cross-origin audio tags set `crossOrigin="use-credentials"` strictly for `VITE_API_BASE_URL` streams while leaving `blob:` local IndexedDB files unaffected, matching `CORS_ALLOWED_ORIGINS` + `Access-Control-Expose-Headers` on `@basa/server`.
- **JioSaavn & Legal/Opt-In Constraints**: `jiosaavnOptIn` remains disabled (`false`) by default and requires explicit user opt-in in **Music Sources**. Local audio files remain exclusively on-device in browser IndexedDB (`basa-local-library-v1`).
- **OAuth Redirect URIs**: Add `<PUBLIC_BASE_URL>/api/auth/google/callback` and `<PUBLIC_BASE_URL>/api/auth/spotify/callback` to your Google Cloud / Spotify Developer consoles (not the Vercel frontend domain), because OAuth token exchanges occur on the Express backend before redirecting back to `FRONTEND_URL`.
