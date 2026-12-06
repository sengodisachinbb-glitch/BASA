import { useMutation } from '@tanstack/react-query';
import { Heart, ListPlus, RefreshCw, Search } from 'lucide-react';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { DetailHeader, detailButton } from '@/components/music/DetailHeader';
import { playList, shuffleList } from '@/components/music/play';
import { LoadError } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { ManualMatchDialog } from '@/components/spotify/SpotifyImportModal';
import {
  hasGoogleWritePermission,
  startOAuthConnection,
  syncLikedTracksToLibrary,
  syncPlaylistToLibrary,
  useIntegrationsStatus,
} from '@/data/integrations';
import type { HeaderInfo, Track } from '@/data/music/types';
import {
  createPlaylistWithVideoIds,
  LIKED_ID,
  type PlaylistPrivacy,
} from '@/data/spotify/api';
import { isMatchMissing, isMatchPending, isUnresolvedSpotify } from '@/data/spotify/match';
import { useSpotifyPlaylistInfo, useSpotifyRows } from '@/data/spotify/queries';
import { useArtworkColor } from '@/lib/artworkColor';
import { usePageTint } from '@/lib/usePageTint';
import { PlaylistSkeleton } from '@/skeletons/PageSkeletons';
import { detailFooter } from './pageStyles';

/**
 * Progressive Spotify playlist detail (`MainViewModel.openSpotifyPage` & `SpotifyMatch.kt`):
 * - Immediately paints `sp:` pending rows as tracks stream in
 * - Resolves up to 6 tracks concurrently (`SPOTIFY_MATCH_PARALLELISM = 6`)
 * - Swaps resolved songs in-place and marks unmatchable tracks as `sp-miss:`
 * - Supports retry + manual "Fix Match" correction per track
 * - Saves to real YouTube playlist (Public / Unlisted / Private with incremental write permission)
 *   OR falls back seamlessly to IndexedDB `LocalPlaylistStore` (`local:playlist:sp_local_<ts>`)
 */
export default function SpotifyPlaylistPage() {
  const id = decodeURIComponent(useParams().id ?? '');
  const navigate = useNavigate();
  const info = useSpotifyPlaylistInfo(id);
  const rows = useSpotifyRows(id);
  const integrations = useIntegrationsStatus();
  usePageTint(useArtworkColor(info.data?.imageUrl));

  const [fixingIndex, setFixingIndex] = useState<number | null>(null);
  const [privacy, setPrivacy] = useState<PlaylistPrivacy>('private');
  const [saveBanner, setSaveBanner] = useState<string | null>(null);

  const googleConnected = !!integrations.data?.accounts?.google?.connected && !integrations.data.accounts.google.needsReconnect;
  const hasWriteScope = hasGoogleWritePermission(integrations.data);

  const savePlaylist = useMutation({
    mutationFn: async (mode: 'basa' | 'youtube' | 'local') => {
      const resolved = rows.rows.filter((t) => !isUnresolvedSpotify(t));
      if (mode === 'basa') {
        const res = await syncPlaylistToLibrary({
          title: info.data!.name,
          description: info.data!.description || `Imported from Spotify (${info.data!.owner ?? 'Spotify'})`,
          artworkUrl: info.data!.imageUrl || resolved[0]?.thumbnail || null,
          sourceType: 'spotify',
          externalId: id,
          tracks: resolved,
        });
        return { route: `/playlist/${encodeURIComponent(res.playlist.id)}`, banner: `Saved "${res.playlist.title}" in BASA Library.` };
      }
      const created = await createPlaylistWithVideoIds({
        title: info.data!.name,
        description: info.data!.description || `Imported from Spotify (${info.data!.owner ?? 'Spotify'})`,
        artworkUrl: info.data!.imageUrl,
        privacy,
        preferYouTube: mode === 'youtube' && hasWriteScope,
        tracks: resolved,
      });
      return {
        route: `/playlist/${encodeURIComponent(created.browseId)}`,
        banner: created.savedLocally
          ? `Saved locally to BASA Device Library (${created.browseId})`
          : `Created YouTube playlist "${created.title}" (${created.insertedCount}/${created.totalRequested} tracks added).`,
      };
    },
    onSuccess: ({ route, banner }) => {
      setSaveBanner(banner);
      void navigate(route);
    },
  });

  if (rows.status === 'error' && !rows.rows.length) return <LoadError error={rows.error} onRetry={rows.retry} />;
  if (!info.data || (rows.status === 'loading' && !rows.rows.length)) return <PlaylistSkeleton />;

  const playable = rows.rows.filter((t) => !isUnresolvedSpotify(t));
  const pendingCount = rows.rows.filter(isMatchPending).length;
  const missingEntries = rows.rows
    .map((track, index) => ({ track, index, source: rows.sourceTracks[index] }))
    .filter((e) => isMatchMissing(e.track));
  const total = Math.max(rows.total, info.data.total ?? 0);

  const meta = [
    `${total} ${total === 1 ? 'song' : 'songs'}`,
    pendingCount > 0 ? `matching ${rows.rows.length - pendingCount} of ${rows.rows.length} (6 workers)` : null,
    pendingCount === 0 && missingEntries.length > 0 ? `${missingEntries.length} unmatched (sp-miss:)` : null,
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
  const fixingSource = fixingIndex !== null ? rows.sourceTracks[fixingIndex] ?? null : null;
  const fixingRow = fixingIndex !== null ? rows.rows[fixingIndex] ?? null : null;

  return (
    <>
      <DetailHeader
        info={headerInfo}
        canPlay={playable.length > 0}
        onPlay={() => playList(playable, 0, context)}
        onShuffle={() => shuffleList(playable, context)}
        extra={
          <div className="flex flex-wrap items-center gap-2">
            {id === LIKED_ID && <SyncLikesButton tracks={playable} ready={pendingCount === 0} />}
            <button
              type="button"
              className={detailButton.pill}
              disabled={pendingCount > 0 || !playable.length || savePlaylist.isPending}
              onClick={() => savePlaylist.mutate('basa')}
            >
              <ListPlus size={16} strokeWidth={2.2} />
              <span>{savePlaylist.isPending ? 'Saving…' : 'Save to BASA'}</span>
            </button>
          </div>
        }
      />

      {pendingCount === 0 && playable.length > 0 && (
        <div className="mx-(--body-gutter) mb-4 flex flex-wrap items-center justify-between gap-2 rounded-[12px] bg-quinary px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2 type-callout text-secondary">
            <span>Export to YouTube Music or Device:</span>
            <select
              value={privacy}
              onChange={(e) => setPrivacy(e.currentTarget.value as PlaylistPrivacy)}
              className="rounded-pill bg-quaternary px-2.5 py-1 type-callout text-primary outline-none"
              aria-label="YouTube playlist visibility"
            >
              <option value="private">Private</option>
              <option value="unlisted">Unlisted</option>
              <option value="public">Public</option>
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {googleConnected && !hasWriteScope ? (
              <button
                type="button"
                onClick={() => void startOAuthConnection('google', `/spotify/playlist/${encodeURIComponent(id)}`, { write: true })}
                className="rounded-pill bg-key-bg px-3.5 py-1 type-callout-emphasized text-white"
              >
                Grant YouTube Write Permission
              </button>
            ) : googleConnected && hasWriteScope ? (
              <button
                type="button"
                disabled={savePlaylist.isPending}
                onClick={() => savePlaylist.mutate('youtube')}
                className="rounded-pill bg-key-bg px-3.5 py-1 type-callout-emphasized text-white disabled:opacity-50"
              >
                Create YouTube Playlist ({privacy})
              </button>
            ) : null}
            <button
              type="button"
              disabled={savePlaylist.isPending}
              onClick={() => savePlaylist.mutate('local')}
              className="rounded-pill bg-quaternary px-3.5 py-1 type-callout-emphasized text-primary hover:bg-key-bg hover:text-white disabled:opacity-50"
            >
              Save Locally (IndexedDB)
            </button>
          </div>
        </div>
      )}

      {saveBanner && <p className="mx-(--body-gutter) mb-3 type-callout text-primary">{saveBanner}</p>}

      {missingEntries.length > 0 && (
        <div className="mx-(--body-gutter) mb-4 rounded-[12px] border border-amber-500/35 bg-amber-500/10 p-4 type-callout">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-amber-200">
              {missingEntries.length} {missingEntries.length === 1 ? 'track is' : 'tracks are'} currently unmatched (`sp-miss:`) and skipped during playback:
            </span>
            <button
              type="button"
              onClick={rows.retryUnmatched}
              className="inline-flex items-center gap-1 rounded-pill bg-quaternary px-3 py-1 type-callout text-primary"
            >
              <RefreshCw size={12} /> Retry Unmatched
            </button>
          </div>
          <div className="mt-2 divide-y divide-separator/40">
            {missingEntries.map(({ track, index }) => (
              <div key={`${track.videoId}-${index}`} className="flex items-center justify-between gap-2 py-1.5">
                <span className="truncate text-secondary">
                  {index + 1}. {track.title} — {track.artists.map((a) => a.name).join(', ')}
                </span>
                <button
                  type="button"
                  onClick={() => setFixingIndex(index)}
                  className="inline-flex flex-none items-center gap-1 rounded-pill bg-quaternary px-2.5 py-0.5 type-callout text-primary hover:bg-key-bg hover:text-white"
                >
                  <Search size={11} /> Fix Match
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <TrackList tracks={rows.rows} variant="playlist" source={context.source} />
      <footer className={detailFooter}>
        <p>From Spotify metadata. Matched tracks play through BASA’s lossless/high-quality audio pipeline (Equalizer, Automix, Crossfade, Lyrics, and Replay).</p>
      </footer>

      {fixingIndex !== null && (fixingSource || fixingRow) && (
        <ManualMatchDialog
          trackTitle={fixingSource?.title ?? fixingRow!.title}
          trackArtist={fixingSource?.artist ?? fixingRow!.artists.map((a) => a.name).join(', ')}
          onClose={() => setFixingIndex(null)}
          onSelect={(song) => rows.replaceMatch(fixingIndex, song)}
        />
      )}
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
