import type { SpotifyAuthState, SpotifyPlaylist, SpotifyTrack } from '@basa/shared/bridge';
import { createRemoteYouTubePlaylist } from '@/data/integrations';
import { best, type MatchCandidate } from '@/data/match/trackMatcher';
import { searchSongs } from '@/data/music/api';
import type { Track } from '@/data/music/types';
import { getBridge } from '@/extension/bridge';
import { spotifyAuthQueryKey } from '@/extension/useSpotifyAuth';
import { apiFetch } from '@/lib/apiClient';
import { LocalPlaylistStore } from '@/lib/localPlaylistStore';
import { queryClient } from '@/lib/queryClient';
import {
  SPOTIFY_LIKED_ID,
  SPOTIFY_MISSING_PREFIX,
  SPOTIFY_PENDING_PREFIX,
} from './match';

/**
 * Spotify library & importer (BitChord `SpotifyLibrary.kt` + `SpotifyImporter.kt` + `SpotifyMatch.kt`):
 * - Uses official Spotify OAuth endpoints (`/api/integrations/spotify/*`) standalone,
 *   or optional extension bridge when installed and signed in.
 * - Uses public embed importer + pagination (`/api/integrations/spotify/public-playlist`)
 *   without requiring Spotify Premium or Developer credentials.
 * - Matches tracks with title, artist, album, duration, language preference
 *   (including conflicting-language rejection), and ISRC fallback.
 */

export const LIKED_ID = SPOTIFY_LIKED_ID;

export const IMPORT_LANGUAGES = [
  'Automatic',
  'Tamil',
  'Telugu',
  'Kannada',
  'Malayalam',
  'Hindi',
  'English',
  'Custom language',
] as const;

export type ImportLanguageChoice = (typeof IMPORT_LANGUAGES)[number];
export type PlaylistPrivacy = 'private' | 'unlisted' | 'public';

const KNOWN_LANGUAGES = [
  'Tamil',
  'Telugu',
  'Kannada',
  'Malayalam',
  'Hindi',
  'English',
  'Punjabi',
  'Marathi',
  'Bengali',
  'Bhojpuri',
  'Gujarati',
];

function extensionSpotifyBridge() {
  const b = getBridge();
  if (!b) return null;
  const extState = queryClient.getQueryData<SpotifyAuthState>(spotifyAuthQueryKey);
  return extState?.signedIn ? b : null;
}

interface SpotifyPage<T> {
  items: T[];
  total: number;
  raw: number;
}

export interface PublicSpotifyPlaylistResponse {
  id: string;
  name: string;
  owner: string | null;
  imageUrl: string | null;
  tracks: SpotifyTrack[];
  retrievedCount: number;
  totalCount: number;
  truncated: boolean;
  limitationReason: string | null;
}

/** Public URL / URI / 22-char ID playlist metadata fetch (no Spotify login required). */
export function fetchPublicSpotifyPlaylist(urlOrId: string): Promise<PublicSpotifyPlaylistResponse> {
  return apiFetch<PublicSpotifyPlaylistResponse>(
    `/api/integrations/spotify/public-playlist?url=${encodeURIComponent(urlOrId.trim())}`,
  );
}

/** Subscription-free Exportify CSV / Spotify Account Data JSON parser fallback. */
export function parseSpotifySnapshotFile(fileName: string, content: string): Promise<{
  ok: boolean;
  isLiveLibrary: false;
  playlists: { id: string; name: string; tracks: SpotifyTrack[] }[];
}> {
  return apiFetch('/api/integrations/spotify/snapshot', {
    method: 'POST',
    body: JSON.stringify({ fileName, content }),
  });
}

/** Every playlist in the library, Liked Songs first, however many pages it takes. */
export async function fetchSpotifyPlaylists(): Promise<SpotifyPlaylist[]> {
  const out: SpotifyPlaylist[] = [];
  const ext = extensionSpotifyBridge();
  for (let offset = 0; ; ) {
    const page = ext
      ? await ext.call('spotify.playlists', { offset }, { timeoutMs: 30_000 })
      : await apiFetch<SpotifyPage<SpotifyPlaylist>>(`/api/integrations/spotify/playlists?offset=${offset}`);
    out.push(...page.items);
    offset += page.raw;
    if (page.raw === 0 || offset >= page.total) break;
  }
  return out;
}

export async function fetchSpotifyPlaylistInfo(playlistId: string): Promise<SpotifyPlaylist> {
  const ext = extensionSpotifyBridge();
  if (ext) {
    const info = await ext.call('spotify.playlist', { playlistId }, { timeoutMs: 30_000 });
    return { id: playlistId, ...info };
  }
  return apiFetch<SpotifyPlaylist>(`/api/integrations/spotify/playlists/${encodeURIComponent(playlistId)}`);
}

/** Every track of a playlist; [onPage] gets the running list after each page, so a long one fills in. */
export async function fetchSpotifyTracks(
  playlistId: string,
  onPage: (soFar: SpotifyTrack[], total: number) => void,
): Promise<SpotifyTrack[]> {
  const out: SpotifyTrack[] = [];
  const ext = extensionSpotifyBridge();
  for (let offset = 0; ; ) {
    const page = ext
      ? await ext.call('spotify.tracks', { playlistId, offset }, { timeoutMs: 30_000 })
      : await apiFetch<SpotifyPage<SpotifyTrack>>(
          `/api/integrations/spotify/playlists/${encodeURIComponent(playlistId)}/tracks?offset=${offset}`,
        );
    out.push(...page.items);
    offset += page.raw;
    onPage([...out], page.total);
    if (page.raw === 0 || offset >= page.total) break;
  }
  return out;
}

/**
 * Mirrors `MainViewModel.SpotifyTrack.asPendingSong()` and `SpotifyMatch.kt`:
 * `sp:<id>` while matching, `sp-miss:<id>` when unmatchable.
 */
export function pendingTrack(track: SpotifyTrack, unavailable: 'matching' | 'missing' = 'matching'): Track {
  const prefix = unavailable === 'missing' ? SPOTIFY_MISSING_PREFIX : SPOTIFY_PENDING_PREFIX;
  return {
    videoId: `${prefix}${track.id}`,
    title: track.title,
    artists: track.artist ? track.artist.split(', ').map((name) => ({ name, id: null })) : [],
    album: track.album ? { name: track.album, id: null } : null,
    durationSec: track.durationMs > 0 ? Math.round(track.durationMs / 1000) : null,
    explicit: !!track.explicit,
    thumbnail: track.imageUrl,
    index: null,
    plays: null,
    unavailable,
  };
}

export function candidateOf(track: Track): MatchCandidate {
  return {
    title: track.title,
    artist: track.artists.map((a) => a.name).join(', '),
    durationSec: track.durationSec,
    album: track.album?.name ?? null,
    explicit: track.explicit,
  };
}

function normalizeLanguage(language?: string | null): string | null {
  const clean = (language ?? '').trim();
  if (!clean) return null;
  if (/^(automatic|no preference|multilingual|custom language)$/i.test(clean)) return null;
  return clean;
}

function isConflictingLanguageCandidate(track: Track, cleanLang: string): boolean {
  const meta = `${track.title} ${track.artists.map((a) => a.name).join(' ')} ${track.album?.name ?? ''}`.toLowerCase();
  const targetLower = cleanLang.toLowerCase();
  for (const lang of KNOWN_LANGUAGES) {
    const low = lang.toLowerCase();
    if (low === targetLower) continue;
    if (meta.includes(`(${low})`) || meta.includes(`${low} version`) || meta.includes(`${low} song`)) {
      return true;
    }
  }
  return false;
}

const matched = new Map<string, Track | null>();

export interface MatchTrackOptions {
  language?: string | null;
  bypassCache?: boolean;
}

/**
 * Ports `SpotifyImporter.matchTrack` + `SpotifyImporter.resolveToSongs` language filtering
 * with `TrackMatcher.best` + ISRC secondary lookup.
 */
export async function matchToYouTube(track: SpotifyTrack, options: MatchTrackOptions = {}): Promise<Track | null> {
  const cleanLang = normalizeLanguage(options.language);
  const cacheKey = `${track.id}|${cleanLang ?? ''}`;
  if (!options.bypassCache && matched.has(cacheKey)) {
    return matched.get(cacheKey)!;
  }

  const baseQuery = [track.title, track.artist].filter((s) => s.trim()).join(' ');
  const query = cleanLang ? `${baseQuery} ${cleanLang}`.trim() : baseQuery;
  const rawCandidates = query ? await searchSongs(query).catch(() => []) : [];
  const target = {
    title: track.title,
    artist: track.artist,
    durationSec: track.durationMs > 0 ? Math.round(track.durationMs / 1000) : null,
    album: track.album,
    isExplicit: track.explicit ?? null,
  };

  // Enforce explicit conflicting-language rejection when a specific language is chosen
  const nonConflicting = cleanLang
    ? rawCandidates.filter((c) => !isConflictingLanguageCandidate(c, cleanLang))
    : rawCandidates;

  let scored = best(nonConflicting.map((c) => ({ ...candidateOf(c), track: c })), target);
  let fallback = nonConflicting[0] ?? null;

  // ISRC fallback lookup if primary search yields no valid candidate
  if (!scored && track.isrc) {
    const isrcHits = await searchSongs(track.isrc).catch(() => []);
    const cleanIsrcHits = cleanLang ? isrcHits.filter((c) => !isConflictingLanguageCandidate(c, cleanLang)) : isrcHits;
    const isrcScored = best(cleanIsrcHits.map((c) => ({ ...candidateOf(c), track: c })), target);
    if (isrcScored) {
      scored = isrcScored;
    } else if (!fallback && cleanIsrcHits[0]) {
      fallback = cleanIsrcHits[0];
    }
  }

  const found = scored?.track ?? fallback;
  const result = found ? { ...found, thumbnail: found.thumbnail ?? track.imageUrl } : null;
  matched.set(cacheKey, result);
  return result;
}

export interface BulkResolveEntry {
  index: number;
  source: SpotifyTrack;
  matched: Track | null;
}

export interface BulkResolveResult {
  resolved: Track[];
  unmatched: SpotifyTrack[];
  entries: BulkResolveEntry[];
}

/**
 * Ports `SpotifyImporter.resolveToSongs`:
 * Uses bounded concurrency (`concurrency = 4`, matching Kotlin `Semaphore(4)`),
 * preserves original playlist order, and separates matched vs unmatched tracks cleanly.
 */
export async function resolveSpotifyTracksBulk(
  tracks: SpotifyTrack[],
  {
    language,
    concurrency = 4,
    onProgress,
  }: {
    language?: string | null;
    concurrency?: number;
    onProgress?: (completed: number, total: number, currentTitle: string) => void;
  } = {},
): Promise<BulkResolveResult> {
  const total = tracks.length;
  const entries = new Array<BulkResolveEntry>(total);
  let nextIndex = 0;
  let completed = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= total) return;
      const source = tracks[idx]!;
      const found = await matchToYouTube(source, { language }).catch(() => null);
      entries[idx] = { index: idx, source, matched: found };
      completed++;
      onProgress?.(completed, total, source.title);
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, total || 1));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const resolved: Track[] = [];
  const unmatched: SpotifyTrack[] = [];
  for (const entry of entries) {
    if (entry.matched) resolved.push(entry.matched);
    else unmatched.push(entry.source);
  }
  return { resolved, unmatched, entries };
}

export interface CreateImportedPlaylistResult {
  browseId: string;
  id: string;
  title: string;
  savedLocally: boolean;
  insertedCount: number;
  totalRequested: number;
  failedItems: { index: number; videoId: string; reason: string; message: string }[];
  fallbackReason?: string | null;
}

/**
 * Ports `MainViewModel.createPlaylistWithVideoIds`:
 * - When `preferYouTube` is enabled and YouTube playlist-write authorization succeeds, creates
 *   a real YouTube playlist (`Public` / `Unlisted` / `Private`) preserving track order and reporting
 *   inserted counts & item failures.
 * - If signed out or remote creation fails, automatically saves the resolved playlist locally in
 *   IndexedDB (`LocalPlaylistStore`, `local:playlist:sp_local_<timestamp>`), never discarding tracks.
 */
export async function createPlaylistWithVideoIds({
  title,
  description = 'Imported from Spotify into BASA',
  artworkUrl = null,
  privacy = 'private',
  preferYouTube = true,
  tracks,
}: {
  title: string;
  description?: string;
  artworkUrl?: string | null;
  privacy?: PlaylistPrivacy;
  preferYouTube?: boolean;
  tracks: Track[];
}): Promise<CreateImportedPlaylistResult> {
  const cleanTitle = title.trim() || 'Imported Spotify Playlist';
  const playable = tracks.filter((t) => t.videoId && !t.videoId.startsWith(SPOTIFY_PENDING_PREFIX) && !t.videoId.startsWith(SPOTIFY_MISSING_PREFIX));
  const ytVideoIds = playable.map((t) => t.videoId).filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id));

  if (preferYouTube && ytVideoIds.length > 0) {
    try {
      const remote = await createRemoteYouTubePlaylist({
        title: cleanTitle,
        description,
        privacy,
        videoIds: ytVideoIds,
      });
      if (remote.insertedCount > 0 || remote.playlistId) {
        return {
          browseId: remote.browseId,
          id: remote.browseId,
          title: remote.title,
          savedLocally: false,
          insertedCount: remote.insertedCount,
          totalRequested: remote.totalRequested,
          failedItems: remote.failedItems,
        };
      }
    } catch (err) {
      const local = await LocalPlaylistStore.savePlaylist({
        title: cleanTitle,
        description,
        artworkUrl,
        tracks: playable,
        sourceType: 'spotify',
      });
      await queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
      return {
        browseId: local.browseId,
        id: local.browseId,
        title: local.title,
        savedLocally: true,
        insertedCount: playable.length,
        totalRequested: playable.length,
        failedItems: [],
        fallbackReason: err instanceof Error ? err.message : 'Remote YouTube playlist creation unavailable; saved locally.',
      };
    }
  }

  const local = await LocalPlaylistStore.savePlaylist({
    title: cleanTitle,
    description,
    artworkUrl,
    tracks: playable,
    sourceType: 'spotify',
  });
  await queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
  return {
    browseId: local.browseId,
    id: local.browseId,
    title: local.title,
    savedLocally: true,
    insertedCount: playable.length,
    totalRequested: playable.length,
    failedItems: [],
  };
}

// ---- Canvas (SpotifyCanvas / DesktopSpotifyCanvas) ---------------------------------

const canvases = new Map<string, string | null>();

export async function fetchCanvas(track: { videoId: string; title: string; artist: string; durationSec: number }): Promise<string | null> {
  const b = getBridge();
  if (!b) return null;
  if (canvases.has(track.videoId)) return canvases.get(track.videoId)!;
  try {
    const hits = await b.call('spotify.searchTracks', { query: `${track.title} ${track.artist}` }, { timeoutMs: 20_000 });
    const pick = best(
      hits.map((h) => ({
        title: h.title,
        artist: h.artist,
        durationSec: h.durationMs > 0 ? Math.round(h.durationMs / 1000) : null,
        album: h.album,
        id: h.id,
      })),
      { title: track.title, artist: track.artist, durationSec: track.durationSec > 0 ? Math.round(track.durationSec) : null },
    );
    const url = pick ? (await b.call('spotify.canvas', { trackId: pick.id }, { timeoutMs: 20_000 })).url : null;
    canvases.set(track.videoId, url);
    if (canvases.size > 200) canvases.delete(canvases.keys().next().value!);
    return url;
  } catch {
    return null;
  }
}
