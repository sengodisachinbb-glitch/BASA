import { useQuery } from '@tanstack/react-query';
import { Check, CheckSquare, ExternalLink, RefreshCw, Square, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { SiYoutubemusic } from 'react-icons/si';
import { useNavigate, useSearchParams } from 'react-router';
import { PageHeader } from '@/components/PageHeader';
import { stateStyles } from '@/components/music/States';
import {
  disconnectIntegration,
  getProviderConnectionState,
  providerStateLabel,
  startOAuthConnection,
  syncLikedTracksToLibrary,
  syncPlaylistToLibrary,
  useIntegrationsStatus,
} from '@/data/integrations';
import { useLibraryPlaylists } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { useExtension } from '@/extension/useExtension';
import { useYtAuth } from '@/extension/useYtAuth';
import { apiFetch } from '@/lib/apiClient';
import { queryClient } from '@/lib/queryClient';
import { settingsUi } from './settingsStyles';

interface GooglePlaylistSummary {
  id: string;
  browseId?: string;
  title: string;
  description?: string;
  privacyStatus?: string;
  artworkUrl: string | null;
  trackCount: number;
}

interface GoogleLibraryResponse {
  connected: boolean;
  needsReconnect: boolean;
  playlists: GooglePlaylistSummary[];
  likedVideos: Track[];
}

export default function YouTubeAccountPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const extension = useExtension();
  const yt = useYtAuth();
  const integrations = useIntegrationsStatus();
  const libraryPlaylists = useLibraryPlaylists();
  const takeoutRef = useRef<HTMLInputElement>(null);

  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [takeoutMessage, setTakeoutMessage] = useState<string | null>(null);

  const googleState = getProviderConnectionState(integrations.data, integrations.isLoading, 'google');
  const googleAccount = integrations.data?.accounts?.google ?? null;
  const oauthParam = searchParams.get('oauth');
  const oauthDetail = searchParams.get('detail');

  const googleLibrary = useQuery({
    queryKey: ['google', 'library', googleAccount?.providerUserId],
    queryFn: () => apiFetch<GoogleLibraryResponse>('/api/integrations/google/library'),
    enabled: googleState === 'connected',
    staleTime: 60_000,
    retry: 1,
  });

  const importedExternalIds = new Map<string, string>();
  for (const pl of libraryPlaylists.data ?? []) {
    if (pl.subtitle?.startsWith('YouTube') && !pl.id.startsWith('VL')) {
      // Loaded from /api/library/playlists; check externalId via full list when needed
    }
  }
  void importedExternalIds;

  const playlists = googleLibrary.data?.playlists ?? [];
  const likedCount = googleLibrary.data?.likedVideos?.length ?? 0;
  const email = typeof googleAccount?.metadata?.email === 'string' ? googleAccount.metadata.email : null;

  async function handleConnect() {
    setSyncError(null);
    setConnecting(true);
    try {
      await startOAuthConnection('google', '/settings/youtube');
    } catch (err) {
      setConnecting(false);
      setSyncError(err instanceof Error ? err.message : 'Unable to start Google OAuth.');
    }
  }

  async function handleDisconnect() {
    setSyncError(null);
    setDisconnecting(true);
    try {
      await disconnectIntegration('google');
      setSelectedIds([]);
      setSyncMessage('Google account disconnected and stored tokens removed.');
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Failed to disconnect Google account.');
    } finally {
      setDisconnecting(false);
    }
  }

  function toggleSelected(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  function toggleAll() {
    if (selectedIds.length === playlists.length) {
      setSelectedIds([]);
    } else {
      setSelectedIds(playlists.map((p) => p.id));
    }
  }

  async function importPlaylists(targets: GooglePlaylistSummary[]) {
    if (!targets.length) return;
    setSyncError(null);
    setSyncing(true);
    let created = 0;
    let updated = 0;
    let totalTracks = 0;
    try {
      for (let i = 0; i < targets.length; i++) {
        const pl = targets[i]!;
        setSyncMessage(`Syncing playlist ${i + 1} of ${targets.length}: ${pl.title}…`);
        const { tracks } = await apiFetch<{ tracks: Track[] }>(
          `/api/integrations/google/playlists/${encodeURIComponent(pl.id)}/tracks`,
        );
        const res = await syncPlaylistToLibrary({
          title: pl.title,
          description: pl.description || 'Synced from YouTube Music',
          artworkUrl: pl.artworkUrl,
          sourceType: 'youtube',
          externalId: pl.id,
          tracks,
        });
        if (res.updated) updated++;
        else created++;
        totalTracks += tracks.length;
      }
      setSyncMessage(
        `Synced ${targets.length} ${targets.length === 1 ? 'playlist' : 'playlists'} (${created} imported, ${updated} refreshed, ${totalTracks} tracks preserved in original order).`,
      );
      setSelectedIds([]);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Failed to sync YouTube playlists.');
      void integrations.refetch();
    } finally {
      setSyncing(false);
    }
  }

  async function syncLikedMusic() {
    setSyncError(null);
    setSyncing(true);
    try {
      setSyncMessage('Fetching liked music from YouTube…');
      const { tracks } = await apiFetch<{ tracks: Track[] }>('/api/integrations/google/playlists/LM/tracks');
      if (!tracks.length) {
        setSyncMessage('No liked music tracks found on this Google account.');
        return;
      }
      const res = await syncLikedTracksToLibrary(tracks);
      setSyncMessage(`Synced ${res.total} liked tracks to your BASA Songs library (${res.added} newly added).`);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Failed to sync liked YouTube tracks.');
    } finally {
      setSyncing(false);
    }
  }

  async function uploadTakeout(file: File) {
    setTakeoutMessage(null);
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const res = await apiFetch<{ imported?: number }>('/api/integrations/google/takeout', {
        method: 'POST',
        body: JSON.stringify(parsed),
      });
      await queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
      setTakeoutMessage(`Imported ${res.imported ?? 0} listening history entries from Google Takeout.`);
    } catch (err) {
      setTakeoutMessage(err instanceof Error ? err.message : 'Invalid Google Takeout JSON file.');
    }
  }

  const extSignedIn = yt.state === 'ready' && yt.auth.connected && yt.auth.active;

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="YouTube Music & Google Account" />
      <div className={settingsUi.body}>
        {(oauthParam === 'google_error' || syncError) && (
          <div className="mb-4 rounded-[10px] border border-red-500/35 bg-red-500/10 px-4 py-3 type-callout text-red-300">
            {syncError || oauthDetail || 'Google authorization could not be completed. Please try connecting again.'}
          </div>
        )}
        {oauthParam === 'google_connected' && (
          <div className="mb-4 rounded-[10px] border border-emerald-500/35 bg-emerald-500/10 px-4 py-3 type-callout text-emerald-300">
            Google account connected. You can now browse and sync your YouTube playlists and liked music below.
          </div>
        )}

        <h2 className={settingsUi.sectionHeader}>Connection Status</h2>
        <section className={settingsUi.group}>
          <div className={settingsUi.integration}>
            <span className={settingsUi.integrationIcon} style={{ backgroundColor: '#ffffff', color: '#ff0033' }}>
              <SiYoutubemusic size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                {googleAccount?.avatarUrl && (
                  <img
                    src={googleAccount.avatarUrl}
                    alt=""
                    width={22}
                    height={22}
                    referrerPolicy="no-referrer"
                    className="rounded-full object-cover"
                  />
                )}
                <span className="type-body text-primary">
                  {googleState === 'connected'
                    ? googleAccount?.displayName || 'Connected Google Account'
                    : googleState === 'reconnect_required'
                      ? 'Reconnect Required'
                      : providerStateLabel(googleState, googleAccount)}
                </span>
              </div>
              <div className="mt-0.5 type-callout text-secondary">
                {googleState === 'configuration_required' &&
                  'Backend is missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET. Configure them on your server to enable Google OAuth sign-in.'}
                {googleState === 'not_connected' &&
                  'Sign in directly with Google OAuth 2.0 (youtube.readonly scope) to import playlists and liked music without any browser extension.'}
                {googleState === 'reconnect_required' &&
                  (googleAccount?.lastError || 'Your Google authorization expired or was revoked. Reconnect to resume syncing.')}
                {googleState === 'connected' &&
                  (email ? `${email} · Read-only YouTube Library & Playlists access` : 'Read-only YouTube Library & Playlists access')}
                {googleState === 'checking' && 'Checking Google OAuth connection status…'}
              </div>
            </div>

            <div className="flex items-center gap-2">
              {(googleState === 'not_connected' || googleState === 'reconnect_required') && (
                <button
                  type="button"
                  className={stateStyles.button}
                  style={{ marginTop: 0 }}
                  disabled={connecting}
                  onClick={() => void handleConnect()}
                >
                  {connecting ? 'Connecting…' : googleState === 'reconnect_required' ? 'Reconnect Google' : 'Connect Account'}
                </button>
              )}
              {googleState === 'connected' && (
                <>
                  <button
                    type="button"
                    className={settingsUi.inlineButton}
                    disabled={syncing || googleLibrary.isFetching}
                    onClick={() => void googleLibrary.refetch()}
                  >
                    <RefreshCw size={12} className={`mr-1 inline ${googleLibrary.isFetching ? 'animate-spin' : ''}`} />
                    {googleLibrary.isFetching ? 'Syncing…' : 'Refresh'}
                  </button>
                  <button
                    type="button"
                    className={settingsUi.inlineButton}
                    disabled={disconnecting || syncing}
                    onClick={() => void handleDisconnect()}
                  >
                    {disconnecting ? 'Disconnecting…' : 'Disconnect'}
                  </button>
                </>
              )}
            </div>
          </div>
        </section>

        {googleState === 'connected' && (
          <>
            <h2 className={settingsUi.sectionHeader}>Liked Music & Library Sync</h2>
            <section className={settingsUi.group}>
              <div className={settingsUi.row}>
                <div className={settingsUi.rowText}>
                  <span>YouTube Liked Music</span>
                  <span className={settingsUi.rowDetail}>
                    {googleLibrary.isLoading
                      ? 'Loading liked tracks…'
                      : `${likedCount} recent liked items detected (full sync fetches up to 500 liked tracks)`}
                  </span>
                </div>
                <button
                  type="button"
                  className={settingsUi.inlineButton}
                  disabled={syncing || googleLibrary.isLoading}
                  onClick={() => void syncLikedMusic()}
                >
                  {syncing ? 'Syncing Library…' : 'Sync Liked Songs'}
                </button>
              </div>
            </section>

            <div className="mt-7 mb-2 mx-4 flex flex-wrap items-center justify-between gap-2">
              <h2 className="type-subhead-emphasized uppercase text-secondary">
                Your YouTube Playlists ({playlists.length})
              </h2>
              {playlists.length > 0 && (
                <div className="flex items-center gap-2">
                  <button type="button" className={settingsUi.inlineButton} disabled={syncing} onClick={toggleAll}>
                    {selectedIds.length === playlists.length ? 'Clear Selection' : 'Select All'}
                  </button>
                  <button
                    type="button"
                    className="rounded-pill bg-key-bg px-3.5 py-1 type-callout-emphasized text-white disabled:opacity-45"
                    disabled={syncing || selectedIds.length === 0}
                    onClick={() => void importPlaylists(playlists.filter((p) => selectedIds.includes(p.id)))}
                  >
                    {syncing ? 'Syncing…' : `Import Selected (${selectedIds.length})`}
                  </button>
                </div>
              )}
            </div>

            {syncMessage && <p className="mx-4 mb-3 type-callout text-primary">{syncMessage}</p>}

            <section className={settingsUi.group}>
              {googleLibrary.isLoading && (
                <div className={settingsUi.row}>
                  <span className={settingsUi.rowDetail}>Loading your YouTube playlists…</span>
                </div>
              )}
              {googleLibrary.isError && (
                <div className={settingsUi.row}>
                  <span className="type-callout text-red-400">
                    {googleLibrary.error instanceof Error ? googleLibrary.error.message : 'Unable to fetch YouTube playlists.'}
                  </span>
                  <button type="button" className={settingsUi.inlineButton} onClick={() => void googleLibrary.refetch()}>
                    Retry
                  </button>
                </div>
              )}
              {!googleLibrary.isLoading && !googleLibrary.isError && playlists.length === 0 && (
                <div className={settingsUi.row}>
                  <span className={settingsUi.rowDetail}>No YouTube playlists found on this account.</span>
                </div>
              )}
              {playlists.map((pl) => {
                const selected = selectedIds.includes(pl.id);
                return (
                  <div key={pl.id} className={settingsUi.row}>
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <button
                        type="button"
                        aria-label={`Select ${pl.title}`}
                        className="flex-none text-secondary hover:text-primary"
                        onClick={() => toggleSelected(pl.id)}
                      >
                        {selected ? <CheckSquare size={18} className="text-key" /> : <Square size={18} />}
                      </button>
                      {pl.artworkUrl ? (
                        <img src={pl.artworkUrl} alt="" width={40} height={40} className="size-10 flex-none rounded object-cover" />
                      ) : (
                        <div className="grid size-10 flex-none place-items-center rounded bg-quaternary text-secondary type-callout">
                          YT
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate type-body text-primary">{pl.title}</div>
                        <div className="truncate type-callout text-secondary">
                          {pl.trackCount} {pl.trackCount === 1 ? 'track' : 'tracks'} · {pl.privacyStatus ?? 'private'}
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-none items-center gap-2">
                      <button
                        type="button"
                        className={settingsUi.inlineButton}
                        disabled={syncing}
                        onClick={() => void importPlaylists([pl])}
                      >
                        Import / Sync
                      </button>
                      <button
                        type="button"
                        className={settingsUi.inlineButton}
                        title="Open playlist"
                        onClick={() => void navigate(`/playlist/${encodeURIComponent(pl.browseId || `VL${pl.id}`)}`)}
                      >
                        <ExternalLink size={12} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          </>
        )}

        <h2 className={settingsUi.sectionHeader}>Watch History & Optional Extension</h2>
        <section className={settingsUi.group}>
          <div className={settingsUi.row}>
            <span className={settingsUi.rowText}>
              <span>Import Google Takeout Watch History (JSON)</span>
              <span className={settingsUi.rowDetail}>
                Google’s YouTube Data API v3 does not expose personal watch history reads or writes. Upload your official Takeout watch-history.json to populate Replay.
              </span>
            </span>
            <input
              ref={takeoutRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                if (file) void uploadTakeout(file);
              }}
            />
            <button type="button" className={settingsUi.inlineButton} onClick={() => takeoutRef.current?.click()}>
              <Upload size={12} className="mr-1 inline" />
              Upload JSON
            </button>
          </div>
          <div className={settingsUi.row}>
            <span className={settingsUi.rowText}>
              <span>BASA Companion Extension (Optional)</span>
              <span className={settingsUi.rowDetail}>
                {extSignedIn
                  ? `Connected in browser as ${yt.auth.active!.name}. Live YouTube play-history reporting is available.`
                  : extension.state === 'present'
                    ? 'Extension detected, but no YouTube Music browser session is active.'
                    : 'Not installed. Core OAuth playlist & liked music sync works directly in the browser without it.'}
              </span>
            </span>
            {extSignedIn && <Check size={16} className="text-green flex-none" />}
          </div>
        </section>
        {takeoutMessage && <p className={settingsUi.footer}>{takeoutMessage}</p>}
      </div>
    </div>
  );
}
