<div align="center">

<img src="Logo.png" alt="BASA 2.0 Logo" width="120" />

# BASA 2.0 — Standalone Full-Stack Web Music Application

**Aesthetic YouTube Music, Lossless Audio, Real-Time Web Audio DSP, Synced Lyrics, Replay Analytics & Listen Together — running in one unified Node.js + React PWA process at `http://localhost:3000`.**

[![License: GPL v3](https://img.shields.io/badge/License-GPL_v3-FA2D48?style=flat-square)](LICENSE)

</div>

---

<img src="Banner.png" alt="BASA Banner" width="100%" />

## Features

- **Unified Extension-Free Streaming & Offline Audio**
  - Search, browse Home & Explore, artists, albums, playlists, and radios directly via the integrated InnerTube gateway (`/api/ytmusic/bridge` & `/api/ytmusic/stream/:videoId`) — works in **Chrome, Firefox, Edge, Safari, and Mobile browsers** without requiring an external browser extension (optional companion extension still supported).
  - Direct playback from **Device-Local Audio Files** (FLAC, ALAC, WAV, M4A, MP3, Opus indexed in browser IndexedDB — never uploaded to any server), **External Addons / Modules**, **WebDAV Media Shares**, **JioSaavn** (opt-in compressed AAC up to 320 kbps), and **IndexedDB + CacheStorage Offline Caching**.
  - Interactive **Stats for Nerds** telemetry (measured codec/lossless classification, client, bitrate, sample rate, bit depth, DSP pipeline, latency) & **Audio Output Device Picker** (`setSinkId` in supported browsers).
- **Real-Time Web Audio DSP Engine & Smart Automix**
  - **10-Filter Biquad Cascade**: 7-band manual parametric/shelf equalizer (`60Hz`–`14kHz`, `±12 dB`, **all 16 BASA presets**), plus **Dynamic X/Y TonePad** (`Warm/Bright` tilt & `Broad/Focused` contour) with automatic make-up pre-amp gain.
  - **Live Spectrum Visualizer Canvas + Frequency Response SVG Curve**.
  - **Spatial Audio Crossfeed Matrix**, **LUFS Loudness Normalization (`-14 LUFS`)**, **Peak Limiter**, **L/R Stereo Balance**, **Playback Speed (`0.5×–2.0×`)**, **RMS Skip Silence**, and **Sleep Timer** (`15/30/45/60 min` or `After Current Track`).
  - **Smart Automix**: Equal-power crossfade (`0–12s`), consecutive album track gapless handoff, BPM estimation & beat-matched `DJ_BLEND`, and filtered `DJ_FILTER` transitions (`SWEEP`, `BASS_HANDOFF`, `ECHO_RIDE`).
- **Word-Synced Lyrics, Translation & Lyric Cards**
  - 16 prioritized lyrics providers: `lrc.red`, `BiniLyrics`, `BetterLyrics`, `BetterLyrics Portato`, `PaxSenix`, `LyricsPlus`, `Unison`, `YouTube Captions`, `YouTube Music`, `SimpMusic`, `KuGou`, `LRCLIB`, `Musixmatch`, and `Genius`.
  - Smooth word/syllable timing (`am-lyrics`), manual **Per-Track Sync Offset (`±ms`)**, **Multi-Language Lyrics Translation & Romanization** with same-language check and click-to-seek, Animated Spotify/Tidal/Community Canvas backdrop, and **1080×1350 Lyric Share Card PNG** export.
- **BASA Replay Analytics, Stories & Backup Portability**
  - Local SQLite listening event tracking (`min(max(30s, duration/2), 240s)` threshold matching `ListeningRecorder.kt`).
  - Period analytics (`This Week`, `This Month`, `This Year`, `All Time`), 24-hour listening histogram, Top Songs/Artists/Albums, **Interactive 8-Slide Stories**, **1080×1920 Replay Poster PNG** generator, and **Backup JSON Export / Android `Backup.kt` Import**.
- **Listen Together Parties**
  - Integrated Express + WebSocket (`ws`) party hub supporting **6-character room codes**, `/invite/<CODE>`, `bitchord.v1` / `basa.v1` subprotocols, `anchorMs` clock sync, 25-track queue cap, 5-member cap, and `hostOnlyControl`.
- **Accounts, Scrobbling & Theme Identity**
  - Optional **Google OAuth 2.0** (YouTube Data API playlists & likes) + **Google Takeout Watch History JSON import**.
  - **Spotify OAuth 2.0** & keyless **Public Playlist Importer**.
  - **Last.fm** & **ListenBrainz Scrobbling** + Local **Discord Desktop IPC Rich Presence**.
  - Authentic BASA Obsidian Dark, Light & System themes, Liquid Glass frosted surfaces, Reduce Blur/Motion accessibility modes, Installable **PWA** (`manifest.webmanifest` + Service Worker), and preserved promoted track exemption (`RustBucket - ANNA NAGAR FIGURES`).

---

## Quick Start (Windows, macOS, Linux)

### Prerequisites
- **Node.js `>= 20.19`** (tested cleanly on Node `v26.13.0` + npm `11.20.0`)
- No Go compiler, Python build toolchain, or Chrome extension is required.

### 1. Install Dependencies & Initialize SQLite
```bash
npm install
npm run db:init
```

### 2. Development Mode (Single Port `http://localhost:3000`)
Runs the unified Express API + WebSocket Listen Together server + SQLite + Vite React HMR middleware together:
```bash
npm run dev
```
Open **`http://localhost:3000`** in your browser.

### 3. Production Mode
```bash
npm run build
npm start
```
Then open **`http://localhost:3000`**. On Chrome/Edge/Safari, click **Install App** in the address bar or share sheet to install BASA as a standalone desktop/mobile PWA.

---

## Environment Configuration (`.env`)

Copy `.env.example` to `.env` to enable optional external OAuth or scrobbling keys (all core features work out-of-the-box without `.env`):

```env
PORT=3000
NODE_ENV=development
JWT_SECRET=change-me-local-secret
TOKEN_ENCRYPTION_SECRET=change-me-local-aes-secret

# Optional: Google / YouTube OAuth 2.0
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=http://localhost:3000/api/auth/google/callback

# Optional: Spotify OAuth 2.0
SPOTIFY_CLIENT_ID=
SPOTIFY_CLIENT_SECRET=
SPOTIFY_REDIRECT_URI=http://localhost:3000/api/auth/spotify/callback

# Optional: Last.fm Scrobbling & Discord IPC Client ID
LASTFM_API_KEY=
LASTFM_API_SECRET=
DISCORD_CLIENT_ID=
```

Secrets in `.env` are read strictly server-side, stored encrypted with AES-256-GCM in SQLite (`server/data/basa.db`), and excluded automatically from `.gitignore`, backups, and `npm run zip`.

---

## Scripts Reference

| Command | Description |
| :--- | :--- |
| `npm run dev` | Starts unified backend + Vite dev middleware on `http://localhost:3000` |
| `npm run build` | Type-checks `@basa/shared` and builds optimized production frontend (`web/app/dist`) |
| `npm start` | Starts production Express server serving `web/app/dist`, APIs, and WebSockets |
| `npm run typecheck` | Type-checks `web/shared`, `web/app`, and syntax-checks `server` |
| `npm test` | Runs Vitest frontend unit suite (128 tests) + Node backend integration suite (6 tests) |
| `npm run db:init` | Initializes or migrates local SQLite database schema (`server/data/basa.db`) |
| `npm run zip` | Generates clean `dist-zip/BASA-2.0-Web-Portable.zip` without secrets/DB/`node_modules` |

---

## Troubleshooting

- **Audio doesn't start on direct deep-link navigation:** Browsers block unmuted `AudioContext` / `<audio>` playback until a click/tap gesture. Click Play or any track row to unlock the Web Audio DSP graph.
- **Google or Spotify OAuth returns `not_configured`:** Add `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` or `SPOTIFY_CLIENT_ID` in `.env` with the exact callback URI pointing to `http://localhost:3000`. Keyless **Spotify Public Playlist Import** and **Google Takeout JSON Import** work without any OAuth credentials.
- **Audio Output Device selector missing in Firefox/Safari:** `HTMLMediaElement.setSinkId` and `selectAudioOutput()` are currently supported only in Chromium desktop browsers (Chrome/Edge); Firefox/Safari route cleanly through the OS default output device.
- **Discord Rich Presence inactive:** Discord RPC connects over local desktop IPC pipes (`discord-ipc-0..9`); ensure the Discord desktop client is running locally on the same machine.
- **Offline tracks after clearing browser data:** Cached audio blobs live in Browser `CacheStorage` + `IndexedDB`; uploaded local audio files persist in `server/uploads/` & `server/data/basa.db`.

---

## License & Attribution

Licensed under the **GNU General Public License v3.0 (GPL-3.0)** — see [LICENSE](LICENSE).

Preserves upstream BASA / BitChord and community attributions:
- Syllable lyrics animation via [binimum/am-lyrics](https://github.com/binimum/am-lyrics)
- Transition planner architecture adapted from [Orchard](https://github.com/SFG5453/Orchard) (AGPLv3-compatible combination per GPL/AGPL §13)
- Community lyrics providers: `lrc.red`, `BiniLyrics`, `BetterLyrics`, `PaxSenix`, `LyricsPlus`, `Unison`, `SimpMusic`, `KuGou`, `LRCLIB`, `Musixmatch`, and `Genius`.
