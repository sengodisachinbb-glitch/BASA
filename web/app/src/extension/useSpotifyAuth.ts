import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { DetectedExtension, SpotifyAuthState } from '@basa/shared/bridge';
import { useIntegrationsStatus } from '@/data/integrations';
import { queryClient } from '@/lib/queryClient';
import { extensionQueryKey, useExtension } from './useExtension';

/**
 * Spotify authentication resolved across:
 * 1. BASA Companion Extension (optional, live browser Spotify session + Canvas)
 * 2. Direct Spotify OAuth 2.0 session stored in BASA backend (/api/integrations/status)
 */

export const spotifyAuthQueryKey = ['spotify', 'auth'] as const;

const SIGNED_OUT: SpotifyAuthState = { browserSignedIn: false, connected: true, signedIn: false, user: null, problem: null };

function detected(): DetectedExtension | null {
  return queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey) ?? null;
}

const supported = (extension: DetectedExtension | null) => !!extension?.info.capabilities.includes('spotify');

function adopt(state: SpotifyAuthState): void {
  const before = queryClient.getQueryData<SpotifyAuthState>(spotifyAuthQueryKey);
  queryClient.setQueryData(spotifyAuthQueryKey, state);
  if (before && (before.signedIn !== state.signedIn || before.user?.name !== state.user?.name)) {
    void queryClient.resetQueries({ queryKey: ['spotify', 'data'] });
  }
}

async function readAuth(refresh: boolean): Promise<SpotifyAuthState> {
  const extension = detected();
  if (!extension || !supported(extension)) return SIGNED_OUT;
  const state = await extension.bridge.call('spotify.authState', { refresh }, { timeoutMs: 30_000 });
  adopt(state);
  return state;
}

export type SpotifyAuthStatus = { state: 'checking' } | { state: 'unavailable' } | { state: 'ready'; auth: SpotifyAuthState };

export function useSpotifyAuth(): SpotifyAuthStatus {
  const extension = useExtension();
  const integrations = useIntegrationsStatus();
  const present = extension.state === 'present' ? extension.extension : null;
  const enabled = supported(present);
  const query = useQuery({
    queryKey: spotifyAuthQueryKey,
    queryFn: () => readAuth(false),
    enabled,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  useEffect(() => {
    if (!present || !enabled) return;
    return present.bridge.subscribe((event) => {
      if (event.event === 'spotify.authState') adopt(event.data);
    });
  }, [present, enabled]);

  if (enabled && query.data?.signedIn) {
    return { state: 'ready', auth: query.data };
  }

  const oauthAccount = integrations.data?.accounts?.spotify;
  if (oauthAccount?.connected) {
    const active = !oauthAccount.needsReconnect;
    return {
      state: 'ready',
      auth: {
        browserSignedIn: true,
        connected: active,
        signedIn: active,
        user: {
          name: oauthAccount.displayName ?? 'Spotify Listener',
          avatarUrl: oauthAccount.avatarUrl ?? null,
        },
        problem: oauthAccount.needsReconnect ? oauthAccount.lastError ?? 'Reconnect required' : null,
      },
    };
  }

  if (extension.state === 'checking' || (enabled && query.isPending) || integrations.isLoading) {
    return { state: 'checking' };
  }

  if (enabled && query.data) {
    return { state: 'ready', auth: query.data };
  }

  return { state: 'ready', auth: SIGNED_OUT };
}

/** True once Spotify requests can be made via Extension OR backend OAuth. */
export function useSpotifySignedIn(): boolean {
  const status = useSpotifyAuth();
  return status.state === 'ready' && status.auth.signedIn;
}

export function useSpotifyAuthSource(): 'extension' | 'oauth' | 'none' {
  const extension = useExtension();
  const integrations = useIntegrationsStatus();
  const present = extension.state === 'present' ? extension.extension : null;
  const extState = queryClient.getQueryData<SpotifyAuthState>(spotifyAuthQueryKey);
  if (supported(present) && extState?.signedIn) return 'extension';
  const oauth = integrations.data?.accounts?.spotify;
  if (oauth?.connected && !oauth.needsReconnect) return 'oauth';
  return 'none';
}

export function useSetSpotifyConnected() {
  return useMutation({
    mutationFn: async (connected: boolean) => {
      const extension = detected();
      if (!extension) throw new Error('The extension is not installed');
      return extension.bridge.call('spotify.setConnected', { connected });
    },
    onSuccess: adopt,
  });
}

export function useRefreshSpotifyAuth() {
  return useMutation({ mutationFn: () => readAuth(true) });
}

export function openSpotifySignIn(): void {
  void detected()?.bridge.call('spotify.signIn', {});
}
