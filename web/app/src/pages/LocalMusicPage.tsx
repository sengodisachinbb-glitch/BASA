import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderUp, Music, Play, Shuffle, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { Artwork } from '@/components/music/Artwork';
import { formatDuration } from '@/components/music/links';
import { playList, shuffleList } from '@/components/music/play';
import type { Track } from '@/data/music/types';
import { apiFetch } from '@/lib/apiClient';
import { useAppSettings } from '@/state/appSettings';
import { settingsUi } from './settingsStyles';

interface LocalTrackItem {
  id: string;
  videoId: string;
  title: string;
  artist: string;
  album: string | null;
  durationSec: number | null;
  mimeType: string;
  bitrate: number | null;
  sampleRate: number | null;
  bitDepth: number | null;
  artworkUrl: string | null;
  sizeBytes: number;
}

type LocalTab = 'songs' | 'artists' | 'albums';

export default function LocalMusicPage() {
  const filterNonMusic = useAppSettings((s) => s.filterNonMusicAudio);
  const setSetting = useAppSettings((s) => s.setSetting);

  const [tracks, setTracks] = useState<LocalTrackItem[]>([]);
  const [tab, setTab] = useState<LocalTab>('songs');
  const [uploading, setUploading] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const loadLocal = useCallback(async () => {
    const res = await apiFetch<{ tracks: LocalTrackItem[] }>(`/api/local?filterNonMusic=${filterNonMusic ? 'true' : 'false'}`);
    setTracks(res.tracks);
  }, [filterNonMusic]);

  useEffect(() => {
    void loadLocal();
  }, [loadLocal]);

  const playable = useMemo<Track[]>(
    () =>
      tracks.map((t) => ({
        videoId: t.videoId,
        title: t.title,
        artists: [{ name: t.artist, id: null }],
        album: t.album ? { name: t.album, id: null } : null,
        durationSec: t.durationSec,
        explicit: false,
        thumbnail: t.artworkUrl,
        index: null,
        plays: null,
      })),
    [tracks],
  );

  const artistGroups = useMemo(() => {
    const map = new Map<string, LocalTrackItem[]>();
    for (const t of tracks) {
      const list = map.get(t.artist) ?? [];
      list.push(t);
      map.set(t.artist, list);
    }
    return [...map.entries()];
  }, [tracks]);

  const albumGroups = useMemo(() => {
    const map = new Map<string, LocalTrackItem[]>();
    for (const t of tracks) {
      const key = t.album || 'Singles & Loose Files';
      const list = map.get(key) ?? [];
      list.push(t);
      map.set(key, list);
    }
    return [...map.entries()];
  }, [tracks]);

  async function uploadFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    setStatus(`Uploading ${files.length} file(s) & scanning ID3/FLAC tags…`);
    try {
      const fd = new FormData();
      Array.from(files).forEach((f) => fd.append('files', f));
      const resp = await fetch('/api/local/upload', { method: 'POST', credentials: 'include', body: fd });
      if (!resp.ok) throw new Error(`Upload failed (${resp.status})`);
      const json = (await resp.json()) as { tracks?: LocalTrackItem[] };
      setStatus(`Added ${json.tracks?.length ?? 0} local audio file(s).`);
      await loadLocal();
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
    }
  }

  async function removeTrack(id: string) {
    await apiFetch(`/api/local/${encodeURIComponent(id)}`, { method: 'DELETE' });
    setTracks((prev) => prev.filter((t) => t.id !== id));
  }

  const context = { source: { title: 'Local Audio Library', type: 'playlist' as const, id: 'local' } };

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Local Music Files" />
      <div className={settingsUi.body}>
        <section className={`${settingsUi.group} p-4`}>
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void uploadFiles(e.dataTransfer.files);
            }}
            className="flex flex-col items-center gap-2 rounded-[12px] border border-dashed border-separator p-6 text-center"
          >
            <FolderUp size={26} className="text-key" />
            <div className="type-body-emphasized text-primary">Drop FLAC, ALAC, WAV, M4A, MP3, or OPUS files here</div>
            <div className="type-callout text-secondary">BASA extracts title, artist, album, embedded cover art, sample rate, and bitrate automatically.</div>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept="audio/*,.flac,.alac,.m4a,.mp3,.wav,.opus,.ogg,.aac"
              className="hidden"
              onChange={(e) => void uploadFiles(e.currentTarget.files)}
            />
            <button
              disabled={uploading}
              onClick={() => inputRef.current?.click()}
              className="mt-1 rounded-pill bg-key-bg px-4 py-1.5 type-callout-emphasized text-white disabled:opacity-40"
            >
              {uploading ? 'Scanning Tags…' : 'Choose Audio Files'}
            </button>
            {status && <p className="type-callout text-key">{status}</p>}
          </div>
        </section>

        <div className="mt-4 mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex gap-1.5 rounded-[10px] bg-quinary p-1">
            {(['songs', 'artists', 'albums'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className="rounded-[7px] px-3 py-1 type-callout-emphasized capitalize text-secondary data-[active=true]:bg-surface data-[active=true]:text-primary"
                data-active={tab === t}
              >
                {t}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <label className="flex items-center gap-2 type-callout text-secondary">
              <input
                type="checkbox"
                className="h-4 w-4 accent-[#fa2d48]"
                checked={filterNonMusic}
                onChange={(e) => setSetting('filterNonMusicAudio', e.currentTarget.checked)}
              />
              Hide clips &lt; 30s
            </label>
            {playable.length > 0 && (
              <>
                <button onClick={() => playList(playable, 0, context)} className="flex items-center gap-1 rounded-pill bg-key-bg px-3.5 py-1.5 type-callout-emphasized text-white">
                  <Play size={13} /> Play
                </button>
                <button onClick={() => shuffleList(playable, context)} className="flex items-center gap-1 rounded-pill bg-quinary px-3.5 py-1.5 type-callout-emphasized text-primary">
                  <Shuffle size={13} /> Shuffle
                </button>
              </>
            )}
          </div>
        </div>

        <section className={settingsUi.group}>
          {tracks.length === 0 ? (
            <p className="p-4 type-callout text-secondary">No local tracks uploaded yet (or toggle "Hide clips &lt; 30s" off to show short files).</p>
          ) : tab === 'songs' ? (
            tracks.map((t, idx) => {
              const isLossless = /flac|alac|wav/i.test(t.mimeType);
              return (
                <div key={t.id} className={settingsUi.row}>
                  <button onClick={() => playList(playable, idx, context)} className="flex min-w-0 flex-1 items-center gap-3 text-start">
                    {t.artworkUrl ? (
                      <Artwork src={t.artworkUrl} displayWidth={36} radius="var(--radius-artwork-small)" />
                    ) : (
                      <div className="grid size-9 shrink-0 place-items-center rounded-[8px] bg-quinary text-key">
                        <Music size={16} />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate type-body-emphasized text-primary">{t.title}</div>
                      <div className="truncate type-callout text-secondary">
                        {t.artist} {t.album ? `· ${t.album}` : ''}
                        {isLossless ? ' · LOSSLESS' : t.bitrate ? ` · ${t.bitrate}kbps` : ''}
                      </div>
                    </div>
                    <span className="type-callout tabular-nums text-secondary">{formatDuration(t.durationSec)}</span>
                  </button>
                  <button onClick={() => void removeTrack(t.id)} className="p-1.5 text-tertiary hover:text-red" aria-label={`Delete ${t.title}`}>
                    <Trash2 size={15} />
                  </button>
                </div>
              );
            })
          ) : tab === 'artists' ? (
            artistGroups.map(([artist, items]) => (
              <button
                key={artist}
                onClick={() => {
                  const subset = playable.filter((_, i) => tracks[i]?.artist === artist);
                  if (subset.length) playList(subset, 0, { source: { title: artist, type: 'playlist', id: 'local' } });
                }}
                className={`${settingsUi.row} w-full text-start hover:bg-tracklist-hover`}
              >
                <div className="min-w-0 flex-1 type-body-emphasized text-primary">{artist}</div>
                <span className="type-callout text-secondary">{items.length} songs</span>
              </button>
            ))
          ) : (
            albumGroups.map(([album, items]) => (
              <button
                key={album}
                onClick={() => {
                  const subset = playable.filter((_, i) => (tracks[i]?.album || 'Singles & Loose Files') === album);
                  if (subset.length) playList(subset, 0, { source: { title: album, type: 'playlist', id: 'local' } });
                }}
                className={`${settingsUi.row} w-full text-start hover:bg-tracklist-hover`}
              >
                <div className="min-w-0 flex-1 type-body-emphasized text-primary">{album}</div>
                <span className="type-callout text-secondary">{items.length} songs</span>
              </button>
            ))
          )}
        </section>
      </div>
    </div>
  );
}
