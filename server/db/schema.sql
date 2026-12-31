-- Craftium — standalone edition schema.
-- Single-tenant by design: one business per installed instance, so no business_id
-- scoping anywhere here. If this ever grows into multi-tenant SaaS, that column
-- gets added to every table below at that point — not before.

-- Role is the only thing that distinguishes accounts — admin (everything), manager
-- (everything but Settings), lead (Sell + Reports), cashier (Sell only, and a restricted
-- Sell at that — see server/routes/sales.js and server/middleware/auth.js). Enforced
-- server-side, not just hidden in the UI. Valid roles are validated in application code
-- (server/routes/auth.js), not with a CHECK constraint here, so adding a role later never
-- requires a schema migration on existing installs.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- User-managed "where do you buy this" tags (Temu, Amazon, Home Depot, Walmart, etc.) —
-- editable from Settings (server/routes/sources.js). Seeded with common ones on first run
-- (see server/db/index.js) so there's something useful immediately, but after that it's
-- ordinary admin-editable data; nothing about any specific source is hardcoded anywhere else.
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- User-managed list of creators (e.g. each maker in a shared booth) an item can be credited
-- to — editable from Settings (server/routes/creators.js), same plain-list shape and pattern
-- as `sources` above. Used by the material-cost-owed report (Reports → By creator) to total up
-- what's owed back to each creator after a show, from whatever of their items sold.
CREATE TABLE IF NOT EXISTS creators (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- `test` splits the catalog into two fully independent copies, the same way events/sales
-- already split: test mode's Calculator/Materials/Items tabs and Sell page only ever see and
-- touch test = 1 rows, so practicing (including stock changes) never affects the real
-- business data in test = 0 rows. See server/routes/maintenance.js for how the test side
-- gets populated (a copy of the main side) or wiped.
-- `source_id` tags which vendor a material was bought from, from the user-managed `sources`
-- table above. `product_url` is the saved link to that listing — the "Check price" button in
-- the Materials tab fetches it and tries to read off a current price for the admin to review
-- (see server/routes/materials.js and server/lib/priceFetch.js). Neither field, nor that
-- button, ever changes `price` on its own; it's always a manual accept.
-- `source` (plain text) is unused — superseded by `source_id`, a proper reference to the
-- user-editable sources table. Left in place rather than dropped so existing rows aren't
-- disturbed by a migration; server/db/index.js migrates old values into `source_id` once.
CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  price REAL NOT NULL DEFAULT 0,
  yield REAL NOT NULL DEFAULT 1,
  stock REAL NOT NULL DEFAULT 0,
  low REAL,
  source TEXT,
  source_id TEXT REFERENCES sources(id),
  product_url TEXT,
  test INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- `materials_json` holds each item's material rows (name/price/yield/per/libId) exactly
-- as the pricing calculator already works with them — kept denormalized on purpose so
-- the ported frontend's computeItem() logic needs no changes to read it. Only meaningful
-- when item_type = 'made'; a 'resale' item skips the materials/labor/pricing formula
-- entirely and just stores the cost/price the user typed in directly.
-- `category` is deprecated and unused as of item_categories below (a single item can now
-- belong to several categories) — left in place rather than dropped so existing rows aren't
-- disturbed by a migration, same reasoning as `charity_pct` just below it.
-- `charity_pct` is unused — charity giving moved to event-level rules keyed by category.
-- Left in place rather than dropped so existing rows aren't disturbed by a migration.
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  item_no TEXT UNIQUE,
  item_type TEXT NOT NULL DEFAULT 'made',
  category TEXT,
  materials_json TEXT NOT NULL DEFAULT '[]',
  cost_mode TEXT NOT NULL DEFAULT 'none',
  minutes REAL NOT NULL DEFAULT 0,
  rate REAL NOT NULL DEFAULT 0,
  overhead REAL NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'markup',
  pct REAL NOT NULL DEFAULT 0,
  round TEXT NOT NULL DEFAULT 'whole',
  override REAL,
  stock REAL NOT NULL DEFAULT 0,
  low REAL,
  price REAL NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  charity_pct REAL,
  saved_at INTEGER NOT NULL,
  test INTEGER NOT NULL DEFAULT 0,
  -- Set once, at creation, and never touched again — unlike saved_at above, which updates on
  -- every edit. Lets "date added" and "last edited" sort by different things. Backfilled from
  -- saved_at for rows that existed before this column did (see db/index.js), since that's the
  -- closest approximation available for them.
  created_at INTEGER,
  -- A custom/one-off item that shouldn't be brought to shows — when set, this item is left off
  -- the Sell page's item grid at any event, regardless of that event's item_scope, without
  -- having to manage it per event. Still sellable normally when no event is open.
  not_for_shows INTEGER NOT NULL DEFAULT 0,
  -- An item no longer made/carried — unlike not_for_shows above, this hides it from every
  -- selling surface unconditionally: the Sell page (event or not), the Custom Orders and
  -- Consignment "add item" pickers, a barcode/QR scan or lookup, and the main GET / item list
  -- those all read from (see server/routes/items.js, which filters it out of that query
  -- entirely rather than relying on every caller to check the flag itself). It stays fully
  -- visible and editable in the Items tab (GET /full always includes it) and in Reports/past
  -- sales, and can be flipped back off at any time — nothing about it is a delete.
  inactive INTEGER NOT NULL DEFAULT 0,
  -- Unlike inactive above, this is purely presentational and purely stock-driven: when set, the
  -- Sell page's item grid leaves this item off the grid entirely (instead of showing a disabled
  -- "out of stock" tile) whenever its current stock — or, for a variant-bearing item, the sum of
  -- every variant's stock — is at or below zero, and brings it back automatically the moment
  -- stock is restocked above zero. Never affects Custom Orders, Consignment, or a barcode/QR
  -- lookup, which still find it regardless, same as not_for_shows.
  hide_out_of_stock INTEGER NOT NULL DEFAULT 0,
  -- Free-text, for your own reference (care instructions, a supplier quirk, whatever) —
  -- never shown on the Sell page, same visibility as cost/materials.
  notes TEXT,
  -- "Buy X get Y free" promo, optional — promo_buy_qty NULL means this item has no promo.
  -- promo_free_item_id NULL means the free unit is this same item (buy one get one free);
  -- set, it names a different reward item instead. Recomputed server-side at checkout from
  -- these three fields and the ticket's actual quantities (server/routes/sales.js) — never
  -- trusted from the client, the same way every other pricing figure here is authoritative.
  promo_buy_qty INTEGER,
  promo_get_qty INTEGER,
  promo_free_item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  -- User-defined variant dimensions (e.g. [{"name":"Color","values":["Red","Blue"]}]) — not a
  -- preset list, whatever the shop types. Denormalized on purpose, same reasoning as
  -- materials_json above: it's just structure for the item editor to regenerate the
  -- combination matrix from, never read at checkout. The actual sellable combinations, each
  -- with its own stock, live in item_variants below.
  variant_groups_json TEXT NOT NULL DEFAULT '[]',
  -- Who made/supplied this item (the `creators` table above), for the material-cost-owed report
  -- — a shared booth where several makers each bring their own handmade items and the shop owes
  -- them back the cost of materials for whatever actually sold. Same nullable-reference pattern
  -- as materials.source_id: no ON DELETE clause, the creators DELETE route nulls this out by
  -- hand. Snapshotted onto each sale line at checkout (sales.lines_json) — see sales.js — so
  -- reassigning or deleting a creator later never rewrites who a past sale is credited to.
  creator_id TEXT REFERENCES creators(id)
);

-- A single item can belong to several categories (e.g. both "Jewelry" and "Military") —
-- replaces the old single `items.category` column above, which is left in place but no
-- longer written to going forward. Category names are free text, same as before; there's no
-- separate "categories" table, just whatever distinct strings show up here.
CREATE TABLE IF NOT EXISTS item_categories (
  item_id TEXT NOT NULL REFERENCES items(id),
  category TEXT NOT NULL,
  PRIMARY KEY (item_id, category)
);

-- One row per actual sellable variant combination (e.g. Color=Red, Size=S) of an item whose
-- variant_groups_json (above) defines the dimensions. values_json is an ordered array of the
-- chosen value per dimension, in variant_groups_json's own order (e.g. ["Red","S"]) — there's
-- no separate label column; a display label is always derived by zipping values_json with the
-- parent item's dimension names wherever it's shown, never stored. stock/low/price_override
-- mirror items.stock/low/override's own shape exactly: independently tracked per combination,
-- never rolled into the parent item's own stock. price_override NULL means this combination
-- just sells at the item's own price. item_no is this variant's own scannable code, unique
-- across both this table and items.item_no (see server/lib/ids.js#genItemNo) so a scan can
-- never be ambiguous between an item and a variant.
CREATE TABLE IF NOT EXISTS item_variants (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id),
  values_json TEXT NOT NULL DEFAULT '[]',
  item_no TEXT UNIQUE,
  price_override REAL,
  stock REAL NOT NULL DEFAULT 0,
  low REAL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_item_variants_item ON item_variants(item_id);

-- User-managed named tax rate presets (Settings), one-time-fill convenience for the event
-- form's state field — not a built-in nationwide rate table (real local rates vary by city/
-- county well beyond what a single per-state number could cover), and not split by test like
-- items/materials are, same reasoning as `sources` above: this is reference data, not
-- transactional.
CREATE TABLE IF NOT EXISTS tax_presets (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  sales_tax_rate REAL,
  cash_tax_rate REAL,
  created_at INTEGER NOT NULL
);

-- A shop's own card payment processors (Square, Venmo, etc.) and each one's transaction fee,
-- so a sale tendered by card can snapshot which processor took it and what that cost — see
-- sales.card_processor/card_fee below. Prepopulated once with common processors (server/db/
-- index.js), same pattern as `sources`; after that it's ordinary admin-editable data.
CREATE TABLE IF NOT EXISTS card_processors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  fee_pct REAL NOT NULL DEFAULT 0,
  fee_fixed REAL NOT NULL DEFAULT 0,
  -- Whether this processor is offered on the Sell page's card-processor picker. A disabled
  -- processor stays fully intact (fee rate, history on past sales) — it just isn't offered for
  -- new ones, same idea as removing an item without deleting it.
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  start TEXT NOT NULL,
  days INTEGER NOT NULL DEFAULT 1,
  cost REAL NOT NULL DEFAULT 0,
  -- 'draft': set up in advance, not yet running — doesn't show as the active event anywhere,
  -- just sits in the "Upcoming events" list until "Start event" flips it to 'open'. 'open':
  -- the one currently active event for this test/real side (at most one at a time, enforced
  -- in server/routes/events.js, not by a constraint here). 'ended': in Past events.
  status TEXT NOT NULL DEFAULT 'open',
  tax_rate REAL,
  cash_tax_rate REAL,
  tax_included_cash INTEGER NOT NULL DEFAULT 0,
  tax_included_other INTEGER NOT NULL DEFAULT 0,
  test INTEGER NOT NULL DEFAULT 0,
  -- 'all' (default): every item in the catalog is sellable at this event, same as before this
  -- column existed. 'selected': only items listed in event_items below show up on the Sell
  -- page's item grid while this event is open — everything else stays in the catalog, just
  -- not offered for sale at this particular event.
  item_scope TEXT NOT NULL DEFAULT 'all',
  created_at INTEGER NOT NULL,
  ended_at INTEGER,
  -- Free text (e.g. "MN") — matched against tax_presets' own `state` field (also free text,
  -- not a hard-coded list) to offer filling tax_rate/cash_tax_rate from a saved preset. A
  -- one-time convenience applied on request, not a live link back to the preset.
  state TEXT,
  -- Free text (e.g. "Booth 12") — printed on price tags for this event when set, so a
  -- consignment host can tell at a glance whose tag is whose. Not used anywhere else.
  booth_number TEXT,
  -- Percent applied to every item's catalog price while this event is open (positive marks up,
  -- negative discounts) — affects what's charged at the Sell page and what prints on this
  -- event's labels. NULL (default) means no adjustment, same as before this column existed.
  price_adjust_pct REAL
);

CREATE TABLE IF NOT EXISTS event_items (
  event_id TEXT NOT NULL REFERENCES events(id),
  item_id TEXT NOT NULL REFERENCES items(id),
  -- How many of this item are being brought to this event — separate from (and never changes)
  -- the item's overall stock. NULL means no specific number was set (any amount, bounded only
  -- by overall stock, same as before this column existed). "Remaining at this event" is never
  -- stored — it's always computed as qty_brought minus however much of this item has sold at
  -- this event so far, so voiding a sale naturally corrects it with no extra bookkeeping.
  qty_brought REAL,
  PRIMARY KEY (event_id, item_id)
);

-- Per-event charity rules: an event can donate a % of profit either from sales of items in
-- a specific category, or from every sale at the event. `category = ''` is the sentinel for
-- "all sales" (kept as '' rather than NULL so the unique index below works — SQLite treats
-- NULLs as distinct from each other, which would let duplicate "all sales" rows sneak in).
-- Checkout (server/routes/sales.js) matches a line's item category against these rules,
-- preferring a category-specific rule over the all-sales one when both exist.
CREATE TABLE IF NOT EXISTS event_charity_rules (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  category TEXT NOT NULL DEFAULT '',
  charity_pct REAL NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_charity_rules_event_category ON event_charity_rules(event_id, category);

-- Automatic discount rules, matched and applied server-side at checkout against a ticket
-- line's item category (server/routes/sales.js) — unlike event_charity_rules above (which
-- only computes a % of profit owed to charity, never changing what's charged), a matched rule
-- here actually reduces the price the customer pays. `category = ''` is the same "every item
-- in scope" sentinel as charity rules. `event_id` is nullable: NULL means a standalone rule
-- that's always active, on any sale, regardless of event — kept as a genuine NULL rather than
-- a '' sentinel like category, since SQLite's FK check exempts NULL values, so this stays a
-- real, enforceable reference to events(id) whenever it is set. A rule with both event_id and
-- category set only discounts that category while that event is the one on the sale; event_id
-- NULL + category '' is a permanent store-wide sale. The unique index can't cover standalone
-- rows (SQLite never treats two NULLs as equal, so it wouldn't actually stop two standalone
-- rows for the same category) — that's enforced in server/routes/discounts.js instead, the
-- same place the upsert-by-category logic for event-scoped rules lives.
CREATE TABLE IF NOT EXISTS discount_rules (
  id TEXT PRIMARY KEY,
  event_id TEXT REFERENCES events(id),
  category TEXT NOT NULL DEFAULT '',
  discount_type TEXT NOT NULL,
  discount_value REAL NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_discount_rules_event_category ON discount_rules(event_id, category) WHERE event_id IS NOT NULL;

-- `lines_json` holds each sale's line items exactly as the receipt/reports code expects.
-- `user_name` is a snapshot of who rang it up at the time, kept even if that account is
-- later renamed or removed — `user_id` alone would go stale. Both are only ever written
-- when the "track who makes each sale" setting is on (see the `settings` table below); a
-- shop that doesn't want this recorded at all just leaves it off and both stay null.
CREATE TABLE IF NOT EXISTS sales (
  id TEXT PRIMARY KEY,
  event_id TEXT REFERENCES events(id),
  test INTEGER NOT NULL DEFAULT 0,
  tax_included INTEGER NOT NULL DEFAULT 0,
  lines_json TEXT NOT NULL DEFAULT '[]',
  subtotal REAL NOT NULL DEFAULT 0,
  tax REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  tender TEXT NOT NULL DEFAULT 'cash',
  received REAL NOT NULL DEFAULT 0,
  change REAL NOT NULL DEFAULT 0,
  profit REAL NOT NULL DEFAULT 0,
  charity_due REAL NOT NULL DEFAULT 0,
  user_id TEXT REFERENCES users(id),
  user_name TEXT,
  -- Set only by a sale completed offline on the Sell page and synced once back online — lets
  -- a retried sync (e.g. the connection drops right after the first attempt's response) land
  -- exactly once instead of recording the same sale twice. Ordinary online checkouts never
  -- send one, so this stays NULL for the vast majority of rows.
  client_sale_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(created_at);
CREATE INDEX IF NOT EXISTS idx_sales_event ON sales(event_id);
-- idx_sales_client_id is created in server/db/index.js, AFTER the ensureColumn migrations run,
-- not here — this file runs unconditionally on every boot, including against an existing
-- install's sales table that doesn't have client_sale_id yet, and an index on a column that
-- doesn't exist yet crashes the whole process before the migration ever gets to add it.

-- A snapshot of a sale taken the moment it's voided, before the row in `sales` itself is
-- deleted — voiding a sale has always deleted it outright (stock gets restored, the sale is
-- gone), which meant there was never any record a void even happened. This is a brand new
-- table with no dependency on a column added to an existing one, so (unlike client_sale_id
-- above) it's safe to create unconditionally right here.
CREATE TABLE IF NOT EXISTS voided_sales (
  id TEXT PRIMARY KEY,
  original_sale_id TEXT NOT NULL,
  event_id TEXT REFERENCES events(id),
  test INTEGER NOT NULL DEFAULT 0,
  lines_json TEXT NOT NULL DEFAULT '[]',
  subtotal REAL NOT NULL DEFAULT 0,
  tax REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  tender TEXT NOT NULL DEFAULT 'cash',
  profit REAL NOT NULL DEFAULT 0,
  sold_by_user_id TEXT,
  sold_by_user_name TEXT,
  sale_created_at INTEGER NOT NULL,
  voided_by_user_id TEXT,
  voided_by_user_name TEXT,
  voided_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_voided_sales_voided_at ON voided_sales(voided_at);

-- A customer bringing something back, days or weeks after the original sale — distinct from
-- voiding (same-session "this never happened," which deletes the sale outright). A return
-- never touches the original sale row: it stays exactly as recorded, and this is a separate,
-- later transaction against it, which is how real accounting treats a return (in the period it
-- happens, not a retroactive rewrite of the period it was sold in). lines_json holds one entry
-- per returned line — {lineIndex, itemId, name, price (that line's effective per-unit price
-- after any original discount), qty (how many of it came back), taxRate} — lineIndex ties it
-- back to a specific line in the original sale's own lines_json, since a sale's lines have no
-- id of their own. subtotal/tax/total/profit are all positive magnitudes (what was refunded,
-- what profit it reverses), the same way voided_sales stores the original sale's own figures
-- as positive — negated only where something (Reports) needs to subtract them.
--
-- sale_id is deliberately NOT `REFERENCES sales(id)` — same reasoning as voided_sales'
-- original_sale_id above: this is a permanent financial record, meant to survive a purge (see
-- maintenance.js, which never deletes voided_sales either) even though `sales` itself gets
-- wiped by one. Enforcing the FK would mean either cascading the purge into this audit trail
-- too, or detaching it everywhere `sales` rows get deleted — same tradeoff voided_sales already
-- made the other way.
CREATE TABLE IF NOT EXISTS returns (
  id TEXT PRIMARY KEY,
  sale_id TEXT,
  event_id TEXT REFERENCES events(id),
  test INTEGER NOT NULL DEFAULT 0,
  -- Snapshot of the original sale's own tax_included — needed to re-derive each returned
  -- line's tax split correctly (Reports treats a return as a negative-quantity sale and reuses
  -- the exact same per-line tax-split function sales already use, included-vs-added has to
  -- match what was actually charged).
  tax_included INTEGER NOT NULL DEFAULT 0,
  lines_json TEXT NOT NULL DEFAULT '[]',
  subtotal REAL NOT NULL DEFAULT 0,
  tax REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  profit REAL NOT NULL DEFAULT 0,
  reason TEXT,
  -- How the refund went back out — 'cash' or 'other', the same two-way split as a sale's own
  -- tender. No card-processor fee is modeled here: a refund typically isn't charged a second
  -- fee by the processor, and when it is, policies vary too much to generalize.
  tender TEXT NOT NULL DEFAULT 'cash',
  user_id TEXT REFERENCES users(id),
  user_name TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_returns_sale ON returns(sale_id);
CREATE INDEX IF NOT EXISTS idx_returns_created ON returns(created_at);

-- A customer's opt-in to hear about future fairs/new items — never added silently. A row is
-- created 'pending' the moment someone gives an email at checkout (server/routes/sales.js),
-- and only becomes 'confirmed' if they click the opt-in link in their receipt email.
-- source_sale_id is kept for context, not read anywhere else.
CREATE TABLE IF NOT EXISTS subscribers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  status TEXT NOT NULL DEFAULT 'pending',
  source_sale_id TEXT REFERENCES sales(id),
  confirm_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER
);

-- Line-item expenses for an event, additive to events.cost (which stays the booth/space cost
-- field it already was) — travel, table rental, supplies, etc. Reports' "true profit" sums
-- these in alongside events.cost and card processing fees.
CREATE TABLE IF NOT EXISTS event_expenses (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  label TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- Consignment: an ongoing relationship with a shop/gallery, not a dated event. A partner's
-- inventory (what's been sent) and its sold log (what the shop reports back, periodically —
-- consignment sales aren't rung up live) are separate tables so "what's still out" is just
-- qty_sent minus qty_sold. Gated server-side by requireFeature('consignment') (see
-- server/lib/license.js) — default-allowed today since no tier restricts it yet, same as
-- every other feature flag before any tier exists to turn one off.
CREATE TABLE IF NOT EXISTS consignment_partners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  contact TEXT,
  commission_pct REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS consignment_items (
  id TEXT PRIMARY KEY,
  partner_id TEXT NOT NULL REFERENCES consignment_partners(id),
  item_id TEXT REFERENCES items(id),
  -- The specific variant combination sent out, if the linked item has variants. Nulled (not
  -- cascade-deleted) if that variant is later removed — same reasoning as item_id just above:
  -- this row keeps its own name/price/cost snapshot regardless.
  variant_id TEXT REFERENCES item_variants(id),
  name TEXT NOT NULL DEFAULT '',
  qty_sent INTEGER NOT NULL DEFAULT 0,
  qty_sold INTEGER NOT NULL DEFAULT 0,
  date_sent INTEGER NOT NULL,
  notes TEXT,
  -- price: the listing/retail price this inventory is expected to sell for — defaults from the
  -- linked item's current price at send time but can be overridden (a consignment price doesn't
  -- have to match the shop's own retail price). cost: a snapshot of the linked item's cost at
  -- the same moment, never user-editable — together they're what "on the shelf" cost/retail
  -- value and estimated profit (server/routes/consignment.js) are computed from. Both null for
  -- the legacy free-text path (no item_id) or any row predating this column.
  price REAL,
  cost REAL
);
CREATE TABLE IF NOT EXISTS consignment_sales (
  id TEXT PRIMARY KEY,
  partner_id TEXT NOT NULL REFERENCES consignment_partners(id),
  consignment_item_id TEXT NOT NULL REFERENCES consignment_items(id),
  qty INTEGER NOT NULL DEFAULT 1,
  sale_price REAL NOT NULL DEFAULT 0,
  date_reported INTEGER NOT NULL,
  notes TEXT
);

-- Small key/value store for app-wide preferences that don't warrant their own table.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- A made-to-order/custom piece tracked from request through pickup — its own lightweight
-- workflow, separate from the item catalog and event inventory. item_name is free text, not a
-- link to items(id): a custom order is often never cataloged at all (one-off, never resold),
-- and this way deleting or renaming a catalog item later never orphans or silently renames an
-- order referencing it. Ringing up the actual sale at pickup still goes through the normal
-- Sell page ticket; this table only tracks the request itself.
CREATE TABLE IF NOT EXISTS custom_orders (
  id TEXT PRIMARY KEY,
  -- Deprecated — a single free-text item/description, from before an order could hold
  -- several actual catalog items (see custom_order_items below). Left in place, unwritten by
  -- new orders, so an order saved before that change still shows something if it has no
  -- items of its own.
  item_name TEXT NOT NULL DEFAULT '',
  customer_name TEXT NOT NULL DEFAULT '',
  customer_contact TEXT,
  due_date TEXT,
  -- 'new' -> 'in_progress' -> 'ready' -> 'picked_up', in the order you'd expect, but nothing
  -- enforces that order — any status can be set at any time. The client relabels 'ready'/
  -- 'picked_up' as "Ready to ship"/"Shipped" when fulfillment = 'ship', same two statuses
  -- either way.
  status TEXT NOT NULL DEFAULT 'new',
  notes TEXT,
  -- 'pickup' (default): the customer collects it in person, same as before this column
  -- existed — no address or shipping charge needed. 'ship': shipping_address and
  -- shipping_cost become relevant, and tracking_number once it's gone out.
  fulfillment TEXT NOT NULL DEFAULT 'pickup',
  shipping_address TEXT,
  shipping_cost REAL,
  tracking_number TEXT,
  -- Total collected to date, across however many sales (see sale_id below) were rung up for
  -- it — not just the latest one. Order total (items + shipping) minus this is the balance
  -- due, computed on the fly, never stored.
  amount_paid REAL,
  -- The most recent sale rung up for this order via its "Check out this order" button — a
  -- real sale (server/routes/sales.js), counted in Reports like any other. Nullable: an order
  -- can go unpaid, be paid by just typing a number into amount_paid, or (rare) be checked out
  -- more than once, in which case this points at the latest one and amount_paid is the sum.
  -- Detached (set NULL), not cascade-deleted, if that sale is later voided — same reasoning as
  -- every other snapshot/reference in this file; see sales.js's void route for the reversal of
  -- amount_paid that goes with it.
  sale_id TEXT REFERENCES sales(id),
  test INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_custom_orders_status ON custom_orders(status);

-- What's actually in a custom order — one row per line, each optionally tied to a catalog
-- item. name/price are snapshotted at the moment a line is added/saved (same reasoning as a
-- sale's line items: a later price change or deletion of the catalog item should never
-- silently rewrite an order that already references it). item_id is set NULL rather than the
-- row deleted when its catalog item is removed, so the line survives with its snapshot intact.
CREATE TABLE IF NOT EXISTS custom_order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES custom_orders(id),
  item_id TEXT REFERENCES items(id),
  -- The specific variant combination ordered, if the linked item has variants. Nulled (not
  -- cascade-deleted) if that variant is later removed — same reasoning as item_id just above:
  -- this line keeps its own item_name/price snapshot regardless.
  variant_id TEXT REFERENCES item_variants(id),
  item_name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  qty REAL NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_custom_order_items_order ON custom_order_items(order_id);

-- Shopify Sync (premium add-on — see server/lib/shopifyBilling.js and the tenant_addons table
-- in server/control/schema.sql) — the one Shopify store connected to this install, if any.
-- Deliberately a single row (id always 'default'): one shop's Craftium maps to at most one
-- connected Shopify store at a time, so there's no list to manage, just connect/reconnect.
-- Scoped to inventory sync only (see server/lib/shopify.js and server/routes/shopify.js) —
-- this never creates Reports-visible sales records for a Shopify order, only stock movements.
CREATE TABLE IF NOT EXISTS shopify_connection (
  id TEXT PRIMARY KEY DEFAULT 'default',
  shop_domain TEXT NOT NULL,
  -- AES-256-GCM encrypted at rest (server/lib/shopifyToken.js), keyed from the same per-install/
  -- platform secret as session cookies (server/lib/secret.js) — a Shopify Admin API access
  -- token is a bearer credential as sensitive as any other secret in this app, unlike e.g.
  -- stripe_customer_id, which is just an identifier and so is stored in plain text elsewhere.
  access_token_encrypted TEXT NOT NULL,
  -- Shopify's expiring-offline-token flow (required for every app as of late 2026 — a
  -- non-expiring token now gets a hard 403 from the Admin API): the access token is only good
  -- for ~1 hour, so it has to be refreshed using this before it lapses. Same encryption as
  -- access_token_encrypted; same reasoning for why.
  refresh_token_encrypted TEXT,
  access_token_expires_at INTEGER,
  refresh_token_expires_at INTEGER,
  scope TEXT,
  -- The shop's primary Shopify location id — inventory levels are set per-location on
  -- Shopify's side, so every push needs this even though this app has no concept of multiple
  -- locations itself. Fetched and stored once, right after connecting.
  location_id TEXT,
  connected_at INTEGER NOT NULL,
  last_sync_error TEXT,
  last_sync_at INTEGER
);

-- Maps a Craftium item (or one specific variant of it) to the Shopify product/variant it was
-- listed as — the backbone every push/pull operation keys off of to know "update" vs. "create".
-- variant_id NULL means the linked item has no variants of its own. No REFERENCES cascade on
-- item_id/variant_id on purpose: server/routes/shopify.js removes (and unlists on Shopify) the
-- matching row itself when an item/variant is deleted, rather than leaving an FK to silently
-- cascade or block that delete.
--
-- The unique index below has the same NULL-handling caveat as discount_rules' own further up
-- this file: SQLite never treats two NULLs as equal, so it can't actually stop two
-- no-variant rows for the same item_id — server/routes/shopify.js's own listing logic is what
-- actually prevents double-listing a no-variant item, same division of labor as discount_rules.
-- shopify_variant_id and shopify_inventory_item_id are two different Shopify ids for the same
-- variant, not a typo'd duplicate — Shopify's inventory_levels/set.json endpoint (what
-- server/lib/shopifyPush.js's own pushInventoryLevel calls to push stock) takes the inventory
-- item id, never the variant id itself; the orders webhook's line items, on the other hand,
-- only ever carry the variant id. Both are captured once, from the same product create/update
-- response, when an item is listed.
CREATE TABLE IF NOT EXISTS shopify_item_links (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id),
  variant_id TEXT REFERENCES item_variants(id),
  shopify_product_id TEXT NOT NULL,
  shopify_variant_id TEXT NOT NULL,
  shopify_inventory_item_id TEXT,
  last_pushed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shopify_item_links_item_variant ON shopify_item_links(item_id, variant_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shopify_item_links_shopify_variant ON shopify_item_links(shopify_variant_id);

-- Shopify delivers a webhook at-least-once, so the exact same order can arrive again (a retry
-- after a slow/dropped response, or a genuine redelivery from the Shopify admin) — without this,
-- server/routes/platformShopify.js's orders webhook would decrement stock a second time for the
-- same sale. The id is the Shopify order's own id (globally unique per shop, which is all that
-- matters since this table is per-tenant), inserted in the same transaction as the stock
-- decrement itself so a crash between the two can never happen.
CREATE TABLE IF NOT EXISTS shopify_processed_orders (
  shopify_order_id TEXT PRIMARY KEY,
  processed_at INTEGER NOT NULL
);
