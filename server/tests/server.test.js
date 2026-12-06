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

  it('runs complete PKCE Google & Spotify OAuth flows, playlist/likes sync without duplicates, reconnect detection, and disconnect cleanup', async () => {
    const { config } = await import('../config.js');
    const prevGoogleId = config.google.clientId;
    const prevGoogleSecret = config.google.clientSecret;
    const prevSpotifyId = config.spotify.clientId;
    const prevSpotifySecret = config.spotify.clientSecret;
    const origFetch = globalThis.fetch;

    config.google.clientId = 'test-google-client-id';
    config.google.clientSecret = 'test-google-client-secret';
    config.spotify.clientId = 'test-spotify-client-id';
    config.spotify.clientSecret = 'test-spotify-client-secret';

    const revokedTokens = [];
    let googleApiShould401 = false;
    let googleApiMode = 'ok'; // 'ok' | 'api_disabled' | 'partial_likes_403' | 'no_channel'
    let grantedGoogleScope = 'openid profile email https://www.googleapis.com/auth/youtube.readonly';

    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(baseUrl)) {
        return origFetch(input, init);
      }
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(
          JSON.stringify({ access_token: 'g_acc_123', refresh_token: 'g_ref_456', expires_in: 3600, scope: grantedGoogleScope }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
        return new Response(
          JSON.stringify({ id: 'g-user-1', name: 'Test YouTube Listener', email: 'yt@example.com', picture: 'https://example.com/yt.png' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
        if (googleApiShould401) return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
        if (googleApiMode === 'api_disabled') {
          return new Response(
            JSON.stringify({ error: { code: 403, message: 'YouTube Data API v3 has not been used in project 123 or it is disabled.', errors: [{ reason: 'accessNotConfigured' }] } }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (googleApiMode === 'no_channel') {
          return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'UC_TEST_1',
                snippet: { title: 'Test Music Channel', customUrl: '@testmusic', thumbnails: { default: { url: 'https://example.com/ch.jpg' } } },
                contentDetails: { relatedPlaylists: { likes: 'LL_TEST_1' } },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://www.googleapis.com/youtube/v3/playlists')) {
        if (googleApiShould401) return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
        if (init?.method === 'POST') {
          return new Response(
            JSON.stringify({ id: 'PL_CREATED_YT_1', snippet: { title: 'Created From Spotify' }, status: { privacyStatus: 'unlisted' } }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (googleApiMode === 'api_disabled') {
          return new Response(
            JSON.stringify({ error: { code: 403, message: 'YouTube Data API v3 disabled.', errors: [{ reason: 'accessNotConfigured' }] } }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const parsed = new URL(url);
        if (parsed.searchParams.get('id') === 'PL_LINK_1') {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: 'PL_LINK_1',
                  snippet: { title: 'preeeeeeee', description: 'Link imported playlist', thumbnails: { high: { url: 'https://example.com/pree.jpg' } } },
                  status: { privacyStatus: 'unlisted' },
                  contentDetails: { itemCount: 2 },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (parsed.searchParams.get('pageToken') === 'page_2_tok') {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: 'PL_PREE_2',
                  snippet: { title: 'preeeeeeee', description: 'Second page personal playlist', thumbnails: { high: { url: 'https://example.com/pree.jpg' } } },
                  status: { privacyStatus: 'private' },
                  contentDetails: { itemCount: 2 },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            nextPageToken: 'page_2_tok',
            items: [
              {
                id: 'PL_PRIV_1',
                snippet: { title: 'Private Synthwave', description: 'Private YT playlist', thumbnails: { high: { url: 'https://example.com/pl.jpg' } } },
                status: { privacyStatus: 'private' },
                contentDetails: { itemCount: 2 },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://www.googleapis.com/youtube/v3/playlistItems')) {
        return new Response(
          JSON.stringify({
            items: [
              { contentDetails: { videoId: 'vidAlpha001' }, snippet: { title: 'First Track', videoOwnerChannelTitle: 'Artist One - Topic' } },
              { contentDetails: { videoId: 'vidBeta0002' }, snippet: { title: 'Second Track', videoOwnerChannelTitle: 'Artist Two - Topic' } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://www.googleapis.com/youtube/v3/videos')) {
        if (googleApiShould401) return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
        if (googleApiMode === 'api_disabled') {
          return new Response(
            JSON.stringify({ error: { code: 403, message: 'YouTube Data API v3 disabled.', errors: [{ reason: 'accessNotConfigured' }] } }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('myRating=like')) {
          if (googleApiMode === 'partial_likes_403') {
            return new Response(
              JSON.stringify({ error: { code: 403, message: 'Insufficient permissions for liked videos.', errors: [{ reason: 'insufficientPermissions' }] } }),
              { status: 403, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              items: [
                { id: 'vidLike00001', snippet: { title: 'Liked Song One', channelTitle: 'Artist Like - Topic' }, contentDetails: { duration: 'PT3M45S' } },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            items: [
              { id: 'vidAlpha001', snippet: { title: 'Takeout Track Alpha', channelTitle: 'Takeout Artist - Topic' }, contentDetails: { duration: 'PT3M20S' } },
              { id: 'vidBeta0002', snippet: { title: 'Takeout Track Beta', channelTitle: 'Takeout Artist 2 - Topic' }, contentDetails: { duration: 'PT4M05S' } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://oauth2.googleapis.com/revoke')) {
        revokedTokens.push(new URL(url).searchParams.get('token'));
        return new Response('', { status: 200 });
      }
      if (url === 'https://accounts.spotify.com/api/token') {
        return new Response(
          JSON.stringify({ access_token: 'sp_acc_123', refresh_token: 'sp_ref_456', expires_in: 3600, scope: 'user-read-private user-library-read playlist-read-private' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api.spotify.com/v1/me') {
        return new Response(
          JSON.stringify({ id: 'sp-user-1', display_name: 'Test Spotify Listener', product: 'premium', images: [{ url: 'https://example.com/sp.png' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://api.spotify.com/v1/me/playlists')) {
        return new Response(
          JSON.stringify({
            total: 1,
            items: [
              { id: 'sp_pl_1', name: 'Midnight Drive', description: 'Night mix', public: false, owner: { display_name: 'Test Spotify Listener' }, tracks: { total: 1 }, images: [{ url: 'https://example.com/sppl.jpg' }] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://api.spotify.com/v1/me/tracks')) {
        return new Response(
          JSON.stringify({
            total: 1,
            items: [
              { track: { id: 'sp_lk_1', name: 'Saved Song', explicit: true, duration_ms: 210000, artists: [{ name: 'Saved Artist' }], album: { name: 'Saved Album', images: [] }, external_ids: { isrc: 'USRC17607839' } } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://api.spotify.com/v1/playlists/sp_pl_1/tracks')) {
        return new Response(
          JSON.stringify({
            total: 1,
            items: [
              { track: { id: 'sp_trk_1', name: 'Midnight Song', explicit: false, duration_ms: 195000, artists: [{ name: 'Synth Artist' }], album: { name: 'Neon LP', images: [{ url: 'https://example.com/art.jpg' }] }, external_ids: { isrc: 'GBAYE0601498' } } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://open.spotify.com/embed/playlist/')) {
        const tracks = Array.from({ length: 100 }, (_, i) => ({
          uri: `spotify:track:trk_${String(i).padStart(4, '0')}`,
          title: `Embed Song ${i + 1}`,
          subtitle: `Artist ${i + 1}`,
          duration: 185000,
        }));
        const nextData = JSON.stringify({
          props: {
            pageProps: {
              state: {
                settings: { session: { accessToken: 'anon_embed_tok' } },
                data: {
                  entity: {
                    name: 'Big Public Embed Mix',
                    subtitle: 'Public Creator',
                    totalCount: 102,
                    coverArt: { sources: [{ url: 'https://example.com/embed-cover.jpg' }] },
                    trackList: tracks,
                  },
                },
              },
            },
          },
        });
        return new Response(`<html><script id="__NEXT_DATA__" type="application/json">${nextData}</script></html>`, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url.startsWith('https://api-partner.spotify.com/pathfinder/v1/query')) {
        return new Response(
          JSON.stringify({
            data: {
              playlistV2: {
                content: {
                  totalCount: 102,
                  items: [
                    {
                      itemV2: {
                        data: {
                          uri: 'spotify:track:trk_0100',
                          name: 'Paginated Song 101',
                          artists: { items: [{ profile: { name: 'Artist 101' } }] },
                          trackDuration: { totalMilliseconds: 210000 },
                        },
                      },
                    },
                    {
                      itemV2: {
                        data: {
                          uri: 'spotify:track:trk_0101',
                          name: 'Paginated Song 102',
                          artists: { items: [{ profile: { name: 'Artist 102' } }] },
                          trackDuration: { totalMilliseconds: 195000 },
                        },
                      },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet' && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'pli_1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.startsWith('https://api.spotify.com/v1/playlists/sp_pl_1')) {
        return new Response(
          JSON.stringify({ id: 'sp_pl_1', name: 'Midnight Drive', description: 'Night mix', public: false, owner: { display_name: 'Test Spotify Listener' }, tracks: { total: 1 }, images: [{ url: 'https://example.com/sppl.jpg' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected external fetch in OAuth test: ${url}`);
    };

    try {
      // 1. Google PKCE URL + invalid CSRF state check
      const gAuthResp = await fetch(`${baseUrl}/api/integrations/google/auth-url?returnTo=${encodeURIComponent('/settings/youtube')}`).then((r) => r.json());
      const gAuthUrl = new URL(gAuthResp.url);
      assert.equal(gAuthUrl.searchParams.get('code_challenge_method'), 'S256');
      assert.ok(gAuthUrl.searchParams.get('code_challenge'));
      const gState = gAuthUrl.searchParams.get('state');

      const badCb = await fetch(`${baseUrl}/api/auth/google/callback?code=abc&state=tampered-state`, { redirect: 'manual' });
      assert.equal(badCb.status, 302);
      assert.match(badCb.headers.get('location') || '', /oauth=google_error/);

      // 2. Valid Google callback -> exchange single-use code for Bearer token
      const gCb = await fetch(`${baseUrl}/api/auth/google/callback?code=valid_code&state=${encodeURIComponent(gState)}`, { redirect: 'manual' });
      assert.equal(gCb.status, 302);
      const loc = gCb.headers.get('location') || '';
      assert.match(loc, /oauth=google_connected/);
      const exchangeCode = new URL(loc, baseUrl).searchParams.get('exchange');
      assert.ok(exchangeCode);

      const exRes = await fetch(`${baseUrl}/api/integrations/oauth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: exchangeCode }),
      }).then((r) => r.json());
      assert.equal(exRes.ok, true);
      assert.ok(exRes.token);

      // Reusing single-use exchange code must fail
      const replayRes = await fetch(`${baseUrl}/api/integrations/oauth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: exchangeCode }),
      });
      assert.equal(replayRes.status, 400);

      const authHeaders = { Authorization: `Bearer ${exRes.token}`, 'Content-Type': 'application/json' };

      // 3. Google library & private playlist tracks & deduplicated sync
      const gStatus = await fetch(`${baseUrl}/api/integrations/status`, { headers: authHeaders }).then((r) => r.json());
      assert.equal(gStatus.accounts.google.connected, true);
      assert.equal(gStatus.accounts.google.needsReconnect, false);
      assert.equal('encrypted_tokens' in gStatus.accounts.google, false);

      const gLib = await fetch(`${baseUrl}/api/integrations/google/library`, { headers: authHeaders }).then((r) => r.json());
      assert.equal(gLib.status, 'ok');
      assert.equal(gLib.hasYoutubeScope, true);
      assert.equal(gLib.channel.id, 'UC_TEST_1');
      assert.equal(gLib.channel.title, 'Test Music Channel');
      assert.equal(gLib.playlists.length, 2, 'Should paginate across nextPageToken without truncating');
      assert.equal(gLib.playlists[0].id, 'PL_PRIV_1');
      assert.equal(gLib.playlists[0].privacyStatus, 'private');
      assert.equal(gLib.playlists[1].title, 'preeeeeeee');
      assert.equal(gLib.likedVideos[0].durationSec, 225);
      assert.equal(gLib.likesSection.isGeneralYouTubeLikes, true);

      // 3b. Verify upstream error handling: api_disabled never hides as empty playlists: []
      googleApiMode = 'api_disabled';
      const disabledRes = await fetch(`${baseUrl}/api/integrations/google/library`, { headers: authHeaders });
      assert.equal(disabledRes.status, 403);
      const disabledJson = await disabledRes.json();
      assert.equal(disabledJson.category, 'api_disabled');
      assert.equal(disabledJson.reason, 'accessNotConfigured');

      // 3c. Verify partial library retrieval: playlists still return when liked videos call fails
      googleApiMode = 'partial_likes_403';
      const partialRes = await fetch(`${baseUrl}/api/integrations/google/library`, { headers: authHeaders });
      assert.equal(partialRes.status, 200);
      const partialJson = await partialRes.json();
      assert.equal(partialJson.status, 'partial');
      assert.equal(partialJson.playlists.length, 2);
      assert.equal(partialJson.likesSection.status, 'error');
      assert.equal(partialJson.likesSection.error.category, 'insufficient_permissions');

      // 3d. Verify empty YouTube channel warning when Google profile has 0 YouTube channels
      googleApiMode = 'no_channel';
      const noChanRes = await fetch(`${baseUrl}/api/integrations/google/library`, { headers: authHeaders }).then((r) => r.json());
      assert.equal(noChanRes.channel, null);
      assert.match(noChanRes.channelSection.warning || '', /no active YouTube channel/i);
      googleApiMode = 'ok';

      // 3e. Verify authorized playlist link importer & Google Takeout CSV playlist importer
      const linkImport = await fetch(`${baseUrl}/api/integrations/google/import-playlist-link`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://music.youtube.com/playlist?list=PL_LINK_1' }),
      }).then((r) => r.json());
      assert.equal(linkImport.ok, true);
      assert.equal(linkImport.title, 'preeeeeeee');
      assert.equal(linkImport.tracks.length, 2);

      const takeoutCsv = await fetch(`${baseUrl}/api/integrations/google/takeout-playlist`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: 'preeeeeeee',
          csvText: 'Video ID,Playlist video creation timestamp\nvidAlpha001,2026-01-01T00:00:00Z\nvidBeta0002,2026-01-02T00:00:00Z\n',
        }),
      }).then((r) => r.json());
      assert.equal(takeoutCsv.ok, true);
      assert.equal(takeoutCsv.total, 2);
      assert.equal(takeoutCsv.tracks[0].title, 'Takeout Track Alpha');
      assert.equal(takeoutCsv.tracks[0].durationSec, 200);

      const gPlTracks = await fetch(`${baseUrl}/api/integrations/google/playlists/PL_PRIV_1/tracks`, { headers: authHeaders }).then((r) => r.json());
      assert.equal(gPlTracks.tracks.length, 2);
      assert.equal(gPlTracks.tracks[0].durationSec, 200);
      assert.equal(gPlTracks.tracks[1].durationSec, 245);

      // Sync same playlist twice -> no duplicate playlists, track order preserved
      const sync1 = await fetch(`${baseUrl}/api/library/playlists/sync`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ title: 'Private Synthwave', sourceType: 'youtube', externalId: 'PL_PRIV_1', tracks: gPlTracks.tracks }),
      }).then((r) => r.json());
      assert.equal(sync1.updated, false);
      const sync2 = await fetch(`${baseUrl}/api/library/playlists/sync`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ title: 'Private Synthwave (Refreshed)', sourceType: 'youtube', externalId: 'PL_PRIV_1', tracks: [gPlTracks.tracks[1], gPlTracks.tracks[0]] }),
      }).then((r) => r.json());
      assert.equal(sync2.updated, true);
      assert.equal(sync2.playlist.id, sync1.playlist.id);

      const loadedSynced = await fetch(`${baseUrl}/api/library/playlists/${sync1.playlist.id}`, { headers: authHeaders }).then((r) => r.json());
      assert.equal(loadedSynced.playlist.tracks.length, 2);
      assert.equal(loadedSynced.playlist.tracks[0].videoId, 'vidBeta0002');
      assert.equal(loadedSynced.playlist.tracks[1].videoId, 'vidAlpha001');

      // Batch likes sync
      const likesSync = await fetch(`${baseUrl}/api/library/likes/batch`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ tracks: gLib.likedVideos }),
      }).then((r) => r.json());
      assert.equal(likesSync.added, 1);

      // 3f. Verify explicit rejection when Google consent omits youtube.readonly scope, then reauthorize
      grantedGoogleScope = 'openid profile email';
      const gAuthNoYt = await fetch(`${baseUrl}/api/integrations/google/auth-url?returnTo=/settings/youtube`, { headers: authHeaders }).then((r) => r.json());
      const noYtState = new URL(gAuthNoYt.url).searchParams.get('state');
      await fetch(`${baseUrl}/api/auth/google/callback?code=c2&state=${encodeURIComponent(noYtState)}`, { redirect: 'manual' });
      const noScopeLib = await fetch(`${baseUrl}/api/integrations/google/library`, { headers: authHeaders });
      assert.equal(noScopeLib.status, 403);
      const noScopeJson = await noScopeLib.json();
      assert.equal(noScopeJson.category, 'insufficient_permissions');
      assert.equal(noScopeJson.hasYoutubeScope, false);

      grantedGoogleScope = 'openid profile email https://www.googleapis.com/auth/youtube.readonly';
      const reauthResp = await fetch(`${baseUrl}/api/integrations/google/auth-url?returnTo=/settings/youtube`, { headers: authHeaders }).then((r) => r.json());
      const reauthState = new URL(reauthResp.url).searchParams.get('state');
      await fetch(`${baseUrl}/api/auth/google/callback?code=c3&state=${encodeURIComponent(reauthState)}`, { redirect: 'manual' });
      const restoredLib = await fetch(`${baseUrl}/api/integrations/google/library`, { headers: authHeaders }).then((r) => r.json());
      assert.equal(restoredLib.hasYoutubeScope, true);
      assert.equal(restoredLib.playlists.length, 2);

      // 4. Expired/revoked Google token -> marks needsReconnect: true
      googleApiShould401 = true;
      const expiredRes = await fetch(`${baseUrl}/api/integrations/google/library`, { headers: authHeaders });
      assert.equal(expiredRes.status, 401);
      const statusAfter401 = await fetch(`${baseUrl}/api/integrations/status`, { headers: authHeaders }).then((r) => r.json());
      assert.equal(statusAfter401.accounts.google.needsReconnect, true);

      // 5. Disconnect revokes token and removes account
      await fetch(`${baseUrl}/api/integrations/google/disconnect`, { method: 'POST', headers: authHeaders });
      assert.ok(revokedTokens.includes('g_ref_456'));
      const statusAfterDisconnect = await fetch(`${baseUrl}/api/integrations/status`, { headers: authHeaders }).then((r) => r.json());
      assert.equal(statusAfterDisconnect.accounts.google, undefined);

      // 6. Spotify PKCE + Playlists + Tracks (with ISRC + explicit)
      const spAuthResp = await fetch(`${baseUrl}/api/integrations/spotify/auth-url?returnTo=${encodeURIComponent('/spotify')}`).then((r) => r.json());
      const spAuthUrl = new URL(spAuthResp.url);
      assert.equal(spAuthUrl.searchParams.get('code_challenge_method'), 'S256');
      const spState = spAuthUrl.searchParams.get('state');

      const spCb = await fetch(`${baseUrl}/api/auth/spotify/callback?code=sp_code&state=${encodeURIComponent(spState)}`, { redirect: 'manual' });
      assert.equal(spCb.status, 302);
      const spLoc = spCb.headers.get('location') || '';
      assert.match(spLoc, /oauth=spotify_connected/);
      const spExCode = new URL(spLoc, baseUrl).searchParams.get('exchange');
      const spEx = await fetch(`${baseUrl}/api/integrations/oauth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: spExCode }),
      }).then((r) => r.json());
      const spHeaders = { Authorization: `Bearer ${spEx.token}` };

      const spPlaylists = await fetch(`${baseUrl}/api/integrations/spotify/playlists?offset=0`, { headers: spHeaders }).then((r) => r.json());
      assert.equal(spPlaylists.items[0].id, 'liked');
      assert.equal(spPlaylists.items[0].total, 1);
      assert.equal(spPlaylists.items[1].id, 'sp_pl_1');
      assert.equal(spPlaylists.items[1].isPublic, false);

      const spInfo = await fetch(`${baseUrl}/api/integrations/spotify/playlists/sp_pl_1`, { headers: spHeaders }).then((r) => r.json());
      assert.equal(spInfo.description, 'Night mix');

      const spTracks = await fetch(`${baseUrl}/api/integrations/spotify/playlists/sp_pl_1/tracks?offset=0`, { headers: spHeaders }).then((r) => r.json());
      assert.equal(spTracks.items[0].isrc, 'GBAYE0601498');
      assert.equal(spTracks.items[0].explicit, false);

      const spLikedTracks = await fetch(`${baseUrl}/api/integrations/spotify/playlists/liked/tracks?offset=0`, { headers: spHeaders }).then((r) => r.json());
      assert.equal(spLikedTracks.items[0].isrc, 'USRC17607839');
      assert.equal(spLikedTracks.items[0].explicit, true);

      // 7. No-login Public Spotify URL/URI/22-char ID + >100 track pagination + Exportify CSV fallback
      const pubRegional = await fetch(
        `${baseUrl}/api/integrations/spotify/public-playlist?url=${encodeURIComponent('https://open.spotify.com/intl-ta/playlist/37i9dQZF1DXcBWIGoYBM5M?si=test123')}`,
      ).then((r) => r.json());
      assert.equal(pubRegional.id, '37i9dQZF1DXcBWIGoYBM5M');
      assert.equal(pubRegional.name, 'Big Public Embed Mix');
      assert.equal(pubRegional.tracks.length, 102, 'Should paginate past 100 embed tracks when authorized pagination responds');
      assert.equal(pubRegional.tracks[100].title, 'Paginated Song 101');
      assert.equal(pubRegional.truncated, false);

      const pubUri = await fetch(
        `${baseUrl}/api/integrations/spotify/public-playlist?url=${encodeURIComponent('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M')}`,
      );
      assert.equal(pubUri.status, 200);

      const snapCsv = await fetch(`${baseUrl}/api/integrations/spotify/snapshot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: 'My_Exportify.csv',
          content: 'Track URI,Track Name,Artist Name(s),Album Name,Duration (ms),ISRC,Explicit\nspotify:track:abc,Kanne Kalaimaane,Ilaiyaraaja,Moondram Pirai,254000,INT108200012,false\n',
        }),
      }).then((r) => r.json());
      assert.equal(snapCsv.ok, true);
      assert.equal(snapCsv.isLiveLibrary, false);
      assert.equal(snapCsv.playlists[0].tracks[0].isrc, 'INT108200012');

      // 8. Incremental YouTube write permission & POST /google/playlists ordering
      googleApiShould401 = false;
      const readOnlyAuthResp = await fetch(`${baseUrl}/api/integrations/google/auth-url?returnTo=/spotify`).then((r) => r.json());
      assert.doesNotMatch(readOnlyAuthResp.url, /youtube\.force-ssl/);

      const writeAuthResp = await fetch(`${baseUrl}/api/integrations/google/auth-url?write=1&returnTo=/spotify`).then((r) => r.json());
      assert.match(writeAuthResp.url, /youtube\.force-ssl/);
      assert.match(writeAuthResp.url, /include_granted_scopes=true/);

      grantedGoogleScope = 'openid profile email https://www.googleapis.com/auth/youtube.readonly';
      const roState = new URL(readOnlyAuthResp.url).searchParams.get('state');
      const roCb = await fetch(`${baseUrl}/api/auth/google/callback?code=ro_code&state=${encodeURIComponent(roState)}`, { redirect: 'manual' });
      const roExCode = new URL(roCb.headers.get('location') || '', baseUrl).searchParams.get('exchange');
      const roEx = await fetch(`${baseUrl}/api/integrations/oauth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: roExCode }),
      }).then((r) => r.json());
      const deniedWrite = await fetch(`${baseUrl}/api/integrations/google/playlists`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${roEx.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Should Fail Without Write Scope', privacy: 'private', videoIds: ['dWBf4bIX-uo'] }),
      });
      assert.equal(deniedWrite.status, 403);
      assert.equal((await deniedWrite.json()).error, 'insufficient_write_permissions');

      grantedGoogleScope = 'openid profile email https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.force-ssl';
      const wState = new URL(writeAuthResp.url).searchParams.get('state');
      const wCb = await fetch(`${baseUrl}/api/auth/google/callback?code=w_code&state=${encodeURIComponent(wState)}`, { redirect: 'manual' });
      const wExCode = new URL(wCb.headers.get('location') || '', baseUrl).searchParams.get('exchange');
      const wEx = await fetch(`${baseUrl}/api/integrations/oauth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: wExCode }),
      }).then((r) => r.json());
      const createdYtPl = await fetch(`${baseUrl}/api/integrations/google/playlists`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${wEx.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Created From Spotify', privacy: 'unlisted', videoIds: ['vidAlpha001', 'vidBeta0002'] }),
      }).then((r) => r.json());
      assert.equal(createdYtPl.ok, true);
      assert.equal(createdYtPl.browseId, 'VLPL_CREATED_YT_1');
      assert.equal(createdYtPl.insertedCount, 2);
      assert.equal(createdYtPl.failedItems.length, 0);
    } finally {
      globalThis.fetch = origFetch;
      config.google.clientId = prevGoogleId;
      config.google.clientSecret = prevGoogleSecret;
      config.spotify.clientId = prevSpotifyId;
      config.spotify.clientSecret = prevSpotifySecret;
    }
  });

  it('ranks non-DRC Opus/AAC formats, matches per-client headers, and validates stream params', async () => {
    const { AUDIO_CLIENT_ORDER, buildClientFetchHeaders, rankAudioFormats } = await import('../routes/ytmusic.js');
    assert.ok(AUDIO_CLIENT_ORDER.includes('VISIONOS'));
    assert.ok(AUDIO_CLIENT_ORDER.includes('IOS'));
    assert.ok(AUDIO_CLIENT_ORDER.includes('ANDROID_VR'));

    const visionHeaders = buildClientFetchHeaders('VISIONOS', 'bytes=0-63');
    assert.equal(visionHeaders.Origin, undefined);
    assert.equal(visionHeaders.Referer, undefined);
    assert.equal(visionHeaders.Range, 'bytes=0-63');

    const iosHeaders = buildClientFetchHeaders('IOS', 'bytes=0-63');
    assert.match(iosHeaders['User-Agent'] || '', /youtube/i);
    assert.equal(iosHeaders.Origin, undefined);

    const sampleFormats = [
      { itag: 251, has_audio: true, has_video: false, mime_type: 'audio/webm; codecs="opus"', bitrate: 140_000, is_drc: true, url: 'https://cdn/251drc' },
      { itag: 140, has_audio: true, has_video: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130_000, is_drc: false, url: 'https://cdn/140' },
      { itag: 251, has_audio: true, has_video: false, mime_type: 'audio/webm; codecs="opus"', bitrate: 160_000, is_drc: false, url: 'https://cdn/251' },
    ];
    const rankedHigh = rankAudioFormats(sampleFormats, 'HIGH');
    assert.equal(rankedHigh[0].itag, 251);
    assert.equal(rankedHigh[0].is_drc, false);
    assert.equal(rankedHigh[1].itag, 140);

    const rankedLow = rankAudioFormats(sampleFormats, 'LOW');
    assert.equal(rankedLow[0].itag, 140);

    const badInfo = await fetch(`${baseUrl}/api/ytmusic/stream-info/invalid-id`);
    assert.equal(badInfo.status, 400);
    const badStream = await fetch(`${baseUrl}/api/ytmusic/stream/invalid-id`);
    assert.equal(badStream.status, 400);
  });
});
