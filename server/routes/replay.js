import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { all, run } from '../db/database.js';

function periodStartMs(period) {
  const now = new Date();
  switch (String(period || 'THIS_MONTH').toUpperCase()) {
    case 'THIS_WEEK': {
      const d = new Date(now);
      const day = d.getDay();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - day);
      return d.getTime();
    }
    case 'THIS_MONTH':
      return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    case 'THIS_YEAR':
      return new Date(now.getFullYear(), 0, 1).getTime();
    case 'ALL_TIME':
    default:
      return 0;
  }
}

export function createReplayRouter() {
  const router = Router();

  // Matches ListeningRecorder.kt: counts play if listened >= min(max(30s, dur/2), 240s)
  router.post('/event', async (req, res) => {
    const videoId = typeof req.body?.videoId === 'string' ? req.body.videoId.trim() : '';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const artist = typeof req.body?.artist === 'string' ? req.body.artist.trim() : 'Unknown Artist';
    const album = typeof req.body?.album === 'string' ? req.body.album.trim() : null;
    const artworkUrl = typeof req.body?.artworkUrl === 'string' ? req.body.artworkUrl.trim() : null;
    const durationMs = Math.max(0, Number(req.body?.durationMs) || 0);
    const listenedMs = Math.max(0, Number(req.body?.listenedMs) || 0);
    const sourceKind = typeof req.body?.sourceKind === 'string' ? req.body.sourceKind.trim() : 'youtube';
    const genres = Array.isArray(req.body?.genres) ? req.body.genres.map(String).slice(0, 8) : [];
    const startedAt = Number(req.body?.startedAt) || Date.now();

    if (!videoId || !title) {
      return res.status(400).json({ error: 'invalid_event', message: 'videoId and title are required' });
    }
    const minPlayThresholdMs = durationMs > 0 ? Math.min(Math.max(30_000, Math.round(durationMs / 2)), 240_000) : 30_000;
    const completed = listenedMs >= minPlayThresholdMs || req.body?.completed === true ? 1 : 0;

    const id = uuidv4();
    await run(
      `INSERT INTO listening_history
       (id, user_id, video_id, title, artist, album, artwork_url, duration_ms, listened_ms, source_kind, genres_json, completed, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, req.user.id, videoId, title, artist, album, artworkUrl, durationMs, listenedMs, sourceKind, JSON.stringify(genres), completed, startedAt],
    );
    res.status(201).json({ ok: true, id, countedAsPlay: completed === 1 });
  });

  router.get('/history', async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 80));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const rows = await all(
      `SELECT id, video_id, title, artist, album, artwork_url, duration_ms, listened_ms, source_kind, genres_json, completed, started_at
       FROM listening_history
       WHERE user_id = ?
       ORDER BY started_at DESC
       LIMIT ? OFFSET ?`,
      [req.user.id, limit, offset],
    );
    res.json({
      items: rows.map((r) => ({
        id: r.id,
        videoId: r.video_id,
        title: r.title,
        artist: r.artist,
        album: r.album,
        artworkUrl: r.artwork_url,
        durationMs: r.duration_ms,
        listenedMs: r.listened_ms,
        sourceKind: r.source_kind,
        genres: (() => { try { return JSON.parse(r.genres_json); } catch { return []; } })(),
        completed: !!r.completed,
        startedAt: r.started_at,
      })),
    });
  });

  router.delete('/history/:id', async (req, res) => {
    await run('DELETE FROM listening_history WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    res.json({ ok: true });
  });

  router.get('/summary', async (req, res) => {
    const period = String(req.query.period || 'THIS_MONTH').toUpperCase();
    const startMs = periodStartMs(period);
    const rows = await all(
      `SELECT video_id, title, artist, album, artwork_url, listened_ms, completed, genres_json, started_at
       FROM listening_history
       WHERE user_id = ? AND started_at >= ?
       ORDER BY started_at DESC`,
      [req.user.id, startMs],
    );

    const trackMap = new Map();
    const artistMap = new Map();
    const albumMap = new Map();
    const genreMap = new Map();
    const hourBuckets = Array.from({ length: 24 }, () => 0);
    const daySet = new Set();
    let totalMs = 0;
    let totalPlays = 0;

    for (const r of rows) {
      const ms = Math.max(0, Number(r.listened_ms) || 0);
      totalMs += ms;
      const playInc = r.completed ? 1 : 0;
      totalPlays += playInc;

      const dt = new Date(Number(r.started_at) || Date.now());
      hourBuckets[dt.getHours()] += ms;
      daySet.add(dt.toISOString().slice(0, 10));

      const t = trackMap.get(r.video_id) || {
        videoId: r.video_id,
        title: r.title,
        artist: r.artist,
        album: r.album,
        artworkUrl: r.artwork_url,
        plays: 0,
        listenedMs: 0,
      };
      t.plays += playInc;
      t.listenedMs += ms;
      if (!t.artworkUrl && r.artwork_url) t.artworkUrl = r.artwork_url;
      trackMap.set(r.video_id, t);

      for (const rawArtist of String(r.artist || '').split(',').map((s) => s.trim()).filter(Boolean)) {
        const a = artistMap.get(rawArtist) || { name: rawArtist, plays: 0, listenedMs: 0, artworkUrl: r.artwork_url };
        a.plays += playInc;
        a.listenedMs += ms;
        if (!a.artworkUrl && r.artwork_url) a.artworkUrl = r.artwork_url;
        artistMap.set(rawArtist, a);
      }

      if (r.album) {
        const al = albumMap.get(r.album) || { name: r.album, artist: r.artist, artworkUrl: r.artwork_url, plays: 0, listenedMs: 0 };
        al.plays += playInc;
        al.listenedMs += ms;
        if (!al.artworkUrl && r.artwork_url) al.artworkUrl = r.artwork_url;
        albumMap.set(r.album, al);
      }

      let genres = [];
      try {
        genres = JSON.parse(r.genres_json || '[]');
      } catch {
        genres = [];
      }
      for (const g of genres) {
        if (!g) continue;
        const ge = genreMap.get(g) || { name: g, plays: 0, listenedMs: 0 };
        ge.plays += playInc;
        ge.listenedMs += ms;
        genreMap.set(g, ge);
      }
    }

    const byTimeThenPlays = (a, b) => b.listenedMs - a.listenedMs || b.plays - a.plays;
    const peakHour = hourBuckets.reduce((bestIdx, val, idx, arr) => (val > arr[bestIdx] ? idx : bestIdx), 0);

    res.json({
      period,
      totalMinutes: Math.round(totalMs / 60000),
      totalPlays,
      uniqueTracks: trackMap.size,
      uniqueArtists: artistMap.size,
      uniqueAlbums: albumMap.size,
      activeDays: daySet.size,
      peakHour,
      hourlyDistributionMs: hourBuckets,
      topTracks: [...trackMap.values()].sort(byTimeThenPlays).slice(0, 10),
      topArtists: [...artistMap.values()].sort(byTimeThenPlays).slice(0, 10),
      topAlbums: [...albumMap.values()].sort(byTimeThenPlays).slice(0, 10),
      topGenres: [...genreMap.values()].sort(byTimeThenPlays).slice(0, 8),
    });
  });

  // Phone Backup.kt compatible export
  router.get('/backup', async (req, res) => {
    const prefsRows = await all('SELECT pref_key, pref_value_json FROM user_preferences WHERE user_id = ?', [req.user.id]);
    const playlistsRows = await all('SELECT * FROM playlists WHERE user_id = ?', [req.user.id]);
    const playlistTracks = await all(
      `SELECT pt.* FROM playlist_tracks pt JOIN playlists p ON p.id = pt.playlist_id WHERE p.user_id = ? ORDER BY pt.position ASC`,
      [req.user.id],
    );
    const likesRows = await all('SELECT video_id, track_json, liked_at FROM liked_tracks WHERE user_id = ?', [req.user.id]);
    const historyRows = await all(
      'SELECT video_id, title, artist, album, artwork_url, duration_ms, listened_ms, source_kind, genres_json, completed, started_at FROM listening_history WHERE user_id = ? ORDER BY started_at DESC LIMIT 5000',
      [req.user.id],
    );

    const prefs = {};
    for (const r of prefsRows) {
      try { prefs[r.pref_key] = JSON.parse(r.pref_value_json); } catch {}
    }

    res.json({
      app: 'BASA',
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      preferences: prefs,
      playlists: playlistsRows.map((p) => ({
        id: p.id,
        title: p.title,
        description: p.description,
        isPinned: !!p.is_pinned,
        tracks: playlistTracks
          .filter((pt) => pt.playlist_id === p.id)
          .map((pt) => { try { return JSON.parse(pt.track_json); } catch { return null; } })
          .filter(Boolean),
      })),
      likes: likesRows.map((l) => ({
        videoId: l.video_id,
        likedAt: l.liked_at,
        track: (() => { try { return JSON.parse(l.track_json); } catch { return null; } })(),
      })),
      listeningHistory: historyRows.map((h) => ({
        videoId: h.video_id,
        title: h.title,
        artist: h.artist,
        album: h.album,
        artworkUrl: h.artwork_url,
        durationMs: h.duration_ms,
        listenedMs: h.listened_ms,
        sourceKind: h.source_kind,
        completed: !!h.completed,
        startedAt: h.started_at,
      })),
    });
  });

  // Imports BASA web backup OR Android/BitChord Backup.kt archive (ignoring secret keys automatically)
  router.post('/backup/import', async (req, res) => {
    const data = req.body;
    if (!data || typeof data !== 'object') {
      return res.status(400).json({ error: 'invalid_backup', message: 'Invalid backup JSON object' });
    }
    const now = Date.now();
    let importedHistory = 0;
    let importedPlaylists = 0;
    let importedLikes = 0;

    if (data.preferences && typeof data.preferences === 'object') {
      const EXCLUDE = new Set(['lastfm_key', 'lastfm_secret', 'listenbrainz_token', 'discord_token', 'spotify_sp_dc']);
      for (const [k, v] of Object.entries(data.preferences)) {
        if (EXCLUDE.has(k) || v === undefined) continue;
        await run(
          `INSERT INTO user_preferences (user_id, pref_key, pref_value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, pref_key) DO UPDATE SET pref_value_json = excluded.pref_value_json, updated_at = excluded.updated_at`,
          [req.user.id, k.slice(0, 120), JSON.stringify(v), now],
        );
      }
    }

    if (Array.isArray(data.playlists)) {
      for (const pl of data.playlists) {
        if (!pl?.title) continue;
        const plId = `pl-${uuidv4().slice(0, 12)}`;
        await run(
          `INSERT INTO playlists (id, user_id, title, description, artwork_url, is_pinned, source_type, external_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, ?, 'imported', NULL, ?, ?)`,
          [plId, req.user.id, String(pl.title).slice(0, 160), String(pl.description || '').slice(0, 1000), pl.isPinned ? 1 : 0, now, now],
        );
        if (Array.isArray(pl.tracks)) {
          let pos = 0;
          for (const t of pl.tracks) {
            if (!t?.videoId) continue;
            await run(
              'INSERT INTO playlist_tracks (id, playlist_id, position, video_id, track_json, added_at) VALUES (?, ?, ?, ?, ?, ?)',
              [uuidv4(), plId, pos++, String(t.videoId), JSON.stringify(t), now],
            );
          }
        }
        importedPlaylists++;
      }
    }

    if (Array.isArray(data.likes)) {
      for (const l of data.likes) {
        if (!l?.videoId) continue;
        await run(
          `INSERT INTO liked_tracks (user_id, video_id, track_json, liked_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, video_id) DO NOTHING`,
          [req.user.id, String(l.videoId), JSON.stringify(l.track || { videoId: l.videoId, title: l.videoId }), Number(l.likedAt) || now],
        );
        importedLikes++;
      }
    }

    // Handle both BASA Web flat history array AND Backup.kt stats buckets
    if (Array.isArray(data.listeningHistory)) {
      for (const h of data.listeningHistory.slice(0, 5000)) {
        if (!h?.videoId || !h?.title) continue;
        await run(
          `INSERT INTO listening_history
           (id, user_id, video_id, title, artist, album, artwork_url, duration_ms, listened_ms, source_kind, genres_json, completed, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
          [
            uuidv4(),
            req.user.id,
            String(h.videoId),
            String(h.title),
            String(h.artist || 'Unknown Artist'),
            h.album ? String(h.album) : null,
            h.artworkUrl ? String(h.artworkUrl) : null,
            Number(h.durationMs) || 0,
            Number(h.listenedMs) || 0,
            String(h.sourceKind || 'imported'),
            h.completed === false ? 0 : 1,
            Number(h.startedAt) || now,
          ],
        );
        importedHistory++;
      }
    } else if (data.stats && Array.isArray(data.stats.buckets)) {
      for (const bucket of data.stats.buckets) {
        const ts = bucket?.month ? Date.parse(`${bucket.month}-15T12:00:00Z`) || now : now;
        for (const t of bucket?.tracks || []) {
          if (!t?.videoId || !t?.title) continue;
          await run(
            `INSERT INTO listening_history
             (id, user_id, video_id, title, artist, album, artwork_url, duration_ms, listened_ms, source_kind, genres_json, completed, started_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'android-backup', '[]', 1, ?)`,
            [
              uuidv4(),
              req.user.id,
              String(t.videoId),
              String(t.title),
              String(t.artist || 'Unknown Artist'),
              t.album ? String(t.album) : null,
              t.artworkUrl || null,
              Number(t.ms || t.listenedMs) || (Number(t.plays) || 1) * 180_000,
              ts,
            ],
          );
          importedHistory++;
        }
      }
    }

    res.json({ ok: true, importedHistory, importedPlaylists, importedLikes });
  });

  return router;
}
