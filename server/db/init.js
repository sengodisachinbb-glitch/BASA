import { flushDb, getDb, one } from './database.js';
import { config } from '../config.js';

async function main() {
  await getDb();
  await flushDb();
  const counts = await one(
    `SELECT
      (SELECT COUNT(*) FROM users) AS users,
      (SELECT COUNT(*) FROM playlists) AS playlists,
      (SELECT COUNT(*) FROM liked_tracks) AS liked_tracks,
      (SELECT COUNT(*) FROM listening_history) AS listening_history,
      (SELECT COUNT(*) FROM addons_sources) AS sources`,
  );
  console.log(`[db:init] Initialized SQLite database at ${config.dbPath}`, counts);
}

main().catch((err) => {
  console.error('[db:init] Error:', err);
  process.exit(1);
});
