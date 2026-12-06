import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';
import { DEFAULT_USER_ID, one, run } from '../db/database.js';
import { SESSION_COOKIE_NAME, signSessionToken } from '../middleware/auth.js';
import { rateLimitMiddleware } from '../middleware/rateLimit.js';

export function createAuthRouter() {
  const router = Router();
  const authLimit = rateLimitMiddleware({ windowMs: 60_000, limit: 30, message: 'Too many authentication attempts' });

  function isCrossOriginFrontend() {
    if (!config.isProd || !config.frontendUrl || !config.publicBaseUrl) return false;
    try {
      return new URL(config.frontendUrl).origin !== new URL(config.publicBaseUrl).origin;
    } catch {
      return false;
    }
  }

  function setSessionCookie(res, token) {
    const crossSite = isCrossOriginFrontend();
    const isHttps = config.publicBaseUrl.startsWith('https://') || config.frontendUrl.startsWith('https://');
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: crossSite ? 'none' : 'lax',
      secure: (config.isProd && isHttps) || crossSite,
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/',
    });
  }

  router.get('/me', (req, res) => {
    res.json({
      user: {
        id: req.user.id,
        email: req.user.email,
        displayName: req.user.display_name,
        avatarUrl: req.user.avatar_url,
        isLocalProfile: !!req.isDefaultLocalProfile,
      },
    });
  });

  router.patch('/profile', async (req, res) => {
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 80) : '';
    const avatarUrl =
      typeof req.body?.avatarUrl === 'string' && /^https?:\/\//i.test(req.body.avatarUrl.trim())
        ? req.body.avatarUrl.trim().slice(0, 1000)
        : req.user.avatar_url;
    if (!displayName) {
      return res.status(400).json({ error: 'invalid_name', message: 'Display name is required' });
    }
    await run('UPDATE users SET display_name = ?, avatar_url = ?, updated_at = ? WHERE id = ?', [
      displayName,
      avatarUrl || null,
      Date.now(),
      req.user.id,
    ]);
    res.json({
      user: {
        id: req.user.id,
        email: req.user.email,
        displayName,
        avatarUrl: avatarUrl || null,
        isLocalProfile: !!req.isDefaultLocalProfile,
      },
    });
  });

  router.post('/register', authLimit, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 80) : '';

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'invalid_email', message: 'Valid email is required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'weak_password', message: 'Password must be at least 6 characters' });
    }
    const existing = await one('SELECT id FROM users WHERE email = ?', [email]);
    if (existing) {
      return res.status(409).json({ error: 'email_exists', message: 'An account with this email already exists' });
    }

    const id = uuidv4();
    const now = Date.now();
    const hash = await bcrypt.hash(password, 10);
    const name = displayName || email.split('@')[0];
    await run(
      'INSERT INTO users (id, email, password_hash, display_name, avatar_url, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
      [id, email, hash, name, now, now],
    );

    const token = signSessionToken({ id, email });
    setSessionCookie(res, token);
    res.status(201).json({
      token,
      user: { id, email, displayName: name, avatarUrl: null, isLocalProfile: false },
    });
  });

  router.post('/login', authLimit, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const user = await one('SELECT * FROM users WHERE email = ?', [email]);
    if (!user || !user.password_hash) {
      return res.status(401).json({ error: 'invalid_credentials', message: 'Invalid email or password' });
    }
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) {
      return res.status(401).json({ error: 'invalid_credentials', message: 'Invalid email or password' });
    }
    const token = signSessionToken(user);
    setSessionCookie(res, token);
    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.display_name,
        avatarUrl: user.avatar_url,
        isLocalProfile: user.id === DEFAULT_USER_ID,
      },
    });
  });

  router.post('/logout', (_req, res) => {
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });

  return router;
}
