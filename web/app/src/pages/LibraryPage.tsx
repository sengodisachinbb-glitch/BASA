import { useEffect, useRef, useState } from 'react';
import { SiSpotify } from 'react-icons/si';
import { Navigate, useParams } from 'react-router';
import { PageHeader } from '@/components/PageHeader';
import { CircleLockup, SquareLockup, VideoLockup } from '@/components/music/Lockups';
import { EmptyState, LoadError, LoadMoreError } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { SpotifyImportModal } from '@/components/spotify/SpotifyImportModal';
import { isLibrarySection, LIBRARY_SECTIONS } from '@/data/music/library';
import { useLibrary } from '@/data/music/queries';
import { PlainSkeleton } from '@/skeletons/PageSkeletons';
import { seeAllGrid, seeAllTracks } from './pageStyles';

function useLoadMore(onVisible: (() => void) | null) {
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = target.current;
    if (!node || !onVisible) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && onVisible(), {
      rootMargin: '600px 0px',
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [onVisible]);
  return target;
}

export default function LibraryPage() {
  const section = useParams().section ?? '';
  const [importOpen, setImportOpen] = useState(false);
  const library = useLibrary(isLibrarySection(section) ? section : 'playlists');
  const loadMore = useLoadMore(
    library.hasNextPage && !library.isFetchingNextPage && !library.isFetchNextPageError
      ? () => void library.fetchNextPage()
      : null,
  );

  if (!isLibrarySection(section)) return <Navigate to="/home" replace />;
  const title = LIBRARY_SECTIONS[section].title;
  if (library.isError && !library.data) return <LoadError error={library.error} onRetry={() => void library.refetch()} />;
  if (!library.data) return <PlainSkeleton />;

  const grid = library.data.pages.flatMap((page) => page.data.grid);
  const tracks = library.data.pages.flatMap((page) => page.data.tracks);
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <PageHeader title={title} />
        {section === 'playlists' && (
          <div className="mx-(--body-gutter) pt-4">
            <button
              type="button"
              onClick={() => setImportOpen(true)}
              className="inline-flex items-center gap-2 rounded-pill bg-quinary px-4 py-2 type-callout-emphasized text-primary hover:bg-quaternary"
            >
              <SiSpotify size={15} className="text-[#1ed760]" />
              Import Spotify Playlist
            </button>
          </div>
        )}
      </div>
      {importOpen && <SpotifyImportModal onClose={() => setImportOpen(false)} />}
      {!grid.length && !tracks.length && (
        <EmptyState
          title="Nothing here yet"
          detail={
            section === 'songs'
              ? 'Favorite tracks or connect Google / YouTube Music in Settings to build your collection.'
              : section === 'playlists'
                ? 'Create a playlist from the + button in the sidebar or import from Spotify.'
                : 'Items you save or play will appear here.'
          }
        />
      )}
      {grid.length > 0 && (
        <ul className={seeAllGrid} data-wide={grid.every((i) => i.wide) || undefined}>
          {grid.map((item, i) => (
            <li key={`${item.id}-${i}`}>
              {item.kind === 'artist' ? (
                <CircleLockup item={item} />
              ) : item.wide ? (
                <VideoLockup item={item} />
              ) : (
                <SquareLockup item={item} />
              )}
            </li>
          ))}
        </ul>
      )}
      {tracks.length > 0 && (
        <div className={seeAllTracks}>
          <TrackList
            tracks={tracks}
            variant="playlist"
            source={{ title, type: 'library', id: section }}
            onNearEnd={
              library.hasNextPage && !library.isFetchingNextPage && !library.isFetchNextPageError
                ? () => void library.fetchNextPage()
                : undefined
            }
          />
        </div>
      )}
      {grid.length > 0 && <div ref={loadMore} aria-hidden="true" />}
      {library.isFetchNextPageError && <LoadMoreError onRetry={() => void library.fetchNextPage()} />}
    </>
  );
}
