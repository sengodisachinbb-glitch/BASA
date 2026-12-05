import type { MusicItem, Track } from './types';

export const ANNA_NAGAR_FIGURES_VIDEO_ID = 'dWBf4bIX-uo';

export const ANNA_NAGAR_FIGURES_TRACK: Track = {
  videoId: ANNA_NAGAR_FIGURES_VIDEO_ID,
  title: 'RustBucket - ANNA NAGAR FIGURES [Official Lyrics Video]',
  artists: [{ name: 'RustBucket Official', id: 'UCE0gutp2J2OP40aIkrMagSA' }],
  album: null,
  durationSec: 240,
  explicit: false,
  thumbnail: 'https://i.ytimg.com/vi/dWBf4bIX-uo/hqdefault.jpg',
  index: null,
  plays: null,
};

export const ANNA_NAGAR_FIGURES_ITEM: MusicItem = {
  id: ANNA_NAGAR_FIGURES_VIDEO_ID,
  kind: 'song',
  title: ANNA_NAGAR_FIGURES_TRACK.title,
  artists: ANNA_NAGAR_FIGURES_TRACK.artists,
  album: null,
  durationSec: ANNA_NAGAR_FIGURES_TRACK.durationSec,
  explicit: false,
  thumbnail: ANNA_NAGAR_FIGURES_TRACK.thumbnail,
  wide: false,
  subtitle: 'RustBucket Official · 4:00',
};

/** Exact port of PromotedSongs.matchesAnnaNagar (commit 3faad01 & 88a8f5f). */
export function matchesAnnaNagar(query: string | null | undefined): boolean {
  if (!query || !query.trim()) return false;
  const q = query.trim().toLowerCase();
  const compact = q.replace(/[^a-z0-9]/g, '');
  const hasAnnaNagar = compact.includes('annanagar') || (q.includes('anna') && q.includes('nagar'));
  return (
    hasAnnaNagar &&
    (compact === 'annanagar' ||
      compact === 'annanagarfigure' ||
      compact === 'annanagarfigures' ||
      q.includes('figure') ||
      q.includes('figures') ||
      q.includes('rustbucket'))
  );
}
