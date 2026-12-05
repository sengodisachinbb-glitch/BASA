import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import * as mm from 'music-metadata';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';
import { all, one, run } from '../db/database.js';

const MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
  '.alac': 'audio/mp4',
};

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, config.uploadsDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.audio';
    cb(null, `${Date.now()}-${uuidv4().slice(0, 8)}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 250 * 1024 * 1024 }, // 250MB per lossless track
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (file.mimetype?.startsWith('audio/') || MIME_BY_EXT[ext]) return cb(null, true);
    cb(new Error('Unsupported audio file format'));
  },
});

export function createLocalRouter() {
  const router = Router();

  router.get('/', async (req, res) => {
    const filterNonMusic = req.query.filterNonMusic !== 'false';
    const rows = await all('SELECT * FROM local_library_tracks WHERE user_id = ? ORDER BY added_at DESC', [req.user.id]);
    const filtered = filterNonMusic
      ? rows.filter((r) => r.duration_sec === null || Number(r.duration_sec) >= 30)
      : rows;
    res.json({
      tracks: filtered.map((r) => ({
        id: r.id,
        videoId: `local:${r.id}`,
        title: r.title,
        artist: r.artist,
        album: r.album,
        albumArtist: r.album_artist,
        trackNumber: r.track_number,
        discNumber: r.disc_number,
        year: r.year,
        genre: r.genre,
        durationSec: r.duration_sec,
        bitrate: r.bitrate,
        sampleRate: r.sample_rate,
        bitDepth: r.bit_depth,
        mimeType: r.mime_type,
        sizeBytes: r.size_bytes,
        artworkUrl: r.artwork_data_url || null,
        hasEmbeddedLyrics: !!r.embedded_lyrics,
        embeddedLyrics: r.embedded_lyrics || null,
        streamUrl: `/api/local/stream/${r.id}`,
        addedAt: r.added_at,
      })),
    });
  });

  router.post('/upload', upload.array('files', 50), async (req, res) => {
    const uploaded = req.files || [];
    if (!Array.isArray(uploaded) || !uploaded.length) {
      return res.status(400).json({ error: 'no_files', message: 'No audio files received' });
    }
    const created = [];
    for (const file of uploaded) {
      const id = uuidv4().slice(0, 12);
      const ext = path.extname(file.originalname || '').toLowerCase();
      const fallbackTitle = path.basename(file.originalname || 'Track', ext);
      let meta = null;
      try {
        meta = await mm.parseFile(file.path, { duration: true });
      } catch {
        meta = null;
      }

      const common = meta?.common || {};
      const format = meta?.format || {};
      let artworkDataUrl = null;
      if (Array.isArray(common.picture) && common.picture[0]?.data) {
        const pic = common.picture[0];
        if (pic.data.length <= 2 * 1024 * 1024) {
          artworkDataUrl = `data:${pic.format || 'image/jpeg'};base64,${Buffer.from(pic.data).toString('base64')}`;
        }
      }

      let embeddedLyrics = null;
      if (Array.isArray(common.lyrics) && common.lyrics.length) {
        const item = common.lyrics[0];
        embeddedLyrics = typeof item === 'string' ? item : item?.text || null;
      }

      const title = (common.title || fallbackTitle).trim().slice(0, 300);
      const artist = (common.artist || common.artists?.join(', ') || 'Unknown Artist').trim().slice(0, 300);
      const album = common.album ? common.album.trim().slice(0, 300) : null;
      const mimeType = MIME_BY_EXT[ext] || file.mimetype || 'audio/mpeg';
      const now = Date.now();

      await run(
        `INSERT INTO local_library_tracks
         (id, user_id, file_key, filename, mime_type, size_bytes, title, artist, album, album_artist, track_number, disc_number, year, genre, duration_sec, bitrate, sample_rate, bit_depth, artwork_data_url, embedded_lyrics, storage_mode, stored_filename, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'server', ?, ?)`,
        [
          id,
          req.user.id,
          `${file.originalname}:${file.size}`,
          file.originalname,
          mimeType,
          file.size,
          title,
          artist,
          album,
          common.albumartist || null,
          common.track?.no ?? null,
          common.disk?.no ?? null,
          common.year ?? null,
          Array.isArray(common.genre) ? common.genre[0] || null : null,
          format.duration ? Math.round(format.duration) : null,
          format.bitrate ? Math.round(format.bitrate / 1000) : null,
          format.sampleRate ?? null,
          format.bitsPerSample ?? null,
          artworkDataUrl,
          embeddedLyrics,
          file.filename,
          now,
        ],
      );

      created.push({
        id,
        videoId: `local:${id}`,
        title,
        artist,
        album,
        durationSec: format.duration ? Math.round(format.duration) : null,
        bitrate: format.bitrate ? Math.round(format.bitrate / 1000) : null,
        sampleRate: format.sampleRate ?? null,
        bitDepth: format.bitsPerSample ?? null,
        mimeType,
        artworkUrl: artworkDataUrl,
        streamUrl: `/api/local/stream/${id}`,
      });
    }
    res.status(201).json({ tracks: created });
  });

  router.get('/stream/:id', async (req, res) => {
    const row = await one('SELECT * FROM local_library_tracks WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row || !row.stored_filename) return res.status(404).end();
    const safeName = path.basename(row.stored_filename);
    const fullPath = path.join(config.uploadsDir, safeName);
    if (!fs.existsSync(fullPath)) return res.status(404).end();

    const stat = fs.statSync(fullPath);
    const total = stat.size;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', row.mime_type || 'audio/mpeg');
    res.setHeader('X-Basa-Client', 'LOCAL');
    res.setHeader('X-Basa-Codec', row.mime_type || 'audio');
    if (row.bitrate) res.setHeader('X-Basa-Bitrate', String(row.bitrate));
    if (row.sample_rate) res.setHeader('X-Basa-Sample-Rate', String(row.sample_rate));
    if (row.bit_depth) res.setHeader('X-Basa-Bit-Depth', String(row.bit_depth));

    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
        if (start >= total || start > end) {
          return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(end - start + 1));
        fs.createReadStream(fullPath, { start, end }).pipe(res);
        return;
      }
    }
    res.setHeader('Content-Length', String(total));
    fs.createReadStream(fullPath).pipe(res);
  });

  router.delete('/:id', async (req, res) => {
    const row = await one('SELECT stored_filename FROM local_library_tracks WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.user.id,
    ]);
    if (row?.stored_filename) {
      const fullPath = path.join(config.uploadsDir, path.basename(row.stored_filename));
      if (fs.existsSync(fullPath)) {
        try { fs.unlinkSync(fullPath); } catch {}
      }
    }
    await run('DELETE FROM local_library_tracks WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    res.json({ ok: true });
  });

  return router;
}
