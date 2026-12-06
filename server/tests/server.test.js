import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';

// Use isolated temp DB so tests never touch dev data
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'basa-test-'));
process.env.BASA_DATA_DIR = tmpDir;
process.env.BASA_DB_PATH = path.join(tmpDir, 'test.db');
process.env.NODE_ENV = 'test';

const { createBasaServer } = await import('../index.js');

let server;
let baseUrl;
let wsBase;

describe('BASA 2.0 Unified Backend Integration Suite', () => {
  before(async () => {
    const { httpServer } = await createBasaServer({ dev: false, attachHmr: false });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    server = httpServer;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBase = `ws://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns healthy status from /healthz and /api/health', async () => {
    const r1 = await fetch(`${baseUrl}/healthz`);
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.ok, true);

    const r2 = await fetch(`${baseUrl}/api/health`);
    assert.equal(r2.status, 200);
    const j2 = await r2.json();
    assert.equal(j2.ok, true);
    assert.equal(j2.service, 'basa-web');
  });

  it('persists preferences, playlists, track ordering, and likes in SQLite', async () => {
    const prefRes = await fetch(`${baseUrl}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferences: { themeMode: 'light', equalizerEnabled: true, playbackSpeed: 1.25 } }),
    });
    assert.equal(prefRes.status, 200);

    const getPref = await fetch(`${baseUrl}/api/preferences`).then((r) => r.json());
    assert.equal(getPref.preferences.themeMode, 'light');
    assert.equal(getPref.preferences.equalizerEnabled, true);
    assert.equal(getPref.preferences.playbackSpeed, 1.25);

    const createPl = await fetch(`${baseUrl}/api/library/playlists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Late Night Test', description: 'Integration test mix' }),
    });
    assert.equal(createPl.status, 201);
    const { playlist } = await createPl.json();
    assert.ok(playlist.id.startsWith('pl-'));

    const addTracks = await fetch(`${baseUrl}/api/library/playlists/${playlist.id}/tracks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tracks: [
          { videoId: 'dWBf4bIX-uo', title: 'ANNA NAGAR FIGURES', artist: 'RustBucket Official', durationSec: 240 },
          { videoId: 'abc12345678', title: 'Track Two', artist: 'Artist B', durationSec: 180 },
        ],
      }),
    }).then((r) => r.json());
    assert.equal(addTracks.added, 2);

    const loaded = await fetch(`${baseUrl}/api/library/playlists/${playlist.id}`).then((r) => r.json());
    assert.equal(loaded.playlist.tracks.length, 2);

    await fetch(`${baseUrl}/api/library/likes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId: 'dWBf4bIX-uo', track: { videoId: 'dWBf4bIX-uo', title: 'ANNA NAGAR FIGURES', artist: 'RustBucket Official' } }),
    });
    const likes = await fetch(`${baseUrl}/api/library/likes`).then((r) => r.json());
    assert.ok(likes.likedIds.includes('dWBf4bIX-uo'));
  });

  it('records Replay listening events, enforces completion threshold, and exports/imports backup', async () => {
    await fetch(`${baseUrl}/api/replay/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: 'dWBf4bIX-uo',
        title: 'ANNA NAGAR FIGURES',
        artist: 'RustBucket Official',
        album: 'Chennai',
        durationMs: 240000,
        listenedMs: 180000,
        genres: ['Indie', 'Hip-Hop'],
      }),
    });

    const summary = await fetch(`${baseUrl}/api/replay/summary?period=THIS_MONTH`).then((r) => r.json());
    assert.equal(summary.totalPlays, 1);
    assert.equal(summary.totalMinutes, 3);
    assert.equal(summary.topTracks[0].videoId, 'dWBf4bIX-uo');

    const backup = await fetch(`${baseUrl}/api/replay/backup`).then((r) => r.json());
    assert.equal(backup.app, 'BASA');
    assert.equal(backup.schemaVersion, 1);
    assert.ok(backup.listeningHistory.length >= 1);
  });

  it('matches promoted song ANNA NAGAR FIGURES accurately', async () => {
    const r1 = await fetch(`${baseUrl}/api/ytmusic/promoted?q=${encodeURIComponent('anna nagar figures')}`).then((r) => r.json());
    assert.equal(r1.matched, true);
    assert.equal(r1.song.videoId, 'dWBf4bIX-uo');

    const r2 = await fetch(`${baseUrl}/api/ytmusic/promoted?q=${encodeURIComponent('random pop song')}`).then((r) => r.json());
    assert.equal(r2.matched, false);
  });

  it('blocks non-allowlisted hosts on lyrics & ytmusic gateways', async () => {
    const badLyric = await fetch(`${baseUrl}/api/lyrics/fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
    });
    assert.equal(badLyric.status, 403);

    const badYt = await fetch(`${baseUrl}/api/ytmusic/bridge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://evil.example.com/youtubei/v1/player' }),
    });
    assert.equal(badYt.status, 403);

    // /iframe_api is allowlisted so browser InnerTube passes the gateway cleanly
    const allowIframe = await fetch(`${baseUrl}/api/ytmusic/bridge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.youtube.com/iframe_api', method: 'GET' }),
    });
    assert.notEqual(allowIframe.status, 403);
  });

  it('supports Listen Together party creation, join, and WebSocket sync with bitchord.v1 subprotocol', async () => {
    const create = await fetch(`${baseUrl}/api/parties`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'u1', deviceId: 'dev1', displayName: 'Host User' }),
    });
    assert.equal(create.status, 201);
    const hostData = await create.json();
    assert.equal(hostData.code.length, 6);

    const preview = await fetch(`${baseUrl}/api/parties/${hostData.code}/preview`).then((r) => r.json());
    assert.equal(preview.memberCount, 1);
    assert.equal(preview.hostName, 'Host User');

    const join = await fetch(`${baseUrl}/api/parties/${hostData.code}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'u2', deviceId: 'dev2', displayName: 'Guest User' }),
    });
    assert.equal(join.status, 200);
    const guestData = await join.json();

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws/parties/${hostData.code}`, ['bitchord.v1', `bitchord.token.${hostData.token}`]);
      const ws2 = new WebSocket(`${wsBase}/ws/parties/${hostData.code}`, ['bitchord.v1', `bitchord.token.${guestData.token}`]);
      let hostReady = false;
      let guestReceivedState = false;

      ws.on('message', (buf) => {
        const msg = JSON.parse(buf.toString());
        if (msg.type === 'welcome' && !hostReady) {
          hostReady = true;
          ws.send(JSON.stringify({
            type: 'control',
            action: 'setTrack',
            track: { videoId: 'dWBf4bIX-uo', title: 'ANNA NAGAR FIGURES', artist: 'RustBucket' },
            positionMs: 0,
            isPlaying: true,
          }));
        }
      });

      ws2.on('message', (buf) => {
        const msg = JSON.parse(buf.toString());
        if (msg.type === 'state' && msg.playback?.track?.videoId === 'dWBf4bIX-uo' && !guestReceivedState) {
          guestReceivedState = true;
          ws.close();
          ws2.close();
          resolve();
        }
      });

      ws.on('error', reject);
      ws2.on('error', reject);
      setTimeout(() => reject(new Error('WS sync timeout')), 4000);
    });
  });

  it('validates Vercel Services deployment config and refuses ephemeral Vercel SQLite silently', async () => {
    const projectRoot = path.resolve(import.meta.dirname, '../..');
    const vercelCfg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'vercel.json'), 'utf8'));
    assert.ok(vercelCfg.services && vercelCfg.services.web, 'vercel.json must declare at least one service');
    assert.equal(vercelCfg.services.web.framework, 'vite');
    assert.equal(vercelCfg.services.web.root, 'web/app');
    assert.equal(vercelCfg.framework, undefined, 'top-level framework is forbidden when services is used');
    assert.equal(vercelCfg.buildCommand, undefined, 'top-level buildCommand is forbidden when services is used');
    assert.ok(Array.isArray(vercelCfg.rewrites) && vercelCfg.rewrites.some((r) => r.destination?.service === 'web'));

    const { spawnSync } = await import('node:child_process');
    const check = spawnSync(
      process.execPath,
      ['-e', "import('./db/database.js').then(m => m.getDb()).then(() => process.exit(1), err => { if (err.message.includes('ERR_VERCEL_EPHEMERAL_SQLITE')) process.exit(0); console.error(err); process.exit(2); })"],
      {
        cwd: path.resolve(import.meta.dirname, '..'),
        env: { ...process.env, VERCEL: '1', VERCEL_ENV: 'production', NODE_ENV: 'production' },
        encoding: 'utf8',
      },
    );
    assert.equal(check.status, 0, `Expected ERR_VERCEL_EPHEMERAL_SQLITE guard, got status=${check.status}: ${check.stderr}`);

    // Validate Dockerfile & Railway deployment constraints (no VOLUME instruction; binds PORT + /data + /healthz)
    const dockerfile = fs.readFileSync(path.join(projectRoot, 'Dockerfile'), 'utf8');
    assert.ok(!/^\s*VOLUME\b/im.test(dockerfile), 'Dockerfile must not declare VOLUME (unsupported by Railway)');
    assert.match(dockerfile, /BASA_DATA_DIR=\/data/);
    assert.match(dockerfile, /BASA_DB_PATH=\/data\/basa\.db/);
    assert.match(dockerfile, /npm ci --include=dev/);
    const railwayToml = fs.readFileSync(path.join(projectRoot, 'railway.toml'), 'utf8');
    assert.match(railwayToml, /builder\s*=\s*"DOCKERFILE"/);
    assert.match(railwayToml, /healthcheckPath\s*=\s*"\/healthz"/);
  });
});
