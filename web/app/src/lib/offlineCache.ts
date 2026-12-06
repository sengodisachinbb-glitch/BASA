import { openDB, type IDBPDatabase } from 'idb';
import type { Track } from '@/data/music/types';
import { useAppSettings, type AudioQualityTier } from '@/state/appSettings';
import { apiUrl, getSessionToken } from './runtimeUrls';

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
  if (track.videoId.startsWith('src:')) {
    const [srcPart, trackId] = track.videoId.slice(4).split('::');
    if (srcPart && trackId) {
      return apiUrl(`/api/sources/${encodeURIComponent(srcPart)}/stream/${encodeURIComponent(trackId)}?quality=${encodeURIComponent(q)}`);
    }
  }
  if (track.videoId.startsWith('saavn:')) {
    const hq = q === 'LOW' ? '0' : '1';
    return apiUrl(`/api/sources/jiosaavn/stream/${encodeURIComponent(track.videoId.slice(6))}?hq=${hq}`);
  }
  if (track.videoId.startsWith('webdav:')) {
    const rest = track.videoId.slice(7);
    const sep = rest.indexOf(':');
    if (sep > 0) {
      const sourceId = rest.slice(0, sep);
      const b64 = rest.slice(sep + 1).replace(/-/g, '+').replace(/_/g, '/');
      try {
        const href = atob(b64);
        return apiUrl(`/api/sources/webdav/${encodeURIComponent(sourceId)}/stream?href=${encodeURIComponent(href)}`);
      } catch {
        // Fall through
      }
    }
  }
  return apiUrl(`/api/ytmusic/stream/${encodeURIComponent(track.videoId)}?quality=${encodeURIComponent(q)}`);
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

const OFFLINE_CHUNK_BYTES = 1024 * 1024; // Bounded Range chunks bypass YouTube single-GET speed throttling (ChunkedDataSource.kt)

async function fetchChunkedOfflineAudio(streamPath: string): Promise<{ blob: Blob; mimeType: string }> {
  const url = apiUrl(streamPath);
  const token = getSessionToken();
  const buildHeaders = (range: string): Record<string, string> =>
    token ? { Authorization: `Bearer ${token}`, Range: range } : { Range: range };
  const first = await fetch(url, {
    credentials: 'include',
    headers: buildHeaders(`bytes=0-${OFFLINE_CHUNK_BYTES - 1}`),
  });
  if (!first.ok && first.status !== 206) {
    throw new Error(`Failed to cache audio (HTTP ${first.status})`);
  }
  const mimeType = first.headers.get('content-type') || 'audio/mp4';
  const cr = first.headers.get('content-range');
  const m = cr ? /^bytes \d+-\d+\/(\d+)$/i.exec(cr.trim()) : null;

  if (first.status !== 206 || !m) {
    const blob = await first.blob();
    return { blob, mimeType: blob.type || mimeType };
  }

  const totalBytes = Number(m[1]);
  const chunks: ArrayBuffer[] = [await first.arrayBuffer()];
  let offset = chunks[0]!.byteLength;

  while (offset < totalBytes) {
    const end = Math.min(totalBytes - 1, offset + OFFLINE_CHUNK_BYTES - 1);
    const part = await fetch(url, {
      credentials: 'include',
      headers: buildHeaders(`bytes=${offset}-${end}`),
    });
    if (!part.ok && part.status !== 206) {
      throw new Error(`Failed to cache chunk at ${offset} (HTTP ${part.status})`);
    }
    const buf = await part.arrayBuffer();
    if (buf.byteLength === 0) break;
    chunks.push(buf);
    offset += buf.byteLength;
  }

  return { blob: new Blob(chunks, { type: mimeType }), mimeType };
}

function emitOfflineChanged() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('basa:offline-changed'));
}

export async function cacheTrackOffline(track: Track): Promise<OfflineTrackEntry> {
  const settings = useAppSettings.getState();
  const q: AudioQualityTier =
    settings.downloadQuality === 'LOSSLESS' ? 'LOSSLESS' : settings.downloadQuality === 'HIGH' ? 'HIGH' : 'MEDIUM';
  const streamPath = resolveStreamPathForTrack(track, q);
  const { blob, mimeType } = await fetchChunkedOfflineAudio(streamPath);
  const cache = await caches.open(OFFLINE_MEDIA_CACHE);
  await cache.put(
    new URL(streamPath, window.location.origin).pathname,
    new Response(blob, { status: 200, headers: { 'Content-Type': mimeType } }),
  );

  const entry: OfflineTrackEntry = {
    videoId: track.videoId,
    track,
    streamPath,
    sizeBytes: blob.size,
    cachedAt: Date.now(),
    mimeType,
  };
  await (await db()).put(STORE, entry);
  emitOfflineChanged();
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
    emitOfflineChanged();
  }
}

export async function clearOfflineCache(): Promise<void> {
  const database = await db();
  await database.clear(STORE);
  await caches.delete(OFFLINE_MEDIA_CACHE);
  emitOfflineChanged();
}
