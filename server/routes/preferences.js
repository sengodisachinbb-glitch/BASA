import { Router } from 'express';
import { all, run } from '../db/database.js';

export function createPreferencesRouter() {
  const router = Router();

  router.get('/', async (req, res) => {
    const rows = await all('SELECT pref_key, pref_value_json, updated_at FROM user_preferences WHERE user_id = ?', [
      req.user.id,
    ]);
    const preferences = {};
    for (const row of rows) {
      try {
        preferences[row.pref_key] = JSON.parse(row.pref_value_json);
      } catch {
        // Ignore corrupt JSON
      }
    }
    res.json({ preferences });
  });

  router.put('/', async (req, res) => {
    const entries = req.body?.preferences;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      return res.status(400).json({ error: 'invalid_payload', message: 'Expected preferences object' });
    }
    const now = Date.now();
    for (const [key, value] of Object.entries(entries)) {
      if (typeof key !== 'string' || !key.trim() || key.length > 120) continue;
      if (value === undefined) continue;
      await run(
        `INSERT INTO user_preferences (user_id, pref_key, pref_value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, pref_key) DO UPDATE SET pref_value_json = excluded.pref_value_json, updated_at = excluded.updated_at`,
        [req.user.id, key.trim(), JSON.stringify(value), now],
      );
    }
    res.json({ ok: true, updatedAt: now });
  });

  router.patch('/:key', async (req, res) => {
    const key = (req.params.key || '').trim();
    if (!key || key.length > 120) {
      return res.status(400).json({ error: 'invalid_key', message: 'Invalid preference key' });
    }
    const value = req.body?.value;
    if (value === undefined) {
      await run('DELETE FROM user_preferences WHERE user_id = ? AND pref_key = ?', [req.user.id, key]);
      return res.json({ ok: true, deleted: true });
    }
    const now = Date.now();
    await run(
      `INSERT INTO user_preferences (user_id, pref_key, pref_value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, pref_key) DO UPDATE SET pref_value_json = excluded.pref_value_json, updated_at = excluded.updated_at`,
      [req.user.id, key, JSON.stringify(value), now],
    );
    res.json({ ok: true, key, value, updatedAt: now });
  });

  return router;
}
