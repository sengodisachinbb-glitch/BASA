import { openDB, type IDBPDatabase } from 'idb';
import type { Track } from '@/data/music/types';

export const LOCAL_PLAYLIST_BROWSE_PREFIX = 'local:playlist:';

export interface LocalSavedPlaylist {
  /** Base ID, matching `LocalPlaylistStore.kt`'s `sp_local_<timestamp>` format. */
  id: string;
  /** Stable browse identifier, equivalent to `local:playlist:sp_local_<timestamp>`. */
  browseId: string;
  title: string;
  description: string;
  artworkUrl: string | null;
  tracks: Track[];
  sourceType: 'spotify' | 'youtube' | 'local';
  externalId: string | null;
  createdAt: number;
  updatedAt: number;
}

const DB_NAME = 'basa-local-playlists-v1';
const STORE = 'playlists';

// Fallback memory store when running in environments without IndexedDB (e.g. Node unit tests)
const memoryStore = new Map<string, LocalSavedPlaylist>();

let dbPromise: Promise<IDBPDatabase> | null = null;

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function getDb(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('updatedAt', 'updatedAt');
        }
      },
    });
  }
  return dbPromise;
}

export function isLocalPlaylistBrowseId(idOrBrowseId: string | null | undefined): boolean {
  if (!idOrBrowseId) return false;
  return idOrBrowseId.startsWith(LOCAL_PLAYLIST_BROWSE_PREFIX) || idOrBrowseId.startsWith('sp_local_');
}

export function stripLocalPlaylistPrefix(idOrBrowseId: string): string {
  return idOrBrowseId.replace(/^local:playlist:/, '').replace(/^VL/, '').trim();
}

export const LocalPlaylistStore = {
  async listPlaylists(): Promise<LocalSavedPlaylist[]> {
    if (!hasIndexedDb()) {
      return [...memoryStore.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    }
    try {
      const db = await getDb();
      const rows = (await db.getAll(STORE)) as LocalSavedPlaylist[];
      return rows.sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [...memoryStore.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    }
  },

  async getPlaylist(idOrBrowseId: string): Promise<LocalSavedPlaylist | null> {
    const cleanId = stripLocalPlaylistPrefix(idOrBrowseId);
    if (!cleanId) return null;
    if (!hasIndexedDb()) {
      return memoryStore.get(cleanId) ?? null;
    }
    try {
      const db = await getDb();
      const found = (await db.get(STORE, cleanId)) as LocalSavedPlaylist | undefined;
      return found ?? null;
    } catch {
      return memoryStore.get(cleanId) ?? null;
    }
  },

  async savePlaylist({
    title,
    tracks,
    artworkUrl = null,
    description = 'Saved locally on this device',
    sourceType = 'spotify',
    externalId = null,
  }: {
    title: string;
    tracks: Track[];
    artworkUrl?: string | null;
    description?: string;
    sourceType?: 'spotify' | 'youtube' | 'local';
    externalId?: string | null;
  }): Promise<LocalSavedPlaylist> {
    const now = Date.now();
    // Ensure uniqueness if called twice within the same millisecond
    let id = `sp_local_${now}`;
    const existing = await this.getPlaylist(id);
    if (existing) {
      id = `sp_local_${now}_${Math.floor(Math.random() * 1000)}`;
    }
    const cleanTracks = tracks.filter((t) => t.videoId && !t.videoId.startsWith('sp:') && !t.videoId.startsWith('sp-miss:'));
    const entry: LocalSavedPlaylist = {
      id,
      browseId: `${LOCAL_PLAYLIST_BROWSE_PREFIX}${id}`,
      title: title.trim() || 'Imported Playlist',
      description,
      artworkUrl: artworkUrl || cleanTracks[0]?.thumbnail || null,
      tracks: cleanTracks,
      sourceType,
      externalId,
      createdAt: now,
      updatedAt: now,
    };
    memoryStore.set(entry.id, entry);
    if (hasIndexedDb()) {
      try {
        const db = await getDb();
        await db.put(STORE, entry);
      } catch {
        // Ignore IDB failure when falling back cleanly
      }
    }
    return entry;
  },

  async renamePlaylist(idOrBrowseId: string, newTitle: string, newDescription?: string): Promise<LocalSavedPlaylist | null> {
    const existing = await this.getPlaylist(idOrBrowseId);
    if (!existing) return null;
    const updated: LocalSavedPlaylist = {
      ...existing,
      title: newTitle.trim() || existing.title,
      ...(typeof newDescription === 'string' ? { description: newDescription.trim() } : {}),
      updatedAt: Date.now(),
    };
    memoryStore.set(updated.id, updated);
    if (hasIndexedDb()) {
      try {
        const db = await getDb();
        await db.put(STORE, updated);
      } catch {}
    }
    return updated;
  },

  async updateTracks(idOrBrowseId: string, tracks: Track[]): Promise<LocalSavedPlaylist | null> {
    const existing = await this.getPlaylist(idOrBrowseId);
    if (!existing) return null;
    const updated: LocalSavedPlaylist = {
      ...existing,
      tracks,
      artworkUrl: existing.artworkUrl || tracks[0]?.thumbnail || null,
      updatedAt: Date.now(),
    };
    memoryStore.set(updated.id, updated);
    if (hasIndexedDb()) {
      try {
        const db = await getDb();
        await db.put(STORE, updated);
      } catch {}
    }
    return updated;
  },

  async deletePlaylist(idOrBrowseId: string): Promise<void> {
    const cleanId = stripLocalPlaylistPrefix(idOrBrowseId);
    memoryStore.delete(cleanId);
    if (hasIndexedDb()) {
      try {
        const db = await getDb();
        await db.delete(STORE, cleanId);
      } catch {}
    }
  },
};
