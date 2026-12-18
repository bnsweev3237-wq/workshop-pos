const express = require('express');
const db = require('../db');
const { uid } = require('../lib/ids');
const { requireEventManage } = require('../middleware/auth');

const router = express.Router();
router.use(requireEventManage); // same roles as event management/charity rules: admin, manager, lead

// category '' means "every item in scope" — see schema.sql for why it's '' and not NULL.
// eventId null means a standalone rule (always active); checkout (sales.js) matches both an
// event's own rules and the standalone list, preferring the event-specific one.
const toPublic = (r) => ({
  id: r.id, eventId: r.event_id, category: r.category, allItems: r.category === '',
  discountType: r.discount_type, discountValue: r.discount_value,
});

router.get('/', (req, res) => {
  const eventId = typeof req.query.eventId === 'string' && req.query.eventId ? req.query.eventId : null;
  const rows = eventId
    ? db.prepare('SELECT * FROM discount_rules WHERE event_id = ? ORDER BY category').all(eventId)
    : db.prepare('SELECT * FROM discount_rules WHERE event_id IS NULL ORDER BY category').all();
  res.json(rows.map(toPublic));
});

router.post('/', (req, res) => {
  const { eventId, category, allItems, discountType, discountValue } = req.body || {};
  const cat = allItems ? '' : String(category || '').trim();
  const type = discountType === 'amt' ? 'amt' : 'pct';
  const rawValue = Number(discountValue);
  if ((!allItems && !cat) || !isFinite(rawValue) || rawValue <= 0) {
    return res.status(400).json({ error: 'invalid_input' });
  }
  const value = type === 'pct' ? Math.max(0, Math.min(100, rawValue)) : Math.max(0, rawValue);
  const evId = typeof eventId === 'string' && eventId ? eventId : null;
  if (evId && !db.prepare('SELECT 1 FROM events WHERE id = ?').get(evId)) {
    return res.status(400).json({ error: 'unknown_event' });
  }

  if (evId) {
    db.prepare(`
      INSERT INTO discount_rules (id, event_id, category, discount_type, discount_value, created_at)
      VALUES (@id, @eventId, @category, @type, @value, @createdAt)
      ON CONFLICT(event_id, category) WHERE event_id IS NOT NULL DO UPDATE SET discount_type = excluded.discount_type, discount_value = excluded.discount_value
    `).run({ id: uid(), eventId: evId, category: cat, type, value, createdAt: Date.now() });
    return res.json(toPublic(db.prepare('SELECT * FROM discount_rules WHERE event_id = ? AND category = ?').get(evId, cat)));
  }

  // Standalone rules (event_id IS NULL) can't rely on the unique index for upsert-by-category —
  // SQL NULLs are never equal to each other, so ON CONFLICT above wouldn't catch a second
  // standalone row for the same category. Update in place if one already exists, insert otherwise.
  const existing = db.prepare('SELECT id FROM discount_rules WHERE event_id IS NULL AND category = ?').get(cat);
  if (existing) {
    db.prepare('UPDATE discount_rules SET discount_type = ?, discount_value = ? WHERE id = ?').run(type, value, existing.id);
    return res.json(toPublic(db.prepare('SELECT * FROM discount_rules WHERE id = ?').get(existing.id)));
  }
  const id = uid();
  db.prepare('INSERT INTO discount_rules (id, event_id, category, discount_type, discount_value, created_at) VALUES (?, NULL, ?, ?, ?, ?)')
    .run(id, cat, type, value, Date.now());
  res.json(toPublic(db.prepare('SELECT * FROM discount_rules WHERE id = ?').get(id)));
});

router.delete('/:id', (req, res) => {
  db.prepare('DELETE FROM discount_rules WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

module.exports = router;
