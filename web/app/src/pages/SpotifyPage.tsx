import { useMutation } from '@tanstack/react-query';
import { CheckSquare, ExternalLink, Link2, ListPlus, RefreshCw, Square } from 'lucide-react';
import { useState } from 'react';
import { SiSpotify } from 'react-icons/si';
import { useNavigate, useSearchParams } from 'react-router';
import { PageHeader } from '@/components/PageHeader';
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
import { fetchSpotifyTracks, LIKED_ID, matchToYouTube } from '@/data/spotify/api';
import { useSpotifyPlaylists } from '@/data/spotify/queries';
import { useExtension } from '@/extension/useExtension';
import { openSpotifySignIn, useRefreshSpotifyAuth, useSetSpotifyConnected, useSpotifyAuth, useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import { apiFetch } from '@/lib/apiClient';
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

  const [publicUrl, setPublicUrl] = useState('');
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncSummary, setSyncSummary] = useState<SyncSummary | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const spotifyState = getProviderConnectionState(integrations.data, integrations.isLoading, 'spotify');
  const spotifyAccount = integrations.data?.accounts?.spotify ?? null;
  const oauthParam = searchParams.get('oauth');
  const oauthDetail = searchParams.get('detail');

  const importPublic = useMutation({
    mutationFn: async () => {
      setImportStatus('Fetching Spotify playlist metadata…');
      const data = await apiFetch<{
        id: string;
        name: string;
        imageUrl: string | null;
        tracks: { id: string; title: string; artist: string; album: string | null; durationMs: number; imageUrl: string | null; explicit?: boolean }[];
      }>(`/api/integrations/spotify/public-playlist?url=${encodeURIComponent(publicUrl.trim())}`);

      const slice = data.tracks.slice(0, 100);
      setImportStatus(`Matching ${slice.length} tracks for playback in BASA…`);
      const matched: Track[] = [];
      const unmatchedNames: string[] = [];
      for (const spTrack of slice) {
        const ytTrack = await matchToYouTube(spTrack).catch(() => null);
        if (ytTrack) matched.push(ytTrack);
        else unmatchedNames.push(`${spTrack.title} — ${spTrack.artist}`);
        setImportStatus(`Matched ${matched.length} of ${slice.length} tracks…`);
      }
      if (!matched.length) throw new Error('No tracks from this Spotify playlist could be matched for playback.');
      const res = await syncPlaylistToLibrary({
        title: data.name,
        description: 'Imported from Spotify into BASA',
        artworkUrl: data.imageUrl,
        sourceType: 'spotify',
        externalId: `public:${data.id}`,
        tracks: matched,
      });
      return { playlistId: res.playlist.id, matched: matched.length, unmatchedNames };
    },
    onSuccess: ({ playlistId, matched, unmatchedNames }) => {
      setImportStatus(
        unmatchedNames.length
          ? `Imported ${matched} tracks (${unmatchedNames.length} unavailable could not be matched).`
          : `Imported ${matched} tracks.`,
      );
      setPublicUrl('');
      void navigate(`/playlist/${encodeURIComponent(playlistId)}`);
    },
    onError: (err) => {
      setImportStatus(err instanceof Error ? err.message : String(err));
    },
  });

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
    if (selectedIds.length === items.length) {
      setSelectedIds([]);
    } else {
      setSelectedIds(items.map((p) => p.id));
    }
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

        const matched: Track[] = [];
        for (let i = 0; i < spTracks.length; i += 6) {
          const batch = spTracks.slice(i, i + 6);
          const resolved = await Promise.all(
            batch.map(async (t) => ({
              source: t,
              match: await matchToYouTube(t).catch(() => null),
            })),
          );
          for (const entry of resolved) {
            if (entry.match) {
              matched.push(entry.match);
            } else {
              totalUnmatched++;
              if (unmatchedNames.length < 15) {
                unmatchedNames.push(`${entry.source.title} — ${entry.source.artist}`);
              }
            }
          }
          setSyncMessage(`Matching ${pl.name}: ${matched.length} matched of ${Math.min(i + batch.length, spTracks.length)}/${spTracks.length}…`);
        }

        if (matched.length > 0) {
          if (pl.id === LIKED_ID) {
            await syncLikedTracksToLibrary(matched);
          }
          await syncPlaylistToLibrary({
            title: pl.name,
            description: pl.description || `Imported from Spotify (${pl.owner ?? 'Spotify'})`,
            artworkUrl: pl.imageUrl || matched[0]?.thumbnail || null,
            sourceType: 'spotify',
            externalId: pl.id,
            tracks: matched,
          });
        }
        totalMatched += matched.length;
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
            Spotify connected. Select playlists or Liked Songs below to import them into your BASA library.
          </div>
        )}

        <h2 className={settingsUi.sectionHeader}>Spotify Account</h2>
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
                  'Backend is missing SPOTIFY_CLIENT_ID. Set it on the server for OAuth 2.0, or import any public playlist link below.'}
                {spotifyState === 'not_connected' &&
                  'Connect via Spotify OAuth 2.0 (PKCE) to browse private playlists, Liked Songs, and import them into BASA without any extension.'}
                {spotifyState === 'reconnect_required' &&
                  (spotifyAccount?.lastError || 'Spotify authorization expired or was revoked. Reconnect to sync your playlists.')}
                {spotifyState === 'connected' &&
                  'Read-only access to Saved Tracks (Liked Songs) and public/private/collaborative playlists.'}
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
        <p className={settingsUi.footer}>
          Spotify integration imports playlists, Liked Songs, artwork, and metadata, then matches tracks by title, artist, album, duration, and ISRC to playable BASA streams. Spotify does not allow third-party apps to stream lossless Spotify audio.
        </p>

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

        <h2 className={settingsUi.sectionHeader}>Import Any Public Spotify Playlist</h2>
        <section className={settingsUi.group}>
          <form
            className={settingsUi.controlRow}
            onSubmit={(e) => {
              e.preventDefault();
              if (publicUrl.trim()) importPublic.mutate();
            }}
          >
            <span className="inline-flex min-w-0 flex-1 items-center gap-2">
              <Link2 size={16} className="flex-none text-secondary" />
              <input
                value={publicUrl}
                onChange={(e) => setPublicUrl(e.currentTarget.value)}
                placeholder="https://open.spotify.com/playlist/..."
                className="min-w-0 flex-1 rounded-[8px] border-0 bg-quaternary px-2.5 py-[5px] type-body text-primary outline-none"
              />
            </span>
            <button
              type="submit"
              disabled={!publicUrl.trim() || importPublic.isPending}
              className="inline-flex flex-none items-center gap-1.5 rounded-pill bg-key-bg px-3.5 py-1.5 type-callout-emphasized text-white disabled:opacity-45"
            >
              <ListPlus size={14} />
              {importPublic.isPending ? 'Importing…' : 'Import'}
            </button>
          </form>
        </section>
        {importStatus && <p className={settingsUi.footer}>{importStatus}</p>}

        {signedIn && (
          <>
            <div className="mx-4 mt-7 mb-2 flex flex-wrap items-center justify-between gap-2">
              <h2 className="type-subhead-emphasized uppercase text-secondary">
                Your Spotify Library ({items.length})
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
                          title="Inspect & Play"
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
