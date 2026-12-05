import { config } from '../config.js';

export function clientIp(req) {
  if (config.jam.trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const first = xff.split(',')[0].trim();
      if (first) return first;
    }
  }
  return req.socket?.remoteAddress || req.ip || '127.0.0.1';
}

export function createIpRateLimiter({ windowMs, limit, maxEntries = 10000 }) {
  const buckets = new Map();

  function sweep(now) {
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) buckets.delete(key);
    }
  }

  return function allow(key, now = Date.now()) {
    if (buckets.size > maxEntries * 0.8) sweep(now);
    const current = buckets.get(key);
    if (!current || current.resetAt <= now) {
      if (!current && buckets.size >= maxEntries) {
        sweep(now);
        if (buckets.size >= maxEntries) return false;
      }
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (current.count >= limit) return false;
    current.count += 1;
    return true;
  };
}

export function rateLimitMiddleware({ windowMs = 60_000, limit = 120, code = 'rate_limited', message = 'Too many requests' } = {}) {
  const allow = createIpRateLimiter({ windowMs, limit });
  return (req, res, next) => {
    if (!allow(clientIp(req))) {
      return res.status(429).json({ error: code, message });
    }
    next();
  };
}
