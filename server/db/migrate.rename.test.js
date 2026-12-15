// Standalone test (no test framework in this repo, same convention as the server/routes/*.test.js
// files) for migrate.js's one-time `people`/`items.person_id` -> `creators`/`items.creator_id`
// rename — the exact path a real install that already ran the version which shipped the old
// names takes on its next boot after upgrading to this one.
// Run with: node server/db/migrate.rename.test.js

const path = require('path');
const fs = require('fs');
const os = require('os');
const { openDatabase } = require('./migrate');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-migrate-rename-'));
  const dbPath = path.join(dataDir, 'workshop.db');

  // Build a fully-formed, current-shape database (every table/column already migrated,
  // `creators`/`items.creator_id` included) via the real openDatabase/migrate pipeline, then
  // invert just that one rename directly — simulating exactly what's actually on disk for an
  // install that ran the version which still shipped `people`/`person_id`, with every other
  // column already up to date. Far more faithful than hand-writing a minimal old schema from
  // scratch, and not fragile to future schema changes the way pinning the real old schema.sql
  // text in this file would be.
  const db = openDatabase(dbPath);
  const jamie = { id: 'jamie-1', name: 'Jamie', created_at: Date.now() };
  db.prepare('INSERT INTO creators (id, name, created_at) VALUES (?, ?, ?)').run(jamie.id, jamie.name, jamie.created_at);
  const itemId = 'item-1';
  db.prepare('INSERT INTO items (id, name, item_no, saved_at, created_at, creator_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(itemId, 'Earrings', '123456', Date.now(), Date.now(), jamie.id);
  db.exec('ALTER TABLE creators RENAME TO people');
  db.exec('ALTER TABLE items RENAME COLUMN creator_id TO person_id');
  db.close();

  // Reopen it the way the app actually does on a real boot — fileMustExist, through the real
  // migrate() pipeline — and confirm the rename runs forward again, with the data intact.
  const reopened = openDatabase(dbPath, { fileMustExist: true });
  const peopleTable = reopened.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'people'").get();
  assert(!peopleTable, 'the old `people` table is gone after reopening');
  const itemCols = reopened.prepare('PRAGMA table_info(items)').all().map((c) => c.name);
  assert(!itemCols.includes('person_id') && itemCols.includes('creator_id'), `items.person_id was renamed to items.creator_id (got columns: ${itemCols.join(', ')})`);
  const creatorRow = reopened.prepare('SELECT * FROM creators WHERE id = ?').get(jamie.id);
  assert(creatorRow && creatorRow.name === 'Jamie', `Jamie's row survived the rename under the same id, in the renamed table (got ${JSON.stringify(creatorRow)})`);
  const itemRow = reopened.prepare('SELECT creator_id FROM items WHERE id = ?').get(itemId);
  assert(itemRow.creator_id === jamie.id, `the item's reference survived under the renamed column, still pointing at Jamie (got ${JSON.stringify(itemRow)})`);

  // Idempotent: a second reopen (nothing left to rename) doesn't error or touch anything further.
  reopened.close();
  const reopenedAgain = openDatabase(dbPath, { fileMustExist: true });
  const creatorRowAgain = reopenedAgain.prepare('SELECT * FROM creators WHERE id = ?').get(jamie.id);
  assert(creatorRowAgain && creatorRowAgain.name === 'Jamie', 'reopening a second time (already-renamed) is a no-op and the data is still there');
  reopenedAgain.close();

  fs.rmSync(dataDir, { recursive: true, force: true });

  if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nAll migrate.js rename tests passed.');
}
main();
