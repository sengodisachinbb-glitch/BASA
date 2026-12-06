import { describe, expect, it, vi } from 'vitest';
import type { IntegrationsStatusResponse } from './integrations';
import { getProviderConnectionState, providerStateLabel } from './integrations';
import type { Track } from './music/types';
import { ApiError } from '@/lib/apiClient';
import { clearSessionToken, getSessionToken, setSessionToken } from '@/lib/runtimeUrls';

const mockSearchSongs = vi.fn<(...args: [string]) => Promise<Track[]>>();
vi.mock('@/data/music/api', () => ({
  searchSongs: (q: string) => mockSearchSongs(q),
}));

const { matchToYouTube, pendingTrack } = await import('@/data/spotify/api');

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
