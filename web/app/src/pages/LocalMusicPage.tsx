import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen, FolderUp, Music, Play, Shuffle, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { Artwork } from '@/components/music/Artwork';
import { formatDuration } from '@/components/music/links';
import { playList, shuffleList } from '@/components/music/play';
import type { Track } from '@/data/music/types';
import {
  addLocalFiles,
  clearLocalTracks,
  listLocalTracks,
  removeLocalTrack,
  type LocalTrackRecord,
} from '@/lib/localLibrary';
import { useAppSettings } from '@/state/appSettings';
import { settingsUi } from './settingsStyles';

type LocalTab = 'songs' | 'artists' | 'albums';

function formatQualityTag(t: LocalTrackRecord): string {
  if (t.lossless) {
    const bits = t.bitDepth ? `${t.bitDepth}-bit/` : '';
    const rate = t.sampleRateHz ? `${(t.sampleRateHz / 1000).toFixed(1).replace(/\.0$/, '')}kHz ` : '';
    const hiRes = (t.bitDepth ?? 0) > 16 || (t.sampleRateHz ?? 0) > 48000;
    return `${hiRes ? 'Hi-Res Lossless' : 'Lossless'} · ${bits}${rate}${t.codec}`.trim();
  }
  return [t.codec, t.bitrateKbps ? `${t.bitrateKbps} kbps` : null].filter(Boolean).join(' · ');
}

export default function LocalMusicPage() {
  const filterNonMusic = useAppSettings((s) => s.filterNonMusicAudio);
  const setSetting = useAppSettings((s) => s.setSetting);

  const [tracks, setTracks] = useState<LocalTrackRecord[]>([]);
  const [tab, setTab] = useState<LocalTab>('songs');
  const [scanning, setScanning] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);

  const loadLocal = useCallback(async () => {
    setTracks(await listLocalTracks(filterNonMusic));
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
        index: t.trackNumber,
        plays: null,
      })),
    [tracks],
  );

  const artistGroups = useMemo(() => {
    const map = new Map<string, LocalTrackRecord[]>();
    for (const t of tracks) {
      const list = map.get(t.artist) ?? [];
      list.push(t);
      map.set(t.artist, list);
    }
    return [...map.entries()];
  }, [tracks]);

  const albumGroups = useMemo(() => {
    const map = new Map<string, LocalTrackRecord[]>();
    for (const t of tracks) {
      const key = t.album || 'Singles & Loose Files';
      const list = map.get(key) ?? [];
      list.push(t);
      map.set(key, list);
    }
    return [...map.entries()];
  }, [tracks]);

  async function importFiles(files: FileList | File[] | null) {
    const list = files ? Array.from(files) : [];
    if (list.length === 0) return;
    setScanning(true);
    setStatus(`Indexing ${list.length} device file(s) locally in IndexedDB…`);
    try {
      const added = await addLocalFiles(list);
      setStatus(`Indexed ${added.length} local file(s) on this device (no files uploaded to server).`);
      await loadLocal();
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Local scan failed');
    } finally {
      setScanning(false);
    }
  }

  async function removeTrack(id: string) {
    await removeLocalTrack(id);
    setTracks((prev) => prev.filter((t) => t.id !== id));
  }

  async function clearAll() {
    await clearLocalTracks();
    setTracks([]);
    setStatus('Cleared device-local IndexedDB library.');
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
              void importFiles(e.dataTransfer.files);
            }}
            className="flex flex-col items-center gap-2 rounded-[12px] border border-dashed border-separator p-6 text-center"
          >
            <FolderUp size={26} className="text-key" />
            <div className="type-body-emphasized text-primary">Drop FLAC, ALAC, WAV, M4A, MP3, or OPUS files here</div>
            <div className="type-callout text-secondary">
              Stored privately in your browser’s IndexedDB and played directly on your device — BASA never uploads or hosts local audio on any server.
            </div>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept="audio/*,.flac,.alac,.m4a,.mp3,.wav,.opus,.ogg,.aac"
              className="hidden"
              onChange={(e) => void importFiles(e.currentTarget.files)}
            />
            <input
              ref={folderRef}
              type="file"
              multiple
              {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
              className="hidden"
              onChange={(e) => void importFiles(e.currentTarget.files)}
            />
            <div className="mt-1 flex flex-wrap justify-center gap-2">
              <button
                disabled={scanning}
                onClick={() => inputRef.current?.click()}
                className="rounded-pill bg-key-bg px-4 py-1.5 type-callout-emphasized text-white disabled:opacity-40"
              >
                {scanning ? 'Indexing Tags…' : 'Choose Audio Files'}
              </button>
              <button
                disabled={scanning}
                onClick={() => folderRef.current?.click()}
                className="flex items-center gap-1.5 rounded-pill bg-quinary px-4 py-1.5 type-callout-emphasized text-primary disabled:opacity-40"
              >
                <FolderOpen size={14} /> Choose Folder
              </button>
            </div>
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
                <button onClick={() => void clearAll()} className="rounded-pill bg-red/15 px-3 py-1.5 type-callout text-red">
                  Clear
                </button>
              </>
            )}
          </div>
        </div>

        <section className={settingsUi.group}>
          {tracks.length === 0 ? (
            <p className="p-4 type-callout text-secondary">
              No device-local tracks indexed yet (or toggle "Hide clips &lt; 30s" off to show short files).
            </p>
          ) : tab === 'songs' ? (
            tracks.map((t, idx) => (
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
                      {t.artist} {t.album ? `· ${t.album}` : ''} · {formatQualityTag(t)}
                    </div>
                  </div>
                  <span className="type-callout tabular-nums text-secondary">{formatDuration(t.durationSec)}</span>
                </button>
                <button onClick={() => void removeTrack(t.id)} className="p-1.5 text-tertiary hover:text-red" aria-label={`Remove ${t.title}`}>
                  <Trash2 size={15} />
                </button>
              </div>
            ))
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
