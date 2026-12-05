import crypto from 'node:crypto';
import { config } from '../config.js';
import { timingSafeEqualStr } from '../utils/crypto.js';
import { generateCode } from './codes.js';

class TokenBucket {
  constructor(ratePerSec) {
    this.rate = Math.max(1, ratePerSec);
    this.tokens = this.rate;
    this.lastMs = 0;
  }

  spend(now) {
    if (this.lastMs === 0) this.lastMs = now;
    const elapsedSec = Math.max(0, (now - this.lastMs) / 1000);
    this.tokens = Math.min(this.rate, this.tokens + elapsedSec * this.rate);
    this.lastMs = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

function positionAt(playback, serverMs) {
  let pos = playback.positionMs;
  if (playback.isPlaying) {
    const elapsed = Math.max(0, serverMs - playback.anchorMs);
    pos += elapsed;
  }
  if (playback.track?.durationMs && playback.track.durationMs > 0) {
    pos = Math.min(pos, playback.track.durationMs);
  }
  return Math.max(0, pos);
}

function playbackToWire(playback, serverMs) {
  return {
    seq: playback.seq,
    track: playback.track,
    queueSeq: playback.queueSeq,
    queueIndex: playback.queueIndex,
    queueLength: playback.queue.length,
    isPlaying: playback.isPlaying,
    positionMs: playback.positionMs,
    anchorMs: playback.anchorMs,
    effectivePositionMs: positionAt(playback, serverMs),
    updatedBy: playback.updatedBy,
    startedBy: playback.startedBy,
    startedByName: playback.startedByName,
    autoplayEnabled: playback.autoplayEnabled,
    updatedAtMs: playback.updatedAtMs,
  };
}

function queueToWire(playback) {
  return {
    seq: playback.queueSeq,
    index: playback.queueIndex,
    items: playback.queue,
  };
}

function memberToWire(m) {
  return {
    memberId: m.memberId,
    userId: m.userId,
    displayName: m.displayName,
    avatarUrl: m.avatarUrl,
    isHost: m.isHost,
    connected: m.connected,
    joinedAtMs: m.joinedAtMs,
    lastSeenMs: m.lastSeenMs,
  };
}

function nearestIndexOf(queue, videoId, preferredIdx) {
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < queue.length; i++) {
    if (queue[i].videoId !== videoId) continue;
    const dist = preferredIdx >= 0 ? Math.abs(i - preferredIdx) : i;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export class Party {
  constructor(code, maxMembers, now) {
    this.code = code;
    this.createdAtMs = now;
    this.maxMembers = maxMembers >= 2 && maxMembers <= 10 ? maxMembers : 5;
    this.hostOnlyControl = false;
    this.emptySinceMs = null;
    this.members = new Map();
    this.playback = {
      seq: 0,
      track: null,
      queueSeq: 0,
      queueIndex: -1,
      queue: [],
      isPlaying: false,
      positionMs: 0,
      anchorMs: now,
      updatedBy: '',
      startedBy: '',
      startedByName: '',
      autoplayEnabled: true,
      updatedAtMs: now,
    };
  }

  sortedMembers() {
    return [...this.members.values()].sort((a, b) => a.joinedAtMs - b.joinedAtMs);
  }

  toWire(now) {
    return {
      code: this.code,
      createdAtMs: this.createdAtMs,
      maxMembers: this.maxMembers,
      hostOnlyControl: this.hostOnlyControl,
      members: this.sortedMembers().map(memberToWire),
      playback: playbackToWire(this.playback, now),
      queue: queueToWire(this.playback),
      serverMs: now,
    };
  }

  previewWire() {
    const members = this.sortedMembers();
    const host = members.find((m) => m.isHost) || members[0];
    return {
      code: this.code,
      hostName: host?.displayName || 'Host',
      memberCount: members.length,
      maxMembers: this.maxMembers,
      isFull: members.length >= this.maxMembers,
      members: members.map((m) => ({
        displayName: m.displayName,
        avatarUrl: m.avatarUrl,
        isHost: m.isHost,
      })),
    };
  }

  membersFrame(now) {
    return {
      type: 'members',
      members: this.sortedMembers().map(memberToWire),
      maxMembers: this.maxMembers,
      hostOnlyControl: this.hostOnlyControl,
      serverMs: now,
    };
  }

  stateFrame(now) {
    return {
      type: 'state',
      playback: playbackToWire(this.playback, now),
      serverMs: now,
    };
  }

  queueFrame(now) {
    return {
      type: 'queue',
      queue: queueToWire(this.playback),
      serverMs: now,
    };
  }

  join(req, now) {
    for (const m of this.members.values()) {
      if (m.deviceId === req.deviceId) {
        m.userId = req.userId;
        m.displayName = req.displayName;
        m.avatarUrl = req.avatarUrl;
        m.lastSeenMs = now;
        m.token = crypto.randomBytes(24).toString('hex');
        return { member: m };
      }
    }
    if (this.members.size >= this.maxMembers) {
      return { error: 'party_full', message: 'Party is full' };
    }
    const member = {
      memberId: crypto.randomBytes(8).toString('hex'),
      userId: req.userId,
      deviceId: req.deviceId,
      displayName: req.displayName,
      avatarUrl: req.avatarUrl,
      isHost: this.members.size === 0,
      connected: false,
      joinedAtMs: now,
      lastSeenMs: now,
      token: crypto.randomBytes(24).toString('hex'),
      frameBudget: new TokenBucket(config.jam.frameRatePerSecond),
      controlBudget: new TokenBucket(config.jam.controlRatePerSecond),
    };
    this.members.set(member.memberId, member);
    this.emptySinceMs = null;
    return { member };
  }

  authenticate(token) {
    if (!token) return null;
    for (const m of this.members.values()) {
      if (timingSafeEqualStr(m.token, token)) return m;
    }
    return null;
  }

  markConnected(member, connected, now) {
    member.connected = connected;
    member.lastSeenMs = now;
    const anyConnected = [...this.members.values()].some((m) => m.connected);
    this.emptySinceMs = anyConnected ? null : (this.emptySinceMs ?? now);
  }

  leave(memberId, now) {
    const member = this.members.get(memberId);
    if (!member) return false;
    const wasHost = member.isHost;
    this.members.delete(memberId);
    if (wasHost && this.members.size > 0) {
      const nextHost = this.sortedMembers()[0];
      if (nextHost) nextHost.isHost = true;
    }
    const anyConnected = [...this.members.values()].some((m) => m.connected);
    this.emptySinceMs = anyConnected ? null : (this.emptySinceMs ?? now);
    return true;
  }

  mayControl(member) {
    return !this.hostOnlyControl || member.isHost;
  }

  positionAt(now) {
    return positionAt(this.playback, now);
  }

  setTrack(track, positionMs, isPlaying, memberId, actorName, now, explicitQueueIndex) {
    const p = this.playback;
    const clampedPos = Math.max(0, Number(positionMs) || 0);
    if (track) {
      if (typeof explicitQueueIndex === 'number' && explicitQueueIndex >= 0 && explicitQueueIndex < p.queue.length && p.queue[explicitQueueIndex]?.videoId === track.videoId) {
        p.queueIndex = explicitQueueIndex;
      } else {
        const idx = nearestIndexOf(p.queue, track.videoId, p.queueIndex);
        if (idx >= 0) p.queueIndex = idx;
      }
      if (p.track?.videoId !== track.videoId) {
        p.startedBy = memberId;
        p.startedByName = actorName;
      }
    }
    p.track = track;
    p.positionMs = clampedPos;
    p.isPlaying = !!isPlaying && !!track;
    p.anchorMs = p.isPlaying ? now + config.jam.playLeadMs : now;
    p.updatedBy = memberId;
    p.updatedAtMs = now;
    p.seq += 1;
  }

  play(positionMs, memberId, now) {
    const p = this.playback;
    const pos = typeof positionMs === 'number' && Number.isFinite(positionMs) ? Math.max(0, positionMs) : positionAt(p, now);
    p.positionMs = pos;
    p.isPlaying = !!p.track;
    p.anchorMs = p.isPlaying ? now + config.jam.playLeadMs : now;
    p.updatedBy = memberId;
    p.updatedAtMs = now;
    p.seq += 1;
  }

  pause(positionMs, memberId, now) {
    const p = this.playback;
    const pos = typeof positionMs === 'number' && Number.isFinite(positionMs) ? Math.max(0, positionMs) : positionAt(p, now);
    p.positionMs = pos;
    p.isPlaying = false;
    p.anchorMs = now;
    p.updatedBy = memberId;
    p.updatedAtMs = now;
    p.seq += 1;
  }

  seek(positionMs, memberId, now) {
    const p = this.playback;
    p.positionMs = Math.max(0, Number(positionMs) || 0);
    p.anchorMs = p.isPlaying ? now + config.jam.playLeadMs : now;
    p.updatedBy = memberId;
    p.updatedAtMs = now;
    p.seq += 1;
  }

  setQueue(items, requestedIndex, memberId, now) {
    const p = this.playback;
    const maxLen = config.jam.maxQueueLength;
    const capped = items.slice(0, maxLen);
    let idx = Number.isInteger(requestedIndex) ? requestedIndex : -1;
    if (idx < -1 || idx >= capped.length) idx = p.track ? nearestIndexOf(capped, p.track.videoId, 0) : -1;
    p.queue = capped;
    p.queueIndex = idx;
    p.queueSeq += 1;
    p.updatedBy = memberId;
    p.updatedAtMs = now;
    p.seq += 1;
  }

  queueAdd(tracks, playNext, memberId, now) {
    const p = this.playback;
    const insertAt = playNext ? Math.max(0, p.queueIndex + 1) : p.queue.length;
    const upcomingIds = new Set(p.queue.slice(Math.max(0, p.queueIndex + 1)).map((t) => t.videoId));
    const batchSeen = new Set();
    const filtered = [];
    for (const t of tracks) {
      if (t.fromAutoplay) {
        if (upcomingIds.has(t.videoId) || batchSeen.has(t.videoId)) continue;
        batchSeen.add(t.videoId);
      }
      filtered.push(t);
    }
    if (!filtered.length) return { changed: false };
    const currentUpcoming = Math.max(0, p.queue.length - (p.queueIndex + 1));
    const slotsLeft = config.jam.maxUpcomingQueue - currentUpcoming;
    if (slotsLeft <= 0) return { error: 'queue_full', message: `Queue holds at most ${config.jam.maxUpcomingQueue} upcoming tracks` };
    const toInsert = filtered.slice(0, slotsLeft);
    p.queue.splice(insertAt, 0, ...toInsert);
    p.queueSeq += 1;
    p.updatedBy = memberId;
    p.updatedAtMs = now;
    p.seq += 1;
    return { changed: true, added: toInsert.length };
  }

  queueRemove(videoId, index, memberId, now) {
    const p = this.playback;
    let target = -1;
    if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < p.queue.length) {
      target = index;
    } else if (videoId) {
      target = p.queue.findIndex((t, i) => i > p.queueIndex && t.videoId === videoId);
      if (target < 0) target = p.queue.findIndex((t) => t.videoId === videoId);
    }
    if (target < 0) return { error: 'not_found', message: 'Track not in queue' };
    if (target === p.queueIndex) return { error: 'invalid_remove', message: 'Cannot remove the active track' };
    p.queue.splice(target, 1);
    if (target < p.queueIndex) p.queueIndex -= 1;
    p.queueSeq += 1;
    p.updatedBy = memberId;
    p.updatedAtMs = now;
    p.seq += 1;
    return { ok: true };
  }

  queueClear(memberId, now) {
    const p = this.playback;
    const cutAfter = p.queueIndex >= 0 ? p.queueIndex + 1 : 0;
    if (p.queue.length <= cutAfter) return { error: 'no_upcoming', message: 'No upcoming tracks to clear' };
    p.queue.splice(cutAfter);
    p.queueSeq += 1;
    p.updatedBy = memberId;
    p.updatedAtMs = now;
    p.seq += 1;
    return { ok: true };
  }

  queueMove(fromIndex, toIndex, videoId, memberId, now) {
    const p = this.playback;
    let from = fromIndex;
    if (videoId && (from < 0 || from >= p.queue.length || p.queue[from]?.videoId !== videoId)) {
      const resolved = p.queue.findIndex((t, i) => i > p.queueIndex && t.videoId === videoId);
      if (resolved >= 0) from = resolved;
    }
    if (from <= p.queueIndex || toIndex <= p.queueIndex || from >= p.queue.length || toIndex >= p.queue.length) {
      return { error: 'invalid_move', message: 'Move indices out of upcoming bounds' };
    }
    if (from === toIndex) return { changed: false };
    const [moved] = p.queue.splice(from, 1);
    p.queue.splice(toIndex, 0, moved);
    p.queueSeq += 1;
    p.updatedBy = memberId;
    p.updatedAtMs = now;
    p.seq += 1;
    return { changed: true };
  }

  step(delta, memberId, actorName, now) {
    const p = this.playback;
    const nextIdx = p.queueIndex + delta;
    if (nextIdx < 0) return { error: 'start_of_queue', message: 'Already at the start of the queue' };
    if (nextIdx >= p.queue.length) return { error: 'end_of_queue', message: 'Reached the end of the queue' };
    p.queueIndex = nextIdx;
    this.setTrack(p.queue[nextIdx], 0, true, memberId, actorName, now, nextIdx);
    return { ok: true };
  }
}

export class PartyStore {
  constructor() {
    this.parties = new Map();
  }

  create(req, now) {
    if (this.parties.size >= config.jam.maxParties) {
      return { error: 'server_full', status: 503, message: 'Server party limit reached' };
    }
    let code = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      const candidate = generateCode();
      if (!this.parties.has(candidate)) {
        code = candidate;
        break;
      }
    }
    if (!code) return { error: 'code_exhausted', status: 503, message: 'Could not allocate party code' };
    const party = new Party(code, req.maxMembers ?? config.jam.maxMembers, now);
    if (typeof req.autoplayEnabled === 'boolean') party.playback.autoplayEnabled = req.autoplayEnabled;
    const joined = party.join(req, now);
    this.parties.set(code, party);
    return { party, member: joined.member };
  }

  get(code) {
    return this.parties.get(code) || null;
  }

  sweep(now) {
    const droppedCodes = [];
    const memberChangedParties = [];
    for (const [code, party] of this.parties.entries()) {
      if (now - party.createdAtMs > config.jam.partyMaxAgeMs) {
        this.parties.delete(code);
        droppedCodes.push(code);
        continue;
      }
      if (party.emptySinceMs !== null && now - party.emptySinceMs > config.jam.emptyPartyTtlMs) {
        this.parties.delete(code);
        droppedCodes.push(code);
        continue;
      }
      let removed = false;
      for (const m of [...party.members.values()]) {
        if (!m.connected && now - m.lastSeenMs > config.jam.disconnectGraceMs) {
          party.leave(m.memberId, now);
          removed = true;
        }
      }
      if (party.members.size === 0) {
        this.parties.delete(code);
        droppedCodes.push(code);
      } else if (removed) {
        memberChangedParties.push(party);
      }
    }
    return { droppedCodes, memberChangedParties };
  }
}
