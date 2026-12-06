import type { ArtistRef, MusicItem, Track } from '@/data/music/types';
import { isUnresolvedSpotify } from '@/data/spotify/match';
import type { QueueSource } from '@/playback/queue/timeline';
import { usePlayer } from '@/state/player';

/** A shelf or search item as a queue track. */
export function toTrack(item: Track | MusicItem, fallbackArtwork?: string | null): Track {
  if ('videoId' in item) return item.thumbnail || !fallbackArtwork ? item : { ...item, thumbnail: fallbackArtwork };
  return {
    videoId: item.id,
    title: item.title,
    artists: item.artists,
    album: item.album,
    durationSec: item.durationSec,
    explicit: item.explicit,
    thumbnail: item.thumbnail ?? fallbackArtwork ?? null,
    index: null,
    plays: null,
  };
}

/** One song on its own (Search, Home, a shelf): the queue is that song, then AutoPlay. */
export function playTrack(item: Track | MusicItem, fallbackArtwork?: string | null, source?: QueueSource) {
  const track = toTrack(item, fallbackArtwork);
  if (isUnresolvedSpotify(track)) return;
  usePlayer.getState().playTrack(track, source ?? { title: track.title, type: 'other' });
}

export interface ListContext {
  source: QueueSource;
  /** Album artwork, for tracks that have none of their own. */
  fallbackArtwork?: string | null | undefined;
  /** The album's artists, for tracks credited to nobody. */
  fallbackArtists?: ArtistRef[] | undefined;
}

function prepared(tracks: Track[], { fallbackArtwork, fallbackArtists }: ListContext): Track[] {
  return tracks
    .filter((t) => !isUnresolvedSpotify(t))
    .map((t) => {
      const withArt = toTrack(t, fallbackArtwork);
      return withArt.artists.length || !fallbackArtists ? withArt : { ...withArt, artists: fallbackArtists };
    });
}

/** An album, playlist or list of songs, from [startIndex]: the list becomes the queue's context. */
export function playList(tracks: Track[], startIndex: number, context: ListContext) {
  const playable = prepared(tracks, context);
  if (!playable.length) return;
  const targetTrack = tracks[startIndex];
  const mappedIndex = targetTrack ? Math.max(0, playable.findIndex((t) => t.videoId === targetTrack.videoId)) : 0;
  usePlayer.getState().playTracks(playable, mappedIndex, context.source);
}

/** The header's Shuffle: shuffle on, and the list from a random track. */
export function shuffleList(tracks: Track[], context: ListContext) {
  const playable = prepared(tracks, context);
  if (!playable.length) return;
  const player = usePlayer.getState();
  if (!player.shuffle) player.toggleShuffle();
  player.playTracks(playable, Math.floor(Math.random() * playable.length), context.source);
}
