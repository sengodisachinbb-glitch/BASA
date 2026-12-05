# BASA 2.0 — Full-Stack Web Conversion Feature-Parity Report

This document maps every feature and module in the original BASA 2.0 repository (`app`, `shared`, `sharedUi`, `backend`, `web`, `native`, `tv`, `wearos`) against its standalone full-stack web implementation on branch `web-conversion`.

---

## Status Classification Summary

| Category | Feature / Original Module | Web Implementation Location | Status |
| :--- | :--- | :--- | :--- |
| **Core Streaming** | YouTube Music Home / Explore / Moods & Genres / Search | `web/app/src/pages/{HomePage,NewPage,BrowsePage,SearchPage}.tsx`, `server/routes/ytmusic.js` | **Fully implemented and tested** |
| **Promoted Song Exemption** | `PromotedSongs.kt` (`RustBucket - ANNA NAGAR FIGURES`, `dWBf4bIX-uo`) | `web/app/src/data/music/promoted.ts`, `server/routes/ytmusic.js` (`/promoted`), `promoted.test.ts` | **Fully implemented and tested** |
| **Extension-Less Playback** | Native Media3 ExoPlayer + SABR/InnerTube streaming | `web/app/src/playback/audio/unifiedEngine.ts`, `server/routes/ytmusic.js` (`/stream`, `/stream-info`, `/bridge`) | **Fully implemented and tested** |
| **Music Video Sync** | Picture-in-picture / full-screen synced video (`videoDeck.ts`) | `web/app/src/playback/youtube/videoDeck.ts`, `unifiedEngine.ts` (DASH + direct `/stream?mode=video`) | **Fully implemented and tested** |
| **Gapless & Crossfade Queue** | 3-tier queue + 0–12s crossfade (`QueueTimeline`, `player.ts`) | `web/app/src/state/player.ts`, `web/app/src/shell/UpNext.tsx`, `queue.test.ts` | **Fully implemented and tested** |
| **Equalizer & TonePad DSP** | `EqualizerProcessor.kt`, `EqualizerCurve.kt`, 16 `EqualizerPreset.kt` presets | `web/app/src/playback/audio/{dspChain,equalizerPresets}.ts`, `web/app/src/pages/EqualizerPage.tsx`, `audioDsp.test.ts` | **Fully implemented and tested** |
| **Smart Automix Transitions** | `TransitionPlanner.kt` (`DJ_BLEND`, `DJ_FILTER`, `SWEEP`, `BASS_HANDOFF`, `ECHO_RIDE`) | `web/app/src/playback/audio/{automix,playerIntegration}.ts`, `audioDsp.test.ts` | **Implemented with limitations** |
| **Spatial, LUFS & Peak Limiter** | Crossfeed spatializer, ReplayGain/-14 LUFS norm, `PeakLimiter.kt` | `web/app/src/playback/audio/dspChain.ts` (Web Audio `DelayNode`, `GainNode`, `DynamicsCompressorNode`) | **Fully implemented and tested** |
| **Playback Speed & Skip Silence** | `0.5×–2.0×` speed, silent gap skipping, Sleep Timer (`minutes` & `afterTrack`) | `web/app/src/playback/audio/{dspChain,playerIntegration}.ts`, `shell/UpNext.tsx`, `pages/EqualizerPage.tsx` | **Fully implemented and tested** |
| **Synced Lyrics & Providers** | 16 providers (`lrc.red`..`Genius` + `SimpMusic`) + `am-lyrics` | `web/app/src/lyrics/{providers,repository,sources}.ts`, `server/routes/lyrics.js`, `shell/LyricsPanel.tsx` | **Fully implemented and tested** |
| **Lyrics Translation, Offset & Share** | `LyricsTranslation.kt`, manual `±ms` offset, lyric share cards | `web/app/src/shell/LyricsPanel.tsx`, `server/routes/lyrics.js` (`/translate`) | **Fully implemented and tested** |
| **Animated Canvas & Art** | Apple Music animated art + Spotify/Tidal/Community Canvas | `server/routes/canvas.js`, `web/app/src/data/{apple,spotify}/`, `shell/LyricsPanel.tsx` | **Implemented with limitations** |
| **Local Music Library** | Device media scanner + ID3/FLAC tag parsing (`LocalFolder.kt`) | `web/app/src/pages/LocalMusicPage.tsx`, `server/routes/local.js` (`music-metadata`, HTTP 206 Range stream) | **Fully implemented and tested** |
| **Offline Cache / Downloads** | Encrypted/local track downloads + cache limit management | `web/app/src/lib/offlineCache.ts`, `web/app/src/pages/OfflinePage.tsx` (IndexedDB + CacheStorage + SW) | **Implemented with limitations** |
| **Sources / Addons / JioSaavn / WebDAV** | Custom Addon APIs, QuickJS module indices, JioSaavn DES, WebDAV | `web/app/src/pages/SourcesPage.tsx`, `server/routes/sources.js` | **Implemented with limitations** |
| **Listen Together Parties** | Go WebSocket hub + 6-char invites + `bitchord.v1` sync protocol | `server/listenTogether/`, `web/app/src/party/`, `pages/ListenTogetherPage.tsx`, `server.test.js` | **Fully implemented and tested** |
| **BASA Replay Analytics & Backup** | `ListeningRecorder.kt`, Stats, 8-Slide Stories, Poster PNG, `Backup.kt` JSON | `web/app/src/pages/ReplayPage.tsx`, `server/routes/replay.js`, `server.test.js` | **Fully implemented and tested** |
| **Playlists, Likes & Sorting** | SQLite playlists CRUD, track reorder, pinning, sorting | `web/app/src/pages/{LibraryPage,PlaylistPage}.tsx`, `server/routes/library.js`, `server.test.js` | **Fully implemented and tested** |
| **Google OAuth & Takeout** | Google Sign-In, YouTube Data API library sync, Takeout JSON import | `web/app/src/pages/SettingsExtraSections.tsx`, `server/routes/integrations.js` | **Requires external credentials** |
| **Spotify OAuth & Public Import** | Spotify OAuth library sync + keyless public playlist importer | `web/app/src/pages/{SpotifyPage,SpotifyPlaylistPage}.tsx`, `server/routes/integrations.js` | **Requires external credentials** |
| **Last.fm & ListenBrainz Scrobbling** | Auto scrobble thresholds (`minSec`, `delay%`, `primaryArtistOnly`) | `web/app/src/pages/SettingsExtraSections.tsx`, `playerIntegration.ts`, `server/routes/integrations.js` | **Requires external credentials** |
| **Discord Rich Presence** | Now Playing status sync over Discord IPC pipe | `server/routes/integrations.js` (`discord-ipc-0..9`), `pages/IntegrationSettings.tsx` | **Implemented with limitations** |
| **Audio Output Hardware Routing** | Speaker / Bluetooth route selector | `SettingsExtraSections.tsx`, `dspChain.ts` (`setSinkId` / `selectAudioOutput`) | **Implemented with limitations** |
| **PWA & Responsive Glass UI** | Obsidian `#000000` / `#0D0D0F` / `#FA2D48`, Light/Dark, Mobile Mini-Player | `web/app/public/{manifest.webmanifest,sw.js}`, `tokens.css`, `PlayerBar.tsx`, Headless Chrome E2E | **Fully implemented and tested** |
| **Native Mobile / Watch / TV** | Android foreground service notifications, Android TV Leanback UI, Wear OS APK installer (`WearOsSettings.kt`) | Replaced in web by Browser `MediaSession` API, responsive layout, and PWA installation | **Not supported by browsers** |
| **C++ Superpowered / WSOLA** | Native C++ JNI real-time time-stretching (`native/`) | Approximated cleanly via Web Audio `playbackRate` (`±6%`) + Biquad filters + Delay feedback | **Not supported by browsers** |

---

## Detailed Engineering Notes & Honest Limitations

1. **Smart Automix (`DJ_BLEND` & WSOLA)**: Native Android uses C++ `native/` WSOLA pitch-preserving time-stretching. Browsers expose `HTMLMediaElement.playbackRate` cleanly without arbitrary frame-level WSOLA in all codecs; the web engine executes beat/filter/bass-swap/echo-out DSP transitions inside `AudioContext` (`dspChain.ts`) while keeping rate adjustments tightly bounded (`0.94–1.06`) when beat-matching.
2. **Audio Output Device Picker (`setSinkId`)**: Works natively in Chromium desktop browsers (Chrome, Edge, Brave). Firefox and Safari do not yet expose `selectAudioOutput()` / `setSinkId`, so they automatically route audio to the system output device.
3. **Spotify & Google OAuth**: Full OAuth 2.0 authorization code flows, token encryption (AES-256-GCM), and refresh rotation are built into `server/routes/integrations.js`. They activate automatically when `GOOGLE_CLIENT_ID`/`SECRET` or `SPOTIFY_CLIENT_ID` are set in `.env`; without keys, keyless **Spotify Public Playlist Import** and **Google Takeout JSON Import** remain immediately usable.
4. **Offline Downloads**: Stored cleanly in IndexedDB + Service Worker `CacheStorage` for playback without internet. Browser storage quotas apply and background downloads while all tabs are completely closed are limited by browser PWA lifecycle policies.
5. **QuickJS / Addons Runtime**: Server-side Addon HTTP manifests (`search`, `stream`, `health`, `capabilities`), JioSaavn 320kbps decryption, and WebDAV media browsing are fully operational. Untrusted arbitrary client-supplied Android QuickJS `.js` bytecode evaluation is replaced by curated server-side addon adapters for security.
6. **Desktop Discord IPC**: The Node server directly probes OS Discord Desktop named pipes (`\\.\pipe\discord-ipc-*` on Windows, `$XDG_RUNTIME_DIR/discord-ipc-*` on macOS/Linux) when BASA runs locally on the same machine as Discord Desktop. Remote cloud deployments cannot reach local user desktop IPC pipes without the companion extension.
