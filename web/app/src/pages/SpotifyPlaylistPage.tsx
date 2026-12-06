import { useMutation } from '@tanstack/react-query';
import { Heart, ListPlus } from 'lucide-react';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { DetailHeader, detailButton } from '@/components/music/DetailHeader';
import { playList, shuffleList } from '@/components/music/play';
import { LoadError } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { syncLikedTracksToLibrary, syncPlaylistToLibrary } from '@/data/integrations';
import type { HeaderInfo, Track } from '@/data/music/types';
import { LIKED_ID } from '@/data/spotify/api';
import { useSpotifyPlaylistInfo, useSpotifyRows } from '@/data/spotify/queries';
import { useArtworkColor } from '@/lib/artworkColor';
import { usePageTint } from '@/lib/usePageTint';
import { PlaylistSkeleton } from '@/skeletons/PageSkeletons';
import { detailFooter } from './pageStyles';

/**
 * A Spotify playlist (or Liked Songs) rendered as a BASA playlist view:
 * Spotify tracks appear immediately, swap in place as playable matches arrive,
 * name any unavailable/unmatched tracks clearly, and import cleanly into SQLite
 * via deduplicated sync without losing original track order.
 */
export default function SpotifyPlaylistPage() {
  const id = decodeURIComponent(useParams().id ?? '');
  const info = useSpotifyPlaylistInfo(id);
  const rows = useSpotifyRows(id);
  usePageTint(useArtworkColor(info.data?.imageUrl));

  if (rows.status === 'error' && !rows.rows.length) return <LoadError error={rows.error} onRetry={rows.retry} />;
  if (!info.data || (rows.status === 'loading' && !rows.rows.length)) return <PlaylistSkeleton />;

  const playable = rows.rows.filter((t) => !t.unavailable);
  const missing = rows.rows.filter((t) => t.unavailable === 'missing');
  const total = Math.max(rows.total, info.data.total ?? 0);
  const meta = [
    `${total} ${total === 1 ? 'song' : 'songs'}`,
    rows.matching > 0 ? `matching for playback, ${rows.rows.length - rows.matching} of ${rows.rows.length}` : null,
    rows.matching === 0 && missing.length > 0 ? `${missing.length} unmatched / unavailable` : null,
  ]
    .filter(Boolean)
    .join(' • ');

  const headerInfo: HeaderInfo = {
    title: info.data.name,
    subtitle: id === LIKED_ID ? 'Spotify Liked Songs' : info.data.isPublic === false ? 'Private Spotify Playlist' : 'Spotify Playlist',
    meta,
    description: info.data.description ?? null,
    thumbnail: info.data.imageUrl,
    artists: info.data.owner ? [{ name: info.data.owner, id: null }] : [],
    explicit: false,
    library: null,
  };
  const context = { source: { title: info.data.name, type: 'playlist' as const, id: `spotify:${id}` } };

  return (
    <>
      <DetailHeader
        info={headerInfo}
        canPlay={playable.length > 0}
        onPlay={() => playList(playable, 0, context)}
        onShuffle={() => shuffleList(playable, context)}
        extra={
          <div className="flex items-center gap-2">
            {id === LIKED_ID && <SyncLikesButton tracks={playable} ready={rows.matching === 0} />}
            <ImportButton
              externalId={id}
              title={info.data.name}
              description={info.data.description || `Imported from Spotify (${info.data.owner ?? 'Spotify'})`}
              artworkUrl={info.data.imageUrl}
              tracks={playable}
              ready={rows.matching === 0}
            />
          </div>
        }
      />
      {rows.matching === 0 && missing.length > 0 && (
        <div className="mx-(--body-gutter) mb-4 rounded-[10px] border border-amber-500/35 bg-amber-500/10 px-4 py-3 type-callout text-amber-200">
          <div className="font-medium">
            {missing.length} {missing.length === 1 ? 'track could' : 'tracks could'} not be matched for playback and will be skipped during import:
          </div>
          <div className="mt-1 text-secondary">
            {missing
              .slice(0, 8)
              .map((t) => `${t.title} — ${t.artists.map((a) => a.name).join(', ')}`)
              .join(' • ')}
            {missing.length > 8 ? ` • +${missing.length - 8} more` : ''}
          </div>
        </div>
      )}
      <TrackList tracks={rows.rows} variant="playlist" source={context.source} />
      <footer className={detailFooter}>
        <p>From Spotify metadata. Songs are matched to playable BASA streams by title, artist, duration, album, and ISRC.</p>
      </footer>
    </>
  );
}

function SyncLikesButton({ tracks, ready }: { tracks: Track[]; ready: boolean }) {
  const [doneText, setDoneText] = useState<string | null>(null);
  const syncLikes = useMutation({
    mutationFn: () => syncLikedTracksToLibrary(tracks),
    onSuccess: (res) => setDoneText(`Synced ${res.total} likes (${res.added} added)`),
  });
  return (
    <button
      className={doneText ? detailButton.pill : detailButton.circle}
      title={doneText || 'Sync to BASA Liked Songs'}
      aria-label={doneText || 'Sync to BASA Liked Songs'}
      disabled={!ready || !tracks.length || syncLikes.isPending}
      onClick={() => syncLikes.mutate()}
    >
      <Heart size={17} strokeWidth={2.2} />
      {doneText && <span>{doneText}</span>}
    </button>
  );
}

/** Imports or refreshes the matched songs in BASA's SQLite Library preserving exact order. */
function ImportButton({
  externalId,
  title,
  description,
  artworkUrl,
  tracks,
  ready,
}: {
  externalId: string;
  title: string;
  description: string;
  artworkUrl: string | null;
  tracks: Track[];
  ready: boolean;
}) {
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const create = useMutation({
    mutationFn: () =>
      syncPlaylistToLibrary({
        title,
        description,
        artworkUrl: artworkUrl || tracks[0]?.thumbnail || null,
        sourceType: 'spotify',
        externalId,
        tracks,
      }),
    onSuccess: ({ playlist }) => navigate(`/playlist/${encodeURIComponent(playlist.id)}`),
  });
  const label = !ready
    ? 'Import to BASA Playlist (matching…)'
    : create.isPending
      ? 'Importing…'
      : create.isError
        ? 'Import failed. Try again'
        : confirming
          ? `Sync playlist of ${tracks.length} songs?`
          : 'Import / Sync to Library';
  return (
    <button
      className={confirming ? detailButton.pill : detailButton.circle}
      aria-label={label}
      title={label}
      disabled={!ready || !tracks.length || create.isPending}
      onClick={() => (confirming ? (setConfirming(false), create.mutate()) : setConfirming(true))}
      onBlur={() => setConfirming(false)}
    >
      <ListPlus size={18} strokeWidth={2.2} />
      {confirming && <span>Sync Playlist</span>}
    </button>
  );
}
