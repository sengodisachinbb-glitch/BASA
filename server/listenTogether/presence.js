import { config } from '../config.js';

export class PresenceTracker {
  constructor() {
    this.entries = new Map(); // id -> { platform, expiresAt }
    this.counts = { online: 0, android: 0, pc: 0, updatedAt: new Date().toISOString() };
  }

  ttlMs() {
    return (config.jam.presenceIntervalSec + config.jam.presenceGraceSec) * 1000;
  }

  ping(id, platform, open, now = Date.now()) {
    if (!open) {
      this.entries.delete(id);
      this.sweep(now);
      return;
    }
    if (!this.entries.has(id) && this.entries.size >= config.jam.presenceMaxEntries) {
      this.sweep(now);
      if (this.entries.size >= config.jam.presenceMaxEntries) return;
    }
    this.entries.set(id, { platform, expiresAt: now + this.ttlMs() });
    this.recompute(now);
  }

  sweep(now = Date.now()) {
    for (const [id, entry] of this.entries.entries()) {
      if (entry.expiresAt <= now) this.entries.delete(id);
    }
    this.recompute(now);
  }

  recompute(now = Date.now()) {
    let android = 0;
    let pc = 0;
    for (const entry of this.entries.values()) {
      if (entry.expiresAt <= now) continue;
      if (entry.platform === 'android') android++;
      else if (entry.platform === 'pc') pc++;
    }
    this.counts = { online: android + pc, android, pc, updatedAt: new Date(now).toISOString() };
  }
}
