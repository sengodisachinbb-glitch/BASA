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

## 4. Third-Party Streaming Permissions & Hosting Notes

- **YouTube / InnerTube & Datacenter IPs**: Cloud/VPS datacenter IPs (AWS, GCP, Render, Railway) are frequently challenged (`Sign in to confirm you're not a bot`) or rate-limited by YouTube compared to residential connections. If cloud audio streaming is throttled by YouTube, BASA users can still use the **BASA Companion Browser Extension** (runs requests in their own residential browser context) or configure their own residential VPS / external sources.
- **CORS & Web Audio DSP (`Equalizer` / `Automix` / `Skip Silence`)**: Cross-origin audio tags set `crossOrigin="use-credentials"` strictly for `VITE_API_BASE_URL` streams while leaving `blob:` local IndexedDB files unaffected, matching `CORS_ALLOWED_ORIGINS` + `Access-Control-Expose-Headers` on `@basa/server`.
- **JioSaavn & Legal/Opt-In Constraints**: `jiosaavnOptIn` remains disabled (`false`) by default and requires explicit user opt-in in **Music Sources**. Local audio files remain exclusively on-device in browser IndexedDB (`basa-local-library-v1`).
- **OAuth Redirect URIs**: Add `<PUBLIC_BASE_URL>/api/auth/google/callback` and `<PUBLIC_BASE_URL>/api/auth/spotify/callback` to your Google Cloud / Spotify Developer consoles (not the Vercel frontend domain), because OAuth token exchanges occur on the Express backend before redirecting back to `FRONTEND_URL`.
