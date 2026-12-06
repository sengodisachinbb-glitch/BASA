import { Check, Search, Sparkles, X } from 'lucide-react';
import { useState } from 'react';
import { SiSpotify } from 'react-icons/si';
import { useNavigate } from 'react-router';
import type { SpotifyTrack } from '@basa/shared/bridge';
import {
  hasGoogleWritePermission,
  startOAuthConnection,
  useIntegrationsStatus,
} from '@/data/integrations';
import { searchSongs } from '@/data/music/api';
import type { Track } from '@/data/music/types';
import {
  type BulkResolveEntry,
  type CreateImportedPlaylistResult,
  createPlaylistWithVideoIds,
  fetchPublicSpotifyPlaylist,
  IMPORT_LANGUAGES,
  type ImportLanguageChoice,
  type PlaylistPrivacy,
  resolveSpotifyTracksBulk,
} from '@/data/spotify/api';
import { extractSpotifyPlaylistId } from '@/data/spotify/match';
import { formatDuration } from '@/components/music/links';

const PRIVACY_OPTIONS: { value: PlaylistPrivacy; label: string }[] = [
  { value: 'private', label: 'Private' },
  { value: 'unlisted', label: 'Unlisted' },
  { value: 'public', label: 'Public' },
];

export interface ManualMatchDialogProps {
  trackTitle: string;
  trackArtist: string;
  onSelect: (track: Track) => void;
  onClose: () => void;
}

/** Allows manual search & override of ambiguous or unmatched Spotify rows. */
export function ManualMatchDialog({ trackTitle, trackArtist, onSelect, onClose }: ManualMatchDialogProps) {
  const [query, setQuery] = useState(`${trackTitle} ${trackArtist}`.trim());
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<Track[]>([]);
  const [searchedOnce, setSearchedOnce] = useState(false);

  async function runSearch(e?: React.FormEvent) {
    e?.preventDefault();
    if (!query.trim()) return;
    setSearching(true);
    try {
      const hits = await searchSongs(query.trim());
      setResults(hits);
      setSearchedOnce(true);
    } finally {
      setSearching(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-md" role="dialog" aria-modal="true">
      <div className="w-full max-w-lg overflow-hidden rounded-[16px] border border-separator bg-surface shadow-glass">
        <div className="flex items-center justify-between border-b border-separator px-4 py-3">
          <div className="min-w-0">
            <div className="type-title-3-emphasized text-primary truncate">Fix Match: {trackTitle}</div>
            <div className="type-callout text-secondary truncate">{trackArtist || 'Spotify track'}</div>
          </div>
          <button type="button" onClick={onClose} className="rounded-full p-1 text-secondary hover:bg-quinary hover:text-primary" aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <form onSubmit={(e) => void runSearch(e)} className="flex gap-2 border-b border-separator p-3">
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            placeholder="Search songs in BASA..."
            className="min-w-0 flex-1 rounded-[10px] bg-quinary px-3 py-2 type-body text-primary outline-none focus:ring-1 focus:ring-key"
          />
          <button
            type="submit"
            disabled={searching || !query.trim()}
            className="inline-flex items-center gap-1.5 rounded-pill bg-key-bg px-4 py-2 type-callout-emphasized text-white disabled:opacity-50"
          >
            <Search size={14} />
            {searching ? 'Searching…' : 'Search'}
          </button>
        </form>
        <div className="max-h-72 overflow-y-auto divide-y divide-separator">
          {!searchedOnce && !searching && (
            <div className="px-4 py-6 text-center type-callout text-secondary">
              Search YouTube Music to pick the exact track version manually.
            </div>
          )}
          {searchedOnce && !results.length && !searching && (
            <div className="px-4 py-6 text-center type-callout text-secondary">
              No songs matched that search query. Try removing featured artists or brackets.
            </div>
          )}
          {results.map((cand) => (
            <button
              key={cand.videoId}
              type="button"
              onClick={() => {
                onSelect(cand);
                onClose();
              }}
              className="flex w-full items-center gap-3 px-4 py-2.5 text-start hover:bg-quinary"
            >
              {cand.thumbnail ? (
                <img src={cand.thumbnail} alt="" width={40} height={40} className="size-10 flex-none rounded object-cover" />
              ) : (
                <div className="size-10 flex-none rounded bg-quaternary" />
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate type-body text-primary">{cand.title}</div>
                <div className="truncate type-callout text-secondary">
                  {cand.artists.map((a) => a.name).join(', ')}
                  {cand.album?.name ? ` · ${cand.album.name}` : ''}
                </div>
              </div>
              <span className="type-callout tabular-nums text-secondary">{formatDuration(cand.durationSec)}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

interface SpotifyImportPanelProps {
  onDismiss?: () => void;
  initialTracks?: { title: string; owner?: string | null; imageUrl?: string | null; tracks: SpotifyTrack[]; isSnapshot?: boolean } | null;
}

/**
 * Web adaptation of BitChord `SpotifyImportAlert.kt`:
 * - Extracts standard, regional (`/intl-xx/playlist/...`), URI (`spotify:playlist:...`), and 22-char playlist IDs
 * - Supports Automatic, Tamil, Telugu, Kannada, Malayalam, Hindi, English & Custom language preferences
 * - Resolves tracks using `Semaphore(4)` bounded concurrency preserving original order
 * - Saves to YouTube Music (Public/Unlisted/Private with incremental write permission) or IndexedDB `LocalPlaylistStore`
 * - Surfaces unmatched tracks cleanly and allows manual match correction before saving
 */
export function SpotifyImportPanel({ onDismiss, initialTracks = null }: SpotifyImportPanelProps) {
  const navigate = useNavigate();
  const integrations = useIntegrationsStatus();
  const googleConnected = !!integrations.data?.accounts?.google?.connected && !integrations.data.accounts.google.needsReconnect;
  const hasWriteScope = hasGoogleWritePermission(integrations.data);

  const [link, setLink] = useState('');
  const [selectedLanguage, setSelectedLanguage] = useState<ImportLanguageChoice>('Automatic');
  const [customLanguage, setCustomLanguage] = useState('');
  const [destination, setDestination] = useState<'local' | 'youtube'>(googleConnected ? 'youtube' : 'local');
  const [privacy, setPrivacy] = useState<PlaylistPrivacy>('private');
  const [working, setWorking] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Loaded / staged playlist state after matching so user can review & manually fix unmatched tracks before saving or after saving
  const [staged, setStaged] = useState<{
    title: string;
    artworkUrl: string | null;
    entries: BulkResolveEntry[];
    limitationReason: string | null;
    totalCount: number;
    retrievedCount: number;
    saved?: CreateImportedPlaylistResult | null;
  } | null>(null);
  const [editingEntryIndex, setEditingEntryIndex] = useState<number | null>(null);

  const effectiveLanguage =
    selectedLanguage === 'Custom language'
      ? customLanguage.trim() || null
      : selectedLanguage === 'Automatic'
        ? null
        : selectedLanguage;

  async function startPublicImport(e?: React.FormEvent) {
    e?.preventDefault();
    setErrorMsg(null);
    const playlistId = !initialTracks ? extractSpotifyPlaylistId(link) : 'snapshot';
    if (!playlistId) {
      setErrorMsg('Enter a valid Spotify playlist URL, regional URL (/intl-xx/playlist/...), spotify:playlist: URI, or 22-character playlist ID.');
      return;
    }

    setWorking(true);
    setStaged(null);
    try {
      let title = initialTracks?.title ?? 'Imported Spotify Playlist';
      let artworkUrl = initialTracks?.imageUrl ?? null;
      let tracks: SpotifyTrack[] = initialTracks?.tracks ?? [];
      let totalCount = tracks.length;
      let retrievedCount = tracks.length;
      let limitationReason: string | null = null;

      if (!initialTracks) {
        setStatus('Fetching Spotify playlist metadata (no login required)…');
        const fetched = await fetchPublicSpotifyPlaylist(link);
        title = fetched.name;
        artworkUrl = fetched.imageUrl;
        tracks = fetched.tracks;
        totalCount = fetched.totalCount;
        retrievedCount = fetched.retrievedCount;
        limitationReason = fetched.limitationReason;
      }

      setStatus(`Matching 0 of ${tracks.length} tracks (4 concurrent workers)…`);
      const { resolved, unmatched, entries } = await resolveSpotifyTracksBulk(tracks, {
        language: effectiveLanguage,
        concurrency: 4,
        onProgress: (done, total) => setStatus(`Matched ${done} of ${total} tracks…`),
      });

      if (!resolved.length) {
        setStaged({ title, artworkUrl, entries, limitationReason, totalCount, retrievedCount, saved: null });
        setErrorMsg('None of these tracks matched automatically. You can fix individual matches below before saving.');
        setWorking(false);
        return;
      }

      // If no unmatched tracks and user doesn't need YouTube write escalation first, save right away like SpotifyImportAlert
      if (unmatched.length === 0) {
        setStatus(destination === 'youtube' ? 'Creating YouTube playlist…' : 'Saving playlist locally to your BASA library…');
        const saved = await createPlaylistWithVideoIds({
          title,
          description: initialTracks?.isSnapshot
            ? 'Imported from Spotify snapshot file into BASA'
            : 'Imported from public Spotify playlist into BASA',
          artworkUrl,
          privacy,
          preferYouTube: destination === 'youtube' && hasWriteScope,
          tracks: resolved,
        });
        setStaged({ title, artworkUrl, entries, limitationReason, totalCount, retrievedCount, saved });
        setStatus(
          saved.savedLocally
            ? `Saved "${saved.title}" locally (${saved.insertedCount} tracks).`
            : `Created YouTube playlist "${saved.title}" (${saved.insertedCount}/${saved.totalRequested} tracks).`,
        );
      } else {
        setStaged({ title, artworkUrl, entries, limitationReason, totalCount, retrievedCount, saved: null });
        setStatus(
          `Matched ${resolved.length} of ${tracks.length} tracks. Review or fix the ${unmatched.length} unmatched track${unmatched.length === 1 ? '' : 's'} below, then save.`,
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to import Spotify playlist.');
    } finally {
      setWorking(false);
    }
  }

  async function saveStagedPlaylist() {
    if (!staged) return;
    setWorking(true);
    setErrorMsg(null);
    const resolved = staged.entries.map((e) => e.matched).filter((t): t is Track => t !== null);
    if (!resolved.length) {
      setErrorMsg('Resolve at least one track before saving.');
      setWorking(false);
      return;
    }
    try {
      const saved = await createPlaylistWithVideoIds({
        title: staged.title,
        description: initialTracks?.isSnapshot
          ? 'Imported from Spotify snapshot file into BASA'
          : 'Imported from public Spotify playlist into BASA',
        artworkUrl: staged.artworkUrl,
        privacy,
        preferYouTube: destination === 'youtube' && hasWriteScope,
        tracks: resolved,
      });
      setStaged({ ...staged, saved });
      setStatus(
        saved.savedLocally
          ? `Saved "${saved.title}" locally (${saved.insertedCount} tracks).`
          : `Created YouTube playlist "${saved.title}" (${saved.insertedCount}/${saved.totalRequested} tracks).`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save playlist.');
    } finally {
      setWorking(false);
    }
  }

  const editingEntry = editingEntryIndex !== null ? staged?.entries[editingEntryIndex] ?? null : null;
  const resolvedCount = staged ? staged.entries.filter((e) => e.matched).length : 0;
  const unmatchedEntries = staged ? staged.entries.filter((e) => !e.matched) : [];

  return (
    <div className="space-y-4">
      {!staged ? (
        <form onSubmit={(e) => void startPublicImport(e)} className="space-y-4">
          {!initialTracks && (
            <div>
              <label className="block mb-1.5 type-callout text-secondary">
                Spotify Playlist Link, URI, or 22-character ID (no Spotify login or Premium needed)
              </label>
              <input
                value={link}
                onChange={(e) => {
                  setLink(e.currentTarget.value);
                  if (errorMsg) setErrorMsg(null);
                }}
                disabled={working}
                placeholder="https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"
                className="w-full rounded-[10px] border border-separator bg-quinary px-3 py-2 type-body text-primary outline-none focus:border-key"
              />
            </div>
          )}

          <div>
            <div className="mb-1.5 type-callout text-secondary">Language Preference (matching queries & dub filter)</div>
            <div className="flex flex-wrap gap-1.5">
              {IMPORT_LANGUAGES.map((lang) => {
                const selected = lang === selectedLanguage;
                return (
                  <button
                    key={lang}
                    type="button"
                    disabled={working}
                    onClick={() => setSelectedLanguage(lang)}
                    className={`rounded-pill px-3 py-1 type-callout transition-colors ${
                      selected ? 'bg-key-bg text-white font-semibold' : 'bg-quinary text-secondary hover:text-primary'
                    }`}
                  >
                    {lang}
                  </button>
                );
              })}
            </div>
            {selectedLanguage === 'Custom language' && (
              <input
                value={customLanguage}
                onChange={(e) => setCustomLanguage(e.currentTarget.value)}
                disabled={working}
                placeholder="Type language name (e.g. Japanese, Korean, Spanish)..."
                className="mt-2 w-full rounded-[10px] border border-separator bg-quinary px-3 py-1.5 type-body text-primary outline-none focus:border-key"
              />
            )}
          </div>

          <div className="space-y-2 rounded-[10px] bg-quinary p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="type-callout text-secondary">Save Destination</span>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  disabled={working}
                  onClick={() => setDestination('youtube')}
                  className={`rounded-pill px-3 py-1 type-callout ${
                    destination === 'youtube' ? 'bg-key-bg text-white font-semibold' : 'bg-quaternary text-secondary'
                  }`}
                >
                  YouTube Music
                </button>
                <button
                  type="button"
                  disabled={working}
                  onClick={() => setDestination('local')}
                  className={`rounded-pill px-3 py-1 type-callout ${
                    destination === 'local' ? 'bg-key-bg text-white font-semibold' : 'bg-quaternary text-secondary'
                  }`}
                >
                  Save Locally (Device)
                </button>
              </div>
            </div>

            {destination === 'youtube' && (
              <>
                <div className="flex items-center gap-1.5 pt-1">
                  {PRIVACY_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={working}
                      onClick={() => setPrivacy(opt.value)}
                      className={`flex-1 rounded-pill py-1 type-callout ${
                        privacy === opt.value ? 'bg-key-bg text-white font-semibold' : 'bg-quaternary text-secondary'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                {!googleConnected ? (
                  <p className="type-callout text-secondary">
                    No Google account connected — playlist will automatically save to your BASA local device library unless you connect Google first.
                  </p>
                ) : !hasWriteScope ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <span className="type-callout text-amber-300">
                      YouTube playlist creation requires write permission (otherwise saved locally).
                    </span>
                    <button
                      type="button"
                      onClick={() => void startOAuthConnection('google', window.location.pathname, { write: true })}
                      className="rounded-pill bg-key-bg px-3 py-1 type-callout-emphasized text-white"
                    >
                      Grant Write Permission
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>

          {status && <p className="type-callout text-primary">{status}</p>}
          {errorMsg && <p className="type-callout text-red-400">{errorMsg}</p>}

          <div className="flex flex-wrap justify-end gap-2">
            {onDismiss && (
              <button
                type="button"
                disabled={working}
                onClick={onDismiss}
                className="rounded-pill border border-separator px-4 py-1.5 type-callout text-secondary hover:text-primary"
              >
                Cancel
              </button>
            )}
            <button
              type="submit"
              disabled={working || (!initialTracks && !link.trim())}
              className="inline-flex items-center gap-1.5 rounded-pill bg-key-bg px-5 py-1.5 type-callout-emphasized text-white disabled:opacity-45"
            >
              <Sparkles size={14} />
              {working ? 'Importing…' : 'Import Playlist'}
            </button>
          </div>
        </form>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="type-title-3-emphasized text-primary">{staged.title}</h3>
              <p className="type-callout text-secondary">
                {resolvedCount} of {staged.entries.length} tracks matched in original order
                {unmatchedEntries.length ? ` · ${unmatchedEntries.length} unmatched` : ''}
              </p>
            </div>
            {staged.saved && (
              <button
                type="button"
                onClick={() => {
                  onDismiss?.();
                  void navigate(`/playlist/${encodeURIComponent(staged.saved!.browseId)}`);
                }}
                className="inline-flex items-center gap-1 rounded-pill bg-key-bg px-4 py-1.5 type-callout-emphasized text-white"
              >
                <Check size={14} /> Open Playlist
              </button>
            )}
          </div>

          {staged.limitationReason && (
            <div className="rounded-[10px] border border-amber-500/35 bg-amber-500/10 p-3 type-callout text-amber-200">
              Retrieved {staged.retrievedCount} of {staged.totalCount} tracks: {staged.limitationReason}
            </div>
          )}

          {staged.saved?.fallbackReason && (
            <div className="rounded-[10px] border border-amber-500/35 bg-amber-500/10 p-3 type-callout text-amber-200">
              YouTube playlist creation fallback ({staged.saved.fallbackReason}) — saved locally in BASA (`{staged.saved.browseId}`) without losing tracks.
            </div>
          )}

          {status && <p className="type-callout text-primary">{status}</p>}
          {errorMsg && <p className="type-callout text-red-400">{errorMsg}</p>}

          {unmatchedEntries.length > 0 && (
            <div className="rounded-[10px] border border-separator bg-quinary">
              <div className="border-b border-separator px-3 py-2 type-callout-emphasized text-secondary">
                Unmatched Tracks ({unmatchedEntries.length}) — click Fix Match to assign manually
              </div>
              <div className="max-h-56 overflow-y-auto divide-y divide-separator">
                {unmatchedEntries.map((entry) => (
                  <div key={`${entry.index}-${entry.source.id}`} className="flex items-center justify-between gap-3 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate type-body text-primary">{entry.source.title}</div>
                      <div className="truncate type-callout text-secondary">{entry.source.artist}</div>
                    </div>
                    {!staged.saved && (
                      <button
                        type="button"
                        onClick={() => setEditingEntryIndex(entry.index)}
                        className="flex-none rounded-pill bg-quaternary px-3 py-1 type-callout-emphasized text-primary hover:bg-key-bg hover:text-white"
                      >
                        Fix Match
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setStaged(null);
                setStatus(null);
                setErrorMsg(null);
              }}
              className="rounded-pill border border-separator px-4 py-1.5 type-callout text-secondary hover:text-primary"
            >
              Import Another
            </button>
            {!staged.saved && (
              <button
                type="button"
                disabled={working || resolvedCount === 0}
                onClick={() => void saveStagedPlaylist()}
                className="rounded-pill bg-key-bg px-5 py-1.5 type-callout-emphasized text-white disabled:opacity-45"
              >
                {working ? 'Saving…' : `Save ${resolvedCount} Matched Tracks`}
              </button>
            )}
          </div>
        </div>
      )}

      {editingEntry && (
        <ManualMatchDialog
          trackTitle={editingEntry.source.title}
          trackArtist={editingEntry.source.artist}
          onClose={() => setEditingEntryIndex(null)}
          onSelect={(song) => {
            if (!staged) return;
            const next = staged.entries.map((e) => (e.index === editingEntry.index ? { ...e, matched: song } : e));
            setStaged({ ...staged, entries: next });
            setErrorMsg(null);
          }}
        />
      )}
    </div>
  );
}

/** Standalone modal dialog equivalent of `SpotifyImportAlert.kt` triggered from Library. */
export function SpotifyImportModal({ onClose }: { onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-md" role="dialog" aria-modal="true">
      <div className="w-full max-w-xl overflow-hidden rounded-[18px] border border-separator bg-surface shadow-glass">
        <div className="flex items-center justify-between border-b border-separator px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <span className="grid size-7 place-items-center rounded-[7px] bg-[#1ed760] text-white">
              <SiSpotify size={16} />
            </span>
            <h2 className="type-title-3-emphasized text-primary">Import Spotify Playlist</h2>
          </div>
          <button type="button" onClick={onClose} className="rounded-full p-1 text-secondary hover:bg-quinary hover:text-primary" aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="max-h-[80vh] overflow-y-auto p-5">
          <SpotifyImportPanel onDismiss={onClose} />
        </div>
      </div>
    </div>
  );
}
