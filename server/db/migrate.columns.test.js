// Standalone test (no test framework in this repo, same convention as migrate.rename.test.js)
// for migrate.js's ensureColumn() upgrade path on shopify_connection specifically — the exact
// bug a real install hit live: it had already connected a Shopify store under the schema
// shipped before refresh_token_encrypted/access_token_expires_at/refresh_token_expires_at
// existed, so its shopify_connection table predates those columns. CREATE TABLE IF NOT EXISTS
// (schema.sql) only helps a brand-new table; an existing one needs ensureColumn to actually run
// ALTER TABLE ADD COLUMN against it, which is what this proves.
// Run with: node server/db/migrate.columns.test.js

const path = require('path');
const fs = require('fs');
const os = require('os');
const Database = require('better-sqlite3');
const { migrate } = require('./migrate');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-migrate-columns-'));
  const dbPath = path.join(dataDir, 'workshop.db');
  const db = new Database(dbPath);

  // The exact pre-expiring-token shape shopify_connection shipped with — see this file's own
  // history for the real CREATE TABLE this is copied from.
  db.exec(`
    CREATE TABLE shopify_connection (
      id TEXT PRIMARY KEY DEFAULT 'default',
      shop_domain TEXT NOT NULL,
      access_token_encrypted TEXT NOT NULL,
      scope TEXT,
      location_id TEXT,
      connected_at INTEGER NOT NULL,
      last_sync_error TEXT,
      last_sync_at INTEGER
    )
  `);
  db.prepare("INSERT INTO shopify_connection (id, shop_domain, access_token_encrypted, connected_at) VALUES ('default', 'realtest.myshopify.com', 'already-encrypted-blob', 123456)").run();

  migrate(db);

  const cols = db.prepare('PRAGMA table_info(shopify_connection)').all().map((c) => c.name);
  assert(cols.includes('refresh_token_encrypted'), `migrate() adds refresh_token_encrypted to an existing shopify_connection table (got columns: ${cols.join(', ')})`);
  assert(cols.includes('access_token_expires_at'), 'migrate() adds access_token_expires_at');
  assert(cols.includes('refresh_token_expires_at'), 'migrate() adds refresh_token_expires_at');

  const row = db.prepare("SELECT * FROM shopify_connection WHERE id = 'default'").get();
  assert(row && row.shop_domain === 'realtest.myshopify.com' && row.access_token_encrypted === 'already-encrypted-blob', 'the existing connection row survives the migration untouched, not dropped or reset');
  assert(row.refresh_token_encrypted == null, 'the new columns come in NULL for a pre-existing row, not some default that would look like a real token');

  // Idempotent: running it again (already migrated) doesn't error or duplicate anything.
  migrate(db);
  const colsAgain = db.prepare('PRAGMA table_info(shopify_connection)').all().map((c) => c.name);
  assert(colsAgain.filter((c) => c === 'refresh_token_encrypted').length === 1, 'running migrate() again on an already-upgraded table is a no-op, not a duplicate-column error');

  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });

  if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nAll migrate.js shopify_connection column tests passed.');
}
main();
