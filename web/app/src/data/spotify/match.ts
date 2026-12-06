import type { Track } from '@/data/music/types';

/**
 * Mirrors BitChord `SpotifyMatch.kt`:
 * A Spotify playlist page lists Spotify's tracks immediately as pending (`sp:`),
 * swaps them in place as YouTube Music matches resolve, and marks unmatchable
 * rows as `sp-miss:` so the playback engine never attempts to stream them.
 */
export const SPOTIFY_PENDING_PREFIX = 'sp:';
export const SPOTIFY_MISSING_PREFIX = 'sp-miss:';
export const SPOTIFY_BROWSE_ID = 'app:spotify';
export const SPOTIFY_PAGE_PREFIX = 'spotify:playlist:';
export const SPOTIFY_LIKED_ID = 'liked';

export function isMatchPending(track: Pick<Track, 'videoId'> | null | undefined): boolean {
  return !!track?.videoId?.startsWith(SPOTIFY_PENDING_PREFIX);
}

export function isMatchMissing(track: Pick<Track, 'videoId'> | null | undefined): boolean {
  return !!track?.videoId?.startsWith(SPOTIFY_MISSING_PREFIX);
}

export function isUnresolvedSpotify(track: Pick<Track, 'videoId' | 'unavailable'> | null | undefined): boolean {
  if (!track) return false;
  return !!track.unavailable || isMatchPending(track) || isMatchMissing(track);
}

const PLAYLIST_ID_RE = /^[A-Za-z0-9]{22}$/;

function isSpotifyHost(host: string): boolean {
  const clean = host.toLowerCase();
  return clean === 'spotify.com' || clean.endsWith('.spotify.com');
}

/**
 * Exact port of `SpotifyImporter.extractPlaylistId` plus direct 22-char base-62 ID support:
 * accepts standard URLs, regional `/intl-xx/playlist/...` URLs, query parameters,
 * `spotify:playlist:<id>` URIs, and bare 22-character Spotify playlist IDs.
 */
export function extractSpotifyPlaylistId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (PLAYLIST_ID_RE.test(trimmed)) return trimmed;

  if (trimmed.startsWith('spotify:playlist:')) {
    const id = trimmed.slice('spotify:playlist:'.length).split('?')[0]?.split('/')[0]?.trim() ?? '';
    return PLAYLIST_ID_RE.test(id) ? id : null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return null;
  if (!isSpotifyHost(parsed.hostname)) return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  const playlistIdx = segments.indexOf('playlist');
  if (playlistIdx === -1 || playlistIdx + 1 >= segments.length) return null;
  const candidate = segments[playlistIdx + 1] ?? '';
  return PLAYLIST_ID_RE.test(candidate) ? candidate : null;
}
