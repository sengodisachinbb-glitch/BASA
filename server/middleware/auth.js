import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { DEFAULT_USER_ID, one } from '../db/database.js';

export const SESSION_COOKIE_NAME = 'basa_session';

export function signSessionToken(user) {
  return jwt.sign({ sub: user.id, email: user.email || null }, config.jwtSecret, { expiresIn: '30d' });
}

export function extractBearerOrCookieToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === 'string') {
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0 && part.slice(0, idx).trim() === SESSION_COOKIE_NAME) {
        try {
          return decodeURIComponent(part.slice(idx + 1).trim());
        } catch {
          return part.slice(idx + 1).trim();
        }
      }
    }
  }
  return null;
}

export async function resolveUser(req, _res, next) {
  const token = extractBearerOrCookieToken(req);
  if (token) {
    try {
      const decoded = jwt.verify(token, config.jwtSecret);
      if (decoded && typeof decoded.sub === 'string') {
        const user = await one('SELECT id, email, display_name, avatar_url, created_at FROM users WHERE id = ?', [decoded.sub]);
        if (user) {
          req.user = user;
          req.isDefaultLocalProfile = user.id === DEFAULT_USER_ID;
          return next();
        }
      }
    } catch {
      // Invalid or expired token falls back cleanly to local default profile
    }
  }
  const fallback = await one('SELECT id, email, display_name, avatar_url, created_at FROM users WHERE id = ?', [DEFAULT_USER_ID]);
  req.user = fallback || { id: DEFAULT_USER_ID, email: null, display_name: 'BASA Listener', avatar_url: null };
  req.isDefaultLocalProfile = true;
  next();
}
