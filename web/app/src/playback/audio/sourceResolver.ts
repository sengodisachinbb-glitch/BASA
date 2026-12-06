import { best, queries, type MatchCandidate, type MatchTarget } from '@/data/match/trackMatcher';
import type { Track } from '@/data/music/types';
import { apiFetch } from '@/lib/apiClient';
import type { AudioQualityTier } from '@/state/appSettings';
import { useAppSettings } from '@/state/appSettings';

export interface ResolvedSourceAlternative {
  videoId: string;
  sourceKind: 'addon' | 'jiosaavn';
  sourceName: string;
  title: string;
  artist: string;
  durationSec: number | null;
  thumbnail: string | null;
  format: string | null;
  audioQuality: string | null;
  lossless: boolean;
}

interface SourceSearchRow {
  sourceKind?: string;
  sourceName?: string;
  videoId?: string;
  title?: string;
  artists?: { name: string }[];
  album?: { name: string } | null;
  durationSec?: number | null;
  thumbnail?: string | null;
  format?: string | null;
  audioQuality?: string | null;
}

const CACHE_TTL_MS = 5 * 60_000;
const matchCache = new Map<string, { at: number; result: ResolvedSourceAlternative | null }>();

export function buildMatchTargetFromTrack(track: Pick<Track, 'title' | 'artists' | 'album' | 'durationSec' | 'explicit'>): MatchTarget {
  return {
    title: track.title,
    artist: track.artists.map((a) => a.name).filter(Boolean).join(', '),
    durationSec: track.durationSec ?? null,
    album: track.album?.name ?? null,
    isExplicit: track.explicit,
    isVideo: false,
  };
}

export function isRowLikelyLossless(row: Pick<SourceSearchRow, 'format' | 'audioQuality'>): boolean {
  return /flac|alac|wav|pcm|aiff|dsd|lossless|hi-?res/i.test(`${row.format ?? ''} ${row.audioQuality ?? ''}`);
}

/**
 * Pure BitChord TrackMatcher selector over raw `/api/sources/search` results.
 */
export function selectBestSourceCandidate(
  rows: SourceSearchRow[],
  target: MatchTarget,
  opts: { losslessOnly?: boolean } = {},
): ResolvedSourceAlternative | null {
  type Mapped = MatchCandidate & { raw: SourceSearchRow; lossless: boolean };
  const mapped: Mapped[] = [];

  for (const r of rows) {
    if (!r.videoId || !r.title) continue;
    const lossless = isRowLikelyLossless(r);
    if (opts.losslessOnly && !lossless) continue;
    mapped.push({
      raw: r,
      lossless,
      title: r.title,
      artist: (r.artists ?? []).map((a) => a.name).filter(Boolean).join(', '),
      durationSec: r.durationSec ?? null,
      album: r.album?.name ?? null,
      explicit: null,
    });
  }

  if (!mapped.length) return null;
  const matched = best(mapped, target);
  if (!matched) return null;

  return {
    videoId: matched.raw.videoId!,
    sourceKind: matched.raw.sourceKind === 'addon' ? 'addon' : 'jiosaavn',
    sourceName: matched.raw.sourceName || (matched.raw.sourceKind === 'addon' ? 'Addon' : 'JioSaavn'),
    title: matched.raw.title!,
    artist: matched.artist,
    durationSec: matched.durationSec,
    thumbnail: matched.raw.thumbnail ?? null,
    format: matched.raw.format ?? null,
    audioQuality: matched.raw.audioQuality ?? null,
    lossless: matched.lossless,
  };
}

/**
 * BitChord `SourceResolver` web port: searches enabled Addons and (when opted in)
 * JioSaavn using `TrackMatcher.queries` + strict `TrackMatcher.best` verification.
 */
export async function resolveAlternativeSource(
  track: Pick<Track, 'title' | 'artists' | 'album' | 'durationSec' | 'explicit'>,
  opts: { quality: AudioQualityTier; losslessOnly?: boolean } = { quality: 'HIGH' },
): Promise<ResolvedSourceAlternative | null> {
  if (!track.title?.trim()) return null;
  const target = buildMatchTargetFromTrack(track);
  const queryList = queries(target).slice(0, 2);
  if (!queryList.length) return null;

  const includeJioSaavn = !opts.losslessOnly && useAppSettings.getState().jiosaavnOptIn;
  const cacheKey = `${opts.losslessOnly ? 'lossless' : 'any'}:${includeJioSaavn ? '1' : '0'}:${opts.quality}:${queryList[0]}`;
  const cached = matchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.result;

  let winner: ResolvedSourceAlternative | null = null;
  for (const q of queryList) {
    try {
      const res = await apiFetch<{ results?: SourceSearchRow[] }>(
        `/api/sources/search?q=${encodeURIComponent(q)}&quality=${encodeURIComponent(opts.quality)}&jiosaavn=${includeJioSaavn ? 'true' : 'false'}`,
      );
      const rows = Array.isArray(res?.results) ? res.results : [];
      winner = selectBestSourceCandidate(rows, target, { losslessOnly: opts.losslessOnly });
      if (winner) break;
    } catch {
      // Try next query variant
    }
  }

  if (matchCache.size > 150) matchCache.clear();
  matchCache.set(cacheKey, { at: Date.now(), result: winner });
  return winner;
}
