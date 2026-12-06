import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { all, one, run } from '../db/database.js';

function safeJsonParse(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeTrackInput(track) {
  if (!track || typeof track !== 'object') return null;
  const videoId = typeof track.videoId === 'string' ? track.videoId.trim() : '';
  const title = typeof track.title === 'string' ? track.title.trim() : '';
  if (!videoId || !title) return null;
  return {
    videoId: videoId.slice(0, 180),
    title: title.slice(0, 300),
    artists: Array.isArray(track.artists)
      ? track.artists.map((a) => ({ name: String(a?.name || '').slice(0, 160), id: a?.id ? String(a.id) : null })).filter((a) => a.name)
      : track.artist
        ? [{ name: String(track.artist).slice(0, 160), id: null }]
        : [],
    album: track.album && typeof track.album === 'object' ? { name: String(track.album.name || ''), id: track.album.id ?? null } : null,
    durationSec: typeof track.durationSec === 'number' && Number.isFinite(track.durationSec) ? track.durationSec : null,
    explicit: !!track.explicit,
    thumbnail: typeof track.thumbnail === 'string' ? track.thumbnail : null,
    index: null,
    plays: track.plays ?? null,
    sourceKind: track.sourceKind || 'youtube',
    sourceId: track.sourceId || null,
    streamUrl: track.streamUrl || null,
  };
}

export function createLibraryRouter() {
  const router = Router();

  // ---- Playlists --------------------------------------------------------------

  router.get('/playlists', async (req, res) => {
    const rows = await all(
      `SELECT p.*, (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id) AS track_count
       FROM playlists p WHERE p.user_id = ?
       ORDER BY p.is_pinned DESC, p.updated_at DESC`,
      [req.user.id],
    );
    const playlists = rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      artworkUrl: r.artwork_url,
      isPinned: !!r.is_pinned,
      sourceType: r.source_type,
      externalId: r.external_id,
      trackCount: Number(r.track_count || 0),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
    res.json({ playlists });
  });

  router.post('/playlists', async (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 160) : '';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim().slice(0, 1000) : '';
    const artworkUrl = typeof req.body?.artworkUrl === 'string' ? req.body.artworkUrl.trim().slice(0, 1000) : null;
    const sourceType = ['local', 'spotify', 'youtube'].includes(req.body?.sourceType) ? req.body.sourceType : 'local';
    const externalId = typeof req.body?.externalId === 'string' && req.body.externalId.trim() ? req.body.externalId.trim().slice(0, 180) : null;
    const tracks = Array.isArray(req.body?.tracks) ? req.body.tracks.map(normalizeTrackInput).filter(Boolean) : [];
    if (!title) {
      return res.status(400).json({ error: 'invalid_title', message: 'Playlist title is required' });
    }
    if (sourceType !== 'local' && externalId) {
      const existingPl = await one(
        'SELECT * FROM playlists WHERE user_id = ? AND source_type = ? AND external_id = ?',
        [req.user.id, sourceType, externalId],
      );
      if (existingPl) {
        return res.status(200).json({
          playlist: {
            id: existingPl.id,
            title: existingPl.title,
            description: existingPl.description,
            artworkUrl: existingPl.artwork_url,
            isPinned: !!existingPl.is_pinned,
            sourceType: existingPl.source_type,
            externalId: existingPl.external_id,
            trackCount: tracks.length,
            createdAt: existingPl.created_at,
            updatedAt: existingPl.updated_at,
          },
          deduplicated: true,
        });
      }
    }
    const id = `pl-${uuidv4().slice(0, 12)}`;
    const now = Date.now();
    const cover = artworkUrl || tracks[0]?.thumbnail || null;
    await run(
      `INSERT INTO playlists (id, user_id, title, description, artwork_url, is_pinned, source_type, external_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      [id, req.user.id, title, description, cover, sourceType, externalId, now, now],
    );
    const seen = new Set();
    let pos = 0;
    for (const t of tracks) {
      if (seen.has(t.videoId)) continue;
      seen.add(t.videoId);
      await run(
        'INSERT INTO playlist_tracks (id, playlist_id, position, video_id, track_json, added_at) VALUES (?, ?, ?, ?, ?, ?)',
        [uuidv4(), id, pos++, t.videoId, JSON.stringify(t), now],
      );
    }
    res.status(201).json({
      playlist: {
        id,
        title,
        description,
        artworkUrl: cover,
        isPinned: false,
        sourceType,
        externalId,
        trackCount: pos,
        createdAt: now,
        updatedAt: now,
      },
    });
  });

  // Upsert & refresh an imported external playlist (Spotify / YouTube) cleanly without duplicating playlists
  router.post('/playlists/sync', async (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 160) : '';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim().slice(0, 1000) : '';
    const artworkUrl = typeof req.body?.artworkUrl === 'string' ? req.body.artworkUrl.trim().slice(0, 1000) : null;
    const sourceType = req.body?.sourceType === 'spotify' ? 'spotify' : req.body?.sourceType === 'youtube' ? 'youtube' : null;
    const externalId = typeof req.body?.externalId === 'string' ? req.body.externalId.trim().slice(0, 180) : '';
    const tracks = Array.isArray(req.body?.tracks) ? req.body.tracks.map(normalizeTrackInput).filter(Boolean) : [];
    if (!title || !sourceType || !externalId) {
      return res.status(400).json({ error: 'invalid_sync_payload', message: 'title, sourceType, and externalId are required' });
    }
    const existing = await one(
      'SELECT * FROM playlists WHERE user_id = ? AND source_type = ? AND external_id = ?',
      [req.user.id, sourceType, externalId],
    );
    const now = Date.now();
    const cover = artworkUrl || tracks[0]?.thumbnail || existing?.artwork_url || null;
    const id = existing ? existing.id : `pl-${uuidv4().slice(0, 12)}`;
    if (existing) {
      await run(
        'UPDATE playlists SET title = ?, description = ?, artwork_url = ?, updated_at = ? WHERE id = ? AND user_id = ?',
        [title, description, cover, now, id, req.user.id],
      );
      await run('DELETE FROM playlist_tracks WHERE playlist_id = ?', [id]);
    } else {
      await run(
        `INSERT INTO playlists (id, user_id, title, description, artwork_url, is_pinned, source_type, external_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        [id, req.user.id, title, description, cover, sourceType, externalId, now, now],
      );
    }
    const seen = new Set();
    let pos = 0;
    for (const t of tracks) {
      if (seen.has(t.videoId)) continue;
      seen.add(t.videoId);
      await run(
        'INSERT INTO playlist_tracks (id, playlist_id, position, video_id, track_json, added_at) VALUES (?, ?, ?, ?, ?, ?)',
        [uuidv4(), id, pos++, t.videoId, JSON.stringify(t), now],
      );
    }
    res.status(existing ? 200 : 201).json({
      ok: true,
      created: !existing,
      updated: !!existing,
      syncedCount: pos,
      playlist: {
        id,
        title,
        description,
        artworkUrl: cover,
        isPinned: existing ? !!existing.is_pinned : false,
        sourceType,
        externalId,
        trackCount: pos,
        createdAt: existing ? existing.created_at : now,
        updatedAt: now,
      },
    });
  });

  router.get('/playlists/:id', async (req, res) => {
    const row = await one('SELECT * FROM playlists WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'Playlist not found' });
    const trackRows = await all(
      'SELECT id, position, track_json, added_at FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC, added_at ASC',
      [row.id],
    );
    const tracks = trackRows.map((tr) => {
      const parsed = safeJsonParse(tr.track_json, null);
      return parsed ? { ...parsed, playlistEntryId: tr.id, addedAt: tr.added_at } : null;
    }).filter(Boolean);
    res.json({
      playlist: {
        id: row.id,
        title: row.title,
        description: row.description,
        artworkUrl: row.artwork_url || tracks[0]?.thumbnail || null,
        isPinned: !!row.is_pinned,
        sourceType: row.source_type,
        externalId: row.external_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        tracks,
      },
    });
  });

  router.patch('/playlists/:id', async (req, res) => {
    const row = await one('SELECT * FROM playlists WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'Playlist not found' });
    const title = typeof req.body?.title === 'string' && req.body.title.trim() ? req.body.title.trim().slice(0, 160) : row.title;
    const description =
      typeof req.body?.description === 'string' ? req.body.description.trim().slice(0, 1000) : row.description;
    const isPinned = typeof req.body?.isPinned === 'boolean' ? (req.body.isPinned ? 1 : 0) : row.is_pinned;
    const now = Date.now();
    await run('UPDATE playlists SET title = ?, description = ?, is_pinned = ?, updated_at = ? WHERE id = ? AND user_id = ?', [
      title,
      description,
      isPinned,
      now,
      row.id,
      req.user.id,
    ]);
    res.json({ ok: true, id: row.id, title, description, isPinned: !!isPinned, updatedAt: now });
  });

  router.delete('/playlists/:id', async (req, res) => {
    await run('DELETE FROM playlist_tracks WHERE playlist_id = ?', [req.params.id]);
    await run('DELETE FROM playlists WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    res.json({ ok: true });
  });

  router.post('/playlists/:id/tracks', async (req, res) => {
    const row = await one('SELECT * FROM playlists WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'Playlist not found' });
    const list = Array.isArray(req.body?.tracks)
      ? req.body.tracks
      : req.body?.track
        ? [req.body.track]
        : req.body?.videoId
          ? [req.body]
          : [];
    const normalized = list.map(normalizeTrackInput).filter(Boolean);
    if (!normalized.length) return res.status(400).json({ error: 'invalid_track', message: 'Valid track is required' });

    const existing = await all('SELECT video_id, position FROM playlist_tracks WHERE playlist_id = ? ORDER BY position DESC', [row.id]);
    const existingIds = new Set(existing.map((e) => e.video_id));
    let nextPos = existing[0] ? Number(existing[0].position) + 1 : 0;
    const now = Date.now();
    let added = 0;

    for (const t of normalized) {
      if (existingIds.has(t.videoId)) continue;
      existingIds.add(t.videoId);
      await run(
        'INSERT INTO playlist_tracks (id, playlist_id, position, video_id, track_json, added_at) VALUES (?, ?, ?, ?, ?, ?)',
        [uuidv4(), row.id, nextPos++, t.videoId, JSON.stringify(t), now],
      );
      added++;
    }
    if (!row.artwork_url && normalized[0]?.thumbnail) {
      await run('UPDATE playlists SET artwork_url = ?, updated_at = ? WHERE id = ?', [normalized[0].thumbnail, now, row.id]);
    } else {
      await run('UPDATE playlists SET updated_at = ? WHERE id = ?', [now, row.id]);
    }
    res.json({ ok: true, added });
  });

  router.delete('/playlists/:id/tracks/:entryId', async (req, res) => {
    const row = await one('SELECT id FROM playlists WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'Playlist not found' });
    await run('DELETE FROM playlist_tracks WHERE playlist_id = ? AND (id = ? OR video_id = ?)', [
      row.id,
      req.params.entryId,
      req.params.entryId,
    ]);
    await run('UPDATE playlists SET updated_at = ? WHERE id = ?', [Date.now(), row.id]);
    res.json({ ok: true });
  });

  router.put('/playlists/:id/reorder', async (req, res) => {
    const row = await one('SELECT id FROM playlists WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'Playlist not found' });
    const incoming = Array.isArray(req.body?.entryIds)
      ? req.body.entryIds
      : Array.isArray(req.body?.orderedVideoIds)
        ? req.body.orderedVideoIds
        : [];
    const current = await all('SELECT id, video_id, position FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC', [row.id]);
    let pos = 0;
    const seen = new Set();
    for (const token of incoming) {
      const match = current.find((c) => !seen.has(c.id) && (c.id === token || c.video_id === token));
      if (match) {
        seen.add(match.id);
        await run('UPDATE playlist_tracks SET position = ? WHERE id = ? AND playlist_id = ?', [pos++, match.id, row.id]);
      }
    }
    for (const c of current) {
      if (!seen.has(c.id)) {
        await run('UPDATE playlist_tracks SET position = ? WHERE id = ? AND playlist_id = ?', [pos++, c.id, row.id]);
      }
    }
    await run('UPDATE playlists SET updated_at = ? WHERE id = ?', [Date.now(), row.id]);
    res.json({ ok: true });
  });

  // ---- Liked Songs ------------------------------------------------------------

  router.get('/likes', async (req, res) => {
    const rows = await all('SELECT video_id, track_json, liked_at FROM liked_tracks WHERE user_id = ? ORDER BY liked_at DESC', [
      req.user.id,
    ]);
    const tracks = rows.map((r) => ({ ...safeJsonParse(r.track_json, { videoId: r.video_id }), likedAt: r.liked_at }));
    res.json({ tracks, likedIds: rows.map((r) => r.video_id) });
  });

  router.post('/likes', async (req, res) => {
    const liked = req.body?.liked !== false;
    const videoId = typeof req.body?.videoId === 'string' ? req.body.videoId.trim() : req.body?.track?.videoId;
    if (!videoId) return res.status(400).json({ error: 'invalid_video_id', message: 'videoId is required' });
    if (!liked) {
      await run('DELETE FROM liked_tracks WHERE user_id = ? AND video_id = ?', [req.user.id, videoId]);
      return res.json({ ok: true, videoId, liked: false });
    }
    const track = normalizeTrackInput(req.body?.track || { videoId, title: req.body?.title || videoId }) || {
      videoId,
      title: videoId,
      artists: [],
      album: null,
      durationSec: null,
      explicit: false,
      thumbnail: null,
      index: null,
      plays: null,
    };
    const now = Date.now();
    await run(
      `INSERT INTO liked_tracks (user_id, video_id, track_json, liked_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, video_id) DO UPDATE SET track_json = excluded.track_json, liked_at = excluded.liked_at`,
      [req.user.id, videoId, JSON.stringify(track), now],
    );
    res.json({ ok: true, videoId, liked: true });
  });

  router.post('/likes/batch', async (req, res) => {
    const rawTracks = Array.isArray(req.body?.tracks) ? req.body.tracks : [];
    const normalized = rawTracks.map(normalizeTrackInput).filter(Boolean);
    if (!normalized.length) return res.json({ ok: true, added: 0 });
    const now = Date.now();
    let added = 0;
    for (let i = 0; i < normalized.length; i++) {
      const track = normalized[i];
      const existing = await one('SELECT video_id FROM liked_tracks WHERE user_id = ? AND video_id = ?', [req.user.id, track.videoId]);
      if (existing) continue;
      await run(
        'INSERT INTO liked_tracks (user_id, video_id, track_json, liked_at) VALUES (?, ?, ?, ?)',
        [req.user.id, track.videoId, JSON.stringify(track), now - i],
      );
      added++;
    }
    res.json({ ok: true, added, totalInput: normalized.length });
  });

  // ---- Saved Collections (Albums / External Playlists) ------------------------

  router.get('/collections', async (req, res) => {
    const rows = await all(
      'SELECT collection_id, kind, item_json, saved_at FROM saved_collections WHERE user_id = ? ORDER BY saved_at DESC',
      [req.user.id],
    );
    const items = rows.map((r) => ({
      ...safeJsonParse(r.item_json, { id: r.collection_id }),
      kind: r.kind,
      savedAt: r.saved_at,
    }));
    res.json({ items });
  });

  router.post('/collections', async (req, res) => {
    const saved = req.body?.saved !== false;
    const collectionId = typeof req.body?.collectionId === 'string' ? req.body.collectionId.trim() : '';
    const kind = req.body?.kind === 'album' ? 'album' : 'playlist';
    if (!collectionId) return res.status(400).json({ error: 'invalid_id', message: 'collectionId is required' });
    if (!saved) {
      await run('DELETE FROM saved_collections WHERE user_id = ? AND collection_id = ?', [req.user.id, collectionId]);
      return res.json({ ok: true, collectionId, saved: false });
    }
    const item = req.body?.item && typeof req.body.item === 'object' ? req.body.item : { id: collectionId, title: collectionId };
    await run(
      `INSERT INTO saved_collections (user_id, collection_id, kind, item_json, saved_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, collection_id) DO UPDATE SET item_json = excluded.item_json, saved_at = excluded.saved_at`,
      [req.user.id, collectionId, kind, JSON.stringify(item), Date.now()],
    );
    res.json({ ok: true, collectionId, saved: true });
  });

  return router;
}
