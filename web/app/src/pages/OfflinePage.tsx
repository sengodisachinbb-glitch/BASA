import { useCallback, useEffect, useMemo, useState } from 'react';
import { HardDriveDownload, Play, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { Artwork } from '@/components/music/Artwork';
import { playList } from '@/components/music/play';
import { clearOfflineCache, listOfflineTracks, removeOfflineTrack, type OfflineTrackEntry } from '@/lib/offlineCache';
import { useAppSettings } from '@/state/appSettings';
import { settingsUi } from './settingsStyles';

export default function OfflinePage() {
  const cacheLimitMb = useAppSettings((s) => s.audioCacheLimitMb);
  const [entries, setEntries] = useState<OfflineTrackEntry[]>([]);

  const load = useCallback(async () => {
    setEntries(await listOfflineTracks());
  }, []);

  useEffect(() => {
    void load();
    const onChanged = () => void load();
    window.addEventListener('basa:offline-changed', onChanged);
    return () => window.removeEventListener('basa:offline-changed', onChanged);
  }, [load]);

  const totalMb = useMemo(() => {
    const bytes = entries.reduce((sum, e) => sum + (e.sizeBytes || 0), 0);
    return (bytes / (1024 * 1024)).toFixed(1);
  }, [entries]);

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Offline Cache & Downloads" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <div className={settingsUi.controlRow}>
            <div className="flex items-center gap-2.5">
              <HardDriveDownload size={18} className="text-key" />
              <div>
                <div className="type-body-emphasized text-primary">Stored in Browser CacheStorage + IndexedDB</div>
                <div className="type-callout text-secondary">
                  {entries.length} track(s) · {totalMb} MB used of {cacheLimitMb} MB limit
                </div>
              </div>
            </div>
            {entries.length > 0 && (
              <button
                onClick={() => void clearOfflineCache().then(load)}
                className="rounded-pill bg-red/15 px-3.5 py-1.5 type-callout-emphasized text-red"
              >
                Clear All
              </button>
            )}
          </div>
        </section>

        <h2 className={settingsUi.sectionHeader}>Available Offline</h2>
        <section className={settingsUi.group}>
          {entries.length === 0 ? (
            <p className="p-4 type-callout text-secondary">
              No tracks saved offline yet. Open any track’s options menu (•••) and click "Save Offline (Cache)" to cache it cleanly for offline playback.
            </p>
          ) : (
            entries.map((item, idx) => (
              <div key={item.videoId} className={settingsUi.row}>
                <button
                  onClick={() =>
                    playList(
                      entries.map((e) => e.track),
                      idx,
                      { source: { title: 'Offline Library', type: 'queue' } },
                    )
                  }
                  className="flex min-w-0 flex-1 items-center gap-3 text-start"
                >
                  <Artwork src={item.track.thumbnail} displayWidth={40} radius="var(--radius-artwork-small)" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate type-body-emphasized text-primary">{item.track.title}</div>
                    <div className="truncate type-callout text-secondary">
                      {item.track.artists.map((a) => a.name).join(', ')} · {(item.sizeBytes / (1024 * 1024)).toFixed(1)} MB
                    </div>
                  </div>
                  <Play size={14} className="text-key" />
                </button>
                <button
                  onClick={() => void removeOfflineTrack(item.videoId).then(load)}
                  className="p-1.5 text-tertiary hover:text-red"
                  aria-label={`Remove ${item.track.title} from offline cache`}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))
          )}
        </section>
      </div>
    </div>
  );
}
