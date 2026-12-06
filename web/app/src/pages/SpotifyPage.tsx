import { CheckSquare, ExternalLink, RefreshCw, Square, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { SiSpotify } from 'react-icons/si';
import { useNavigate, useSearchParams } from 'react-router';
import type { SpotifyTrack } from '@basa/shared/bridge';
import { PageHeader } from '@/components/PageHeader';
import { SpotifyImportPanel } from '@/components/spotify/SpotifyImportModal';
import { EmptyState, LoadError, stateStyles } from '@/components/music/States';
import {
  disconnectIntegration,
  getProviderConnectionState,
  providerStateLabel,
  startOAuthConnection,
  syncLikedTracksToLibrary,
  syncPlaylistToLibrary,
  useIntegrationsStatus,
} from '@/data/integrations';
import type { Track } from '@/data/music/types';
import {
  fetchSpotifyTracks,
  LIKED_ID,
  parseSpotifySnapshotFile,
  resolveSpotifyTracksBulk,
} from '@/data/spotify/api';
import { useSpotifyPlaylists } from '@/data/spotify/queries';
import { useExtension } from '@/extension/useExtension';
import { openSpotifySignIn, useRefreshSpotifyAuth, useSetSpotifyConnected, useSpotifyAuth, useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import { PlainSkeleton } from '@/skeletons/PageSkeletons';
import { settingsUi } from './settingsStyles';

interface SyncSummary {
  matched: number;
  unmatched: number;
  unmatchedNames: string[];
  playlistsSynced: number;
}

export default function SpotifyPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const extension = useExtension();
  const auth = useSpotifyAuth();
  const signedIn = useSpotifySignedIn();
  const playlists = useSpotifyPlaylists();
  const connect = useSetSpotifyConnected();
  const retry = useRefreshSpotifyAuth();
  const integrations = useIntegrationsStatus();
  const snapshotRef = useRef<HTMLInputElement>(null);

  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncSummary, setSyncSummary] = useState<SyncSummary | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [snapshotDraft, setSnapshotDraft] = useState<{ title: string; tracks: SpotifyTrack[]; isSnapshot: true } | null>(null);
  const [snapshotMsg, setSnapshotMsg] = useState<string | null>(null);

  const spotifyState = getProviderConnectionState(integrations.data, integrations.isLoading, 'spotify');
  const spotifyAccount = integrations.data?.accounts?.spotify ?? null;
  const oauthParam = searchParams.get('oauth');
  const oauthDetail = searchParams.get('detail');

  async function handleConnect() {
    setSyncError(null);
    setConnecting(true);
    try {
      await startOAuthConnection('spotify', '/spotify');
    } catch (err) {
      setConnecting(false);
      setSyncError(err instanceof Error ? err.message : 'Unable to start Spotify OAuth.');
    }
  }

  async function handleDisconnect() {
    setSyncError(null);
    setDisconnecting(true);
    try {
      await disconnectIntegration('spotify');
      setSelectedIds([]);
      setSyncSummary(null);
      setSyncMessage('Spotify account disconnected and stored tokens removed.');
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Failed to disconnect Spotify.');
    } finally {
      setDisconnecting(false);
    }
  }

  const items = playlists.data ?? [];

  function toggleSelected(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  function toggleAll() {
    if (selectedIds.length === items.length) setSelectedIds([]);
    else setSelectedIds(items.map((p) => p.id));
  }

  async function syncSelectedPlaylists(targets: typeof items) {
    if (!targets.length) return;
    setSyncError(null);
    setSyncSummary(null);
    setSyncing(true);
    let totalMatched = 0;
    let totalUnmatched = 0;
    const unmatchedNames: string[] = [];

    try {
      for (let pIndex = 0; pIndex < targets.length; pIndex++) {
        const pl = targets[pIndex]!;
        setSyncMessage(`Reading Spotify playlist ${pIndex + 1} of ${targets.length}: ${pl.name}…`);
        const spTracks = await fetchSpotifyTracks(pl.id, (soFar, total) => {
          setSyncMessage(`Reading ${pl.name}: ${soFar.length}${total ? ` of ${total}` : ''} tracks…`);
        });

        const { resolved, unmatched } = await resolveSpotifyTracksBulk(spTracks, {
          concurrency: 4,
          onProgress: (done, total) => {
            setSyncMessage(`Matching ${pl.name}: ${done} of ${total}…`);
          },
        });

        totalUnmatched += unmatched.length;
        for (const miss of unmatched) {
          if (unmatchedNames.length < 15) unmatchedNames.push(`${miss.title} — ${miss.artist}`);
        }

        if (resolved.length > 0) {
          if (pl.id === LIKED_ID) {
            await syncLikedTracksToLibrary(resolved);
          }
          await syncPlaylistToLibrary({
            title: pl.name,
            description: pl.description || `Imported from Spotify (${pl.owner ?? 'Spotify'})`,
            artworkUrl: pl.imageUrl || resolved[0]?.thumbnail || null,
            sourceType: 'spotify',
            externalId: pl.id,
            tracks: resolved,
          });
        }
        totalMatched += resolved.length;
      }

      setSyncSummary({
        matched: totalMatched,
        unmatched: totalUnmatched,
        unmatchedNames,
        playlistsSynced: targets.length,
      });
      setSyncMessage(
        `Synced ${targets.length} ${targets.length === 1 ? 'playlist' : 'playlists'}: ${totalMatched} playable tracks imported${totalUnmatched ? `, ${totalUnmatched} unmatched` : ''}.`,
      );
      setSelectedIds([]);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Failed to sync selected Spotify playlists.');
    } finally {
      setSyncing(false);
    }
  }

  async function handleSnapshotUpload(file: File) {
    setSnapshotMsg(null);
    try {
      const text = await file.text();
      const parsed = await parseSpotifySnapshotFile(file.name, text);
      const first = parsed.playlists[0];
      if (!first) return;
      setSnapshotDraft({ title: first.name, tracks: first.tracks, isSnapshot: true });
      setSnapshotMsg(
        `Loaded static snapshot "${first.name}" (${first.tracks.length} tracks from ${file.name}). Note: this is a local snapshot file, not a live authenticated Spotify library.`,
      );
    } catch (err) {
      setSnapshotMsg(err instanceof Error ? err.message : 'Unable to parse Spotify CSV/JSON file.');
    }
  }

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Spotify" />
      <div className={settingsUi.body}>
        {(oauthParam === 'spotify_error' || syncError) && (
          <div className="mb-4 rounded-[10px] border border-red-500/35 bg-red-500/10 px-4 py-3 type-callout text-red-300">
            {syncError || oauthDetail || 'Spotify authorization could not be completed. Please try again.'}
          </div>
        )}
        {oauthParam === 'spotify_connected' && (
          <div className="mb-4 rounded-[10px] border border-emerald-500/35 bg-emerald-500/10 px-4 py-3 type-callout text-emerald-300">
            Spotify connected. Select Liked Songs or playlists below, or import any public link directly.
          </div>
        )}

        <h2 className={settingsUi.sectionHeader}>Import Public Spotify Playlist (No Login Required)</h2>
        <section className={`${settingsUi.group} p-4`}>
          <SpotifyImportPanel
            key={snapshotDraft ? snapshotDraft.title : 'link-mode'}
            initialTracks={snapshotDraft}
            onDismiss={snapshotDraft ? () => setSnapshotDraft(null) : undefined}
          />
        </section>

        <h2 className={settingsUi.sectionHeader}>Live Spotify Library (Optional Account Sync)</h2>
        <section className={settingsUi.group}>
          <div className={settingsUi.integration}>
            <span className={settingsUi.integrationIcon} style={{ backgroundColor: '#1ed760' }}>
              <SiSpotify size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                {spotifyAccount?.avatarUrl && (
                  <img
                    src={spotifyAccount.avatarUrl}
                    alt=""
                    width={22}
                    height={22}
                    referrerPolicy="no-referrer"
                    className="rounded-full object-cover"
                  />
                )}
                <span className="type-body text-primary">
                  {spotifyState === 'connected'
                    ? spotifyAccount?.displayName || 'Connected Spotify Account'
                    : providerStateLabel(spotifyState, spotifyAccount)}
                </span>
              </div>
              <div className="mt-0.5 type-callout text-secondary">
                {spotifyState === 'configuration_required' &&
                  'Server SPOTIFY_CLIENT_ID is unset — public playlist links and Exportify CSV/JSON snapshots work cleanly without it.'}
                {spotifyState === 'not_connected' &&
                  'Optional Spotify OAuth 2.0 (PKCE) for Liked Songs and private playlists without any companion extension.'}
                {spotifyState === 'reconnect_required' &&
                  (spotifyAccount?.lastError || 'Spotify authorization expired or was revoked. Reconnect to resume live sync.')}
                {spotifyState === 'connected' &&
                  'Connected live to Saved Tracks (Liked Songs) and public/private/collaborative playlists.'}
                {spotifyState === 'checking' && 'Checking Spotify OAuth connection status…'}
              </div>
            </div>

            <div className="flex items-center gap-2">
              {(spotifyState === 'not_connected' || spotifyState === 'reconnect_required') && (
                <button
                  type="button"
                  className={stateStyles.button}
                  style={{ marginTop: 0 }}
                  disabled={connecting}
                  onClick={() => void handleConnect()}
                >
                  {connecting ? 'Connecting…' : spotifyState === 'reconnect_required' ? 'Reconnect Spotify' : 'Connect Spotify'}
                </button>
              )}
              {spotifyState === 'connected' && (
                <>
                  <button
                    type="button"
                    className={settingsUi.inlineButton}
                    disabled={syncing || playlists.isFetching}
                    onClick={() => void playlists.refetch()}
                  >
                    <RefreshCw size={12} className={`mr-1 inline ${playlists.isFetching ? 'animate-spin' : ''}`} />
                    {playlists.isFetching ? 'Syncing…' : 'Refresh'}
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

        {extension.state === 'present' && auth.state === 'ready' && !auth.auth.signedIn && spotifyState !== 'connected' && (
          <section className={`${settingsUi.group} mt-3`}>
            <div className={settingsUi.row}>
              <span className={settingsUi.rowText}>
                <span>Optional Companion Extension Bridge</span>
                <span className={settingsUi.rowDetail}>
                  {!auth.auth.browserSignedIn
                    ? 'Sign in on open.spotify.com in this browser to also enable Spotify Canvas via the extension.'
                    : 'Signed in in browser — connect extension bridge.'}
                </span>
              </span>
              <button
                type="button"
                className={settingsUi.inlineButton}
                disabled={connect.isPending || retry.isPending}
                onClick={() =>
                  !auth.auth.browserSignedIn ? openSpotifySignIn() : !auth.auth.connected ? connect.mutate(true) : retry.mutate()
                }
              >
                {!auth.auth.browserSignedIn ? 'Open Spotify' : !auth.auth.connected ? 'Connect' : 'Retry'}
              </button>
            </div>
          </section>
        )}

        <h2 className={settingsUi.sectionHeader}>Snapshot File Fallback (Subscription-Free)</h2>
        <section className={settingsUi.group}>
          <div className={settingsUi.row}>
            <span className={settingsUi.rowText}>
              <span>Import Exportify CSV or Spotify Data JSON</span>
              <span className={settingsUi.rowDetail}>
                Static file import for private or &gt;100-track playlists when Spotify OAuth is not configured.
              </span>
            </span>
            <input
              ref={snapshotRef}
              type="file"
              accept=".csv,.json,text/csv,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                if (file) void handleSnapshotUpload(file);
                e.currentTarget.value = '';
              }}
            />
            <button type="button" className={settingsUi.inlineButton} onClick={() => snapshotRef.current?.click()}>
              <Upload size={12} className="mr-1 inline" />
              Upload CSV / JSON
            </button>
          </div>
        </section>
        {snapshotMsg && <p className={settingsUi.footer}>{snapshotMsg}</p>}

        {signedIn && (
          <>
            <div className="mx-4 mt-7 mb-2 flex flex-wrap items-center justify-between gap-2">
              <h2 className="type-subhead-emphasized uppercase text-secondary">
                Live Spotify Library ({items.length})
              </h2>
              {items.length > 0 && (
                <div className="flex items-center gap-2">
                  <button type="button" className={settingsUi.inlineButton} disabled={syncing} onClick={toggleAll}>
                    {selectedIds.length === items.length ? 'Clear Selection' : 'Select All'}
                  </button>
                  <button
                    type="button"
                    className="rounded-pill bg-key-bg px-3.5 py-1 type-callout-emphasized text-white disabled:opacity-45"
                    disabled={syncing || selectedIds.length === 0}
                    onClick={() => void syncSelectedPlaylists(items.filter((p) => selectedIds.includes(p.id)))}
                  >
                    {syncing ? 'Syncing…' : `Import Selected (${selectedIds.length})`}
                  </button>
                </div>
              )}
            </div>

            {syncMessage && <p className="mx-4 mb-3 type-callout text-primary">{syncMessage}</p>}
            {syncSummary && syncSummary.unmatched > 0 && (
              <div className="mb-3 rounded-[10px] border border-amber-500/35 bg-amber-500/10 px-4 py-3 type-callout text-amber-200">
                <div className="font-medium">
                  {syncSummary.unmatched} {syncSummary.unmatched === 1 ? 'track was' : 'tracks were'} skipped because no playable match could be found:
                </div>
                <ul className="mt-1 list-disc ps-5 text-secondary">
                  {syncSummary.unmatchedNames.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </div>
            )}

            {playlists.isError && !playlists.data && <LoadError error={playlists.error} onRetry={() => void playlists.refetch()} />}
            {!items.length && playlists.isLoading && <PlainSkeleton />}

            {items.length > 0 && (
              <section className={settingsUi.group}>
                {items.map((pl) => {
                  const selected = selectedIds.includes(pl.id);
                  const subtitle = [
                    pl.id === LIKED_ID ? 'Saved Tracks' : pl.owner,
                    typeof pl.total === 'number' ? `${pl.total} ${pl.total === 1 ? 'track' : 'tracks'}` : null,
                    pl.isPublic === false ? 'Private' : null,
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <div key={pl.id} className={settingsUi.row}>
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <button
                          type="button"
                          aria-label={`Select ${pl.name}`}
                          className="flex-none text-secondary hover:text-primary"
                          onClick={() => toggleSelected(pl.id)}
                        >
                          {selected ? <CheckSquare size={18} className="text-key" /> : <Square size={18} />}
                        </button>
                        {pl.imageUrl ? (
                          <img src={pl.imageUrl} alt="" width={42} height={42} className="size-10 flex-none rounded object-cover" />
                        ) : (
                          <div className="grid size-10 flex-none place-items-center rounded bg-[#1ed760]/15 text-[#1ed760]">
                            <SiSpotify size={18} />
                          </div>
                        )}
                        <button
                          type="button"
                          className="min-w-0 flex-1 text-start"
                          onClick={() => void navigate(`/spotify/playlist/${encodeURIComponent(pl.id)}`)}
                        >
                          <div className="truncate type-body text-primary hover:underline">{pl.name}</div>
                          <div className="truncate type-callout text-secondary">{subtitle || 'Spotify Playlist'}</div>
                        </button>
                      </div>
                      <div className="flex flex-none items-center gap-2">
                        <button
                          type="button"
                          className={settingsUi.inlineButton}
                          disabled={syncing}
                          onClick={() => void syncSelectedPlaylists([pl])}
                        >
                          Import / Sync
                        </button>
                        <button
                          type="button"
                          className={settingsUi.inlineButton}
                          title="Open progressive playlist view"
                          onClick={() => void navigate(`/spotify/playlist/${encodeURIComponent(pl.id)}`)}
                        >
                          <ExternalLink size={12} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </section>
            )}

            {!items.length && !playlists.isLoading && !playlists.isError && <EmptyState title="No Spotify playlists found" />}
          </>
        )}
      </div>
    </div>
  );
}
