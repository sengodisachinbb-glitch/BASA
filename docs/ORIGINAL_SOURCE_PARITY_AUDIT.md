# BASA 2.0 — Original Source Code Parity Audit & Correction Report

## 1. Repository References & Provenance

- **Original Source of Truth**: `https://github.com/sengodisachinbb-glitch/BASA2.0`
  - **Reference Commit SHA**: `ca90fabfde2675ee1578da05aedc434600372213`
  - **Inspected Original Modules**: `app/` (Kotlin/Compose Android), `shared/` & `sharedUi/` (KMP multiplatform), `backend/` (Go Listen Together WebSocket hub), `web/` (original React + Vite + `@basa/shared` base), `native/`, `tv/`, `wearos/`, `docs/`, `LICENSE`, `MAINTAINERS.md`.
- **Converted Web Application Destination**: `https://github.com/sengodisachinbb-glitch/BASA` (`main` branch only)
  - **Pre-Audit Recovery Checkpoint**: branch `checkpoint-d40cb06` at commit `d40cb0667b5d5093b8174b4e15220a5354259472`.
  - **Original License & Attribution**: GNU GPLv3 (`LICENSE`) and maintainer attribution (`MAINTAINERS.md`, `@kushagrasinghx`, `@sengodisachinbb-glitch`) preserved verbatim.

> **Scope Discipline**: All legacy pre-BASA-2.0 (`8bb5aec`) application code remains completely excluded. Every file in original `web/app/src` and `web/shared/src` is preserved in the current workspace, alongside Express API/WebSocket adapters (`server/`) and Web Audio/IndexedDB implementations (`web/app/src/playback/audio/*`, `web/app/src/lib/localLibrary.ts`, `web/app/src/lib/offlineCache.ts`) porting features from `app/` and `shared/`.

---

## 2. Classification Key

- `EXACT FUNCTIONAL MATCH`: Matches original source logic/behavior directly.
- `ACCEPTABLE WEB ADAPTATION`: Implements original feature faithfully within browser constraints (e.g., CORS proxy, Web Audio API DSP, IndexedDB/CacheStorage, OAuth session DB).
- `PARTIAL IMPLEMENTATION`: Works with narrowed scope or platform constraint relative to Android/native.
- `UNNECESSARY ADDITION`: Added behavior not warranted by original source or browser compatibility (removed or flagged).
- `CONTRADICTION`: Violates an explicit original rule/design principle (fixed in this audit).
- `MISSING FEATURE`: Present in original Android/desktop source but omitted in web.
- `BROWSER LIMITATION`: Blocked structurally by web browser APIs (e.g., Android `MediaStore`, SMB raw TCP sockets, direct Android system `AudioEffect`).
- `UNVERIFIED`: Implemented in code but could not be exercised live (e.g., third-party credentials absent, hardware Discord desktop socket, or paid external addon server).

---

## 3. Exhaustive Feature Parity Matrix

| Feature | Original Source File & Symbol | Current Web File & Symbol | Original Behavior | Current Web Behavior & Diff | Browser Compat Needed? | Legacy BASA? | Real-Data Tested? | Classification |
|---|---|---|---|---|---|---|---|---|
| **YouTube Music Home / Explore / Search / Browse / Artist / Album** | `web/app/src/data/music/api.ts` + `app/.../YtMusicRepository.kt` | `web/app/src/data/music/api.ts`, `server/routes/ytmusic.js` (`createYtMusicRouter`) | Client InnerTube via extension or native OkHttp | Uses InnerTube web client routed cleanly through CORS-safe `/api/ytmusic/bridge` proxy (extension optional) | Yes (CORS) | No | Yes (13 shelves, search, explore, album/artist) | `ACCEPTABLE WEB ADAPTATION` |
| **Promoted Song (`ANNA NAGAR FIGURES`)** | `shared/.../model/PromotedSongs.kt` (`ANNA_NAGAR_FIGURES`, `matchesAnnaNagar`), `InnertubeParser.kt` (commits `88a8f5f`, `3faad01`) | `web/app/src/data/music/promoted.ts` (`matchesAnnaNagar`, `ANNA_NAGAR_FIGURES_TRACK`), `data/music/api.ts` | Pin `dWBf4bIX-uo` as top match on Anna Nagar queries; video exemption strictly for that ID | Identical matcher & strict single-track video exemption | N/A | No | Yes (unit test + live `/search`) | `EXACT FUNCTIONAL MATCH` |
| **YouTube Audio & Video Playback** | `web/.../youtube/engine.ts` + `app/.../PlaybackService.kt` | `web/.../audio/unifiedEngine.ts` (`UnifiedAudioEngine`), `server/routes/ytmusic.js` | SABR/Shaka/OkHttp multi-client fallback (`VISIONOS`, `YTMUSIC`, `WEB`) | Companion extension SABR if installed, otherwise server multi-client resolver + verified Range stream; probes video CDN access (`403` filter) | Yes | No | Yes (`Blinding Lights` `144kbps audio/webm` live audio) | `ACCEPTABLE WEB ADAPTATION` |
| **Local Device Music Files** | `app/.../data/LocalMediaRepository.kt` (`getLocalAudioFiles`), `ui/screens/LocalFolder.kt` | `web/app/src/lib/localLibrary.ts` (`addLocalFiles`, `listLocalTracks`, `getLocalTrackPlayback`), `pages/LocalMusicPage.tsx` | Scans device storage via `MediaStore`; **never uploads/hosts copyrighted audio**; filters `<30s` non-music; groups Songs/Artists/Albums | **Corrected from Contradiction**: Removed `/api/local/upload` server storage (`server/routes/local.js` & `server/uploads/` deleted). Now parses tags client-side with `music-metadata` `parseBlob` & plays from browser IndexedDB `Blob` (`URL.createObjectURL`) | Yes (`IndexedDB` instead of `MediaStore`) | No | Yes (native `.flac` 44.1kHz + `.wav` via `<input type="file">`) | `ACCEPTABLE WEB ADAPTATION` *(Fixed from `CONTRADICTION`)* |
| **JioSaavn Modular Source** | `app/.../data/sources/JioSaavnSource.kt` (`MIN_USABLE_KBPS = 96`), `data/jiosaavn/JioSaavnService.kt` (`selectBestSaavnStream`), `SourceRegistry.kt` | `server/routes/sources.js` (`resolveSaavnStream`), `pages/SourcesPage.tsx`, `state/appSettings.ts` (`jiosaavnOptIn`) | **OFF by default (opt-in)** with warning dialog; `supports320` strictly `320kbps == "true"`; refuses `<=96kbps`; compressed AAC/MP4 | **Corrected**: Default `jiosaavnOptIn` set to `false`; confirmation banner added before enabling; strict `320kbps === 'true'`; `MIN_USABLE_KBPS = 96` enforced; pure-JS DES-ECB decryptor + `?meta=1` reporting real kbps | Yes (CORS + Node 26 OpenSSL 3 DES-ECB compatibility) | No | Yes (`kesariya` 15 results, `320kbps` AAC metadata, `206` Range stream) | `ACCEPTABLE WEB ADAPTATION` *(Fixed)* |
| **External Addons / Module Index / WebDAV** | `app/.../data/sources/AddonSource.kt`, `SourceRegistry.kt`, `SourceResolver.kt`, `webdav/WebDavRepository.kt` | `server/routes/sources.js`, `pages/SourcesPage.tsx` | `/manifest.json`, `/index.json`, health checks, addon `/search` & `/stream` (FLAC/ALAC/DASH), WebDAV `PROPFIND` + Basic Auth | Implemented `/identify`, `/:id/test` health check, `/search`, `/:id/stream` (Range + DASH + FLAC/ALAC headers), WebDAV browse/stream | Yes (CORS) | No | Partial (`/identify` + routes wired; no external live third-party addon/WebDAV server in CI) | `ACCEPTABLE WEB ADAPTATION` / `UNVERIFIED` *(live addon/WebDAV)* |
| **Audio Quality Tiers & Lossless Classification** | `shared/.../data/NerdStats.kt` (`isLossless`, `isHiRes`, `isHiQuality`), `AudioQuality.kt` | `web/app/src/playback/audio/nerdStats.ts` (`qualityTierLabel`, `isTrulyLossless`), `unifiedEngine.ts`, `FullScreenPlayer.tsx`, `DebugPage.tsx` | Decoder-measured codec/depth/rate gates `Lossless` & `Hi-Res Lossless`; lossy AAC/Opus never called Lossless | **Corrected**: `playerIntegration.ts` no longer overwrites decoded `sampleRateHz`; JioSaavn no longer hardcodes `320`; `qualityTierLabel` strictly separates `Hi-Res Lossless` / `Lossless` / `High Quality` / `Standard` / `Data Saver` | N/A | No | Yes (Unit tests + live `FLAC 44100 Hz` `Lossless` & `Opus 144kbps` `Standard` in `/debug`) | `EXACT FUNCTIONAL MATCH` |
| **Synchronized Lyrics & Providers** | `shared/.../lyrics/LyricsRepository.kt`, `LyricsSource.kt`, `web/app/src/lyrics/*` | `web/app/src/lyrics/*`, `server/routes/lyrics.js`, `shell/LyricsPanel.tsx` | 16 prioritized sources (`lrc.red` .. `genius`); parallel race, priority resolution; TTML word sync + LRC; `<am-lyrics>` web player | Original client pipeline kept intact via `/api/lyrics/fetch` proxy + 12h SQLite cache + optional SimpMusic endpoint | Yes (CORS) | No | Yes (`Blinding Lights` TTML `16930` chars `<am-lyrics>`) | `EXACT FUNCTIONAL MATCH` |
| **Lyrics Translation & Romanization** | `shared/.../lyrics/LyricsTranslation.kt` (`translate.googleapis.com`, `inputtools.google.com`, bounded cache) | `server/routes/lyrics.js` (`/translate`), `shell/LyricsPanel.tsx` | Primary Google Translate (`translate_a/single`) + bounded cache + same-language check | Uses `translate.googleapis.com` primary (`dt=t&dt=rm`) + `clients5.google.com` + batched `api.mymemory.translated.net` ONLY on Google 429 rate-limit + 12h SQLite cache + safe UI error handling | Yes (server IP 429 fallback needed for multi-user host) | No | Yes (`200` Spanish translation `"Me estoy quedando sin tiempo"`) | `ACCEPTABLE WEB ADAPTATION` |
| **Gapless Playback** | `app/.../playback/CrossfadeController.kt`, ExoPlayer queue pre-buffer | `web/app/src/state/player.ts` (`maybePrearmNext`, `consumePrearmed`) | Zero-gap transition for consecutive album tracks or when crossfade is `0` | **Corrected**: Standby deck now pre-arms ~10s before track end and promotes instantaneously at track boundary without network refetch delay | Yes (`HTMLAudioElement` dual-deck) | No | Yes (`prearmReady: true`, Track 3 → Track 2 seamless transition) | `ACCEPTABLE WEB ADAPTATION` |
| **Crossfade (0–12s) & Smart Automix** | `CrossfadeController.kt` + `shared/.../playback/smart/Automix*.kt` + `TransitionPlanner.kt` | `web/app/src/state/player.ts`, `playback/audio/automix.ts` (`planTransition`, `evaluateTransitionCurve`), `pages/SettingsPage.tsx` | Continuous 0–12s equal-power `cos`/`sin`, tempo stretch (`DJ_BLEND`), lowpass/highpass/echo filter rides | **Corrected**: Added 0–12s continuous slider; unified `maybeCrossfade()` to run `evaluateTransitionCurve` at 40ms cadence and glide `playbackRate` (`DJ_BLEND`); dual-deck overlap verified | Yes (Web Audio `BiquadFilter` + `Delay` + `playbackRate`) | No | Yes (`5s` continuous dual-deck simultaneous playback overlap verified; filter sweeps & BPM autocorrelation unit-tested; on-device FFT onset analyzer omitted for long remote streams) | `PARTIAL IMPLEMENTATION` *(tempo-ratio glide uses pitch-coupled `playbackRate` due to HTMLMediaElement)* |
| **Equalizer & Web Audio DSP** | `app/.../playback/EqualizerProcessor.kt` (10-filter SVF cascade), `ui/screens/EqualizerScreen.kt` | `web/app/src/playback/audio/dspChain.ts`, `equalizerPresets.ts`, `pages/EqualizerPage.tsx` | 7-band + shelves, Dynamic TonePad, 16 presets, auto make-up gain, peak limiter, L/R balance, spatial crossfeed, live spectrum | 10 `BiquadFilterNode`s + `DynamicsCompressorNode` + `AnalyserNode` + Web Audio spatial matrix + `0.5×–2.0×` speed + `-50 dB` RMS skip silence | Yes (`Web Audio API`) | No | Yes (`2.0×` speed verified at `2.43s/1.2s`, RMS skip silence accelerated to `1.85×` over silence then restored `1.0×`) | `ACCEPTABLE WEB ADAPTATION` |
| **Playback Speed (`0.5×–2.0×`) & Skip Silence** | `PlaybackService.kt`, `EqualizerScreen.kt` | `dspChain.ts`, `unifiedEngine.ts`, `EqualizerPage.tsx`, `UpNext.tsx` | Speed persists across tracks; silent frames skipped accurately | **Corrected**: `unifiedEngine.ts` sets `defaultPlaybackRate` + `playbackRate` across `audio.load()` so speed persists across track changes | N/A | No | Yes (`2.0×` & RMS skip silence `1.85×` verified live) | `EXACT FUNCTIONAL MATCH` |
| **Sleep Timer & Stop After Current Track** | `app/.../playback/SleepTimer.kt` (`15/30/45/60`, `afterTrack`) | `web/app/src/playback/audio/playerIntegration.ts` (`useSleepTimer`), `state/player.ts`, `shell/UpNext.tsx` | Deadline timer (`15/30/45/60` min) + `afterTrack` pause cleanly on song end | **Corrected**: `afterTrack` checked inside `ended` handler before `advance()`/`maybeCrossfade()`, stopping at track boundary with zero bleed into next song | N/A | No | Yes (`afterTrack` verified: `pausedAfterTrack: true`, `stoppedOnSameTitle: true`) | `EXACT FUNCTIONAL MATCH` |
| **Offline Caching & Playback** | `app/.../download/Downloads.kt`, `ChunkedDataSource.kt` | `web/app/src/lib/offlineCache.ts` (`cacheTrackOffline`, `fetchChunkedOfflineAudio`), `pages/OfflinePage.tsx`, `TrackMenu.tsx` | Encrypted/local file downloads with bounded Range chunking & offline playback | Browser `CacheStorage` (`basa-offline-media-v1`) + `IndexedDB` (`basa-offline-db`) via `Save Offline (Cache)` using 1 MB bounded Range chunks (`ChunkedDataSource.kt`) + live UI refresh events | Yes (browser sandbox storage) | No | Yes (4.42 MB track `JH398xAYpZA` downloaded via 5 × `206` chunks, listed in `/offline`, played via `blob:` as `OFFLINE_CACHE`) | `ACCEPTABLE WEB ADAPTATION` |
| **Listen Together** | `backend/` (Go WS server, `bitchord.v1`), `app/.../listentogether/ListenTogether.kt`, `web/app/src/party/*` | `server/listenTogether/*`, `web/app/src/party/*`, `pages/ListenTogetherPage.tsx` | 6-char codes, host/guest sync, `anchorMs` clock, queue/autoplay sync, 5 members, 25 queue cap | Native Node WS server (`bitchord.v1` / `basa.v1`) integrated on port `3000`; standalone displayName allowed without YT extension cookie | Yes (single unified Node process) | **No** *(From original `BASA2.0/backend` & `web`)* | Yes (6/6 integration tests + live WS party sync `GMU61A`) | `ACCEPTABLE WEB ADAPTATION` |
| **BASA Replay Analytics** | `app/.../data/stats/ListeningStats.kt`, `ui/replay/*` (`ReplayScreen`, `ReplayStories`, `ReplayPoster`) | `server/routes/replay.js`, `pages/ReplayPage.tsx` | Local device stats (`min(max(30s, dur/2), 240s)` threshold), 24h histogram, periods, 8-slide stories, PNG poster, backup export/import | SQLite per-profile aggregates (`replay.js`), interactive stories, 1080×1920 PNG canvas poster, JSON export & Android backup import | Yes (`SQLite` instead of mobile private files) | **No** *(From original `BASA2.0/app/.../replay`)* | Yes (integration tests + live `/replay` route) | `ACCEPTABLE WEB ADAPTATION` |
| **Playlists & Library Sync** | `app/.../data/spotify/LocalPlaylistStore.kt`, `YtMusicRepository.kt`, `web/.../pages/LibraryPage.tsx`, `PlaylistPage.tsx` | `server/routes/library.js`, `pages/LibraryPage.tsx`, `PlaylistPage.tsx` | Local SQLite/Room playlists + YTM library | SQLite `playlists`, `playlist_tracks`, `liked_tracks` + original `LibraryPage` / `PlaylistPage` | Yes | No | Yes (`POST` create, `playlistPageVisible: true`, SQLite test suite) | `ACCEPTABLE WEB ADAPTATION` |
| **Google / YouTube Account** | `app/.../YtMusicRepository.kt`, `data/TakeoutImporter.kt` | `server/routes/integrations.js`, `pages/SettingsExtraSections.tsx` | Cookie/OAuth account sync & Google Takeout JSON import | Google OAuth 2.0 (`/api/auth/google/*`) + YouTube Data API v3 + Takeout JSON upload; gracefully returns signed-out `{ connected: false }` (`200`) | Yes (OAuth web flow) | No | Partial (signed-out `200` & Takeout route tested; live Google OAuth login requires `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`) | `UNVERIFIED` *(live OAuth creds not supplied)* |
| **Spotify Account & Public Import** | `app/.../auth/SpotifyLoginScreen.kt`, `ui/screens/SpotifyLibraryScreen.kt`, `web/app/src/pages/SpotifyPage.tsx` | `server/routes/integrations.js`, `pages/SpotifyPage.tsx`, `SpotifyPlaylistPage.tsx` | Spotify OAuth + public embed playlist importer | Spotify OAuth 2.0 + public `open.spotify.com/embed/playlist/` importer (live `200`) | Yes (server token exchange) | No | Partial (public embed importer `200` verified; user Liked Songs/private playlists require `SPOTIFY_CLIENT_ID`/`SPOTIFY_CLIENT_SECRET`) | `PARTIAL IMPLEMENTATION` / `UNVERIFIED` *(OAuth)* |
| **Last.fm & ListenBrainz Scrobbling** | `app/.../scrobbling/LastFM.kt`, `ListenBrainzManager.kt` | `server/routes/integrations.js`, `playback/audio/playerIntegration.ts`, `SettingsExtraSections.tsx` | `nowPlaying` + finish threshold scrobble with primary-artist option | Exact threshold formula & MD5 API signing / token validation via server routes | Yes (avoids browser CORS/secrets exposure) | No | Unverified with live user account credentials | `UNVERIFIED` |
| **Discord Rich Presence** | `app/.../discord/DiscordRPC.kt`, `web/app/src/playback/discordPresence.ts` | `server/routes/integrations.js` (local IPC pipe), `extension/useDiscord.ts` | Gateway user RPC (Android) or companion extension (original Web) | Companion extension OR Node local Discord IPC pipe (`\\\\.\\pipe\\discord-ipc-*`) | Yes | No | Unverified (Discord Desktop client not running in headless test) | `UNVERIFIED` |
| **Original UI/UX Fidelity** | `web/app/src/shell/*`, `styles/tokens.css`, `global.css`, `MotionArtwork.tsx`, `MeshBackdrop.tsx`, `LyricsPanel.tsx` | Identical core `web/app/src` shell/pages/components/styles + matching `settingsUi` subpages | Glass sidebar (`260px`), floating pill (`668px`), mobile bottom mini-player (`<484px`), frosted Material/Apple glass, MeshBackdrop, `BASA SF Pro Display` + `DM Sans` | Original shell/Home/Explore/Search/Album/Artist/FullScreenPlayer/Lyrics/MeshBackdrop retained; new feature pages use `--keyColor: #fa2d48` Obsidian/Light glass tokens; desktop (`1424px`) & mobile (`390px`) verified overflow-free | Yes (responsive CSS breakpoints) | No | Yes (Desktop `1424px` & mobile `390px` layout verified live) | `EXACT FUNCTIONAL MATCH` *(core UI)* / `ACCEPTABLE WEB ADAPTATION` *(extra settings pages)* |
| **SMB Network Share / System Android Services** | `app/.../playback/SmbDataSource.kt`, Android `ForegroundService` / `WakeLock` / `tv/` / `wearos/` | None | Native raw TCP SMB2/3 client + Android background service | Cannot run raw SMB TCP sockets in web browsers; background playback uses browser `HTMLAudioElement` + `navigator.mediaSession` | Native/OS API | No | N/A | `BROWSER LIMITATION` |

---

## 4. Deep-Dive Architectural Findings & Corrections Applied

### 4.1 Local Music (`CONTRADICTION` -> Corrected to Client-Side IndexedDB)
- **Original Source (`LocalMediaRepository.kt`, `README.md`)**: Explicitly specifies that BASA does not host or upload copyrighted music files; local audio resides strictly on the user's device and is optionally synced only to user-configured WebDAV servers.
- **Discrepancy Found**: Previous web code posted local files to `POST /api/local/upload`, persisted copies on disk under `server/uploads/`, recorded rows in `local_library_tracks`, and streamed back over `/api/local/stream/:id`.
- **Correction**:
  - Deleted `server/routes/local.js`, removed `/api/local` mount from `server/index.js`, and removed `server/uploads/` auto-creation from `server/config.js`.
  - Created `web/app/src/lib/localLibrary.ts` using browser `IndexedDB` (`basa-local-library-v1`) + `music-metadata` `parseBlob` in-browser tag parsing (`FLAC`, `ALAC`, `WAV`, `MP3`, `M4A`, `OPUS`) and direct `URL.createObjectURL(blob)` playback in `UnifiedAudioEngine`.
  - Kept `MIN_LOCAL_MUSIC_DURATION_MS = 30s` non-music clip filter, folder picker (`webkitdirectory`), Songs/Artists/Albums grouping, and embedded artwork/lyrics extraction.

### 4.2 JioSaavn (`PARTIAL IMPLEMENTATION` -> Fixed Opt-In, 96kbps Floor & Bitrate Honesty)
- **Original Source (`SourceRegistry.kt`, `JioSaavnSource.kt`, `JioSaavnService.kt`)**:
  - `enabled: Boolean = kind != SourceKind.JIOSAAVN` (strictly OFF by default until user confirms opt-in risk).
  - `selectBestSaavnStream`: inspects `has320 == "true"` explicitly; never upgrades to `_320` if absent/false, and refuses `<= 96 kbps` (`MIN_USABLE_KBPS = 96`).
- **Discrepancies Fixed**:
  - Changed `DEFAULT_APP_SETTINGS.jiosaavnOptIn` in `web/app/src/state/appSettings.ts` from `true` to `false`.
  - Added explicit opt-in confirmation prompt in `web/app/src/pages/SourcesPage.tsx`.
  - Fixed `server/routes/sources.js` so `320kbps` defaults false unless explicitly `'true'`, enforces `MIN_USABLE_SAAVN_KBPS = 96`, exposes accurate `?meta=1` bitrate/codec (`mp4a.40.2`, `lossless: false`), and fixed `unifiedEngine.ts` to read `?meta=1` instead of hardcoding `320`.

### 4.3 Promoted Song (`ANNA NAGAR FIGURES`) (`EXACT FUNCTIONAL MATCH`)
- Original commits `88a8f5f` and `3faad01` explicitly added `PromotedSongs.kt` (`ANNA_NAGAR_FIGURES` `dWBf4bIX-uo`) and restricted the `InnertubeParser.kt` video exemption strictly to that song. `web/app/src/data/music/promoted.ts` matches `matchesAnnaNagar()` and videoId exemption rule-for-rule and is retained.

### 4.4 Listen Together & Replay (`EXACT FUNCTIONAL MATCH` / `ACCEPTABLE WEB ADAPTATION`)
- Both features originate directly from original `BASA2.0` (`backend/` Go WebSocket server + `app/.../listentogether/ListenTogether.kt` + `web/app/src/party/*`; and `app/.../ui/replay/ReplayScreen.kt` + `ListeningStats.kt`), NOT legacy BASA.

### 4.5 Lyrics Providers & Translation (`LyricsSource.kt`, `LyricsTranslation.kt`)
- Original `web/app/src/lyrics/` provider waterfall (`lrc-red`, `bini-lyrics`, `better-lyrics`, `paxsenix`, `lyrics-plus`, `unison`, `youtube-captions`, `youtube-music`, `kugou`, `lrclib`, `musixmatch`, `genius`, plus `simpmusic`) is preserved.
- `server/routes/lyrics.js` queries `translate.googleapis.com/translate_a/single` (`dt=t&dt=rm`) first matching `LyricsTranslation.kt`, and uses chunked fallback (`clients5.google.com` -> `api.mymemory.translated.net`) solely when Google returns HTTP `429` rate-limit errors.

### 4.6 Audio Pipeline Corrections Applied
- Fixed `UnifiedAudioEngine.loadDirectMediaUrl` overwriting `playbackSpeed` (`audio.load()` resetting `playbackRate` to `1.0`).
- Fixed `playerIntegration.ts` 250ms timer overwriting source-decoded `sampleRateHz` (`44100 Hz` for CD FLAC) with `AudioContext.sampleRate` (`48000 Hz`).
- Added dual-deck standby **Gapless pre-arming** (`maybePrearmNext` / `consumePrearmed`) inside `web/app/src/state/player.ts`.
- Upgraded **Crossfade** from discrete steps `[0, 3, 6, 9, 12]` to continuous `0–12s`, and wired 40ms `evaluateTransitionCurve` Web Audio DSP sweeps + `DJ_BLEND` `playbackRate` matching directly into the active fade loop.
- Fixed `afterTrack` ("Stop After Current Track") inside `ended` handler so playback stops cleanly at track boundary without pre-arming/bleeding into the next track.

---

## 5. External Integration Configuration Requirements

To test or enable authenticated third-party accounts in `.env`:
- **Google OAuth 2.0 (YouTube playlists/likes)**: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI=http://localhost:3000/api/auth/google/callback`
- **Spotify OAuth 2.0 (Saved Tracks / Liked Songs & Private Playlists)**: `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_REDIRECT_URI=http://localhost:3000/api/auth/spotify/callback` *(Note: Public playlist URL import already works keylessly via embed page)*
- **Last.fm Scrobbling**: User supplies username/password + API key/secret in Settings, or set `LASTFM_API_KEY` + `LASTFM_API_SECRET` in `.env`
- **ListenBrainz**: User pastes their ListenBrainz User Token in Settings (verified against `https://api.listenbrainz.org/1/validate-token`)
- **Discord Rich Presence**: Requires either local Discord Desktop IPC socket (`discord-ipc-0..9`) or BASA Companion Chrome Extension.

---

## 6. Verification Evidence Log

*(All automated suites and live Chrome tests below were executed cleanly against the built application at `http://localhost:3000`.)*

1. **Automated Typecheck, Unit & Integration Suites**:
   - `npm --prefix BASA2.0 run typecheck`: exit `0` across `@basa/shared`, `@basa/app`, `@basa/server`.
   - `npm --prefix BASA2.0 test`: **130/130** `@basa/app` Vitest tests passed (11 files including `audioDsp.test.ts` lossless/JioSaavn default assertions, `promoted.test.ts`, `party.test.ts`, `parse.test.ts`, `mappers.test.ts`); **6/6** `@basa/server` SQLite & WebSocket integration tests passed.
   - `npm --prefix BASA2.0 run build`: Vite production build succeeded (`0` errors).
2. **Real-World Live Browser Verification (`http://localhost:3000` + Internet + Headless Chrome CDP)**:
   - `/api/local/upload` removed (`404`/`401` rejected).
   - Native generated 16-bit/44.1kHz **FLAC** (`fLaC` + verbatim frames) indexed in browser IndexedDB (`LocalMusicPage`), decoded & played in `<audio>`, and verified in `/debug` Stats for Nerds as **`Lossless · FLAC · 44100 Hz / 16-bit`**.
   - **YouTube Music**: Home (`13` shelves), Explore, Search, Promoted `ANNA NAGAR FIGURES`, `Blinding Lights` audio stream (`VISIONOS 144kbps audio/webm`, labeled `Standard`, never Lossless), `<am-lyrics>` TTML (`16930` chars), `/api/lyrics/translate` (`es` -> `200`).
   - **Playback Speed `2.0×`**: Confirmed `audio.playbackRate === 2` advancing `2.43s` over `1.2s` real time.
   - **Skip Silence**: Confirmed RMS monitor (`<-50 dB`) accelerated silence block (`1.85×`) and returned cleanly to `1.0×` on 440Hz tone.
   - **Gapless Pre-Arming & Continuous Crossfade**: Confirmed `prearmReady: true`, seamless transition Track 3 → Track 2, **simultaneous dual-deck volume overlap** (`sawDualOverlap: true`) on continuous `5s` crossfade Track 2 → Track 1, and clean `afterTrack` stop (`pausedAfterTrack: true`, `stoppedOnSameTitle: true`).
   - **JioSaavn**: Verified default checkbox `false`, confirmation modal `"Confirm & Enable"`, search `15` results (`Kesariya`), `?meta=1` `{ bitrate: 320, codec: "mp4a.40.2", lossless: false }`, and HTTP `206` Range stream.
   - **Offline Caching & Playback**: Clicked `"Save Offline (Cache)"` on real YouTube album track `JH398xAYpZA`; chunked 1 MB Range fetcher downloaded 4,424,635 bytes (`5` × HTTP `206` parts) into `basa-offline-media-v1` + IndexedDB; `/offline` updated live, played via `blob:` URL, and `/debug` confirmed `OFFLINE_CACHE`.
   - **Listen Together & Playlists**: Verified WS party sync (`GMU61A`), SQLite playlists create/render/delete (`trackCount: 1`, `playlistPageVisible: true`).
   - **Desktop (`1424px`) & Mobile (`390px`) UI**: Verified `overflowX: false`, sidebar + floating player pill on desktop, mobile mini-player on `390px`.
3. **Explicitly Unverified Features (Honesty Statement)**:
   - Authenticated **Google OAuth** / **Spotify OAuth** private library & Liked Songs (no OAuth client secrets in `.env`).
   - Live **Last.fm / ListenBrainz** scrobble submission with real accounts.
   - Live **Discord Desktop IPC** pipe (no desktop Discord process running in headless verification).
   - Live external **Addon ALAC / 24-bit FLAC** server and **WebDAV** share (no external addon/WebDAV host available during test; local FLAC decoding & codec detection tested via generated native FLAC).
   - Real hardware mobile/desktop background lock-screen controls (verified `navigator.mediaSession.metadata.title` & action handlers populated in Chrome).
