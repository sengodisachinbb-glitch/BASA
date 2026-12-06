import { openDB, type IDBPDatabase } from 'idb';
import { parseBlob } from 'music-metadata';

export interface LocalTrackRecord {
  id: string;
  videoId: string;
  fileName: string;
  title: string;
  artist: string;
  album: string | null;
  albumArtist: string | null;
  trackNumber: number | null;
  discNumber: number | null;
  year: number | null;
  genre: string | null;
  durationSec: number | null;
  bitrateKbps: number | null;
  sampleRateHz: number | null;
  bitDepth: number | null;
  channels: number;
  codec: string;
  container: string;
  lossless: boolean;
  mimeType: string;
  sizeBytes: number;
  artworkUrl: string | null;
  embeddedLyrics: string | null;
  addedAt: number;
}

interface StoredBlobRecord {
  id: string;
  blob: Blob;
}

const DB_NAME = 'basa-local-library-v1';
const META_STORE = 'tracks';
const BLOB_STORE = 'blobs';

const MIME_BY_EXT: Record<string, string> = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  wav: 'audio/wav',
  webm: 'audio/webm',
  alac: 'audio/mp4',
};

const LOSSLESS_CODEC_RE = /flac|alac|pcm|lpcm|wav|aiff|dsd/i;

let dbPromise: Promise<IDBPDatabase> | null = null;

function db(): Promise<IDBPDatabase> {
  dbPromise ??= openDB(DB_NAME, 1, {
    upgrade(database) {
      if (!database.objectStoreNames.contains(META_STORE)) {
        database.createObjectStore(META_STORE, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(BLOB_STORE)) {
        database.createObjectStore(BLOB_STORE, { keyPath: 'id' });
      }
    },
  });
  return dbPromise;
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 12);
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isAudioFile(file: File): boolean {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return file.type.startsWith('audio/') || Boolean(MIME_BY_EXT[ext]);
}

async function probeElementDuration(blob: Blob): Promise<number | null> {
  if (typeof document === 'undefined') return null;
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise<number | null>((resolve) => {
      const el = document.createElement('audio');
      el.preload = 'metadata';
      const done = (val: number | null) => {
        el.src = '';
        resolve(val);
      };
      const t = window.setTimeout(() => done(null), 2500);
      el.onloadedmetadata = () => {
        window.clearTimeout(t);
        done(Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration) : null);
      };
      el.onerror = () => {
        window.clearTimeout(t);
        done(null);
      };
      el.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function bytesToDataUrl(bytes: Uint8Array, mime: string): Promise<string | null> {
  if (bytes.byteLength > 2 * 1024 * 1024) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    reader.readAsDataURL(new Blob([copy], { type: mime || 'image/jpeg' }));
  });
}

export async function addLocalFiles(files: File[]): Promise<LocalTrackRecord[]> {
  const database = await db();
  const existing = (await database.getAll(META_STORE)) as LocalTrackRecord[];
  const existingKey = new Set(existing.map((r) => `${r.fileName}::${r.sizeBytes}`));
  const added: LocalTrackRecord[] = [];

  for (const file of files) {
    if (!isAudioFile(file)) continue;
    const dedupe = `${file.name}::${file.size}`;
    if (existingKey.has(dedupe)) continue;
    existingKey.add(dedupe);

    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    const fallbackTitle = file.name.replace(/\.[^.]+$/, '') || 'Unknown Track';

    let title = fallbackTitle;
    let artist = 'Unknown Artist';
    let album: string | null = null;
    let albumArtist: string | null = null;
    let trackNumber: number | null = null;
    let discNumber: number | null = null;
    let year: number | null = null;
    let genre: string | null = null;
    let durationSec: number | null = null;
    let bitrateKbps: number | null = null;
    let sampleRateHz: number | null = null;
    let bitDepth: number | null = null;
    let channels = 2;
    let codec = ext ? ext.toUpperCase() : 'Audio';
    let container = ext ? ext.toUpperCase() : 'Audio';
    let lossless = ext === 'flac' || ext === 'alac' || ext === 'wav';
    let artworkUrl: string | null = null;
    let embeddedLyrics: string | null = null;

    try {
      const meta = await parseBlob(file, { duration: true });
      const { common, format } = meta;
      if (common.title?.trim()) title = common.title.trim();
      if (common.artist?.trim()) artist = common.artist.trim();
      else if (Array.isArray(common.artists) && common.artists.length) artist = common.artists.join(', ');
      if (common.album?.trim()) album = common.album.trim();
      if (common.albumartist?.trim()) albumArtist = common.albumartist.trim();
      if (typeof common.track?.no === 'number') trackNumber = common.track.no;
      if (typeof common.disk?.no === 'number') discNumber = common.disk.no;
      if (typeof common.year === 'number') year = common.year;
      if (Array.isArray(common.genre) && common.genre[0]) genre = common.genre[0];
      if (typeof format.duration === 'number' && Number.isFinite(format.duration)) {
        durationSec = Math.round(format.duration);
      }
      if (typeof format.bitrate === 'number' && Number.isFinite(format.bitrate)) {
        bitrateKbps = Math.round(format.bitrate / 1000);
      }
      if (typeof format.sampleRate === 'number' && Number.isFinite(format.sampleRate)) {
        sampleRateHz = format.sampleRate;
      }
      if (typeof format.bitsPerSample === 'number' && Number.isFinite(format.bitsPerSample)) {
        bitDepth = format.bitsPerSample;
      }
      if (typeof format.numberOfChannels === 'number' && Number.isFinite(format.numberOfChannels)) {
        channels = format.numberOfChannels;
      }
      if (format.codec) codec = format.codec;
      if (format.container) container = format.container;
      lossless = Boolean(format.lossless) || LOSSLESS_CODEC_RE.test(codec) || ext === 'flac' || ext === 'alac' || ext === 'wav';

      const pic = common.picture?.[0];
      if (pic?.data) {
        artworkUrl = await bytesToDataUrl(pic.data, pic.format || 'image/jpeg');
      }
      const lyr = common.lyrics?.[0];
      if (lyr?.syncText?.length) {
        embeddedLyrics = lyr.syncText
          .map((s) => {
            const ms = s.timestamp ?? 0;
            const m = String(Math.floor(ms / 60000)).padStart(2, '0');
            const sec = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
            const cs = String(Math.floor((ms % 1000) / 10)).padStart(2, '0');
            return `[${m}:${sec}.${cs}] ${s.text}`;
          })
          .join('\n');
      } else if (lyr?.text?.trim()) {
        embeddedLyrics = lyr.text.trim();
      }
    } catch {
      // Fallback to element metadata probe below
    }

    if (durationSec === null) {
      durationSec = await probeElementDuration(file);
    }

    const id = makeId();
    const record: LocalTrackRecord = {
      id,
      videoId: `local:${id}`,
      fileName: file.name,
      title,
      artist,
      album,
      albumArtist,
      trackNumber,
      discNumber,
      year,
      genre,
      durationSec,
      bitrateKbps,
      sampleRateHz,
      bitDepth,
      channels,
      codec,
      container,
      lossless,
      mimeType: file.type || MIME_BY_EXT[ext] || 'audio/mpeg',
      sizeBytes: file.size,
      artworkUrl,
      embeddedLyrics,
      addedAt: Date.now(),
    };

    const tx = database.transaction([META_STORE, BLOB_STORE], 'readwrite');
    await tx.objectStore(META_STORE).put(record);
    await tx.objectStore(BLOB_STORE).put({ id, blob: file } satisfies StoredBlobRecord);
    await tx.done;
    added.push(record);
  }

  return added;
}

export async function listLocalTracks(filterNonMusic = true): Promise<LocalTrackRecord[]> {
  const database = await db();
  const rows = (await database.getAll(META_STORE)) as LocalTrackRecord[];
  const filtered = filterNonMusic ? rows.filter((r) => r.durationSec === null || r.durationSec >= 30) : rows;
  return filtered.sort((a, b) => b.addedAt - a.addedAt);
}

export async function getLocalTrackRecord(localId: string): Promise<LocalTrackRecord | null> {
  const database = await db();
  return ((await database.get(META_STORE, localId)) as LocalTrackRecord | undefined) ?? null;
}

export async function getLocalTrackBlob(localId: string): Promise<Blob | null> {
  const database = await db();
  const blobEntry = (await database.get(BLOB_STORE, localId)) as StoredBlobRecord | undefined;
  return blobEntry?.blob ?? null;
}

export async function getLocalTrackPlayback(localId: string): Promise<{ url: string; blob: Blob; record: LocalTrackRecord } | null> {
  const database = await db();
  const record = (await database.get(META_STORE, localId)) as LocalTrackRecord | undefined;
  const blobEntry = (await database.get(BLOB_STORE, localId)) as StoredBlobRecord | undefined;
  if (!record || !blobEntry?.blob) return null;
  return {
    url: URL.createObjectURL(blobEntry.blob),
    blob: blobEntry.blob,
    record,
  };
}

export async function removeLocalTrack(localId: string): Promise<void> {
  const database = await db();
  const tx = database.transaction([META_STORE, BLOB_STORE], 'readwrite');
  await tx.objectStore(META_STORE).delete(localId);
  await tx.objectStore(BLOB_STORE).delete(localId);
  await tx.done;
}

export async function clearLocalTracks(): Promise<void> {
  const database = await db();
  const tx = database.transaction([META_STORE, BLOB_STORE], 'readwrite');
  await tx.objectStore(META_STORE).clear();
  await tx.objectStore(BLOB_STORE).clear();
  await tx.done;
}
