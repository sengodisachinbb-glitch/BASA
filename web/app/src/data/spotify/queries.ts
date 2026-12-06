import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import type { SpotifyTrack } from '@basa/shared/bridge';
import type { Track } from '@/data/music/types';
import { useSpotifyAuth, useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import { fetchSpotifyPlaylistInfo, fetchSpotifyPlaylists, fetchSpotifyTracks, matchToYouTube, pendingTrack } from './api';
import { SPOTIFY_MISSING_PREFIX, SPOTIFY_PENDING_PREFIX } from './match';

export function useSpotifyPlaylists() {
  const signedIn = useSpotifySignedIn();
  return useQuery({
    queryKey: ['spotify', 'data', 'playlists'],
    queryFn: fetchSpotifyPlaylists,
    enabled: signedIn,
    staleTime: 5 * 60_000,
  });
}

export function useSpotifyPlaylistInfo(playlistId: string) {
  const signedIn = useSpotifySignedIn();
  return useQuery({
    queryKey: ['spotify', 'data', 'playlist', playlistId],
    queryFn: () => fetchSpotifyPlaylistInfo(playlistId),
    enabled: signedIn && !!playlistId,
    staleTime: 5 * 60_000,
  });
}

/** Exact original concurrency for progressive library browsing (`MainViewModel.SPOTIFY_MATCH_PARALLELISM = 6`). */
const MATCH_PARALLELISM = 6;

export interface SpotifyRows {
  status: 'loading' | 'ready' | 'error';
  error: unknown;
  /** Spotify's rows (`sp:` pending, resolved Song, or `sp-miss:` unmatched), updated individually as matching finishes. */
  rows: Track[];
  sourceTracks: SpotifyTrack[];
  total: number;
  /** How many rows still wait on a match (`sp:`). */
  matching: number;
}

class PlaylistJob {
  state: SpotifyRows = { status: 'loading', error: null, rows: [], sourceTracks: [], total: 0, matching: 0 };
  private source: SpotifyTrack[] = [];
  private readonly listeners = new Set<() => void>();
  private fetching = false;
  private readonly inFlight = new Set<number>();

  constructor(private readonly playlistId: string) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    this.start();
    return () => void this.listeners.delete(listener);
  };

  private emit(change: Partial<SpotifyRows>) {
    const rows = change.rows ?? this.state.rows;
    this.state = {
      ...this.state,
      ...change,
      sourceTracks: this.source,
      matching: rows.filter((r) => r.videoId.startsWith(SPOTIFY_PENDING_PREFIX)).length,
    };
    this.listeners.forEach((l) => l());
  }

  retry() {
    if (this.state.status === 'error') {
      this.emit({ status: 'loading', error: null });
      this.start();
      return;
    }
    this.retryUnmatched();
  }

  retryUnmatched() {
    const nextRows = this.state.rows.map((row, idx) => {
      if (row.videoId.startsWith(SPOTIFY_MISSING_PREFIX) && this.source[idx]) {
        return pendingTrack(this.source[idx]!, 'matching');
      }
      return row;
    });
    this.emit({ rows: nextRows });
    this.pump(true);
  }

  replaceMatch(index: number, replacement: Track) {
    if (index < 0 || index >= this.state.rows.length) return;
    const rows = [...this.state.rows];
    rows[index] = replacement;
    this.emit({ rows });
  }

  private start() {
    if (this.state.status === 'loading' && !this.fetching && !this.source.length) {
      this.fetching = true;
      fetchSpotifyTracks(this.playlistId, (soFar, total) => {
        this.source = soFar;
        const rows = soFar.map((t, i) => this.state.rows[i] ?? pendingTrack(t, 'matching'));
        this.emit({ rows, total });
        this.pump();
      })
        .then(() => this.emit({ status: 'ready' }))
        .catch((error: unknown) => this.emit({ status: this.source.length ? 'ready' : 'error', error }))
        .finally(() => (this.fetching = false));
      return;
    }
    this.pump();
  }

  /** Keeps up to `MATCH_PARALLELISM = 6` lookups going, in order, while someone is looking. */
  private pump(bypassCache = false) {
    while (this.inFlight.size < MATCH_PARALLELISM && this.listeners.size > 0) {
      const index = this.state.rows.findIndex(
        (r, i) => r.videoId.startsWith(SPOTIFY_PENDING_PREFIX) && !this.inFlight.has(i),
      );
      if (index < 0) return;
      this.inFlight.add(index);
      const track = this.source[index]!;
      void matchToYouTube(track, { bypassCache })
        .catch(() => null)
        .then((found) => {
          const rows = [...this.state.rows];
          // Preserve manual override if user replaced it while matching was in flight
          if (rows[index]?.videoId.startsWith(SPOTIFY_PENDING_PREFIX)) {
            rows[index] = found ?? pendingTrack(track, 'missing');
            this.emit({ rows });
          }
        })
        .finally(() => {
          this.inFlight.delete(index);
          this.pump(bypassCache);
        });
    }
  }
}

const jobs = new Map<string, PlaylistJob>();

/** Per account and playlist: another account's rows are never shown. */
export function useSpotifyRows(
  playlistId: string,
): SpotifyRows & { retry: () => void; retryUnmatched: () => void; replaceMatch: (index: number, track: Track) => void } {
  const auth = useSpotifyAuth();
  const account = auth.state === 'ready' && auth.auth.signedIn ? (auth.auth.user?.name ?? '?') : null;
  const key = `${account}|${playlistId}`;
  let job = jobs.get(key);
  if (!job) {
    job = new PlaylistJob(playlistId);
    jobs.set(key, job);
  }
  const current = job;
  const state = useSyncExternalStore(account ? current.subscribe : noSubscribe, () => current.state);
  return {
    ...state,
    retry: () => current.retry(),
    retryUnmatched: () => current.retryUnmatched(),
    replaceMatch: (idx, track) => current.replaceMatch(idx, track),
  };
}

const noSubscribe = () => () => undefined;
