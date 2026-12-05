import { StarFilledIcon, StarIcon } from '@/components/icons/Transport';
import { useLikeStatus, useSetLiked } from '@/data/music/queries';
import type { Track } from '@/data/music/types';

interface FavoriteButtonProps {
  videoId: string | null;
  track?: Track | null;
  className?: string;
  size?: number;
}

/**
 * Favorite star backed by BASA SQLite library (and YouTube Music likes when signed in).
 */
export function FavoriteButton({ videoId, track, className, size = 18 }: FavoriteButtonProps) {
  const status = useLikeStatus(videoId);
  const setLiked = useSetLiked();
  if (!videoId) return null;
  const liked = status.data === 'LIKE';
  return (
    <button
      className={className}
      aria-label={liked ? 'Unfavorite' : 'Favorite'}
      aria-pressed={liked}
      disabled={status.isPending}
      onClick={(event) => {
        event.stopPropagation();
        setLiked.mutate({ videoId, liked: !liked, ...(track && { track }) });
      }}
    >
      {liked ? <StarFilledIcon size={size} /> : <StarIcon size={size} />}
    </button>
  );
}
