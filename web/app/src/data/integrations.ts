import { useQuery } from '@tanstack/react-query';
import type { Track } from '@/data/music/types';
import { apiFetch } from '@/lib/apiClient';
import { queryClient } from '@/lib/queryClient';
import { setSessionToken } from '@/lib/runtimeUrls';

export type OAuthProvider = 'google' | 'spotify';

export type ProviderConnectionState =
  | 'checking'
  | 'configuration_required'
  | 'not_connected'
  | 'reconnect_required'
  | 'connected';

export interface ConnectedAccountInfo {
  connected: boolean;
  providerUserId: string;
  displayName: string | null;
  avatarUrl: string | null;
  scope: string;
  needsReconnect: boolean;
  lastError: string | null;
  metadata: Record<string, unknown>;
  updatedAt: number;
}

export interface IntegrationsStatusResponse {
  configured: {
    google: boolean;
    spotify: boolean;
    lastfm: boolean;
    listenbrainz: boolean;
    discordIpc: boolean;
  };
  accounts: Partial<Record<OAuthProvider | 'lastfm' | 'listenbrainz', ConnectedAccountInfo>>;
  discordIpc?: {
    available: boolean;
    connected: boolean;
    ready: boolean;
    user: { id: string; username: string; avatar?: string } | null;
    lastError: string | null;
  };
}

export const integrationsStatusQueryKey = ['integrations', 'status'] as const;

export function fetchIntegrationsStatus(): Promise<IntegrationsStatusResponse> {
  return apiFetch<IntegrationsStatusResponse>('/api/integrations/status');
}

export function useIntegrationsStatus() {
  return useQuery({
    queryKey: integrationsStatusQueryKey,
    queryFn: fetchIntegrationsStatus,
    staleTime: 20_000,
    retry: 1,
  });
}

export function getProviderConnectionState(
  status: IntegrationsStatusResponse | undefined,
  isLoading: boolean,
  provider: OAuthProvider,
): ProviderConnectionState {
  if (isLoading && !status) return 'checking';
  const account = status?.accounts?.[provider];
  if (account?.connected) {
    return account.needsReconnect ? 'reconnect_required' : 'connected';
  }
  const configured = status?.configured?.[provider];
  if (configured === false) return 'configuration_required';
  return 'not_connected';
}

export function providerStateLabel(state: ProviderConnectionState, account?: ConnectedAccountInfo | null): string {
  switch (state) {
    case 'checking':
      return 'Checking…';
    case 'configuration_required':
      return 'Configuration Required';
    case 'reconnect_required':
      return 'Reconnect Required';
    case 'connected':
      return account?.displayName ? `Connected · ${account.displayName}` : 'Connected';
    case 'not_connected':
    default:
      return 'Not Connected';
  }
}

export function invalidateIntegrationQueries(): Promise<void[]> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: integrationsStatusQueryKey }),
    queryClient.invalidateQueries({ queryKey: ['auth', 'me'] }),
    queryClient.invalidateQueries({ queryKey: ['music'] }),
    queryClient.invalidateQueries({ queryKey: ['spotify'] }),
  ]);
}

export async function startOAuthConnection(provider: OAuthProvider, returnTo: string, options?: { write?: boolean }): Promise<void> {
  const params = new URLSearchParams({ returnTo });
  if (provider === 'google' && options?.write) params.set('write', '1');
  const { url } = await apiFetch<{ url: string }>(`/api/integrations/${provider}/auth-url?${params.toString()}`);
  window.location.assign(url);
}

export function hasGoogleWritePermission(status: IntegrationsStatusResponse | undefined): boolean {
  const google = status?.accounts?.google;
  if (!google?.connected || google.needsReconnect) return false;
  if (google.metadata?.hasYoutubeWriteScope === true) return true;
  const scope = String(google.scope || '');
  return (
    scope.includes('https://www.googleapis.com/auth/youtube.force-ssl') ||
    scope.split(/[\s,]+/).includes('https://www.googleapis.com/auth/youtube')
  );
}

export interface RemoteYouTubePlaylistResult {
  ok: boolean;
  playlistId: string;
  browseId: string;
  title: string;
  privacyStatus: string;
  totalRequested: number;
  insertedCount: number;
  failedItems: { index: number; videoId: string; reason: string; message: string }[];
}

export async function createRemoteYouTubePlaylist({
  title,
  description,
  privacy,
  videoIds,
}: {
  title: string;
  description?: string;
  privacy: 'public' | 'unlisted' | 'private';
  videoIds: string[];
}): Promise<RemoteYouTubePlaylistResult> {
  const result = await apiFetch<RemoteYouTubePlaylistResult>('/api/integrations/google/playlists', {
    method: 'POST',
    body: JSON.stringify({ title, description, privacy, videoIds }),
  });
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['music', 'library'] }),
    queryClient.invalidateQueries({ queryKey: ['google', 'library'] }),
  ]);
  return result;
}

export async function exchangeOAuthCode(code: string): Promise<{ ok: boolean; provider?: string; token?: string }> {
  const result = await apiFetch<{ ok: boolean; provider?: string; token?: string }>('/api/integrations/oauth/exchange', {
    method: 'POST',
    body: JSON.stringify({ code }),
  });
  if (result.token) {
    setSessionToken(result.token);
  }
  await invalidateIntegrationQueries();
  return result;
}

export async function disconnectIntegration(provider: OAuthProvider): Promise<void> {
  await apiFetch(`/api/integrations/${provider}/disconnect`, { method: 'POST' });
  await invalidateIntegrationQueries();
}

export interface SyncPlaylistPayload {
  title: string;
  description?: string;
  artworkUrl?: string | null;
  sourceType: 'spotify' | 'youtube' | 'local';
  externalId: string;
  tracks: Track[];
}

export interface SyncedPlaylistSummary {
  id: string;
  title: string;
  description: string;
  artworkUrl: string | null;
  isPinned: boolean;
  sourceType: string;
  externalId: string | null;
  trackCount: number;
  createdAt: number;
  updatedAt: number;
}

export async function syncPlaylistToLibrary(
  payload: SyncPlaylistPayload,
): Promise<{ playlist: SyncedPlaylistSummary; updated: boolean; unmatchedCount?: number }> {
  const result = await apiFetch<{ playlist: SyncedPlaylistSummary; updated: boolean }>('/api/library/playlists/sync', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  await queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
  return result;
}

export async function syncLikedTracksToLibrary(tracks: Track[]): Promise<{ ok: boolean; added: number; total: number }> {
  const result = await apiFetch<{ ok: boolean; added: number; total: number }>('/api/library/likes/batch', {
    method: 'POST',
    body: JSON.stringify({ tracks }),
  });
  await queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
  return result;
}

export async function importYouTubePlaylistByLink(url: string): Promise<{
  ok: boolean;
  method: 'youtube_data_api' | 'public_innertube';
  externalId: string;
  title: string;
  description: string;
  artworkUrl: string | null;
  tracks: Track[];
}> {
  return apiFetch('/api/integrations/google/import-playlist-link', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
}

export async function importGoogleTakeoutPlaylistCsv(
  title: string,
  csvText: string,
): Promise<{ ok: boolean; title: string; tracks: Track[]; total: number }> {
  return apiFetch('/api/integrations/google/takeout-playlist', {
    method: 'POST',
    body: JSON.stringify({ title, csvText }),
  });
}
