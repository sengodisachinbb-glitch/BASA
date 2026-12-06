import { useCallback, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ArrowDown, ArrowUp, Check, Edit2, Pin, Trash2 } from 'lucide-react';
import { DetailHeader } from '@/components/music/DetailHeader';
import { playList, shuffleList } from '@/components/music/play';
import { LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { usePlaylist, useYouTubeReady } from '@/data/music/queries';
import { apiFetch } from '@/lib/apiClient';
import { useArtworkColor } from '@/lib/artworkColor';
import { isLocalPlaylistBrowseId, LocalPlaylistStore } from '@/lib/localPlaylistStore';
import { queryClient } from '@/lib/queryClient';
import { usePageTint } from '@/lib/usePageTint';
import { useAppSettings, type DetailSortMode } from '@/state/appSettings';
import { PlaylistSkeleton } from '@/skeletons/PageSkeletons';
import { detailFooter } from './pageStyles';

/** A playlist (report §14): header, sort & BASA local playlist editor, then track list. */
export default function PlaylistPage() {
  const id = decodeURIComponent(useParams().id ?? '');
  const navigate = useNavigate();
  const isSqlPlaylist = id.startsWith('pl-');
  const isIdbPlaylist = isLocalPlaylistBrowseId(id);
  const isLocalPlaylist = isSqlPlaylist || isIdbPlaylist;
  const { missing } = useYouTubeReady();
  const playlist = usePlaylist(id);
  const header = playlist.data?.pages[0]?.header ?? null;
  usePageTint(useArtworkColor(header?.thumbnail));

  const sortMode = useAppSettings((s) => s.detailSongSort[id] ?? 'default');
  const pinnedPlaylists = useAppSettings((s) => s.pinnedPlaylists);
  const patchSettings = useAppSettings((s) => s.patchSettings);
  const isPinned = pinnedPlaylists.includes(id);

  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [manageMode, setManageMode] = useState(false);

  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = playlist;
  const onNearEnd = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  const rawTracks = useMemo(() => playlist.data?.pages.flatMap((page) => page.tracks) ?? [], [playlist.data]);

  const tracks = useMemo(() => {
    if (sortMode === 'default') return rawTracks;
    const copy = [...rawTracks];
    if (sortMode === 'title') copy.sort((a, b) => a.title.localeCompare(b.title));
    else if (sortMode === 'artist') {
      copy.sort((a, b) => (a.artists[0]?.name ?? '').localeCompare(b.artists[0]?.name ?? ''));
    } else if (sortMode === 'duration') {
      copy.sort((a, b) => (a.durationSec ?? 0) - (b.durationSec ?? 0));
    }
    return copy;
  }, [rawTracks, sortMode]);

  if (!isLocalPlaylist && missing) return <NeedsExtension />;
  if (playlist.isError && !playlist.data) return <LoadError error={playlist.error} onRetry={() => void playlist.refetch()} />;
  if (!playlist.data || !header) return <PlaylistSkeleton />;

  const context = { source: { title: header.title, type: 'playlist' as const, id } };

  async function saveRename(e: React.FormEvent) {
    e.preventDefault();
    if (!editTitle.trim()) return;
    if (isIdbPlaylist) {
      await LocalPlaylistStore.renamePlaylist(id, editTitle.trim(), editDesc.trim());
    } else {
      await apiFetch(`/api/library/playlists/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: editTitle.trim(), description: editDesc.trim() }),
      });
    }
    setEditing(false);
    await playlist.refetch();
    void queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
  }

  async function togglePin() {
    const nextPinned = isPinned ? pinnedPlaylists.filter((p) => p !== id) : [...pinnedPlaylists, id];
    patchSettings({ pinnedPlaylists: nextPinned });
    if (isSqlPlaylist) {
      await apiFetch(`/api/library/playlists/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ isPinned: !isPinned }),
      }).catch(() => {});
    }
  }

  async function moveTrack(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (target < 0 || target >= rawTracks.length) return;
    if (isIdbPlaylist) {
      const next = [...rawTracks];
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved!);
      await LocalPlaylistStore.updateTracks(id, next);
    } else {
      const ids = rawTracks.map((t) => t.videoId);
      const [moved] = ids.splice(idx, 1);
      ids.splice(target, 0, moved!);
      await apiFetch(`/api/library/playlists/${encodeURIComponent(id)}/reorder`, {
        method: 'PUT',
        body: JSON.stringify({ orderedVideoIds: ids }),
      });
    }
    await playlist.refetch();
  }

  async function removeTrack(videoId: string) {
    if (isIdbPlaylist) {
      await LocalPlaylistStore.updateTracks(id, rawTracks.filter((t) => t.videoId !== videoId));
    } else {
      await apiFetch(`/api/library/playlists/${encodeURIComponent(id)}/tracks/${encodeURIComponent(videoId)}`, {
        method: 'DELETE',
      });
    }
    await playlist.refetch();
  }

  async function deletePlaylist() {
    if (isIdbPlaylist) {
      await LocalPlaylistStore.deletePlaylist(id);
    } else {
      await apiFetch(`/api/library/playlists/${encodeURIComponent(id)}`, { method: 'DELETE' });
    }
    void queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
    navigate('/library/playlists');
  }

  return (
    <>
      <DetailHeader
        info={header}
        canPlay={tracks.length > 0}
        onPlay={() => playList(tracks, 0, context)}
        onShuffle={() => shuffleList(tracks, context)}
      />

      <div className="mx-(--body-gutter) mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => void togglePin()}
            className="flex items-center gap-1.5 rounded-pill border border-separator px-3 py-1 type-callout text-secondary data-[pinned=true]:border-key data-[pinned=true]:text-key"
            data-pinned={isPinned}
          >
            <Pin size={13} />
            {isPinned ? 'Pinned' : 'Pin'}
          </button>

          {isLocalPlaylist && (
            <>
              <button
                onClick={() => {
                  setEditTitle(header.title);
                  setEditDesc(header.description ?? '');
                  setEditing((v) => !v);
                }}
                className="flex items-center gap-1.5 rounded-pill border border-separator px-3 py-1 type-callout text-secondary hover:text-primary"
              >
                <Edit2 size={13} /> Edit
              </button>
              <button
                onClick={() => setManageMode((v) => !v)}
                className="rounded-pill border border-separator px-3 py-1 type-callout text-secondary data-[active=true]:border-key data-[active=true]:text-key"
                data-active={manageMode}
              >
                {manageMode ? 'Done Reordering' : 'Reorder Tracks'}
              </button>
              <button
                onClick={() => void deletePlaylist()}
                className="flex items-center gap-1 rounded-pill border border-separator px-3 py-1 type-callout text-red hover:bg-red/10"
              >
                <Trash2 size={13} /> Delete
              </button>
            </>
          )}
        </div>

        <select
          aria-label="Sort playlist tracks"
          value={sortMode}
          onChange={(e) => {
            const val = e.currentTarget.value as DetailSortMode;
            patchSettings({ detailSongSort: { ...useAppSettings.getState().detailSongSort, [id]: val } });
          }}
          className="h-8 rounded-pill border border-separator bg-quinary px-3 type-callout text-primary"
        >
          <option value="default">Sort: Playlist Order</option>
          <option value="title">Sort: Title (A–Z)</option>
          <option value="artist">Sort: Artist</option>
          <option value="duration">Sort: Duration</option>
        </select>
      </div>

      {editing && isLocalPlaylist && (
        <form onSubmit={(e) => void saveRename(e)} className="mx-(--body-gutter) mb-4 flex flex-wrap items-center gap-2 rounded-[12px] bg-quinary p-3">
          <input
            value={editTitle}
            onChange={(e) => setEditTitle(e.currentTarget.value)}
            placeholder="Playlist title"
            className="h-8 flex-1 min-w-[180px] rounded border border-separator bg-surface px-2.5 type-body text-primary"
          />
          <input
            value={editDesc}
            onChange={(e) => setEditDesc(e.currentTarget.value)}
            placeholder="Description (optional)"
            className="h-8 flex-1 min-w-[200px] rounded border border-separator bg-surface px-2.5 type-body text-primary"
          />
          <button type="submit" className="flex items-center gap-1 rounded-pill bg-key-bg px-3.5 py-1 type-callout-emphasized text-white">
            <Check size={13} /> Save
          </button>
        </form>
      )}

      {manageMode && isLocalPlaylist ? (
        <div className="mx-(--body-gutter) divide-y divide-separator rounded-[12px] bg-quinary px-3">
          {rawTracks.map((t, idx) => (
            <div key={`${t.videoId}-${idx}`} className="flex items-center gap-3 py-2">
              <span className="w-6 text-center type-callout tabular-nums text-secondary">{idx + 1}</span>
              <div className="min-w-0 flex-1">
                <div className="truncate type-body text-primary">{t.title}</div>
                <div className="truncate type-callout text-secondary">{t.artists.map((a) => a.name).join(', ')}</div>
              </div>
              <button onClick={() => void moveTrack(idx, -1)} disabled={idx === 0} className="p-1.5 text-secondary disabled:opacity-30" aria-label="Move up">
                <ArrowUp size={15} />
              </button>
              <button onClick={() => void moveTrack(idx, 1)} disabled={idx === rawTracks.length - 1} className="p-1.5 text-secondary disabled:opacity-30" aria-label="Move down">
                <ArrowDown size={15} />
              </button>
              <button onClick={() => void removeTrack(t.videoId)} className="p-1.5 text-red" aria-label="Remove track">
                <Trash2 size={15} />
              </button>
            </div>
          ))}
        </div>
      ) : (
        <TrackList tracks={tracks} variant="playlist" onNearEnd={onNearEnd} source={context.source} />
      )}

      {isFetchingNextPage && <div className="flex justify-center py-5 type-callout text-secondary">Loading more songs…</div>}
      {playlist.isFetchNextPageError && <LoadMoreError onRetry={() => void fetchNextPage()} />}
      <footer className={detailFooter}>
        <p>{header.meta}</p>
      </footer>
    </>
  );
}
