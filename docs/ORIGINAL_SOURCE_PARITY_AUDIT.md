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
| **Crossfade (0–12s) & Smart Automix** | `CrossfadeController.kt`, `TransitionPlanner.kt`, `TrackAnalysis.kt`, `TransitionPolicy.kt` | `web/app/src/state/player.ts`, `playback/audio/automix.ts` (`analyzeTrackBlob`, `analyzePcmSamples`, `alignTempoOctave`, `planTransition`), `pages/EqualizerPage.tsx` | Native C++ spectrogram onset/BPM analyzer (`native/analyzer/`) computes beat confidence; `TransitionPolicy` gates `DJ_BLEND` at `beatConfidence >= 0.55` with octave folding (`alignTempoOctave`), cue alignment & tempo stretch, falling back cleanly to `FILTER_ONLY` | **Refined**: Replaced deterministic-hash BPM estimation with decoded Web Audio PCM onset/BPM/`beatConfidence` analysis (`MIN_BEATMATCH_CONFIDENCE = 0.55`, octave alignment, incoming cue offset). Unanalyzed opaque remote streams safely degrade to `FILTER_ONLY` (`DJ_FILTER`, `playbackRateRatio: 1`, zero fake tempo stretch); `DJ_BLEND` still uses pitch-coupled `HTMLAudioElement.playbackRate` in browsers | Yes (`AudioContext.decodeAudioData`, pitch-coupled `playbackRate`) | No | Yes (Unit tests + live `120 -> 124 BPM` PCM `DJ_BLEND` at `1.044×`) | `ACCEPTABLE WEB ADAPTATION` *(opaque CDN streams degrade to `FILTER_ONLY`: `PARTIAL IMPLEMENTATION`)* |
| **Equalizer & Web Audio DSP** | `app/.../playback/EqualizerProcessor.kt` (10-filter SVF cascade), `ui/screens/EqualizerScreen.kt` | `web/app/src/playback/audio/dspChain.ts`, `equalizerPresets.ts`, `pages/EqualizerPage.tsx` | 7-band + shelves, Dynamic TonePad, 16 presets, auto make-up gain, peak limiter, L/R balance, spatial crossfeed, live spectrum | 10 `BiquadFilterNode`s + `DynamicsCompressorNode` + `AnalyserNode` + Web Audio spatial matrix + `0.5×–2.0×` speed + Schmitt-trigger skip silence | Yes (`Web Audio API`) | No | Yes (`2.0×` speed + `-33 dB` quiet passage `1.0×` vs `-120 dB` silence `1.85×`) | `ACCEPTABLE WEB ADAPTATION` |
| **Playback Speed (`0.5×–2.0×`) & Skip Silence** | `PlaybackService.kt` (Media3 `SilenceSkippingAudioProcessor`), `EqualizerScreen.kt` | `dspChain.ts` (`startSilenceMonitor`), `unifiedEngine.ts`, `EqualizerPage.tsx`, `UpNext.tsx` | Native Media3 `SilenceSkippingAudioProcessor` excises silent PCM frames without altering audio outside silence and preserves playback speed | **Refined**: Dual-threshold Schmitt trigger hysteresis (`ENTER_SILENCE_DB = -54`, `EXIT_SILENCE_DB = -45`, 600ms sustained silence grace, 1.0s/1.5s boundary guards) accelerates dead silence (`1.85×`) without clipping soft `-33 dB` vocals/passages, restoring exact `playbackSpeed` across tracks | Yes (browser lacks PCM frame-excision on `<audio>`, uses bounded `playbackRate`) | No | Yes (`-33 dB` stayed `1.0×`, `-120 dB` -> `1.85×`, resumed `1.0×`) | `ACCEPTABLE WEB ADAPTATION` |
| **Sleep Timer & Stop After Current Track** | `app/.../playback/SleepTimer.kt` (`15/30/45/60`, `afterTrack`) | `web/app/src/playback/audio/playerIntegration.ts` (`useSleepTimer`), `state/player.ts`, `shell/UpNext.tsx` | Deadline timer (`15/30/45/60` min) + `afterTrack` pause cleanly on song end | Timed deadline (`15/30/45/60` min countdown badge + expiry stop) and `afterTrack` stop checked inside `ended` before `advance()`/`maybeCrossfade()` | N/A | No | Yes (`15 minutes` badge & `afterTrack` stop verified live) | `EXACT FUNCTIONAL MATCH` |
| **Offline Caching & Playback** | `app/.../download/Downloads.kt`, `ChunkedDataSource.kt` | `web/app/src/lib/offlineCache.ts`, `public/sw.js`, `pages/OfflinePage.tsx`, `TrackMenu.tsx` | Encrypted/local file downloads with bounded Range chunking & offline app startup | Service worker app-shell precache (`/local`, `/offline`) + `CacheStorage` (`basa-offline-media-v1`) + `IndexedDB` (`basa-offline-db`) via 1 MB bounded Range chunks; intended for user-initiated authorized/offline caching (`Save Offline (Cache)`) | Yes (browser sandbox storage) | No | Yes (4.2 MB track cached & played via `blob:` while Chrome `Network.emulateNetworkConditions({ offline: true })` was active) | `ACCEPTABLE WEB ADAPTATION` |
| **Listen Together** | `backend/` (Go WS server, `bitchord.v1`), `app/.../listentogether/ListenTogether.kt`, `web/app/src/party/*` | `server/listenTogether/*`, `web/app/src/party/*`, `pages/ListenTogetherPage.tsx` | 6-char codes, host/guest sync, `anchorMs` clock, queue/autoplay sync, 5 members, 25 queue cap | Native Node WS server (`bitchord.v1` / `basa.v1`) integrated on port `3000`; standalone displayName allowed without YT extension cookie | Yes (single unified Node process) | **No** *(From original `BASA2.0/backend` & `web`)* | Yes (6/6 integration tests + live WS party sync `GMU61A`) | `ACCEPTABLE WEB ADAPTATION` |
| **BASA Replay Analytics** | `app/.../data/stats/ListeningStats.kt`, `ui/replay/*` (`ReplayScreen`, `ReplayStories`, `ReplayPoster`) | `server/routes/replay.js`, `pages/ReplayPage.tsx` | Local device stats (`min(max(30s, dur/2), 240s)` threshold), 24h histogram, periods, 8-slide stories, PNG poster, backup export/import | SQLite per-profile aggregates (`replay.js`), interactive stories, 1080×1920 PNG canvas poster, JSON export & Android backup import | Yes (`SQLite` instead of mobile private files) | **No** *(From original `BASA2.0/app/.../replay`)* | Yes (integration tests + live `/replay` route) | `ACCEPTABLE WEB ADAPTATION` |
| **Playlists & Library Sync** | `app/.../data/spotify/LocalPlaylistStore.kt`, `YtMusicRepository.kt`, `web/.../pages/LibraryPage.tsx`, `PlaylistPage.tsx` | `server/routes/library.js`, `pages/LibraryPage.tsx`, `PlaylistPage.tsx` | Local SQLite/Room playlists + YTM library | SQLite `playlists`, `playlist_tracks`, `liked_tracks` + original `LibraryPage` / `PlaylistPage` | Yes | No | Yes (`POST` create, `playlistPageVisible: true`, SQLite test suite) | `ACCEPTABLE WEB ADAPTATION` |
| **Google / YouTube Account** | `app/.../YtMusicRepository.kt`, `data/TakeoutImporter.kt` | `server/routes/integrations.js`, `pages/SettingsExtraSections.tsx` | Cookie/OAuth account sync & Google Takeout JSON import | Google OAuth 2.0 (`/api/auth/google/*`) + YouTube Data API v3 + Takeout JSON upload; gracefully returns signed-out `{ connected: false }` (`200`) | Yes (OAuth web flow) | No | Partial (signed-out `200` & Takeout route tested; live Google OAuth login requires `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`) | `UNVERIFIED` *(live OAuth creds not supplied)* |
| **Spotify Account & Public Import** | `app/.../auth/SpotifyLoginScreen.kt`, `ui/screens/SpotifyLibraryScreen.kt`, `web/app/src/pages/SpotifyPage.tsx` | `server/routes/integrations.js`, `pages/SpotifyPage.tsx`, `SpotifyPlaylistPage.tsx` | Spotify OAuth + public embed playlist importer | Spotify OAuth 2.0 + public `open.spotify.com/embed/playlist/` importer (live `200`) | Yes (server token exchange) | No | Partial (public embed importer `200` verified; user Liked Songs/private playlists require `SPOTIFY_CLIENT_ID`/`SPOTIFY_CLIENT_SECRET`) | `PARTIAL IMPLEMENTATION` / `UNVERIFIED` *(OAuth)* |
| **Last.fm & ListenBrainz Scrobbling** | `app/.../scrobbling/LastFM.kt`, `ListenBrainzManager.kt` | `server/routes/integrations.js`, `playback/audio/playerIntegration.ts`, `SettingsExtraSections.tsx` | `nowPlaying` + finish threshold scrobble with primary-artist option | Exact threshold formula & MD5 API signing / token validation via server routes | Yes (avoids browser CORS/secrets exposure) | No | Unverified with live user account credentials | `UNVERIFIED` |
| **Discord Rich Presence** | `app/.../discord/DiscordRPC.kt`, `web/app/src/playback/discordPresence.ts` | `server/routes/integrations.js` (local IPC pipe), `extension/useDiscord.ts` | Gateway user RPC (Android) or companion extension (original Web) | Companion extension OR Node local Discord IPC pipe (`\\\\.\\pipe\\discord-ipc-*`) | Yes | No | Unverified (Discord Desktop client not running in headless test) | `UNVERIFIED` |
| **Original UI/UX Fidelity** | `web/app/src/shell/*`, `styles/tokens.css`, `global.css`, `MotionArtwork.tsx`, `MeshBackdrop.tsx`, `LyricsPanel.tsx` | Identical core `web/app/src` shell/pages/components/styles + matching `settingsUi` subpages | Glass sidebar (`260px`), floating pill (`668px`), mobile bottom mini-player (`<484px`), frosted Material/Apple glass, MeshBackdrop, `BASA SF Pro Display` + `DM Sans` | Core UI & styles preserved; **fixed** mobile mini-player `Artwork` `w-full` cascade bug (`Artwork.tsx`/`PlayerBar.tsx`) and desktop `<main>` right-padding reflow when `SidePanel` opens (`AppShell.tsx`); desktop (`1440×900`) & mobile (`390×844`) verified overflow-free | Yes (responsive CSS breakpoints) | No | Yes (Desktop `1440×900` & mobile `390×844` visual screenshots verified) | `EXACT FUNCTIONAL MATCH` *(core UI)* / `ACCEPTABLE WEB ADAPTATION` *(extra settings pages)* |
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

### 4.7 Final Parity Refinements (PCM Automix, Skip Silence Hysteresis, Hi-Res Telemetry, Session & UI Fixes)
- **Smart Automix (`web/app/src/playback/audio/automix.ts`, `state/player.ts`)**: Removed pseudo-BPM hash heuristics (`estimateTrackBpm`). Added `analyzePcmSamples()` + `analyzeTrackBlob()` + `alignTempoOctave()` matching `TransitionPolicy.kt` (`MIN_BEATMATCH_CONFIDENCE = 0.55`): analyzed tracks with sufficient beat confidence run `DJ_BLEND` with cue alignment and tempo glide, while unanalyzed opaque cross-origin remote streams honestly degrade to `FILTER_ONLY` (`DJ_FILTER`, `playbackRateRatio: 1`, `estimatedOutBpm: null`).
  - *Browser Limitation*: Chromium `<audio>` binds tempo changes via `playbackRate` (which scales pitch alongside tempo unless a Web Audio time-stretching AudioWorklet is used), and opaque/CORS-restricted remote media cannot be decoded by `AudioContext.decodeAudioData` without full buffer access.
- **Skip Silence Hysteresis (`web/app/src/playback/audio/dspChain.ts`)**: Implemented Schmitt-trigger hysteresis (`ENTER_SILENCE_DB = -54`, `EXIT_SILENCE_DB = -45`, 600ms sustained frame window, 1.0s/1.5s start/end track guards) so quiet musical passages (`-33 dB`) stay at `1.0×` while dead silence (`-120 dB`) accelerates (`1.85×`) and immediately restores `settings.playbackSpeed`.
- **Hi-Res Metadata & Output Sample Rate Separation (`nerdStats.ts`, `unifiedEngine.ts`, `DebugPage.tsx`)**: Separated `sampleRateHz` (container/source sample rate) from `outputSampleRateHz` (`AudioContext.sampleRate`, typically `48000 Hz` on OS mixers). Confirmed browser native decoding for **16-bit/44.1kHz, 16-bit/48kHz, 24-bit/96kHz, and 24-bit/192kHz FLAC** (`Ref_96k_24b.flac` reported in `/debug` as **`Hi-Res Lossless · FLAC · 2306kbps`** and **`96000 Hz / 24-bit · Out 48000 Hz`**). Verified **`ALAC` (`audio/mp4; codecs="alac"`)** returns `""` (empty) in Chromium `HTMLAudioElement.canPlayType()` — native ALAC playback in browsers requires Safari/macOS or server-side lossless transcoding/external addons serving FLAC/PCM.
- **Embedded Lyrics & Reload Persistence (`lyrics/repository.ts`, `state/player.ts`, `public/sw.js`)**: Wired Vorbis/ID3 `embeddedLyrics` lookup for `local:*` tracks ahead of online lyrics providers (`EmbeddedLyrics.kt`); persisted active queue/index/track/position in `localStorage` (`basa:player-session`) for reload resume; added `/local` and `/offline` to `sw.js` `APP_SHELL_URLS`.
- **Visual Layout Corrections (`Artwork.tsx`, `PlayerBar.tsx`, `AppShell.tsx`)**: Screenshot inspection caught (1) mobile mini-player `Artwork` expanding vertically/horizontally (`w-full` cascade over `size-9`) and (2) desktop `<main>` content right-edge clipping behind the docked right `SidePanel`. Both were fixed (`size-9 shrink-0` + `w-full` conditional frame base in `Artwork.tsx`, and `sm:data-panel-open:pr-(--side-panel-width)` reflow in `AppShell.tsx`).

---

## 5. External Integration Configuration & Setup Guide

Copy `BASA2.0/.env.example` to `BASA2.0/.env` and restart the unified server (`npm start`) after setting variables. Never commit `.env` files or secrets.

1. **Google OAuth 2.0 (YouTube playlists & liked videos)**
   - Create an OAuth 2.0 Web Application client in Google Cloud Console with the YouTube Data API v3 enabled.
   - Add Authorized Redirect URI: `http://localhost:3000/api/auth/google/callback` (or your `PUBLIC_BASE_URL` equivalent).
   - Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` in `.env` (requests scope `openid profile email https://www.googleapis.com/auth/youtube`).
   - Connect via **Settings → Account & Integrations → Google**. *(Google Takeout watch-history JSON import also works without OAuth via `POST /api/integrations/google/takeout`.)*

2. **Spotify OAuth 2.0 & Keyless Public Playlists**
   - Public Spotify playlist links already import without credentials via **Spotify** in the sidebar (`GET /api/integrations/spotify/public-playlist`).
   - For Liked Songs / private playlists: create an app in the Spotify Developer Dashboard with Redirect URI `http://localhost:3000/api/auth/spotify/callback`.
   - Set `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, and `SPOTIFY_REDIRECT_URI` in `.env` (requests scopes `user-read-private user-library-read playlist-read-private playlist-read-collaborative`).

3. **Last.fm Scrobbling**
   - Optionally set `LASTFM_API_KEY`, `LASTFM_API_SECRET`, and `LASTFM_API_URL=https://ws.audioscrobbler.com/2.0/` in `.env`, or supply API keys together with username/password in **Settings → Scrobbling** (`POST /api/integrations/lastfm/connect`).

4. **ListenBrainz Scrobbling**
   - Generate a User Token from ListenBrainz (`Settings` / profile on `listenbrainz.org`) and paste it in **Settings → Scrobbling** (`POST /api/integrations/listenbrainz/connect`, validated against `https://api.listenbrainz.org/1/validate-token`).

5. **Discord Rich Presence**
   - Uses non-secret `DISCORD_CLIENT_ID=1543679166967193620` by default.
   - Works via either **Discord Desktop App** running on the same host as the BASA server (`\\\\.\\pipe\\discord-ipc-0..9` on Windows, `discord-ipc-0..9` on Linux/macOS) or the **BASA Companion Chrome Extension**.

6. **WebDAV & External FLAC/ALAC Addon / Module Sources**
   - Open **Music Sources** (`/sources`) and enter a server base URL (`POST /api/sources/identify`):
     - **Addon**: serves `<baseUrl>/manifest.json` (plus `/search` and `/stream`), probed via `GET /manifest.json`.
     - **Module Index**: serves `<baseUrl>/index.json` (or `.json` URL directly).
     - **WebDAV**: responds to HTTP `OPTIONS`/`PROPFIND` (`DAV` header), with optional Basic Auth credentials stored encrypted in SQLite.
   - Note on ALAC vs FLAC from external sources: Chromium-based browsers decode `FLAC` natively across 16/24-bit 44.1–192 kHz, whereas `audio/mp4; codecs="alac"` is unsupported in Chromium `HTMLAudioElement` (`canPlayType === ""`).

---

## 6. Verification Evidence Log

*(All automated suites and live headless Chrome tests below were executed against the built workspace & `http://localhost:3000`.)*

1. **Automated Typecheck, Unit & Integration Suites**:
   - `npm --prefix BASA2.0 run typecheck`: exit `0` across `@basa/shared`, `@basa/app`, `@basa/server`.
   - `npm --prefix BASA2.0 test`: **132/132** `@basa/app` Vitest tests passed (`11` test files, including PCM `analyzePcmSamples` / `alignTempoOctave` / `FILTER_ONLY` confidence-gate tests, lossless/JioSaavn defaults, `promoted.test.ts`, `party.test.ts`, `parse.test.ts`, `mappers.test.ts`); **6/6** `@basa/server` SQLite & WebSocket integration tests passed.
   - `npm --prefix BASA2.0 run build`: Vite production build succeeded (`0` errors).
2. **Real-World Live Browser Verification (`http://localhost:3000` + Internet + Headless Chrome CDP)**:
   - **Hi-Res FLAC Matrix (`16-bit 44.1/48kHz` & `24-bit 96/192kHz`)**: All 4 generated FLACs indexed into `basa-local-library-v1` IndexedDB and displayed accurate `16-bit/44.1kHz`, `16-bit/48kHz`, `24-bit/96kHz · Hi-Res Lossless`, and `24-bit/192kHz · Hi-Res Lossless` tags. Playing `Ref_96k_24b.flac` reported **`Hi-Res Lossless · FLAC · 2306kbps`** and **`96000 Hz / 24-bit · Out 48000 Hz`** in `/debug`.
   - **ALAC Codec Probe**: Confirmed Chromium `audio.canPlayType('audio/mp4; codecs="alac"')` returns `""` (unsupported natively in Chromium `<audio>`).
   - **Embedded Vorbis Lyrics**: Verified `[00:01.00] Hello from FLAC` / `[00:04.00] Hi-Res Embedded Lyric` inside local FLAC rendered directly into `<am-lyrics>` TTML.
   - **Smart Automix PCM Beat-Match**: Verified real 120 BPM → 124 BPM local PCM tracks engaged `DJ_BLEND` tempo glide (`observedTempoStretchRate: 1.044`).
   - **Skip Silence Hysteresis Fidelity**: Confirmed `-33 dB` quiet passage remained untouched (`playbackRate === 1`), `-120 dB` sustained silence accelerated (`1.85`), and loud audio immediately restored `1`.
   - **YouTube Music & Lyrics**: Home (`13` shelves), Explore, Search, Promoted `ANNA NAGAR FIGURES`, live audio streaming (`VISIONOS 144kbps audio/webm` labeled `Standard`), `<am-lyrics>` TTML, `/api/lyrics/translate` (`es` → `200`).
   - **Per-Network Quality, Sleep Timer & Sources**: Verified Wi-Fi & Cellular quality selectors persisting to `basa:settings`, `15 minutes` & `afterTrack` sleep timer modes, JioSaavn default `false` + opt-in confirmation + HTTP `206` stream, and `/sources` management.
   - **Playback Persistence & True Offline Mode (`Network.emulateNetworkConditions({ offline: true })`)**: Reloaded `/offline` with network online (`basa:player-session` restored `Blinding Lights`; `basa-local-library-v1` retained local tracks in IndexedDB), then disabled network completely (`offline: true`), reloaded `/offline` via `sw.js`, and played the `4.2 MB` cached album track cleanly via `blob:` (`offlinePlayedWithZeroNet: true`).
   - **Desktop (`1440×900`) & Mobile (`390×844`) Visual Verification**: Verified desktop Home, Equalizer, Replay, Listen Together, Settings, FullScreenPlayer + Lyrics, and mobile Home mini-player screenshots with zero clipping or overflow.
3. **Explicitly Unverified Features (Honesty Statement)**:
   - Authenticated **Google OAuth** / **Spotify OAuth** private library & Liked Songs (no real user OAuth credentials configured in `.env`).
   - Live **Last.fm / ListenBrainz** scrobble submission with real accounts.
   - Live **Discord Desktop IPC** pipe (no Discord Desktop client running during headless test).
   - Live external **Addon ALAC / 24-bit FLAC** server and remote **WebDAV** share (no live external addon/WebDAV server available in test; local Hi-Res FLAC & container/codec parsing verified via generated FLACs).
   - Real physical phone/desktop hardware lock-screen controls (verified `navigator.mediaSession.metadata` & handlers populated in Chrome).
