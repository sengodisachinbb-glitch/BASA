import { describe, expect, it, vi } from 'vitest';
import type { IntegrationsStatusResponse } from './integrations';
import { getProviderConnectionState, providerStateLabel } from './integrations';
import type { Track } from './music/types';
import { ApiError } from '@/lib/apiClient';
import { isLocalPlaylistBrowseId, LocalPlaylistStore } from '@/lib/localPlaylistStore';
import { clearSessionToken, getSessionToken, setSessionToken } from '@/lib/runtimeUrls';

const mockSearchSongs = vi.fn<(...args: [string]) => Promise<Track[]>>();
vi.mock('@/data/music/api', () => ({
  searchSongs: (q: string) => mockSearchSongs(q),
}));

const {
  createPlaylistWithVideoIds,
  matchToYouTube,
  pendingTrack,
  resolveSpotifyTracksBulk,
} = await import('@/data/spotify/api');
const {
  extractSpotifyPlaylistId,
  isMatchMissing,
  isMatchPending,
  isUnresolvedSpotify,
} = await import('@/data/spotify/match');

function makeStatus(overrides: Partial<IntegrationsStatusResponse> = {}): IntegrationsStatusResponse {
  return {
    configured: {
      google: true,
      spotify: true,
      lastfm: false,
      listenbrainz: true,
      discordIpc: true,
    },
    accounts: {},
    ...overrides,
  };
}

describe('Integrations connection states & OAuth session token storage', () => {
  it('resolves checking, configuration_required, not_connected, reconnect_required, and connected cleanly', () => {
    expect(getProviderConnectionState(undefined, true, 'google')).toBe('checking');
    expect(providerStateLabel('checking')).toBe('Checking…');

    const unconfigured = makeStatus({ configured: { google: false, spotify: false, lastfm: false, listenbrainz: true, discordIpc: true } });
    expect(getProviderConnectionState(unconfigured, false, 'google')).toBe('configuration_required');
    expect(providerStateLabel('configuration_required')).toBe('Configuration Required');

    const disconnected = makeStatus();
    expect(getProviderConnectionState(disconnected, false, 'spotify')).toBe('not_connected');
    expect(providerStateLabel('not_connected')).toBe('Not Connected');

    const expired = makeStatus({
      accounts: {
        google: {
          connected: true,
          providerUserId: 'g1',
          displayName: 'Alex',
          avatarUrl: null,
          scope: 'youtube.readonly',
          needsReconnect: true,
          lastError: 'Revoked',
          metadata: {},
          updatedAt: Date.now(),
        },
      },
    });
    expect(getProviderConnectionState(expired, false, 'google')).toBe('reconnect_required');
    expect(providerStateLabel('reconnect_required', expired.accounts.google)).toBe('Reconnect Required');

    const connected = makeStatus({
      accounts: {
        spotify: {
          connected: true,
          providerUserId: 'sp1',
          displayName: 'Alex Spotify',
          avatarUrl: 'https://example.com/sp.png',
          scope: 'playlist-read-private',
          needsReconnect: false,
          lastError: null,
          metadata: {},
          updatedAt: Date.now(),
        },
      },
    });
    expect(getProviderConnectionState(connected, false, 'spotify')).toBe('connected');
    expect(providerStateLabel('connected', connected.accounts.spotify)).toBe('Connected · Alex Spotify');
  });

  it('stores and clears Bearer session tokens safely', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    });
    try {
      clearSessionToken();
      expect(getSessionToken()).toBeNull();
      setSessionToken('jwt.token.value');
      expect(getSessionToken()).toBe('jwt.token.value');
      clearSessionToken();
      expect(getSessionToken()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Spotify track formatting and TrackMatcher ISRC fallback', () => {
  it('preserves explicit flag on pending tracks', () => {
    const row = pendingTrack(
      {
        id: 'sp1',
        title: 'Midnight Song',
        artist: 'Synth Artist, Guest',
        album: 'Neon LP',
        durationMs: 195_000,
        imageUrl: 'https://example.com/art.jpg',
        explicit: true,
        isrc: 'GBAYE0601498',
      },
      'missing',
    );
    expect(row.explicit).toBe(true);
    expect(row.unavailable).toBe('missing');
    expect(row.durationSec).toBe(195);
    expect(row.artists.map((a) => a.name)).toEqual(['Synth Artist', 'Guest']);
  });

  it('uses ISRC fallback query when primary search yields no matches, and returns null when completely unavailable', async () => {
    mockSearchSongs.mockReset();
    mockSearchSongs
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          videoId: 'yt_isrc_1',
          title: 'Sunset Drive',
          artists: [{ name: 'Synthwave Duo', id: null }],
          album: { name: 'Outrun', id: null },
          durationSec: 210,
          explicit: false,
          thumbnail: null,
          index: null,
          plays: null,
        },
      ]);

    const matched = await matchToYouTube({
      id: 'sp-isrc-test',
      title: 'Sunset Drive',
      artist: 'Synthwave Duo',
      album: 'Outrun',
      durationMs: 210_000,
      imageUrl: 'https://example.com/sp-art.jpg',
      isrc: 'USRC17607839',
    });

    expect(mockSearchSongs).toHaveBeenCalledTimes(2);
    expect(mockSearchSongs).toHaveBeenNthCalledWith(1, 'Sunset Drive Synthwave Duo');
    expect(mockSearchSongs).toHaveBeenNthCalledWith(2, 'USRC17607839');
    expect(matched?.videoId).toBe('yt_isrc_1');
    expect(matched?.thumbnail).toBe('https://example.com/sp-art.jpg');

    mockSearchSongs.mockReset();
    mockSearchSongs.mockResolvedValue([]);
    const missing = await matchToYouTube({
      id: 'sp-missing-test',
      title: 'Unlisted Demo Track',
      artist: 'Unknown Indie',
      album: null,
      durationMs: 120_000,
      imageUrl: null,
      isrc: 'NOPE00000000',
    });
    expect(missing).toBeNull();
  });

  it('captures structured upstream Google API diagnostics in ApiError', () => {
    const err = new ApiError(
      'YouTube Data API v3 is disabled for this Google Cloud OAuth project.',
      403,
      {
        error: 'api_disabled',
        category: 'api_disabled',
        reason: 'accessNotConfigured',
        upstreamMessage: 'YouTube Data API v3 has not been used in project 123',
      },
    );
    expect(err instanceof Error).toBe(true);
    expect(err.status).toBe(403);
    expect(err.category).toBe('api_disabled');
    expect(err.reason).toBe('accessNotConfigured');
    expect(err.upstreamMessage).toContain('has not been used in project');
  });
});

describe('BitChord Spotify URL parsing, language preference, bulk Semaphore(4), sp:/sp-miss: states & LocalPlaylistStore', () => {
  it('extracts 22-char IDs from standard, regional, query-string, URI, and bare ID inputs', () => {
    const valid = '37i9dQZF1DXcBWIGoYBM5M';
    expect(extractSpotifyPlaylistId(`https://open.spotify.com/playlist/${valid}`)).toBe(valid);
    expect(extractSpotifyPlaylistId(`https://open.spotify.com/intl-ta/playlist/${valid}?si=abc123&nd=1`)).toBe(valid);
    expect(extractSpotifyPlaylistId(`spotify:playlist:${valid}`)).toBe(valid);
    expect(extractSpotifyPlaylistId(valid)).toBe(valid);
    expect(extractSpotifyPlaylistId('https://evil.example.com/playlist/37i9dQZF1DXcBWIGoYBM5M')).toBeNull();
    expect(extractSpotifyPlaylistId('too-short')).toBeNull();
  });

  it('tracks sp: pending and sp-miss: missing states accurately', () => {
    const spTrack = {
      id: 'trk123456',
      title: 'Track Name',
      artist: 'Artist',
      album: null,
      durationMs: 180_000,
      imageUrl: null,
    };
    const pending = pendingTrack(spTrack, 'matching');
    expect(pending.videoId).toBe('sp:trk123456');
    expect(isMatchPending(pending)).toBe(true);
    expect(isMatchMissing(pending)).toBe(false);
    expect(isUnresolvedSpotify(pending)).toBe(true);

    const missing = pendingTrack(spTrack, 'missing');
    expect(missing.videoId).toBe('sp-miss:trk123456');
    expect(isMatchPending(missing)).toBe(false);
    expect(isMatchMissing(missing)).toBe(true);
    expect(isUnresolvedSpotify(missing)).toBe(true);
  });

  it('appends language preference to queries and rejects explicitly conflicting language versions', async () => {
    mockSearchSongs.mockReset();
    mockSearchSongs.mockResolvedValueOnce([
      {
        videoId: 'vidTelugu001',
        title: 'Kanmani (Telugu Version)',
        artists: [{ name: 'Artist A', id: null }],
        album: null,
        durationSec: 210,
        explicit: false,
        thumbnail: null,
        index: null,
        plays: null,
      },
      {
        videoId: 'vidTamil0002',
        title: 'Kanmani',
        artists: [{ name: 'Artist A', id: null }],
        album: null,
        durationSec: 210,
        explicit: false,
        thumbnail: null,
        index: null,
        plays: null,
      },
    ]);

    const res = await matchToYouTube(
      {
        id: 'sp-lang-1',
        title: 'Kanmani',
        artist: 'Artist A',
        album: null,
        durationMs: 210_000,
        imageUrl: null,
      },
      { language: 'Tamil', bypassCache: true },
    );

    expect(mockSearchSongs).toHaveBeenCalledWith('Kanmani Artist A Tamil');
    expect(res?.videoId).toBe('vidTamil0002');
  });

  it('resolves bulk tracks with bounded Semaphore(4) concurrency while preserving original order', async () => {
    let active = 0;
    let peakActive = 0;
    mockSearchSongs.mockReset();
    mockSearchSongs.mockImplementation(async (q: string) => {
      active++;
      peakActive = Math.max(peakActive, active);
      await new Promise((r) => setTimeout(r, q.includes('Track 1') ? 25 : 5));
      active--;
      if (q.includes('Track 3')) return [];
      const num = /Track (\d+)/.exec(q)?.[1] ?? '0';
      return [
        {
          videoId: `ytTrack0000${num}`.slice(0, 11),
          title: `Track ${num}`,
          artists: [{ name: 'Artist', id: null }],
          album: null,
          durationSec: 200,
          explicit: false,
          thumbnail: null,
          index: null,
          plays: null,
        },
      ];
    });

    const inputs = Array.from({ length: 8 }, (_, i) => ({
      id: `sp-${i + 1}`,
      title: `Track ${i + 1}`,
      artist: 'Artist',
      album: null,
      durationMs: 200_000,
      imageUrl: null,
    }));

    const result = await resolveSpotifyTracksBulk(inputs, { language: 'Automatic', concurrency: 4 });
    expect(peakActive).toBeLessThanOrEqual(4);
    expect(peakActive).toBeGreaterThanOrEqual(2);
    expect(result.resolved.map((t) => t.title)).toEqual([
      'Track 1',
      'Track 2',
      'Track 4',
      'Track 5',
      'Track 6',
      'Track 7',
      'Track 8',
    ]);
    expect(result.unmatched.map((u) => u.title)).toEqual(['Track 3']);
  });

  it('persists playlists locally via LocalPlaylistStore with local:playlist:sp_local_ IDs without losing tracks on fallback', async () => {
    const saved = await createPlaylistWithVideoIds({
      title: 'My Fallback Mix',
      preferYouTube: false,
      tracks: [
        {
          videoId: 'dWBf4bIX-uo',
          title: 'ANNA NAGAR FIGURES',
          artists: [{ name: 'RustBucket', id: null }],
          album: null,
          durationSec: 240,
          explicit: false,
          thumbnail: null,
          index: null,
          plays: null,
        },
        {
          videoId: 'sp-miss:skip-me',
          title: 'Unmatched Placeholder',
          artists: [],
          album: null,
          durationSec: null,
          explicit: false,
          thumbnail: null,
          index: null,
          plays: null,
        },
      ],
    });
    expect(saved.savedLocally).toBe(true);
    expect(saved.browseId.startsWith('local:playlist:sp_local_')).toBe(true);
    expect(isLocalPlaylistBrowseId(saved.browseId)).toBe(true);

    const loaded = await LocalPlaylistStore.getPlaylist(saved.browseId);
    expect(loaded?.title).toBe('My Fallback Mix');
    expect(loaded?.tracks).toHaveLength(1);
    expect(loaded?.tracks[0]?.videoId).toBe('dWBf4bIX-uo');

    await LocalPlaylistStore.renamePlaylist(saved.browseId, 'Renamed Mix');
    expect((await LocalPlaylistStore.getPlaylist(saved.browseId))?.title).toBe('Renamed Mix');
    await LocalPlaylistStore.deletePlaylist(saved.browseId);
    expect(await LocalPlaylistStore.getPlaylist(saved.browseId)).toBeNull();
  });
});
