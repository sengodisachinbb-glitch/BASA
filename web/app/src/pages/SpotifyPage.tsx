import { useMutation, useQuery } from '@tanstack/react-query';
import { Link2, ListPlus } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { PageHeader } from '@/components/PageHeader';
import { SquareLockup } from '@/components/music/Lockups';
import { EmptyState, LoadError, stateStyles } from '@/components/music/States';
import { createPlaylist } from '@/data/music/api';
import { matchToYouTube } from '@/data/spotify/api';
import type { MusicItem } from '@/data/music/types';
import { useSpotifyPlaylists } from '@/data/spotify/queries';
import { useExtension } from '@/extension/useExtension';
import { openSpotifySignIn, useRefreshSpotifyAuth, useSetSpotifyConnected, useSpotifyAuth } from '@/extension/useSpotifyAuth';
import { apiFetch } from '@/lib/apiClient';
import { PlainSkeleton } from '@/skeletons/PageSkeletons';
import { seeAllGrid } from './pageStyles';
import { settingsUi } from './settingsStyles';

export default function SpotifyPage() {
  const extension = useExtension();
  const auth = useSpotifyAuth();
  const playlists = useSpotifyPlaylists();
  const connect = useSetSpotifyConnected();
  const retry = useRefreshSpotifyAuth();
  const navigate = useNavigate();

  const [publicUrl, setPublicUrl] = useState('');
  const [importStatus, setImportStatus] = useState<string | null>(null);

  const oauthStatus = useQuery({
    queryKey: ['integrations', 'status'],
    queryFn: () =>
      apiFetch<{
        configured: { spotify: boolean };
        accounts: { spotify?: { displayName: string; avatarUrl: string | null } };
      }>('/api/integrations/status'),
  });

  const oauthPlaylists = useQuery({
    queryKey: ['spotify', 'oauth', 'playlists'],
    queryFn: () =>
      apiFetch<{ items: { id: string; name: string; owner: string | null; imageUrl: string | null }[] }>(
        '/api/integrations/spotify/playlists?offset=0',
      ),
    enabled: !!oauthStatus.data?.accounts?.spotify,
  });

  const importPublic = useMutation({
    mutationFn: async () => {
      setImportStatus('Fetching Spotify playlist metadata…');
      const data = await apiFetch<{
        id: string;
        name: string;
        imageUrl: string | null;
        tracks: { id: string; title: string; artist: string; album: string | null; durationMs: number; imageUrl: string | null }[];
      }>(`/api/integrations/spotify/public-playlist?url=${encodeURIComponent(publicUrl.trim())}`);

      setImportStatus(`Matching ${data.tracks.length} tracks to YouTube Music…`);
      const matched: NonNullable<Awaited<ReturnType<typeof matchToYouTube>>>[] = [];
      for (const spTrack of data.tracks.slice(0, 60)) {
        const ytTrack = await matchToYouTube(spTrack).catch(() => null);
        if (ytTrack) matched.push(ytTrack);
        setImportStatus(`Matched ${matched.length} of ${Math.min(60, data.tracks.length)} tracks…`);
      }
      if (!matched.length) throw new Error('No tracks could be matched on YouTube Music');
      const plId = await createPlaylist(
        data.name,
        matched.map((t) => t.videoId),
        'Imported from Spotify into BASA',
        matched,
      );
      return plId;
    },
    onSuccess: (plId) => {
      setImportStatus(null);
      setPublicUrl('');
      void navigate(`/playlist/${encodeURIComponent(plId)}`);
    },
    onError: (err) => {
      setImportStatus(err instanceof Error ? err.message : String(err));
    },
  });

  const oauthConnected = !!oauthStatus.data?.accounts?.spotify;
  const oauthConfigured = !!oauthStatus.data?.configured?.spotify;

  const startSpotifyOAuth = async () => {
    try {
      const { url } = await apiFetch<{ url: string }>('/api/integrations/spotify/auth-url');
      window.location.href = url;
    } catch (err) {
      setImportStatus(err instanceof Error ? err.message : String(err));
    }
  };

  // Determine which playlist feed to show (Extension Spotify OR Official Spotify OAuth)
  const items: MusicItem[] = [];
  if (extension.state === 'present' && auth.state === 'ready' && auth.auth.signedIn && playlists.data) {
    for (const p of playlists.data) {
      items.push({
        kind: 'spotify-playlist',
        id: p.id,
        title: p.name,
        subtitle: p.owner ?? 'Spotify',
        artists: [],
        album: null,
        thumbnail: p.imageUrl,
        wide: false,
        durationSec: null,
        explicit: false,
      });
    }
  } else if (oauthConnected && oauthPlaylists.data?.items) {
    for (const p of oauthPlaylists.data.items) {
      items.push({
        kind: 'spotify-playlist',
        id: p.id,
        title: p.name,
        subtitle: p.owner ?? 'Spotify OAuth',
        artists: [],
        album: null,
        thumbnail: p.imageUrl,
        wide: false,
        durationSec: null,
        explicit: false,
      });
    }
  }

  return (
    <>
      <PageHeader title="Spotify & Playlist Importer" />

      <div className={settingsUi.centered}>
        <div className={settingsUi.body}>
          <h2 className={settingsUi.sectionHeader}>Import Any Public Spotify Playlist</h2>
          <section className={settingsUi.group}>
            <form
              className={settingsUi.controlRow}
              onSubmit={(e) => {
                e.preventDefault();
                if (publicUrl.trim()) importPublic.mutate();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Link2 size={16} className="text-secondary" />
                <input
                  value={publicUrl}
                  onChange={(e) => setPublicUrl(e.currentTarget.value)}
                  placeholder="https://open.spotify.com/playlist/..."
                  className={`${settingsUi.input} w-64 text-left max-sm:w-40`}
                />
              </span>
              <button
                type="submit"
                disabled={!publicUrl.trim() || importPublic.isPending}
                className="inline-flex items-center gap-1.5 rounded-pill bg-key-bg px-3.5 py-1.5 type-callout-emphasized text-white disabled:opacity-45"
              >
                <ListPlus size={14} />
                {importPublic.isPending ? 'Importing…' : 'Import'}
              </button>
            </form>
          </section>
          {importStatus && <p className={settingsUi.footer}>{importStatus}</p>}

          <h2 className={settingsUi.sectionHeader}>Official Spotify Account</h2>
          <section className={settingsUi.group}>
            <div className={settingsUi.row}>
              <span className={settingsUi.rowText}>
                <span>{oauthConnected ? `Connected as ${oauthStatus.data?.accounts?.spotify?.displayName}` : 'Spotify OAuth 2.0'}</span>
                <span className={settingsUi.rowDetail}>
                  {oauthConnected
                    ? 'Browse your saved tracks & playlists via official Spotify API.'
                    : oauthConfigured
                      ? 'Connect with your official Spotify account.'
                      : 'Set SPOTIFY_CLIENT_ID in .env to enable OAuth sign-in, or use public link import above.'}
                </span>
              </span>
              {oauthConnected ? (
                <button
                  className={settingsUi.inlineButton}
                  onClick={() =>
                    void apiFetch('/api/integrations/spotify/disconnect', { method: 'POST' }).then(() =>
                      void oauthStatus.refetch(),
                    )
                  }
                >
                  Disconnect
                </button>
              ) : (
                <button
                  className={stateStyles.button}
                  style={{ marginTop: 0 }}
                  disabled={!oauthConfigured}
                  onClick={() => void startSpotifyOAuth()}
                >
                  Connect Spotify
                </button>
              )}
            </div>
          </section>

          {extension.state === 'present' && auth.state === 'ready' && !auth.auth.signedIn && (
            <section className={`${settingsUi.group} mt-3`}>
              <div className={settingsUi.row}>
                <span className={settingsUi.rowText}>
                  <span>Extension Spotify Bridge</span>
                  <span className={settingsUi.rowDetail}>
                    {!auth.auth.browserSignedIn
                      ? 'Sign in on open.spotify.com to read Canvas & playlists via the extension.'
                      : 'Signed in in browser — connect to enable.'}
                  </span>
                </span>
                <button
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
        </div>
      </div>

      {playlists.isError && !playlists.data && <LoadError error={playlists.error} onRetry={() => void playlists.refetch()} />}
      {!items.length && (oauthPlaylists.isLoading || playlists.isLoading) && <PlainSkeleton />}
      {items.length > 0 && (
        <ul className={`${seeAllGrid} mt-6`}>
          {items.map((item) => (
            <li key={item.id}>
              <SquareLockup item={item} />
            </li>
          ))}
        </ul>
      )}
      {!items.length && oauthConnected && !oauthPlaylists.isLoading && <EmptyState title="No Spotify playlists found" />}
    </>
  );
}
