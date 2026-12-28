const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const { uid, genItemNo } = require('../lib/ids');
const { requireManageItems, requireReports, requireLogin } = require('../middleware/auth');
const { toCsv, parseCsvObjects } = require('../lib/csv');
const { validatePhoto } = require('../lib/photos');
const { checkUsageCap } = require('../lib/license');
const { variantLabel } = require('../lib/variants');
const { getBool } = require('../lib/settings');

const router = express.Router();

// Public, no login required — a QR code or barcode on a price tag (public/app.js's
// printPriceTags()) encodes a URL that lands here with no session at all. Deliberately the
// narrowest possible response: only what's already printed on the tag anyway (name, price,
// and a photo if there is one) — never stock, cost, notes, or anything else a cashier-role
// session doesn't already see. Rate-limited since it's the one unauthenticated way into this
// router — nothing sensitive to steal, but no reason to let it be scraped at will either.
const lookupLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too_many_requests' },
});
router.get('/lookup/:itemNo', lookupLimiter, (req, res) => {
  // test = 0: the test catalog is sandbox-only data, never meant to be reachable by a real
  // scan regardless of what mode the shop's own browser session happens to be in right now.
  // inactive = 0: an old price tag for an item that's since been retired shouldn't resolve
  // here either — same "hidden from every selling/lookup surface" rule as everywhere else.
  const row = db.prepare('SELECT name, price, photo FROM items WHERE item_no = ? AND test = 0 AND inactive = 0').get(req.params.itemNo);
  if (row) return res.json({ name: row.name, price: row.price, photo: row.photo || '' });
  // Not a plain item's own number — try a variant's, falling back to its parent item's name/
  // photo with the variant's own label composed in, and its price override if it has one.
  const variant = db.prepare(`
    SELECT iv.values_json, iv.price_override, i.name AS item_name, i.price AS item_price, i.photo
    FROM item_variants iv JOIN items i ON i.id = iv.item_id
    WHERE iv.item_no = ? AND i.test = 0 AND i.inactive = 0
  `).get(req.params.itemNo);
  if (!variant) return res.status(404).json({ error: 'not_found' });
  const label = variantLabel(JSON.parse(variant.values_json || '[]'));
  res.json({
    name: label ? `${variant.item_name} — ${label}` : variant.item_name,
    price: variant.price_override ?? variant.item_price,
    photo: variant.photo || '',
  });
});

// A single item can belong to several categories (item_categories, a join table — see
// schema.sql; the old single `items.category` column is deprecated and no longer written).
// Bulk-fetched once per list call rather than per row, to avoid an N+1 query.
function categoriesByItem(itemIds) {
  const map = new Map();
  if (!itemIds.length) return map;
  const placeholders = itemIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT item_id, category FROM item_categories WHERE item_id IN (${placeholders}) ORDER BY category`).all(...itemIds);
  for (const r of rows) {
    if (!map.has(r.item_id)) map.set(r.item_id, []);
    map.get(r.item_id).push(r.category);
  }
  return map;
}
const categoriesFor = (itemId) => db.prepare('SELECT category FROM item_categories WHERE item_id = ? ORDER BY category').all(itemId).map((r) => r.category);

// Same batch-fetch-once discipline as categoriesByItem above, for each item's variant
// combinations — used by both the public and full item shapes, since a variant's own
// stock/price are sellable information a cashier needs, not cost-level data.
function variantsByItem(itemIds) {
  const map = new Map();
  if (!itemIds.length) return map;
  const placeholders = itemIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM item_variants WHERE item_id IN (${placeholders}) ORDER BY item_id, sort_order`).all(...itemIds);
  for (const r of rows) {
    if (!map.has(r.item_id)) map.set(r.item_id, []);
    map.get(r.item_id).push(r);
  }
  return map;
}
const variantsFor = (itemId) => db.prepare('SELECT * FROM item_variants WHERE item_id = ? ORDER BY sort_order').all(itemId);

// Batch-resolves each promo's reward item name (for display — "Buy 2, get a Widget free")
// the same way categoriesByItem batches category lookups above, rather than a query per row.
function promoFreeNamesByItem(rows) {
  const ids = [...new Set(rows.map((r) => r.promo_free_item_id).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  const placeholders = ids.map(() => '?').join(',');
  for (const r of db.prepare(`SELECT id, name FROM items WHERE id IN (${placeholders})`).all(...ids)) map.set(r.id, r.name);
  return map;
}
// Active only when both legs are set — a half-filled promo (e.g. buy qty typed in, then
// cleared) is the same as no promo at all, never "buy 0 get 0 free".
const hasPromo = (r) => Number(r.promo_buy_qty) > 0 && Number(r.promo_get_qty) > 0;

// Batch-resolves each item's credited creator's name (for display in the Items/Reports list) —
// same one-query-for-the-whole-page discipline as promoFreeNamesByItem above.
function creatorNamesByItem(rows) {
  const ids = [...new Set(rows.map((r) => r.creator_id).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  const placeholders = ids.map(() => '?').join(',');
  for (const r of db.prepare(`SELECT id, name FROM creators WHERE id IN (${placeholders})`).all(...ids)) map.set(r.id, r.name);
  return map;
}

// What a cashier on the Sell page is allowed to see: enough to ring something up, nothing
// about what it costs to make or what it's priced to earn — that's the whole reason this
// split exists now that there's a real server to enforce it (the artifact version couldn't).
// categories is included even though it's "extra" — it's not cost/profit data.
// notForShows travels with the public shape too — it's what lets the Sell page leave this
// item off the grid at any event, which a cashier's own item list has to be able to do.
// photo is deliberately left out — this list is polled regularly and cached offline for the
// Sell page, and every item's photo riding along on every poll would make that far heavier
// for no benefit the Sell grid doesn't already get from the item's name and number.
// promoFreeName is this item's reward item's name, resolved by the caller (promoFreeNamesByItem)
// — only ever shown, never trusted back; the server recomputes the real promo at checkout from
// promoBuyQty/promoGetQty/promoFreeItemId themselves (server/routes/sales.js).
// A variant's price is always resolved here (priceOverride ?? the item's own price) — never
// left to the client to compute, same discipline as everything else in this "public" shape.
const toPublicVariant = (v, itemPrice) => ({ id: v.id, values: JSON.parse(v.values_json || '[]'), itemNo: v.item_no, price: v.price_override ?? itemPrice, stock: v.stock, low: v.low });
// The full/editor shape keeps the raw priceOverride (nullable) rather than resolving it, so
// the editor can tell "no override" apart from "overridden to the same number as the price".
const toFullVariant = (v) => ({ id: v.id, values: JSON.parse(v.values_json || '[]'), itemNo: v.item_no, priceOverride: v.price_override, stock: v.stock, low: v.low });

const toPublicItem = (r, categories, promoFreeName, variants) => ({
  id: r.id, name: r.name, itemNo: r.item_no, categories: categories || [], price: r.price, stock: r.stock, low: r.low, notForShows: !!r.not_for_shows, hideOutOfStock: !!r.hide_out_of_stock, test: !!r.test,
  promoBuyQty: hasPromo(r) ? r.promo_buy_qty : null, promoGetQty: hasPromo(r) ? r.promo_get_qty : null,
  promoFreeItemId: hasPromo(r) ? r.promo_free_item_id || null : null, promoFreeItemName: hasPromo(r) ? (promoFreeName || null) : null,
  variantGroups: JSON.parse(r.variant_groups_json || '[]'), variants: (variants || []).map((v) => toPublicVariant(v, r.price)),
});

const toFullItem = (r, categories, variants, creatorName) => ({
  id: r.id, name: r.name, itemNo: r.item_no, itemType: r.item_type, categories: categories || [], materials: JSON.parse(r.materials_json),
  costMode: r.cost_mode, minutes: r.minutes, rate: r.rate, overhead: r.overhead,
  mode: r.mode, pct: r.pct, round: r.round, override: r.override,
  stock: r.stock, low: r.low, price: r.price, cost: r.cost, savedAt: r.saved_at, createdAt: r.created_at, notForShows: !!r.not_for_shows, hideOutOfStock: !!r.hide_out_of_stock,
  notes: r.notes || '', photo: r.photo || '', test: !!r.test,
  promoBuyQty: hasPromo(r) ? r.promo_buy_qty : null, promoGetQty: hasPromo(r) ? r.promo_get_qty : null, promoFreeItemId: hasPromo(r) ? r.promo_free_item_id || null : null,
  variantGroups: JSON.parse(r.variant_groups_json || '[]'), variants: (variants || []).map(toFullVariant),
  // Who made/supplied this item — cost/accounting-level info, so it's on the full shape only,
  // never the public Sell-page one. creatorName is resolved by the caller (creatorNamesByItem),
  // same convention as promoFreeName above.
  creatorId: r.creator_id || null, creatorName: creatorName || null,
  // Unlike notForShows above, an inactive item is excluded outright from the public (Sell-page)
  // item list's own query below — so there's nothing to carry on toPublicItem — but the Items
  // tab still needs to know, to show/filter/reactivate it.
  inactive: !!r.inactive,
});

// Items are split into two fully independent catalogs by `test` — see schema.sql. Every
// list here is scoped to one side or the other (default: the real, non-test catalog) so
// test mode never shows, and can never accidentally touch, real stock.
const testFlag = (req) => (req.query.test === '1' ? 1 : 0);

// Any logged-in user (admin or cashier): the Sell page's item grid. No cost, no materials,
// no pricing formula — that split is enforced here regardless of who's asking.
router.get('/', requireLogin, (req, res) => {
  // inactive = 0: an item marked inactive (Items tab) is retired from every selling surface —
  // this is the one query that feeds all of them (Sell page grid, barcode/QR scan matching,
  // and the event item picker, all built from this same list client-side) — rather than
  // leaving it to every caller to filter the flag out for itself.
  const rows = db.prepare('SELECT * FROM items WHERE test = ? AND inactive = 0 ORDER BY saved_at DESC').all(testFlag(req));
  const cats = categoriesByItem(rows.map((r) => r.id));
  const promoNames = promoFreeNamesByItem(rows);
  const variants = variantsByItem(rows.map((r) => r.id));
  res.json(rows.map((r) => toPublicItem(r, cats.get(r.id), promoNames.get(r.promo_free_item_id), variants.get(r.id))));
});

// Calculator / Items (admin + manager, who can edit) and Reports (+ lead, read-only there)
// all need the full picture — cost, materials, the pricing formula. Reports always wants the
// real catalog regardless of whether test mode happens to be on in the caller's UI, since a
// real sale can only ever reference a real (non-test) item.
router.get('/full', requireReports, (req, res) => {
  const rows = db.prepare('SELECT * FROM items WHERE test = ? ORDER BY saved_at DESC').all(testFlag(req));
  const cats = categoriesByItem(rows.map((r) => r.id));
  const variants = variantsByItem(rows.map((r) => r.id));
  const creatorNames = creatorNamesByItem(rows);
  res.json(rows.map((r) => toFullItem(r, cats.get(r.id), variants.get(r.id), creatorNames.get(r.creator_id))));
});

// A flat, spreadsheet-friendly export of the inventory-relevant fields — not the full
// Calculator recipe (materials, labor, overhead), which doesn't fit a CSV row sensibly. Price
// and cost are whatever's currently stored, same figures the Sell page and Reports use,
// regardless of whether a "made" item's price came from its formula or a manual override.
const CSV_COLUMNS = ['Name', 'Item Number', 'Type', 'Category', 'Price', 'Cost', 'Stock', 'Low Stock At', 'Not For Shows', 'Notes'];
router.get('/export.csv', requireManageItems, (req, res) => {
  const rows = db.prepare('SELECT * FROM items WHERE test = ? ORDER BY name COLLATE NOCASE').all(testFlag(req));
  const cats = categoriesByItem(rows.map((r) => r.id));
  const data = rows.map((r) => ({
    Name: r.name, 'Item Number': r.item_no, Type: r.item_type,
    Category: (cats.get(r.id) || []).join('; '),
    Price: r.price, Cost: r.cost, Stock: r.stock, 'Low Stock At': r.low ?? '',
    'Not For Shows': r.not_for_shows ? 'yes' : '', Notes: r.notes || '',
  }));
  const csv = toCsv(data, CSV_COLUMNS);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="craftium-items${testFlag(req) ? '-test' : ''}-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
});

// Upsert-by-row: a row matches an existing item first by Item Number (if given and it's a
// real one), else by Name (case-insensitive) — the first match wins and can't be matched again
// by a later row in the same file, so two rows that'd otherwise both match one item just makes
// the second a new item rather than silently overwriting the first row's update. An unmatched
// row always creates a new item. A blank cell means "leave unchanged" on an update (so a sheet
// that's just a stock recount, say, doesn't have to carry every other column too) but becomes
// a zero/empty default when creating a new item, since there's nothing existing to fall back to.
router.post('/import.csv', requireManageItems, (req, res) => {
  const text = String(req.body?.csv || '');
  const test = req.body?.test ? 1 : 0;
  if (!text.trim()) return res.status(400).json({ error: 'empty_csv' });
  let csvRows;
  try { csvRows = parseCsvObjects(text); } catch { return res.status(400).json({ error: 'invalid_csv' }); }

  const existingRows = db.prepare('SELECT * FROM items WHERE test = ?').all(test);
  const byItemNo = new Map(existingRows.map((r) => [r.item_no, r]));
  const byName = new Map();
  for (const r of existingRows) { const k = r.name.trim().toLowerCase(); if (!byName.has(k)) byName.set(k, r); }
  const claimed = new Set();

  const cell = (row, key) => (row[key] === undefined || row[key] === null ? '' : String(row[key]).trim());
  const numOr = (v, fallback) => (v === '' ? fallback : (Number(v) || 0));

  let created = 0, updated = 0, skipped = 0;
  const errors = [];
  const tx = db.transaction(() => {
    const insertCat = db.prepare('INSERT OR IGNORE INTO item_categories (item_id, category) VALUES (?, ?)');
    csvRows.forEach((raw, i) => {
      const name = cell(raw, 'Name');
      if (!name) { skipped++; errors.push(`Row ${i + 2}: missing Name`); return; }
      const itemNoCell = cell(raw, 'Item Number');
      let existing = (itemNoCell && byItemNo.get(itemNoCell)) || byName.get(name.toLowerCase()) || null;
      if (existing && claimed.has(existing.id)) existing = null;

      const priceCell = cell(raw, 'Price'), costCell = cell(raw, 'Cost'), stockCell = cell(raw, 'Stock'), lowCell = cell(raw, 'Low Stock At');
      const typeCell = cell(raw, 'Type').toLowerCase();
      const flagCell = cell(raw, 'Not For Shows');
      const notesCell = cell(raw, 'Notes');
      const catCell = raw['Category'];

      const row = {
        id: existing ? existing.id : uid(),
        name,
        item_no: existing ? existing.item_no : (itemNoCell || genItemNo(db)),
        item_type: existing ? existing.item_type : (typeCell === 'made' ? 'made' : 'resale'),
        materials_json: existing ? existing.materials_json : '[]',
        cost_mode: existing ? existing.cost_mode : 'none',
        minutes: existing ? existing.minutes : 0,
        rate: existing ? existing.rate : 0,
        overhead: existing ? existing.overhead : 0,
        mode: existing ? existing.mode : 'markup',
        pct: existing ? existing.pct : 0,
        round: existing ? existing.round : 'whole',
        override: existing ? existing.override : null,
        stock: numOr(stockCell, existing ? existing.stock : 0),
        low: lowCell === '' ? (existing ? existing.low : null) : (Number(lowCell) || 0),
        price: numOr(priceCell, existing ? existing.price : 0),
        cost: numOr(costCell, existing ? existing.cost : 0),
        saved_at: Date.now(),
        created_at: existing ? existing.created_at : Date.now(),
        not_for_shows: flagCell === '' ? (existing ? existing.not_for_shows : 0) : (/^(y|yes|true|1)$/i.test(flagCell) ? 1 : 0),
        notes: notesCell === '' && existing ? existing.notes : (notesCell || null),
        test,
      };
      db.prepare(`
        INSERT INTO items (id, name, item_no, item_type, materials_json, cost_mode, minutes, rate, overhead, mode, pct, round, override, stock, low, price, cost, saved_at, created_at, not_for_shows, notes, test)
        VALUES (@id, @name, @item_no, @item_type, @materials_json, @cost_mode, @minutes, @rate, @overhead, @mode, @pct, @round, @override, @stock, @low, @price, @cost, @saved_at, @created_at, @not_for_shows, @notes, @test)
        ON CONFLICT(id) DO UPDATE SET name=@name, item_type=@item_type, stock=@stock, low=@low,
          price=@price, cost=@cost, saved_at=@saved_at, not_for_shows=@not_for_shows, notes=@notes
      `).run(row);
      if (catCell !== undefined && String(catCell).trim() !== '') {
        db.prepare('DELETE FROM item_categories WHERE item_id = ?').run(row.id);
        for (const c of String(catCell).split(';').map((c) => c.trim()).filter(Boolean)) insertCat.run(row.id, c);
      }
      if (existing) { claimed.add(existing.id); updated++; } else created++;
    });
  });
  tx();
  res.json({ ok: true, created, updated, skipped, errors: errors.slice(0, 20) });
});

// Sanitizes the client's variant-dimension definitions before they're stored denormalized on
// the item — trims/dedupes, drops a dimension with no name or no values, same discipline as
// the categories array just above it.
function sanitizeVariantGroups(groups) {
  if (!Array.isArray(groups)) return [];
  return groups
    .map((g) => ({
      name: String(g?.name || '').trim(),
      values: Array.isArray(g?.values) ? [...new Set(g.values.map((v) => String(v ?? '').trim()).filter(Boolean))] : [],
    }))
    .filter((g) => g.name && g.values.length);
}

router.post('/', requireManageItems, (req, res) => {
  const b = req.body || {};
  let photo;
  try { photo = validatePhoto(b.photo); } catch { return res.status(400).json({ error: 'invalid_photo' }); }
  const isUpdate = !!b.id;
  const submittedVariants = Array.isArray(b.variants) ? b.variants : [];
  if (submittedVariants.length > 500) return res.status(400).json({ error: 'too_many_variants' });
  // Only a genuinely new item counts against the cap — editing an existing one (even once
  // already over a since-lowered limit) must keep working. Real catalog only; practice items
  // in test mode don't count toward it.
  if (!isUpdate && !b.test) {
    const itemCount = db.prepare('SELECT COUNT(*) AS n FROM items WHERE test = 0').get().n;
    const cap = checkUsageCap('items', itemCount);
    if (!cap.ok) {
      return res.status(403).json({ error: 'usage_cap_reached', cap: 'items', limit: cap.limit, message: `Your plan allows up to ${cap.limit} items. Upgrade to add more.` });
    }
  }
  const itemNo = isUpdate
    ? (db.prepare('SELECT item_no FROM items WHERE id = ?').get(b.id)?.item_no || genItemNo(db))
    : genItemNo(db);
  const itemId = b.id || uid();
  const test = b.test ? 1 : 0;

  // "Buy X get Y free" — active only once both legs are a positive whole number; a half-set
  // promo (e.g. buy qty typed in, then the get-qty field cleared) is stored as no promo at
  // all, same as it never having been turned on. The reward item, if given, has to actually
  // exist on this same real/test catalog (never silently point a real sale at a test item's
  // stock, or vice versa) — an invalid or cross-catalog id just falls back to "this same
  // item" rather than failing the whole save over one bad field.
  const promoBuyQty = Math.max(0, Math.round(Number(b.promoBuyQty)) || 0);
  const promoGetQty = Math.max(0, Math.round(Number(b.promoGetQty)) || 0);
  const promoActive = promoBuyQty > 0 && promoGetQty > 0;
  let promoFreeItemId = null;
  if (promoActive && b.promoFreeItemId && b.promoFreeItemId !== itemId) {
    const target = db.prepare('SELECT id FROM items WHERE id = ? AND test = ?').get(b.promoFreeItemId, test);
    if (target) promoFreeItemId = target.id;
  }
  // Who made/supplied this item (server/routes/creators.js) — an unknown id (deleted since the
  // editor loaded, or just invalid) is silently dropped to "uncredited" rather than failing the
  // whole save, same posture as promoFreeItemId above.
  let creatorId = null;
  if (b.creatorId) {
    const creator = db.prepare('SELECT id FROM creators WHERE id = ?').get(b.creatorId);
    if (creator) creatorId = creator.id;
  }
  const row = {
    id: itemId,
    name: b.name || '',
    item_no: itemNo,
    item_type: b.itemType === 'resale' ? 'resale' : 'made',
    materials_json: JSON.stringify(b.materials || []),
    cost_mode: b.costMode || 'none',
    minutes: Number(b.minutes) || 0,
    rate: Number(b.rate) || 0,
    overhead: Number(b.overhead) || 0,
    mode: b.mode || 'markup',
    pct: Number(b.pct) || 0,
    round: b.round || 'whole',
    override: b.override === '' || b.override == null ? null : Number(b.override),
    stock: Number(b.stock) || 0,
    low: b.low === '' || b.low == null ? null : Number(b.low),
    price: Number(b.price) || 0,
    cost: Number(b.cost) || 0,
    saved_at: Date.now(),
    created_at: Date.now(),
    not_for_shows: b.notForShows ? 1 : 0,
    inactive: b.inactive ? 1 : 0,
    hide_out_of_stock: b.hideOutOfStock ? 1 : 0,
    notes: String(b.notes || '').trim() || null,
    photo,
    test,
    promo_buy_qty: promoActive ? promoBuyQty : null,
    promo_get_qty: promoActive ? promoGetQty : null,
    promo_free_item_id: promoFreeItemId,
    variant_groups_json: JSON.stringify(sanitizeVariantGroups(b.variantGroups)),
    creator_id: creatorId,
  };
  // Categories are a flat array of strings from the client — deduped, trimmed, empties
  // dropped. Replaces the full set for this item, same delete-then-insert pattern as
  // event_items' picker, so removing every category is just as easy as adding one.
  const categories = [...new Set((Array.isArray(b.categories) ? b.categories : []).map((c) => String(c).trim()).filter(Boolean))];
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO items (id, name, item_no, item_type, materials_json, cost_mode, minutes, rate, overhead, mode, pct, round, override, stock, low, price, cost, saved_at, created_at, not_for_shows, inactive, hide_out_of_stock, notes, photo, test, promo_buy_qty, promo_get_qty, promo_free_item_id, variant_groups_json, creator_id)
      VALUES (@id, @name, @item_no, @item_type, @materials_json, @cost_mode, @minutes, @rate, @overhead, @mode, @pct, @round, @override, @stock, @low, @price, @cost, @saved_at, @created_at, @not_for_shows, @inactive, @hide_out_of_stock, @notes, @photo, @test, @promo_buy_qty, @promo_get_qty, @promo_free_item_id, @variant_groups_json, @creator_id)
      ON CONFLICT(id) DO UPDATE SET name=@name, item_type=@item_type, materials_json=@materials_json, cost_mode=@cost_mode, minutes=@minutes,
        rate=@rate, overhead=@overhead, mode=@mode, pct=@pct, round=@round, override=@override, stock=@stock, low=@low,
        price=@price, cost=@cost, saved_at=@saved_at, not_for_shows=@not_for_shows, inactive=@inactive, hide_out_of_stock=@hide_out_of_stock, notes=@notes, photo=@photo, test=@test,
        promo_buy_qty=@promo_buy_qty, promo_get_qty=@promo_get_qty, promo_free_item_id=@promo_free_item_id, variant_groups_json=@variant_groups_json, creator_id=@creator_id
    `).run(row);
    db.prepare('DELETE FROM item_categories WHERE item_id = ?').run(row.id);
    const insertCat = db.prepare('INSERT OR IGNORE INTO item_categories (item_id, category) VALUES (?, ?)');
    for (const c of categories) insertCat.run(row.id, c);

    // Variants carry live state (stock), unlike categories above, so this is a reconciliation
    // keyed by id rather than a blind delete-and-reinsert: a submitted row with an id matching
    // an existing one is updated in place (keeping its stock and item_no); one with no id is a
    // new combination and gets a fresh id + item_no; any existing row not present in the
    // submitted set is removed — always the direct, explicit result of the user deleting that
    // row in the editor, never an automatic side effect of anything else.
    const existingVariantIds = new Set(db.prepare('SELECT id FROM item_variants WHERE item_id = ?').all(row.id).map((v) => v.id));
    const keptVariantIds = new Set();
    const updateVariant = db.prepare('UPDATE item_variants SET values_json=?, price_override=?, stock=?, low=?, sort_order=? WHERE id=? AND item_id=?');
    const insertVariant = db.prepare('INSERT INTO item_variants (id, item_id, values_json, item_no, price_override, stock, low, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    submittedVariants.forEach((v, i) => {
      const valuesJson = JSON.stringify(Array.isArray(v?.values) ? v.values.map((x) => String(x ?? '').trim()) : []);
      const priceOverride = v?.priceOverride === '' || v?.priceOverride == null ? null : Number(v.priceOverride);
      const stock = Number(v?.stock) || 0;
      const low = v?.low === '' || v?.low == null ? null : Number(v.low);
      if (v?.id && existingVariantIds.has(v.id)) {
        updateVariant.run(valuesJson, priceOverride, stock, low, i, v.id, row.id);
        keptVariantIds.add(v.id);
      } else {
        const variantId = uid();
        insertVariant.run(variantId, row.id, valuesJson, genItemNo(db), priceOverride, stock, low, i, Date.now());
        keptVariantIds.add(variantId);
      }
    });
    for (const id of existingVariantIds) {
      if (!keptVariantIds.has(id)) db.prepare('DELETE FROM item_variants WHERE id = ?').run(id);
    }
  });
  tx();
  const savedCreatorName = row.creator_id ? db.prepare('SELECT name FROM creators WHERE id = ?').get(row.creator_id)?.name : null;
  res.json(toFullItem(db.prepare('SELECT * FROM items WHERE id = ?').get(row.id), categories, variantsFor(row.id), savedCreatorName));
});

// The Items tab's multi-select toolbar — one action applied to many items at once in a single
// transaction. Each branch mirrors the exact logic its single-item counterpart already uses
// elsewhere in this file (POST / above, DELETE /:id below), just batched over `ids` with an
// IN (...) clause instead of touching one row — never a loop of individual API calls, so a
// selection of hundreds of items is still one round trip and one atomic commit.
router.post('/bulk', requireManageItems, (req, res) => {
  const b = req.body || {};
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter((id) => typeof id === 'string' && id))] : [];
  if (!ids.length) return res.status(400).json({ error: 'no_items_selected' });
  if (ids.length > 2000) return res.status(400).json({ error: 'too_many_items' });
  const placeholders = ids.map(() => '?').join(',');

  const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
  const tx = db.transaction(() => {
    if (b.action === 'creator') {
      // Same silent-fallback-to-uncredited posture as the single-item save above — an
      // unknown/deleted creator id just clears the credit rather than failing the batch.
      let creatorId = null;
      if (b.creatorId) {
        const creator = db.prepare('SELECT id FROM creators WHERE id = ?').get(b.creatorId);
        if (creator) creatorId = creator.id;
      }
      db.prepare(`UPDATE items SET creator_id = ? WHERE id IN (${placeholders})`).run(creatorId, ...ids);
    } else if (b.action === 'price') {
      // Each item's own current price scales by the same percentage (positive = increase,
      // negative = decrease) — never a flat amount, since the selection can mix very
      // differently priced items. Floored at $0, rounded to the cent. Variant price overrides
      // are untouched: the selection is items, not variants, and a variant with no override
      // already rides the item's own price everywhere it's resolved (see toPublicVariant above).
      const pct = Number(b.pct);
      if (!Number.isFinite(pct) || pct <= -100) fail('invalid_pct');
      const rows = db.prepare(`SELECT id, price FROM items WHERE id IN (${placeholders})`).all(...ids);
      const update = db.prepare('UPDATE items SET price = ?, saved_at = ? WHERE id = ?');
      const now = Date.now();
      for (const r of rows) update.run(Math.max(0, Math.round(r.price * (1 + pct / 100) * 100) / 100), now, r.id);
    } else if (b.action === 'inactive') {
      db.prepare(`UPDATE items SET inactive = ? WHERE id IN (${placeholders})`).run(b.inactive ? 1 : 0, ...ids);
    } else if (b.action === 'hideOutOfStock') {
      db.prepare(`UPDATE items SET hide_out_of_stock = ? WHERE id IN (${placeholders})`).run(b.hideOutOfStock ? 1 : 0, ...ids);
    } else if (b.action === 'category') {
      const category = String(b.category || '').trim();
      if (!category) fail('invalid_category');
      if (b.op === 'remove') {
        db.prepare(`DELETE FROM item_categories WHERE category = ? AND item_id IN (${placeholders})`).run(category, ...ids);
      } else {
        const insertCat = db.prepare('INSERT OR IGNORE INTO item_categories (item_id, category) VALUES (?, ?)');
        for (const id of ids) insertCat.run(id, category);
      }
    } else if (b.action === 'delete') {
      // Same cleanup as DELETE /:id below, batched — see its own comments for why each step
      // is there (detach vs. cascade, disabling any promo that named one of these as its
      // reward item, etc.).
      db.prepare(`DELETE FROM item_categories WHERE item_id IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM event_items WHERE item_id IN (${placeholders})`).run(...ids);
      db.prepare(`UPDATE custom_order_items SET variant_id = NULL WHERE variant_id IN (SELECT id FROM item_variants WHERE item_id IN (${placeholders}))`).run(...ids);
      db.prepare(`UPDATE consignment_items SET variant_id = NULL WHERE variant_id IN (SELECT id FROM item_variants WHERE item_id IN (${placeholders}))`).run(...ids);
      db.prepare(`DELETE FROM item_variants WHERE item_id IN (${placeholders})`).run(...ids);
      db.prepare(`UPDATE custom_order_items SET item_id = NULL WHERE item_id IN (${placeholders})`).run(...ids);
      db.prepare(`UPDATE items SET promo_buy_qty = NULL, promo_get_qty = NULL, promo_free_item_id = NULL WHERE promo_free_item_id IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM items WHERE id IN (${placeholders})`).run(...ids);
    } else {
      fail('unknown_action');
    }
  });
  try { tx(); } catch (e) { return res.status(400).json({ error: e.code || 'bulk_failed' }); }
  res.json({ ok: true, action: b.action, count: ids.length });
});

// Clears item_categories and event_items for this item first — both reference items(id) with
// foreign keys enforced, so deleting an item that's still categorized or picked for an
// event's "selected items" would otherwise fail outright. custom_order_items also references
// items(id), but a custom order line keeps its own name/price snapshot, so that line is
// detached (item_id set NULL) rather than deleted along with the item.
router.delete('/:id', requireManageItems, (req, res) => {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM item_categories WHERE item_id = ?').run(req.params.id);
    db.prepare('DELETE FROM event_items WHERE item_id = ?').run(req.params.id);
    // Same detach-not-cascade treatment for variant_id as item_id just below, on both tables
    // that reference a variant — their line keeps its own snapshot regardless.
    db.prepare('UPDATE custom_order_items SET variant_id = NULL WHERE variant_id IN (SELECT id FROM item_variants WHERE item_id = ?)').run(req.params.id);
    db.prepare('UPDATE consignment_items SET variant_id = NULL WHERE variant_id IN (SELECT id FROM item_variants WHERE item_id = ?)').run(req.params.id);
    db.prepare('DELETE FROM item_variants WHERE item_id = ?').run(req.params.id);
    db.prepare('UPDATE custom_order_items SET item_id = NULL WHERE item_id = ?').run(req.params.id);
    // Any other item's "buy X get Y free" promo naming this one as the reward is disabled
    // entirely, not just pointed at nothing — promo_free_item_id = NULL is also what "give
    // away the trigger item itself" looks like (see schema.sql), so merely clearing the
    // column here would silently turn "buy a coffee, get a free cookie" into "buy a coffee,
    // get a free coffee" the moment Cookie is deleted. Safer to turn the promo off outright;
    // the shop can reconfigure it (to a different item, or deliberately to "same item") if
    // they still want it. Unconditional, covering both a fresh install's ON DELETE SET NULL
    // and an upgraded database's column (added without that constraint — see migrate.js).
    db.prepare('UPDATE items SET promo_buy_qty = NULL, promo_get_qty = NULL, promo_free_item_id = NULL WHERE promo_free_item_id = ?').run(req.params.id);
    db.prepare('DELETE FROM items WHERE id = ?').run(req.params.id);
  });
  tx();
  res.json({ ok: true });
});

// Make a batch: atomically adds to this item's stock and deducts the materials it used.
// A real SQL transaction — the lease/retry dance the artifact needed (no transactions
// available there) isn't needed at all against a real database. Material stock is never
// floored at 0 — running short just means the count needs reconciling, not that making a
// batch should be blocked or short-filled; `short` still flags it, informationally, same as
// before.
router.post('/:id/make', requireManageItems, (req, res) => {
  const qty = Math.max(1, Math.round(Number(req.body?.qty)) || 1);
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'not_found' });
  const materials = JSON.parse(item.materials_json);
  const short = [];
  const tx = db.transaction(() => {
    for (const r of materials) {
      if (!r.libId) continue;
      const m = db.prepare('SELECT * FROM materials WHERE id = ?').get(r.libId);
      if (!m) continue;
      const need = (Number(r.per) || 0) * qty;
      if (m.stock < need) short.push(m.name || 'a material');
      db.prepare('UPDATE materials SET stock = stock - ? WHERE id = ?').run(need, m.id);
    }
    db.prepare('UPDATE items SET stock = stock + ? WHERE id = ?').run(qty, item.id);
  });
  tx();
  res.json({ ok: true, short, item: toFullItem(db.prepare('SELECT * FROM items WHERE id = ?').get(item.id), categoriesFor(item.id)) });
});

// Manually log a sale outside the POS (e.g. a show-floor tally) — goes through for the full
// requested quantity regardless of recorded stock, same reasoning as checkout, unless an admin
// has explicitly turned that off (Settings → Inventory → "Allow stock to go negative").
router.post('/:id/sell', requireManageItems, (req, res) => {
  const qty = Math.max(1, Math.round(Number(req.body?.qty)) || 1);
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'not_found' });
  if (!getBool('allowNegativeStock', true) && item.stock - qty < 0) {
    return res.status(409).json({ error: 'insufficient_stock', message: `Only ${item.stock} "${item.name}" on hand — turn on "Allow stock to go negative" in Settings → Inventory to sell past what's on record.` });
  }
  db.prepare('UPDATE items SET stock = stock - ? WHERE id = ?').run(qty, item.id);
  res.json({ ok: true, had: item.stock, item: toFullItem(db.prepare('SELECT * FROM items WHERE id = ?').get(item.id), categoriesFor(item.id)) });
});

module.exports = router;
