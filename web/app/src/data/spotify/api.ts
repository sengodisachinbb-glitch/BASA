import type { SpotifyAuthState, SpotifyPlaylist, SpotifyTrack } from '@basa/shared/bridge';
import { best, type MatchCandidate } from '@/data/match/trackMatcher';
import { searchSongs } from '@/data/music/api';
import type { Track } from '@/data/music/types';
import { getBridge } from '@/extension/bridge';
import { spotifyAuthQueryKey } from '@/extension/useSpotifyAuth';
import { apiFetch } from '@/lib/apiClient';
import { queryClient } from '@/lib/queryClient';

/**
 * Spotify library & track matching across:
 * - Backend OAuth 2.0 endpoints (`/api/integrations/spotify/*`), standalone without any extension
 * - Optional BASA Extension bridge (`spotify.*`), when present and signed in
 */

export const LIKED_ID = 'liked';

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

/** A Spotify row as a list row, before its playable BASA/YouTube Music match is resolved. */
export function pendingTrack(track: SpotifyTrack, unavailable: 'matching' | 'missing' = 'matching'): Track {
  return {
    videoId: `spotify:${track.id}`,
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

const matched = new Map<string, Track | null>();

/**
 * Resolves a Spotify track to its playable YouTube Music song by title, artist,
 * duration, album, and ISRC fallback; returns null if no match can be found.
 */
export async function matchToYouTube(track: SpotifyTrack): Promise<Track | null> {
  if (matched.has(track.id)) return matched.get(track.id)!;
  const query = [track.title, track.artist].filter((s) => s.trim()).join(' ');
  const candidates = query ? await searchSongs(query).catch(() => []) : [];
  const target = {
    title: track.title,
    artist: track.artist,
    durationSec: track.durationMs > 0 ? Math.round(track.durationMs / 1000) : null,
    album: track.album,
  };
  let scored = best(candidates.map((c) => ({ ...candidateOf(c), track: c })), target);
  let fallback = candidates[0] ?? null;

  if (!scored && track.isrc) {
    const isrcHits = await searchSongs(track.isrc).catch(() => []);
    const isrcScored = best(isrcHits.map((c) => ({ ...candidateOf(c), track: c })), target);
    if (isrcScored) {
      scored = isrcScored;
    } else if (!fallback && isrcHits[0]) {
      fallback = isrcHits[0];
    }
  }

  const found = scored?.track ?? fallback;
  const result = found && { ...found, thumbnail: found.thumbnail ?? track.imageUrl };
  matched.set(track.id, result);
  return result;
}

// ---- Canvas (SpotifyCanvas / DesktopSpotifyCanvas) ---------------------------------

const canvases = new Map<string, string | null>();

/**
 * The looping clip Spotify shows behind [track], or null (only available when
 * the optional companion extension provides Canvas access).
 */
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
