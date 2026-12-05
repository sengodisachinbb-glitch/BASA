import { openDB, type IDBPDatabase } from 'idb';
import type { Track } from '@/data/music/types';
import { useAppSettings, type AudioQualityTier } from '@/state/appSettings';

export interface OfflineTrackEntry {
  videoId: string;
  track: Track;
  streamPath: string;
  sizeBytes: number;
  cachedAt: number;
  mimeType: string;
}

const OFFLINE_MEDIA_CACHE = 'basa-offline-media-v1';
const DB_NAME = 'basa-offline-db';
const STORE = 'tracks';

let dbPromise: Promise<IDBPDatabase> | null = null;

function db() {
  dbPromise ??= openDB(DB_NAME, 1, {
    upgrade(database) {
      if (!database.objectStoreNames.contains(STORE)) {
        database.createObjectStore(STORE, { keyPath: 'videoId' });
      }
    },
  });
  return dbPromise;
}

export function activeAudioQuality(): AudioQualityTier {
  const settings = useAppSettings.getState();
  const conn = (navigator as Navigator & { connection?: { type?: string } }).connection;
  if (conn?.type === 'cellular') return settings.audioQualityCellular;
  return settings.audioQualityWifi;
}

export function resolveStreamPathForTrack(track: Pick<Track, 'videoId'> & { streamUrl?: string }, quality?: AudioQualityTier): string {
  const q = quality ?? activeAudioQuality();
  if (track.streamUrl) return track.streamUrl;
  if (track.videoId.startsWith('local:')) {
    return `/api/local/stream/${encodeURIComponent(track.videoId.slice(6))}`;
  }
  if (track.videoId.startsWith('src:')) {
    const [srcPart, trackId] = track.videoId.slice(4).split('::');
    if (srcPart && trackId) {
      return `/api/sources/${encodeURIComponent(srcPart)}/stream/${encodeURIComponent(trackId)}?quality=${encodeURIComponent(q)}`;
    }
  }
  if (track.videoId.startsWith('saavn:')) {
    const hq = q === 'LOW' ? '0' : '1';
    return `/api/sources/jiosaavn/stream/${encodeURIComponent(track.videoId.slice(6))}?hq=${hq}`;
  }
  if (track.videoId.startsWith('webdav:')) {
    const rest = track.videoId.slice(7);
    const sep = rest.indexOf(':');
    if (sep > 0) {
      const sourceId = rest.slice(0, sep);
      const b64 = rest.slice(sep + 1).replace(/-/g, '+').replace(/_/g, '/');
      try {
        const href = atob(b64);
        return `/api/sources/webdav/${encodeURIComponent(sourceId)}/stream?href=${encodeURIComponent(href)}`;
      } catch {
        // Fall through
      }
    }
  }
  return `/api/ytmusic/stream/${encodeURIComponent(track.videoId)}?quality=${encodeURIComponent(q)}`;
}

export async function getCachedMediaUrl(videoId: string): Promise<{ url: string; entry: OfflineTrackEntry } | null> {
  try {
    const database = await db();
    const entry = (await database.get(STORE, videoId)) as OfflineTrackEntry | undefined;
    if (!entry) return null;
    const cache = await caches.open(OFFLINE_MEDIA_CACHE);
    const cached = await cache.match(new URL(entry.streamPath, window.location.origin).pathname);
    if (!cached) return null;
    const blob = await cached.blob();
    return { url: URL.createObjectURL(blob), entry };
  } catch {
    return null;
  }
}

export async function cacheTrackOffline(track: Track): Promise<OfflineTrackEntry> {
  const settings = useAppSettings.getState();
  const q: AudioQualityTier =
    settings.downloadQuality === 'LOSSLESS' ? 'LOSSLESS' : settings.downloadQuality === 'HIGH' ? 'HIGH' : 'MEDIUM';
  const streamPath = resolveStreamPathForTrack(track, q);
  const resp = await fetch(streamPath, { credentials: 'include' });
  if (!resp.ok) throw new Error(`Failed to cache audio (HTTP ${resp.status})`);
  const clone = resp.clone();
  const blob = await resp.blob();
  const cache = await caches.open(OFFLINE_MEDIA_CACHE);
  await cache.put(new URL(streamPath, window.location.origin).pathname, clone);

  const entry: OfflineTrackEntry = {
    videoId: track.videoId,
    track,
    streamPath,
    sizeBytes: blob.size,
    cachedAt: Date.now(),
    mimeType: blob.type || 'audio/mp4',
  };
  await (await db()).put(STORE, entry);
  return entry;
}

export async function listOfflineTracks(): Promise<OfflineTrackEntry[]> {
  try {
    const items = (await (await db()).getAll(STORE)) as OfflineTrackEntry[];
    return items.sort((a, b) => b.cachedAt - a.cachedAt);
  } catch {
    return [];
  }
}

export async function removeOfflineTrack(videoId: string): Promise<void> {
  const database = await db();
  const entry = (await database.get(STORE, videoId)) as OfflineTrackEntry | undefined;
  if (entry) {
    try {
      const cache = await caches.open(OFFLINE_MEDIA_CACHE);
      await cache.delete(new URL(entry.streamPath, window.location.origin).pathname);
    } catch {}
    await database.delete(STORE, videoId);
  }
}

export async function clearOfflineCache(): Promise<void> {
  const database = await db();
  await database.clear(STORE);
  await caches.delete(OFFLINE_MEDIA_CACHE);
}
