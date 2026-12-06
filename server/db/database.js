import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';
import { config } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

export const DEFAULT_USER_ID = 'local-default';

let dbPromise = null;
let flushTimer = null;
let dirty = false;

function scheduleFlush(db) {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (dirty) saveDatabaseSync(db);
  }, 500);
}

export function saveDatabaseSync(db) {
  if (!db) return;
  try {
    const data = db.export();
    const tmp = `${config.dbPath}.tmp`;
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
    fs.writeFileSync(tmp, Buffer.from(data));
    fs.renameSync(tmp, config.dbPath);
    dirty = false;
  } catch (err) {
    console.error('[db] Failed to persist SQLite database:', err);
  }
}

export async function getDb() {
  if (config.ephemeralSqliteBlocked) {
    throw new Error(
      '[db] ERR_VERCEL_EPHEMERAL_SQLITE: SQLite persistence (basa.db) cannot run safely on Vercel ephemeral serverless storage without losing user data. Deploy @basa/server on a persistent Node.js host (Railway, Render, or VPS with a mounted /data disk) and connect Vercel via VITE_API_BASE_URL.',
    );
  }
  if (dbPromise) return dbPromise;
  dbPromise = (async () => {
    const SQL = await initSqlJs();
    const existing = fs.existsSync(config.dbPath) ? fs.readFileSync(config.dbPath) : null;
    const db = existing ? new SQL.Database(existing) : new SQL.Database();
    const schema = fs.readFileSync(SCHEMA_PATH, 'utf8');
    db.run(schema);

    // Ensure the default local BASA profile exists so standalone single-user setups persist immediately.
    const now = Date.now();
    const existingUser = queryOne(db, 'SELECT id FROM users WHERE id = ?', [DEFAULT_USER_ID]);
    if (!existingUser) {
      db.run(
        'INSERT INTO users (id, email, password_hash, display_name, avatar_url, created_at, updated_at) VALUES (?, NULL, NULL, ?, NULL, ?, ?)',
        [DEFAULT_USER_ID, 'BASA Listener', now, now],
      );
      saveDatabaseSync(db);
    }

    process.on('beforeExit', () => saveDatabaseSync(db));
    return db;
  })();
  return dbPromise;
}

function normalizeParams(params = []) {
  return params.map((p) => (p === undefined ? null : p));
}

export function queryAll(db, sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(normalizeParams(params));
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally {
    stmt.free();
  }
}

export function queryOne(db, sql, params = []) {
  const rows = queryAll(db, sql, params);
  return rows[0] ?? null;
}

export function execute(db, sql, params = []) {
  db.run(sql, normalizeParams(params));
  scheduleFlush(db);
}

export async function all(sql, params = []) {
  const db = await getDb();
  return queryAll(db, sql, params);
}

export async function one(sql, params = []) {
  const db = await getDb();
  return queryOne(db, sql, params);
}

export async function run(sql, params = []) {
  const db = await getDb();
  execute(db, sql, params);
}

export async function flushDb() {
  const db = await getDb();
  saveDatabaseSync(db);
}
