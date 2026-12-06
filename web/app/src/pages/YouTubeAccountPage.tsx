import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Check, CheckSquare, ExternalLink, Link2, ListPlus, RefreshCw, Square, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { SiYoutubemusic } from 'react-icons/si';
import { useNavigate, useSearchParams } from 'react-router';
import { PageHeader } from '@/components/PageHeader';
import { stateStyles } from '@/components/music/States';
import {
  disconnectIntegration,
  getProviderConnectionState,
  importGoogleTakeoutPlaylistCsv,
  importYouTubePlaylistByLink,
  providerStateLabel,
  startOAuthConnection,
  syncLikedTracksToLibrary,
  syncPlaylistToLibrary,
  useIntegrationsStatus,
} from '@/data/integrations';
import type { Track } from '@/data/music/types';
import { useExtension } from '@/extension/useExtension';
import { useYtAuth } from '@/extension/useYtAuth';
import { ApiError, apiFetch } from '@/lib/apiClient';
import { queryClient } from '@/lib/queryClient';
import { settingsUi } from './settingsStyles';

interface GoogleApiErrorDetail {
  httpStatus?: number;
  category?: string;
  reason?: string;
  message?: string;
  friendlyMessage?: string;
}

interface GoogleChannelInfo {
  id: string;
  title: string;
  customUrl: string | null;
  thumbnailUrl: string | null;
  likesPlaylistId: string | null;
  totalChannels: number;
}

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
  hasYoutubeScope?: boolean;
  grantedScopes?: string[];
  status?: 'ok' | 'partial' | 'error' | 'not_connected';
  channel?: GoogleChannelInfo | null;
  channelSection?: {
    status: 'ok' | 'empty' | 'error';
    totalChannels?: number;
    warning?: string | null;
    error?: GoogleApiErrorDetail | null;
  } | null;
  playlistsSection?: {
    status: 'ok' | 'empty' | 'error';
    total: number;
    pagesFetched?: number;
    error?: GoogleApiErrorDetail | null;
  } | null;
  likesSection?: {
    status: 'ok' | 'empty' | 'error';
    total: number;
    source?: string;
    isGeneralYouTubeLikes?: boolean;
    caveat?: string;
    error?: GoogleApiErrorDetail | null;
  } | null;
  playlists: GooglePlaylistSummary[];
  likedVideos: Track[];
}

function formatDiagnosticLine(err: unknown): {
  title: string;
  message: string;
  detail: string | null;
  category: string | null;
} {
  if (err instanceof ApiError) {
    const cat = err.category || err.code;
    const titleMap: Record<string, string> = {
      insufficient_permissions: 'Missing YouTube OAuth Permission',
      expired_authorization: 'Google Authorization Expired',
      api_disabled: 'YouTube Data API v3 Disabled in Google Cloud',
      channel_missing_or_mismatch: 'No Active YouTube Channel on This Identity',
      quota_exceeded: 'YouTube Data API Quota Exceeded',
      provider_restriction: 'YouTube API Access Restricted',
      upstream_network_error: 'YouTube API Upstream Error',
    };
    const detailParts = [
      err.status ? `HTTP ${err.status}` : null,
      err.reason ? `reason: ${err.reason}` : null,
      err.upstreamMessage && err.upstreamMessage !== err.message ? err.upstreamMessage : null,
    ].filter(Boolean);
    return {
      title: (cat && titleMap[cat]) || 'YouTube Library Request Failed',
      message: err.message,
      detail: detailParts.length ? detailParts.join(' · ') : null,
      category: cat,
    };
  }
  return {
    title: 'YouTube Library Request Failed',
    message: err instanceof Error ? err.message : String(err),
    detail: null,
    category: null,
  };
}

export default function YouTubeAccountPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const extension = useExtension();
  const yt = useYtAuth();
  const integrations = useIntegrationsStatus();
  const takeoutHistoryRef = useRef<HTMLInputElement>(null);
  const takeoutCsvRef = useRef<HTMLInputElement>(null);

  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<unknown>(null);
  const [playlistUrl, setPlaylistUrl] = useState('');
  const [linkImporting, setLinkImporting] = useState(false);
  const [linkStatus, setLinkStatus] = useState<string | null>(null);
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
    retry: false,
  });

  const savedPlaylists = useQuery({
    queryKey: ['library', 'playlists', 'raw'],
    queryFn: () =>
      apiFetch<{ playlists: { id: string; sourceType?: string; externalId?: string | null }[] }>('/api/library/playlists'),
    enabled: googleState === 'connected',
    staleTime: 30_000,
  });

  const importedExternalIds = new Map<string, string>();
  for (const pl of savedPlaylists.data?.playlists ?? []) {
    if (pl.sourceType === 'youtube' && pl.externalId) {
      importedExternalIds.set(pl.externalId, pl.id);
    }
  }

  const playlists = googleLibrary.data?.playlists ?? [];
  const likedCount = googleLibrary.data?.likedVideos?.length ?? 0;
  const playlistsSection = googleLibrary.data?.playlistsSection ?? null;
  const likesSection = googleLibrary.data?.likesSection ?? null;
  const channel = googleLibrary.data?.channel ?? null;
  const channelWarning = googleLibrary.data?.channelSection?.warning ?? null;
  const email = typeof googleAccount?.metadata?.email === 'string' ? googleAccount.metadata.email : null;
  const libraryDiagnostic = googleLibrary.isError ? formatDiagnosticLine(googleLibrary.error) : null;
  const actionDiagnostic = syncError ? formatDiagnosticLine(syncError) : null;

  async function handleConnect() {
    setSyncError(null);
    setConnecting(true);
    try {
      await startOAuthConnection('google', '/settings/youtube');
    } catch (err) {
      setConnecting(false);
      setSyncError(err);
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
      setSyncError(err);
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
          description: pl.description || 'Synced from YouTube',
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
      void savedPlaylists.refetch();
    } catch (err) {
      setSyncError(err);
      void integrations.refetch();
    } finally {
      setSyncing(false);
    }
  }

  async function syncLikedMusic() {
    setSyncError(null);
    setSyncing(true);
    try {
      setSyncMessage('Fetching YouTube liked videos…');
      const { tracks, source } = await apiFetch<{ tracks: Track[]; source?: string }>('/api/integrations/google/playlists/LM/tracks');
      if (!tracks.length) {
        setSyncMessage('YouTube Data API returned 0 liked videos on this channel.');
        return;
      }
      const res = await syncLikedTracksToLibrary(tracks);
      setSyncMessage(
        `Synced ${res.total} liked tracks to your BASA Songs library (${res.added} newly added${source ? ` via ${source}` : ''}).`,
      );
    } catch (err) {
      setSyncError(err);
      void integrations.refetch();
    } finally {
      setSyncing(false);
    }
  }

  async function handleImportByLink(e: React.FormEvent) {
    e.preventDefault();
    if (!playlistUrl.trim()) return;
    setLinkImporting(true);
    setLinkStatus('Fetching playlist metadata and tracks…');
    try {
      const res = await importYouTubePlaylistByLink(playlistUrl.trim());
      const synced = await syncPlaylistToLibrary({
        title: res.title,
        description: res.description,
        artworkUrl: res.artworkUrl,
        sourceType: 'youtube',
        externalId: res.externalId,
        tracks: res.tracks,
      });
      setPlaylistUrl('');
      setLinkStatus(`Imported "${res.title}" (${res.tracks.length} tracks) cleanly.`);
      void savedPlaylists.refetch();
      void navigate(`/playlist/${encodeURIComponent(synced.playlist.id)}`);
    } catch (err) {
      setLinkStatus(err instanceof Error ? err.message : 'Unable to import playlist link.');
    } finally {
      setLinkImporting(false);
    }
  }

  async function uploadTakeoutPlaylistCsv(file: File) {
    setTakeoutMessage(null);
    try {
      const csvText = await file.text();
      const baseTitle = file.name.replace(/\.csv$/i, '').replace(/[-_]+/g, ' ').trim() || 'Takeout Playlist';
      setTakeoutMessage(`Parsing "${baseTitle}" from Google Takeout CSV…`);
      const parsed = await importGoogleTakeoutPlaylistCsv(baseTitle, csvText);
      const synced = await syncPlaylistToLibrary({
        title: parsed.title,
        description: 'Imported from Google Takeout Playlist CSV',
        artworkUrl: parsed.tracks[0]?.thumbnail || null,
        sourceType: 'youtube',
        externalId: `takeout:${baseTitle.toLowerCase().slice(0, 80)}`,
        tracks: parsed.tracks,
      });
      setTakeoutMessage(`Imported "${parsed.title}" (${parsed.total} tracks) from Google Takeout CSV.`);
      void savedPlaylists.refetch();
      void navigate(`/playlist/${encodeURIComponent(synced.playlist.id)}`);
    } catch (err) {
      setTakeoutMessage(err instanceof Error ? err.message : 'Invalid Google Takeout playlist CSV file.');
    }
  }

  async function uploadTakeoutHistory(file: File) {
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
  const showReauthCta =
    libraryDiagnostic?.category === 'insufficient_permissions' ||
    libraryDiagnostic?.category === 'expired_authorization' ||
    libraryDiagnostic?.category === 'channel_missing_or_mismatch' ||
    actionDiagnostic?.category === 'insufficient_permissions' ||
    actionDiagnostic?.category === 'expired_authorization' ||
    !!channelWarning;

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="YouTube Music & Google Account" />
      <div className={settingsUi.body}>
        {(oauthParam === 'google_error' || oauthParam === 'google_token_error') && (
          <div className="mb-4 rounded-[10px] border border-red-500/35 bg-red-500/10 px-4 py-3 type-callout text-red-300">
            {oauthDetail
              ? `Google authorization failed (${oauthDetail}). Please try connecting again.`
              : 'Google authorization could not be completed. Please try connecting again.'}
          </div>
        )}
        {oauthParam === 'google_connected' && (
          <div className="mb-4 rounded-[10px] border border-emerald-500/35 bg-emerald-500/10 px-4 py-3 type-callout text-emerald-300">
            Google account authorized. Verifying granted YouTube permissions and connected channel below.
          </div>
        )}
        {libraryDiagnostic && (
          <div className="mb-4 rounded-[10px] border border-red-500/35 bg-red-500/10 px-4 py-3 type-callout text-red-200">
            <div className="flex items-center gap-2 font-semibold text-red-300">
              <AlertTriangle size={15} />
              <span>{libraryDiagnostic.title}</span>
            </div>
            <p className="mt-1">{libraryDiagnostic.message}</p>
            {libraryDiagnostic.detail && <p className="mt-1 text-xs text-red-300/80">{libraryDiagnostic.detail}</p>}
            <div className="mt-2.5 flex flex-wrap gap-2">
              <button type="button" className={settingsUi.inlineButton} onClick={() => void googleLibrary.refetch()}>
                Retry
              </button>
              {showReauthCta && (
                <button type="button" className={settingsUi.inlineButton} disabled={connecting} onClick={() => void handleConnect()}>
                  {connecting ? 'Redirecting…' : 'Reauthorize / Switch Channel'}
                </button>
              )}
            </div>
          </div>
        )}
        {actionDiagnostic && (
          <div className="mb-4 rounded-[10px] border border-red-500/35 bg-red-500/10 px-4 py-3 type-callout text-red-200">
            <div className="font-semibold text-red-300">{actionDiagnostic.title}</div>
            <p className="mt-1">{actionDiagnostic.message}</p>
            {actionDiagnostic.detail && <p className="mt-1 text-xs text-red-300/80">{actionDiagnostic.detail}</p>}
          </div>
        )}
        {channelWarning && (
          <div className="mb-4 rounded-[10px] border border-amber-500/35 bg-amber-500/10 px-4 py-3 type-callout text-amber-200">
            <div className="font-semibold">Channel Check Warning</div>
            <p className="mt-1">{channelWarning}</p>
            <button type="button" className={`${settingsUi.inlineButton} mt-2`} disabled={connecting} onClick={() => void handleConnect()}>
              {connecting ? 'Redirecting…' : 'Switch Google / Brand Channel'}
            </button>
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
                  'Sign in directly with Google OAuth 2.0 (youtube.readonly scope) to read your YouTube playlists and liked videos without any browser extension.'}
                {googleState === 'reconnect_required' &&
                  (googleAccount?.lastError || 'Your Google authorization expired or was revoked. Reconnect to resume syncing.')}
                {googleState === 'connected' && (
                  <>
                    {email ? `${email} · ` : ''}
                    {channel
                      ? `YouTube channel: ${channel.title}${channel.customUrl ? ` (${channel.customUrl})` : ''}`
                      : googleLibrary.isLoading
                        ? 'Verifying YouTube channel and permissions…'
                        : 'YouTube Data API v3 connected'}
                  </>
                )}
                {googleState === 'checking' && 'Checking Google OAuth connection status…'}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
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
                    disabled={connecting || syncing}
                    onClick={() => void handleConnect()}
                  >
                    Switch Channel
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
            <h2 className={settingsUi.sectionHeader}>Liked Videos Sync (YouTube Data API v3)</h2>
            <section className={settingsUi.group}>
              <div className={settingsUi.row}>
                <div className={settingsUi.rowText}>
                  <span>Channel Liked Videos</span>
                  <span className={settingsUi.rowDetail}>
                    {googleLibrary.isLoading
                      ? 'Loading liked videos from YouTube Data API v3…'
                      : likesSection?.status === 'error'
                        ? `Unavailable: ${likesSection.error?.friendlyMessage || 'YouTube Liked Videos request failed.'}`
                        : `${likedCount} recent liked videos returned on this channel (full sync fetches paginated liked items)`}
                  </span>
                </div>
                <button
                  type="button"
                  className={settingsUi.inlineButton}
                  disabled={syncing || googleLibrary.isLoading || likesSection?.status === 'error'}
                  onClick={() => void syncLikedMusic()}
                >
                  {syncing ? 'Syncing Library…' : 'Sync Liked Songs'}
                </button>
              </div>
            </section>
            <p className={settingsUi.footer}>
              {likesSection?.caveat ||
                'Note: YouTube Data API v3 exposes YouTube Liked Videos (which may include general liked videos and can differ from YouTube Music’s audio-only Liked Music cache).'}
            </p>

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
                  <span className={settingsUi.rowDetail}>Fetching all YouTube playlists…</span>
                </div>
              )}
              {!googleLibrary.isLoading && playlistsSection?.status === 'error' && (
                <div className={settingsUi.row}>
                  <div className="min-w-0 flex-1">
                    <div className="type-body text-red-300">
                      {playlistsSection.error?.friendlyMessage || 'Failed to retrieve YouTube playlists.'}
                    </div>
                    {playlistsSection.error?.reason && (
                      <div className="type-callout text-red-300/75">
                        HTTP {playlistsSection.error.httpStatus} · reason: {playlistsSection.error.reason}
                      </div>
                    )}
                  </div>
                  <button type="button" className={settingsUi.inlineButton} onClick={() => void googleLibrary.refetch()}>
                    Retry
                  </button>
                </div>
              )}
              {!googleLibrary.isLoading && playlistsSection?.status === 'empty' && (
                <div className={settingsUi.row}>
                  <span className={settingsUi.rowDetail}>
                    Verified 0 personal playlists on {channel ? `channel "${channel.title}"` : 'this YouTube identity'}. If your playlists (like YouTube Music mixes on another Brand channel) are not here, try Switch Channel or import via link / Takeout CSV below.
                  </span>
                </div>
              )}
              {playlists.map((pl) => {
                const selected = selectedIds.includes(pl.id);
                const syncedId = importedExternalIds.get(pl.id);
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
                          {syncedId ? ' · Synced in Library' : ''}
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
                        {syncedId ? 'Refresh Sync' : 'Import / Sync'}
                      </button>
                      <button
                        type="button"
                        className={settingsUi.inlineButton}
                        title="Open playlist"
                        onClick={() => void navigate(`/playlist/${encodeURIComponent(syncedId || pl.browseId || `VL${pl.id}`)}`)}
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

        <h2 className={settingsUi.sectionHeader}>Import by Playlist Link (YouTube / YouTube Music)</h2>
        <section className={settingsUi.group}>
          <form className={settingsUi.controlRow} onSubmit={(e) => void handleImportByLink(e)}>
            <span className="inline-flex min-w-0 flex-1 items-center gap-2">
              <Link2 size={16} className="flex-none text-secondary" />
              <input
                value={playlistUrl}
                onChange={(e) => setPlaylistUrl(e.currentTarget.value)}
                placeholder="https://music.youtube.com/playlist?list=PL..."
                className="min-w-0 flex-1 rounded-[8px] border-0 bg-quaternary px-2.5 py-[5px] type-body text-primary outline-none"
              />
            </span>
            <button
              type="submit"
              disabled={!playlistUrl.trim() || linkImporting}
              className="inline-flex flex-none items-center gap-1.5 rounded-pill bg-key-bg px-3.5 py-1.5 type-callout-emphasized text-white disabled:opacity-45"
            >
              <ListPlus size={14} />
              {linkImporting ? 'Importing…' : 'Import Link'}
            </button>
          </form>
        </section>
        {linkStatus && <p className={settingsUi.footer}>{linkStatus}</p>}
        {!linkStatus && (
          <p className={settingsUi.footer}>
            Authorized fallback: paste any public or unlisted YouTube / YouTube Music playlist URL (useful if a playlist lives on a Brand channel or YouTube Data API v3 is unavailable).
          </p>
        )}

        <h2 className={settingsUi.sectionHeader}>Google Takeout & Optional Extension</h2>
        <section className={settingsUi.group}>
          <div className={settingsUi.row}>
            <span className={settingsUi.rowText}>
              <span>Import Google Takeout Playlist (CSV)</span>
              <span className={settingsUi.rowDetail}>
                Upload any CSV from Takeout/YouTube and YouTube Music/playlists/ (works even for private Brand Account playlists without browser cookies).
              </span>
            </span>
            <input
              ref={takeoutCsvRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                if (file) void uploadTakeoutPlaylistCsv(file);
                e.currentTarget.value = '';
              }}
            />
            <button type="button" className={settingsUi.inlineButton} onClick={() => takeoutCsvRef.current?.click()}>
              <Upload size={12} className="mr-1 inline" />
              Upload CSV
            </button>
          </div>
          <div className={settingsUi.row}>
            <span className={settingsUi.rowText}>
              <span>Import Google Takeout Watch History (JSON)</span>
              <span className={settingsUi.rowDetail}>
                Google’s YouTube Data API v3 does not expose personal watch history reads or writes. Upload Takeout watch-history.json to populate Replay.
              </span>
            </span>
            <input
              ref={takeoutHistoryRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                if (file) void uploadTakeoutHistory(file);
                e.currentTarget.value = '';
              }}
            />
            <button type="button" className={settingsUi.inlineButton} onClick={() => takeoutHistoryRef.current?.click()}>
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
                    : 'Not installed. OAuth, playlist link import, and Google Takeout imports work directly without it.'}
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
