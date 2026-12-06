const express = require('express');
const db = require('../db');
const { uid } = require('../lib/ids');
const { requireEventManage, requireManageItems } = require('../middleware/auth');
const { requireFeature } = require('../lib/license');
const { variantLabel } = require('../lib/variants');
const { getBool } = require('../lib/settings');

const router = express.Router();
// Same roles as custom orders/event management (including lead), plus the 'consignment'
// feature flag — see server/lib/license.js. Default-allowed today (no tier restricts it yet),
// same as every other feature flag before any tier exists to turn one off. Routes that actually
// move real catalog stock (sending inventory, deleting an item/partner that still has unsold
// stock out, or :id/adjust when it reduces Sent) additionally require admin/manager — a silent
// stock adjustment with no sale record is the same stricter territory as server/routes/
// items.js's :id/make and :id/sell. requireManageItems covers the routes where that's always
// true; :id/adjust checks it inline since whether a given call touches stock depends on the body.
router.use(requireEventManage, requireFeature('consignment'));

const toPartner = (r) => ({ id: r.id, name: r.name, contact: r.contact, commissionPct: r.commission_pct, createdAt: r.created_at });
const toItem = (r) => ({
  id: r.id, partnerId: r.partner_id, itemId: r.item_id, variantId: r.variant_id, name: r.name, qtySent: r.qty_sent, qtySold: r.qty_sold,
  dateSent: r.date_sent, notes: r.notes, price: r.price, cost: r.cost,
});
// Wherever a consignment row's stock needs adjusting, it targets the variant it was sent from
// if it has one, never the parent item's own stock — same independence as checkout.
function adjustStock(row, delta) {
  if (!delta) return;
  if (row.variant_id) db.prepare('UPDATE item_variants SET stock = stock + ? WHERE id = ?').run(delta, row.variant_id);
  else if (row.item_id) db.prepare('UPDATE items SET stock = stock + ? WHERE id = ?').run(delta, row.item_id);
}

router.get('/partners', (req, res) => {
  const rows = db.prepare('SELECT * FROM consignment_partners ORDER BY name').all();
  res.json(rows.map(toPartner));
});

router.post('/partners', (req, res) => {
  const b = req.body || {};
  const row = {
    id: b.id || uid(), name: b.name || '', contact: b.contact || null,
    commission_pct: Math.max(0, Math.min(100, Number(b.commissionPct) || 0)),
  };
  const existing = b.id ? db.prepare('SELECT created_at FROM consignment_partners WHERE id = ?').get(b.id) : null;
  row.created_at = existing ? existing.created_at : Date.now();
  db.prepare(`
    INSERT INTO consignment_partners (id, name, contact, commission_pct, created_at) VALUES (@id, @name, @contact, @commission_pct, @created_at)
    ON CONFLICT(id) DO UPDATE SET name=@name, contact=@contact, commission_pct=@commission_pct
  `).run(row);
  res.json(toPartner(db.prepare('SELECT * FROM consignment_partners WHERE id = ?').get(row.id)));
});

// Stock-affecting (restoring whatever's still out, unsold, back to the catalog item it came
// from) — same stricter, admin/manager-only gate as the manual stock adjustments in
// server/routes/items.js (:id/make, :id/sell), not the lead-inclusive requireEventManage the
// rest of this router uses for partner/sale bookkeeping that never touches real stock.
router.delete('/partners/:id', requireManageItems, (req, res) => {
  const tx = db.transaction(() => {
    const items = db.prepare('SELECT * FROM consignment_items WHERE partner_id = ?').all(req.params.id);
    for (const it of items) {
      const qtyOut = Math.max(0, it.qty_sent - it.qty_sold);
      if (qtyOut > 0) adjustStock(it, qtyOut);
      db.prepare('DELETE FROM consignment_sales WHERE consignment_item_id = ?').run(it.id);
    }
    db.prepare('DELETE FROM consignment_items WHERE partner_id = ?').run(req.params.id);
    db.prepare('DELETE FROM consignment_partners WHERE id = ?').run(req.params.id);
  });
  tx();
  res.json({ ok: true });
});

// Items for one partner, with the running balance computed here rather than trusted from the
// client: out = sent - sold, owed = sold * price * (1 - commission%) — what's actually been
// marked sold so far (qty_sold, directly editable below — see :id/adjust), valued at this
// item's own stored price. costOnShelf/retailOnShelf/estProfit are the same idea for what's
// still unsold (qtyOut): retail * (1 - commission%) - cost. Both price and cost are null for
// the legacy free-text path (no item_id) or any row predating those columns, so every figure
// here is 0 rather than NaN for one of those — shown as "—" by the client rather than a
// misleading $0. totals sums all of the above across every item for this partner — the
// per-partner and across-all-partners rolling tallies public/app.js shows are built directly
// from this.
router.get('/partners/:id/items', (req, res) => {
  const items = db.prepare('SELECT * FROM consignment_items WHERE partner_id = ? ORDER BY date_sent DESC').all(req.params.id);
  const partner = db.prepare('SELECT * FROM consignment_partners WHERE id = ?').get(req.params.id);
  const pct = partner ? Number(partner.commission_pct) || 0 : 0;
  const totals = { owed: 0, costOnShelf: 0, retailOnShelf: 0, estProfit: 0 };
  const out = items.map((it) => {
    const qtyOut = Math.max(0, it.qty_sent - it.qty_sold);
    const hasPricing = it.price != null && it.cost != null;
    const owed = hasPricing ? Number(it.price) * it.qty_sold * (1 - pct / 100) : 0;
    const costOnShelf = hasPricing ? Number(it.cost) * qtyOut : 0;
    const retailOnShelf = hasPricing ? Number(it.price) * qtyOut : 0;
    const estProfit = hasPricing ? retailOnShelf * (1 - pct / 100) - costOnShelf : 0;
    totals.owed += owed;
    totals.costOnShelf += costOnShelf;
    totals.retailOnShelf += retailOnShelf;
    totals.estProfit += estProfit;
    return { ...toItem(it), qtyOut, owed, hasPricing, costOnShelf, retailOnShelf, estProfit };
  });
  res.json({ items: out, totals });
});

// Sending inventory to a partner is picked from the real catalog (itemId required — the UI
// only offers a match from the item list, same convention as custom orders' item picker) and
// comes out of that item's own stock immediately, same as a sale would: it's physically off
// the shelf. A plain rename/edit of an existing row (id supplied, item unchanged) skips the
// stock change — only a genuinely new row decrements, so this can't be replayed to re-deduct.
router.post('/items', requireManageItems, (req, res) => {
  const b = req.body || {};
  const existing = b.id ? db.prepare('SELECT * FROM consignment_items WHERE id = ?').get(b.id) : null;
  if (!b.partnerId) return res.status(400).json({ error: 'missing_partner' });
  // Always honors the full requested quantity, never floored at what's on record as in stock —
  // an inventory count being off (or just not set up yet) is never a reason to stop someone
  // from sending inventory. `had` is purely informational (what the catalog showed right
  // before this send), not a cap.
  const qtySent = Math.max(0, Math.round(Number(b.qtySent)) || 0);
  let item = null, variant = null, had = null;
  if (!existing && b.itemId) {
    item = db.prepare('SELECT * FROM items WHERE id = ?').get(b.itemId);
    if (!item) return res.status(400).json({ error: 'unknown_item', message: 'Pick an item from the catalog list.' });
    // Never trusted blindly — same defense-in-depth posture as sales.js: a variantId has to
    // actually resolve to a real combination of this same item, or it's treated as none.
    if (b.variantId) variant = db.prepare('SELECT * FROM item_variants WHERE id = ? AND item_id = ?').get(b.variantId, item.id);
    had = variant ? variant.stock : item.stock;
  }
  const effectivePrice = variant ? (variant.price_override ?? item.price) : (item ? item.price : null);
  const name = variant ? `${item.name} — ${variantLabel(JSON.parse(variant.values_json || '[]'))}` : (b.name || '');
  // Price defaults to the linked item/variant's own current price — imported automatically,
  // but the sender can override it (a consignment listing price doesn't have to match the
  // shop's own retail price). Cost is never client-supplied at all: always a snapshot of the
  // linked item's cost at this exact moment (never per-variant — see schema.sql), the internal
  // accounting figure the "estimated profit" totals above are built from.
  const row = {
    id: existing ? existing.id : uid(), partner_id: b.partnerId, item_id: b.itemId || null, variant_id: variant ? variant.id : null, name,
    qty_sent: qtySent, date_sent: b.dateSent || Date.now(), notes: b.notes || null,
    price: b.price !== undefined && b.price !== '' ? Math.max(0, Number(b.price)) || 0 : effectivePrice,
    cost: item ? item.cost : null,
  };
  // Off by default (see server/routes/settings.js) — sending inventory always goes through
  // regardless of recorded stock unless an admin has explicitly opted into blocking it, same
  // policy and same setting as checkout and the Items tab's manual Sell.
  if (item && !getBool('allowNegativeStock', true)) {
    const have = variant ? variant.stock : item.stock;
    if (have - qtySent < 0) {
      return res.status(409).json({ error: 'insufficient_stock', message: `Only ${have} "${name || item.name}" on hand — turn on "Allow stock to go negative" in Settings → Inventory to send past what's on record.` });
    }
  }
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO consignment_items (id, partner_id, item_id, variant_id, name, qty_sent, date_sent, notes, price, cost)
      VALUES (@id, @partner_id, @item_id, @variant_id, @name, @qty_sent, @date_sent, @notes, @price, @cost)
      ON CONFLICT(id) DO UPDATE SET item_id=@item_id, variant_id=@variant_id, name=@name, qty_sent=@qty_sent, date_sent=@date_sent, notes=@notes
    `).run(row);
    if (item) adjustStock(row, -qtySent);
  });
  tx();
  res.json({ ...toItem(db.prepare('SELECT * FROM consignment_items WHERE id = ?').get(row.id)), had });
});

router.delete('/items/:id', requireManageItems, (req, res) => {
  const tx = db.transaction(() => {
    const it = db.prepare('SELECT * FROM consignment_items WHERE id = ?').get(req.params.id);
    if (it) {
      const qtyOut = Math.max(0, it.qty_sent - it.qty_sold);
      if (qtyOut > 0) adjustStock(it, qtyOut);
    }
    db.prepare('DELETE FROM consignment_sales WHERE consignment_item_id = ?').run(req.params.id);
    db.prepare('DELETE FROM consignment_items WHERE id = ?').run(req.params.id);
  });
  tx();
  res.json({ ok: true });
});

// Direct, in-place correction of Sent and/or Sold — for a rotation (the partner hands back
// unsold stock, or a recount finds a different number out there) or reporting sales in bulk,
// without logging each sale as its own transaction. The request body carries only the one
// field actually being edited (see public/app.js — Sent and Sold each have their own debounce
// timer and only ever send their own value); the other defaults to its current stored value
// rather than whatever the *other* input element currently shows, so editing one field can
// never read, let alone clobber, the other's in-flight edit.
//
// Sold can move either direction freely (0..qtySent) — owed is computed live from qty_sold *
// price above, so there's no separate sales ledger to keep in sync. Sent can move either
// direction too, always honoring the full requested number: an increase decrements real stock
// by the full amount (same as "+ Send inventory" above), even past 0; a decrease restores the
// difference. Either way it's floored at qtySold — can't un-send what's already marked sold.
// No blanket requireManageItems:
// adjusting Sold alone never touches real stock, so it's lead-accessible like the old per-sale
// logging was; only a request that actually changes Sent (either direction) requires
// admin/manager, checked inline once we know whether this particular call does that.
router.post('/items/:id/adjust', (req, res) => {
  const it = db.prepare('SELECT * FROM consignment_items WHERE id = ?').get(req.params.id);
  if (!it) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {};
  let qtySold = b.qtySold !== undefined ? Math.max(0, Math.round(Number(b.qtySold)) || 0) : it.qty_sold;
  // Sent always honors the full requested number in either direction — never floored at what's
  // on record as real stock. An increase just takes that much more from stock (which can go
  // negative — the count needing reconciling is never a reason to block the send).
  let qtySent = b.qtySent !== undefined ? Math.max(0, Math.round(Number(b.qtySent)) || 0) : it.qty_sent;
  qtySent = Math.max(qtySent, qtySold); // can't un-send below what's marked sold
  qtySold = Math.min(qtySold, qtySent); // nor mark more sold than was ever sent
  if (qtySent !== it.qty_sent && !['admin', 'manager'].includes(req.user.role)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const delta = qtySent - it.qty_sent; // positive: more sent, taken from real stock; negative: restored to it
  // Same opt-in blocking as a brand-new send (see POST /items above) — only matters when delta
  // is actually taking more from stock, never when it's restoring some.
  if (delta > 0 && !getBool('allowNegativeStock', true)) {
    const have = it.variant_id
      ? db.prepare('SELECT stock FROM item_variants WHERE id = ?').get(it.variant_id)?.stock
      : (it.item_id ? db.prepare('SELECT stock FROM items WHERE id = ?').get(it.item_id)?.stock : null);
    if (have != null && have - delta < 0) {
      return res.status(409).json({ error: 'insufficient_stock', message: `Only ${have} "${it.name}" on hand — turn on "Allow stock to go negative" in Settings → Inventory to send more than what's on record.` });
    }
  }
  const tx = db.transaction(() => {
    if (delta !== 0) adjustStock(it, -delta);
    db.prepare('UPDATE consignment_items SET qty_sent = ?, qty_sold = ? WHERE id = ?').run(qtySent, qtySold, it.id);
  });
  tx();
  res.json({ ok: true, qtySent, qtySold, delta });
});

module.exports = router;
