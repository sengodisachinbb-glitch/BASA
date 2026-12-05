import { Router } from 'express';
import { WebSocketServer } from 'ws';
import { config } from '../config.js';
import { clientIp, createIpRateLimiter } from '../middleware/rateLimit.js';
import { nowMs } from './clock.js';
import { normalizeCode } from './codes.js';
import { PartyHub } from './hub.js';
import { PartyStore } from './party.js';
import { PresenceTracker } from './presence.js';
import { ControlActions, trackFromWire, validateJoinRequest } from './protocol.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBPROTOCOL_NAMES = new Set(['bitchord.v1', 'basa.v1']);
const TOKEN_PREFIXES = ['bitchord.token.', 'basa.token.'];

function extractBearer(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

function parseSocketToken(req) {
  const bearer = extractBearer(req);
  if (bearer) return { token: bearer, selectedSubprotocol: null };

  const rawProto = req.headers['sec-websocket-protocol'];
  if (typeof rawProto !== 'string') return { token: null, selectedSubprotocol: null };
  const parts = rawProto.split(',').map((s) => s.trim()).filter(Boolean);
  let selectedSubprotocol = null;
  let token = null;
  for (const p of parts) {
    if (SUBPROTOCOL_NAMES.has(p) && !selectedSubprotocol) selectedSubprotocol = p;
    for (const prefix of TOKEN_PREFIXES) {
      if (p.startsWith(prefix)) token = p.slice(prefix.length);
    }
  }
  return { token, selectedSubprotocol };
}

export function attachListenTogether(app, httpServer) {
  const store = new PartyStore();
  const hub = new PartyHub();
  const presence = new PresenceTracker();
  const createLimiter = createIpRateLimiter({
    windowMs: 60_000,
    limit: config.jam.createRatePerMinute,
    maxEntries: config.jam.rateLimitMaxEntries,
  });
  const presenceLimiter = createIpRateLimiter({
    windowMs: 60_000,
    limit: config.jam.presencePingsPerMinute,
    maxEntries: config.jam.presenceRateLimitMaxIps,
  });

  const router = Router();

  router.get('/time', (_req, res) => {
    res.json({ serverMs: nowMs() });
  });

  router.post('/parties', (req, res) => {
    if (!createLimiter(clientIp(req))) {
      return res.status(429).json({ error: 'create_rate_limited', message: 'Too many parties created recently' });
    }
    const validated = validateJoinRequest(req.body);
    if (validated.error) return res.status(422).json(validated);

    const now = nowMs();
    const result = store.create(validated.value, now);
    if (result.error) return res.status(result.status || 503).json({ error: result.error, message: result.message });

    res.status(201).json({
      code: result.party.code,
      token: result.member.token,
      you: {
        memberId: result.member.memberId,
        userId: result.member.userId,
        displayName: result.member.displayName,
        avatarUrl: result.member.avatarUrl,
        isHost: result.member.isHost,
        connected: result.member.connected,
        joinedAtMs: result.member.joinedAtMs,
        lastSeenMs: result.member.lastSeenMs,
      },
      party: result.party.toWire(now),
    });
  });

  router.post('/parties/:code/join', (req, res) => {
    const code = normalizeCode(req.params.code);
    const party = store.get(code);
    if (!party) return res.status(404).json({ error: 'no_such_party', message: 'Party not found' });

    const validated = validateJoinRequest(req.body);
    if (validated.error) return res.status(422).json(validated);

    const now = nowMs();
    const joined = party.join(validated.value, now);
    if (joined.error) return res.status(409).json(joined);

    res.json({
      code: party.code,
      token: joined.member.token,
      you: {
        memberId: joined.member.memberId,
        userId: joined.member.userId,
        displayName: joined.member.displayName,
        avatarUrl: joined.member.avatarUrl,
        isHost: joined.member.isHost,
        connected: joined.member.connected,
        joinedAtMs: joined.member.joinedAtMs,
        lastSeenMs: joined.member.lastSeenMs,
      },
      party: party.toWire(now),
    });
  });

  router.get('/parties/:code/preview', (req, res) => {
    const code = normalizeCode(req.params.code);
    const party = store.get(code);
    if (!party) return res.status(404).json({ error: 'no_such_party', message: 'Party not found' });
    res.json(party.previewWire());
  });

  router.get('/parties/:code', (req, res) => {
    const token = extractBearer(req);
    if (!token) return res.status(401).json({ error: 'unauthorized', message: 'Missing bearer token' });
    const party = store.get(normalizeCode(req.params.code));
    if (!party) return res.status(404).json({ error: 'no_such_party', message: 'Party not found' });
    const member = party.authenticate(token);
    if (!member) return res.status(401).json({ error: 'bad_token', message: 'Invalid token' });
    res.json(party.toWire(nowMs()));
  });

  router.post('/parties/:code/leave', (req, res) => {
    const token = extractBearer(req);
    if (!token) return res.status(401).json({ error: 'unauthorized', message: 'Missing bearer token' });
    const party = store.get(normalizeCode(req.params.code));
    if (!party) return res.status(404).json({ error: 'no_such_party', message: 'Party not found' });
    const member = party.authenticate(token);
    if (!member) return res.status(401).json({ error: 'bad_token', message: 'Invalid token' });

    const now = nowMs();
    hub.sendToMember(party.code, member.memberId, { type: 'bye', reason: 'left' });
    party.leave(member.memberId, now);
    if (party.members.size === 0) {
      store.parties.delete(party.code);
      hub.dropParty(party.code);
    } else {
      hub.broadcast(party.code, party.membersFrame(now), member.memberId);
    }
    res.json({ ok: true });
  });

  router.post('/presence', (req, res) => {
    if (req.headers.origin) {
      return res.status(403).json({ error: 'origin_not_allowed', message: 'Origin header forbidden for presence endpoint' });
    }
    if (!presenceLimiter(clientIp(req))) {
      return res.status(429).json({ error: 'rate_limited', message: 'Too many presence pings' });
    }
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    const platform = req.body?.platform;
    const open = req.body?.open;
    if (!UUID_RE.test(id)) return res.status(422).json({ error: 'invalid_id', message: 'Invalid installation id' });
    if (platform !== 'android' && platform !== 'pc') return res.status(422).json({ error: 'invalid_platform', message: 'Invalid platform' });
    if (typeof open !== 'boolean') return res.status(422).json({ error: 'invalid_open', message: 'open boolean required' });
    presence.ping(id, platform, open);
    res.json({ intervalSec: config.jam.presenceIntervalSec });
  });

  router.get('/stats/live', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=15');
    res.json(presence.counts);
  });

  router.get('/stats/live/badge.svg', (_req, res) => {
    res.setHeader('Content-Type', 'image/svg+xml;charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
    const count = String(presence.counts.online);
    res.send(`<svg xmlns="http://www.w3.org/2000/svg" width="144" height="20" role="img" aria-label="LISTENING NOW: ${count}"><rect width="98" height="20" fill="#555"/><rect x="98" width="46" height="20" fill="#fa2d48"/><g fill="#fff" text-anchor="middle" font-family="Verdana,sans-serif" font-size="10"><text x="49" y="14">LISTENING NOW</text><text x="121" y="14">${count}</text></g></svg>`);
  });

  app.use('/api', router);

  // WebSocket Server mounted cleanly via upgrade for /ws/parties/:code
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.jam.websocketMaxBytes,
    handleProtocols(protocols) {
      for (const p of protocols) {
        if (SUBPROTOCOL_NAMES.has(p)) return p;
      }
      return false;
    },
  });

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return;
    }
    const match = /^\/ws\/parties\/([^/]+)$/.exec(url.pathname);
    if (!match) return; // Leave Vite HMR upgrades untouched

    const code = normalizeCode(decodeURIComponent(match[1]));
    const party = store.get(code);
    const { token } = parseSocketToken(req);

    if (!token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\nmissing token');
      socket.destroy();
      return;
    }
    if (!party) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\nno such party');
      socket.destroy();
      return;
    }
    const member = party.authenticate(token);
    if (!member) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\nbad token');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      handlePartySocket(ws, party, member, store, hub);
    });
  });

  const heartbeatTimer = setInterval(() => {
    const now = nowMs();
    for (const code of hub.onlineCodes()) {
      const party = store.get(code);
      if (party) hub.broadcast(code, party.stateFrame(now));
    }
    const { droppedCodes, memberChangedParties } = store.sweep(now);
    for (const code of droppedCodes) hub.dropParty(code);
    for (const party of memberChangedParties) hub.broadcast(party.code, party.membersFrame(now));
  }, config.jam.stateHeartbeatMs);
  heartbeatTimer.unref?.();

  const presenceTimer = setInterval(() => presence.sweep(), 15_000);
  presenceTimer.unref?.();

  return { store, hub, presence };
}

function handlePartySocket(ws, party, member, store, hub) {
  const now = nowMs();
  party.markConnected(member, true, now);
  hub.attach(party.code, member.memberId, ws);

  const sendError = (error, message) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', error, message }));
  };

  ws.send(JSON.stringify({ type: 'welcome', you: {
    memberId: member.memberId,
    userId: member.userId,
    displayName: member.displayName,
    avatarUrl: member.avatarUrl,
    isHost: member.isHost,
    connected: member.connected,
    joinedAtMs: member.joinedAtMs,
    lastSeenMs: member.lastSeenMs,
  }, party: party.toWire(now), serverMs: now }));
  hub.broadcast(party.code, party.membersFrame(now));

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return sendError('invalid_json', 'Malformed message');
    }
    const tNow = nowMs();
    member.lastSeenMs = tNow;
    if (!member.frameBudget.spend(tNow)) {
      return sendError('rate_limited', 'Too many messages at once.');
    }

    switch (msg?.type) {
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong', clientMs: msg.clientMs ?? null, serverMs: tNow }));
        return;
      case 'sync':
        ws.send(JSON.stringify(party.stateFrame(tNow)));
        return;
      case 'syncQueue':
        ws.send(JSON.stringify(party.queueFrame(tNow)));
        return;
      case 'report':
        return;
      case 'control':
        handleControl(msg, party, member, store, hub, sendError, tNow);
        return;
      default:
        sendError('unknown_frame', 'Unsupported frame type');
    }
  });

  ws.on('close', () => {
    hub.detach(party.code, member.memberId, ws);
    const current = store.get(party.code);
    if (!current) return;
    const tNow = nowMs();
    current.markConnected(member, false, tNow);
    hub.broadcast(party.code, current.membersFrame(tNow));
  });
}

function handleControl(msg, party, member, _store, hub, sendError, now) {
  if (!member.controlBudget.spend(now)) {
    return sendError('rate_limited', 'Too many controls at once.');
  }
  const action = msg.action;
  if (typeof action !== 'string') return sendError('missing_action', 'Missing control action');

  if (ControlActions.has(action) && !party.mayControl(member)) {
    return sendError('host_only', 'Only the host can control playback right now');
  }

  const prevQueueSeq = party.playback.queueSeq;
  let broadcastMembers = false;
  let activityDetail = '';

  switch (action) {
    case 'play':
      party.play(msg.positionMs, member.memberId, now);
      activityDetail = party.playback.track?.title || 'playback';
      break;
    case 'pause':
      party.pause(msg.positionMs, member.memberId, now);
      activityDetail = party.playback.track?.title || 'playback';
      break;
    case 'seek':
      if (typeof msg.positionMs !== 'number' || !Number.isFinite(msg.positionMs)) {
        return sendError('missing_position', 'positionMs required for seek');
      }
      party.seek(msg.positionMs, member.memberId, now);
      break;
    case 'setTrack': {
      const track = trackFromWire(msg.track);
      if (!track) return sendError('invalid_track', 'Valid track required');
      party.setTrack(track, msg.positionMs ?? 0, msg.isPlaying ?? true, member.memberId, member.displayName, now, msg.queueIndex);
      activityDetail = track.title;
      break;
    }
    case 'setQueue': {
      if (!Array.isArray(msg.queue)) return sendError('invalid_queue', 'queue array required');
      const tracks = msg.queue.map(trackFromWire).filter(Boolean);
      party.setQueue(tracks, msg.queueIndex ?? -1, member.memberId, now);
      break;
    }
    case 'queueAdd': {
      const rawTracks = Array.isArray(msg.tracks) ? msg.tracks : msg.track ? [msg.track] : [];
      const tracks = rawTracks.map(trackFromWire).filter(Boolean);
      const res = party.queueAdd(tracks, !!msg.playNext, member.memberId, now);
      if (res.error) return sendError(res.error, res.message);
      if (!res.changed) return;
      activityDetail = tracks[0]?.title || '';
      break;
    }
    case 'queueRemove': {
      const res = party.queueRemove(msg.videoId, msg.index, member.memberId, now);
      if (res.error) return sendError(res.error, res.message);
      break;
    }
    case 'queueClear': {
      const res = party.queueClear(member.memberId, now);
      if (res.error) return sendError(res.error, res.message);
      break;
    }
    case 'queueMove': {
      if (typeof msg.fromIndex !== 'number' || typeof msg.toIndex !== 'number') {
        return sendError('missing_indices', 'fromIndex and toIndex required');
      }
      const res = party.queueMove(msg.fromIndex, msg.toIndex, msg.videoId, member.memberId, now);
      if (res.error) return sendError(res.error, res.message);
      if (!res.changed) return;
      break;
    }
    case 'next': {
      const res = party.step(1, member.memberId, member.displayName, now);
      if (res.error) return sendError(res.error, res.message);
      activityDetail = party.playback.track?.title || '';
      break;
    }
    case 'previous': {
      const res = party.step(-1, member.memberId, member.displayName, now);
      if (res.error) return sendError(res.error, res.message);
      activityDetail = party.playback.track?.title || '';
      break;
    }
    case 'setAutoplay':
      if (typeof msg.enabled !== 'boolean') return sendError('invalid_autoplay', 'enabled boolean required');
      party.playback.autoplayEnabled = msg.enabled;
      party.playback.updatedBy = member.memberId;
      party.playback.updatedAtMs = now;
      break;
    case 'setMaxMembers': {
      if (!member.isHost) return sendError('host_only', 'Host only');
      const m = Number(msg.maxMembers);
      if (!Number.isInteger(m) || m < 2 || m > 10) return sendError('invalid_capacity', 'Must be 2..10');
      if (m < party.members.size) return sendError('party_too_small', 'Cannot shrink below current member count');
      party.maxMembers = m;
      broadcastMembers = true;
      break;
    }
    case 'setHostOnlyControl':
      if (!member.isHost) return sendError('host_only', 'Host only');
      if (typeof msg.enabled !== 'boolean') return sendError('invalid_control_policy', 'enabled boolean required');
      party.hostOnlyControl = msg.enabled;
      broadcastMembers = true;
      break;
    case 'kick': {
      if (!member.isHost) return sendError('host_only', 'Host only');
      const targetId = typeof msg.memberId === 'string' ? msg.memberId : '';
      if (!targetId || targetId === member.memberId) return sendError('invalid_member', 'Cannot kick self');
      const target = party.members.get(targetId);
      if (!target) return sendError('not_found', 'Member not found');
      hub.sendToMember(party.code, targetId, { type: 'bye', reason: 'kicked', message: 'Removed by host' });
      party.leave(targetId, now);
      hub.detach(party.code, targetId, null);
      broadcastMembers = true;
      activityDetail = target.displayName;
      break;
    }
    default:
      return sendError('unknown_action', 'Unknown control action');
  }

  if (party.playback.queueSeq !== prevQueueSeq) {
    hub.broadcast(party.code, party.queueFrame(now));
  }
  hub.broadcast(party.code, party.stateFrame(now));
  if (broadcastMembers) hub.broadcast(party.code, party.membersFrame(now));
  hub.broadcast(party.code, {
    type: 'activity',
    action,
    by: member.displayName,
    detail: activityDetail,
    atMs: now,
  });
}
