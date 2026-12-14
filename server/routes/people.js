const express = require('express');
const db = require('../db');
const { uid } = require('../lib/ids');
const { requireManageItems, requireAdmin } = require('../middleware/auth');

const router = express.Router();

const toPublic = (r) => ({ id: r.id, name: r.name, createdAt: r.created_at });

// Read access matches items (admin + manager) — the item editor's "Assigned to" dropdown and
// the material-cost-owed report both need this list. Managing the list itself (add/rename/
// delete) is Settings-only, below. Same shape as server/routes/sources.js.
router.get('/', requireManageItems, (req, res) => {
  const rows = db.prepare('SELECT * FROM people ORDER BY name COLLATE NOCASE').all();
  res.json(rows.map(toPublic));
});

router.post('/', requireAdmin, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ error: 'invalid_input' });
  const row = { id: b.id || uid(), name, created_at: b.createdAt || Date.now() };
  db.prepare(`
    INSERT INTO people (id, name, created_at) VALUES (@id, @name, @created_at)
    ON CONFLICT(id) DO UPDATE SET name=@name
  `).run(row);
  res.json(toPublic(row));
});

router.delete('/:id', requireAdmin, (req, res) => {
  // Items assigned to this person go back to unassigned rather than being left pointing at a
  // deleted id — same pitfall, same fix, as sources.js's own delete route. Past sales already
  // snapshot personId/personName onto their own lines_json at checkout time (see sales.js), so
  // a report built from those is unaffected either way.
  db.prepare('UPDATE items SET person_id = NULL WHERE person_id = ?').run(req.params.id);
  db.prepare('DELETE FROM people WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

module.exports = router;
