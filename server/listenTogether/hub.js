export class PartyHub {
  constructor() {
    this.rooms = new Map(); // code -> Map<memberId, ws>
  }

  attach(code, memberId, ws) {
    let room = this.rooms.get(code);
    if (!room) {
      room = new Map();
      this.rooms.set(code, room);
    }
    const prev = room.get(memberId);
    if (prev && prev !== ws) {
      try { prev.close(4000, 'replaced'); } catch {}
    }
    room.set(memberId, ws);
  }

  detach(code, memberId, ws) {
    const room = this.rooms.get(code);
    if (!room) return;
    if (room.get(memberId) === ws) {
      room.delete(memberId);
      if (room.size === 0) this.rooms.delete(code);
    }
  }

  sendToMember(code, memberId, frame) {
    const ws = this.rooms.get(code)?.get(memberId);
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch {}
  }

  broadcast(code, frame, skipMemberId = null) {
    const room = this.rooms.get(code);
    if (!room) return;
    const payload = JSON.stringify(frame);
    for (const [mid, ws] of room.entries()) {
      if (skipMemberId && mid === skipMemberId) continue;
      if (ws.readyState === 1) {
        try { ws.send(payload); } catch {}
      }
    }
  }

  dropParty(code) {
    const room = this.rooms.get(code);
    if (!room) return;
    for (const ws of room.values()) {
      try { ws.close(1000, 'party_closed'); } catch {}
    }
    this.rooms.delete(code);
  }

  onlineCodes() {
    return [...this.rooms.keys()];
  }

  totalConnectedMembers() {
    let total = 0;
    for (const room of this.rooms.values()) total += room.size;
    return total;
  }
}
