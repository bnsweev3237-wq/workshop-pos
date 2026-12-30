const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { uid } = require('../lib/ids');
const { requireReports, requireLogin } = require('../middleware/auth');
const { getBool, getSetting } = require('../lib/settings');
const { sendMail } = require('../lib/mail');
const { variantLabel } = require('../lib/variants');
const { requireFeature } = require('../lib/license');

const router = express.Router();
// Basic plan is an inventory tracker, not a POS — see server/lib/plans.js. Gated at the
// router level, same as consignment.js (auth before the feature check, same order, so an
// unauthenticated request still 401s rather than leaking plan info first), so every endpoint
// here (recording a sale, viewing past ones, voids/returns) is covered, not just the obvious
// "ring up a sale" one. Every individual route's own requireLogin/requireReports below is a
// same-or-stricter superset of this, so adding requireLogin here changes nothing for them.
router.use(requireLogin, requireFeature('sell'));

function num(v) { const n = Number(v); return isFinite(n) ? n : 0; }

// Mirrors the client's applyDiscount() — a line's discount is taken off its pre-tax extended
// total (price × qty) before tax is split out, so tax is only ever charged on what was
// actually paid. Capped so a discount can never make a line negative.
function applyDiscount(l, rawAmt) {
  const value = Number(l.discountValue) || 0;
  if (!l.discountType || !value) return 0;
  if (l.discountType === 'pct') return rawAmt * Math.min(100, Math.max(0, value)) / 100;
  return Math.min(rawAmt, Math.max(0, value));
}

// Mirrors applyDiscount's shape, but for an automatically-matched discount_rules row (see
// findDiscountRule in the checkout route below) rather than a line's own manual
// discountType/discountValue. Same cap-at-zero behavior; never negative, never more than the
// line itself is worth.
function applyAutoDiscount(rawAmt, rule) {
  if (!rule || rawAmt <= 0) return 0;
  const value = Number(rule.discount_value) || 0;
  if (!value) return 0;
  if (rule.discount_type === 'pct') return rawAmt * Math.min(100, Math.max(0, value)) / 100;
  return Math.min(rawAmt, Math.max(0, value));
}

// A line that costs nothing — priced at $0 outright (a manually-added "buy X get Y free"
// reward), or discounted down to $0 — never itself counts as "bought" toward earning more of
// any promo (see the buy-X-get-Y block below), and is what that block looks for when deciding
// whether a free-claimed reward-item line is actually earned. Deliberately only considers the
// line's own manual discount, not an automatic category/event discount_rules match — a line
// that's merely caught up in a store-wide sale isn't the same thing as one someone chose to
// zero out, and checking it here would mean re-resolving the item's categories before the
// promo block even runs. An item 100%-off from both at once is a rare enough edge case that
// this stays the simpler, narrower check.
function isLineFree(l) {
  const rawAmt = num(l.price) * num(l.qty);
  return num(l.price) <= 0 || (rawAmt > 0 && applyDiscount(l, rawAmt) >= rawAmt);
}

// Splits one ticket line's charge into its pre-tax and tax portions — ported 1:1 from the
// artifact's client-side version, just now computed authoritatively on the server instead of
// trusted from the client, since a tampered client could otherwise misreport a sale's total.
// autoDiscAmt (an automatic category/event discount_rules match, already resolved by the
// caller) comes off first; a line's own manual discount then takes a further cut off whatever
// is left — the two stack rather than one overriding the other.
function lineTaxSplit(l, included, autoDiscAmt = 0) {
  const rawAmt = (Number(l.price) || 0) * (Number(l.qty) || 0);
  const afterAuto = Math.max(0, rawAmt - (Number(autoDiscAmt) || 0));
  const discAmt = applyDiscount(l, afterAuto);
  const amt = afterAuto - discAmt;
  const rate = (Number(l.taxRate) || 0) / 100;
  if (included && rate > 0) {
    const sub = amt / (1 + rate);
    return { amt, sub, tax: amt - sub, rawAmt, discAmt };
  }
  return { amt, sub: amt, tax: amt * rate, rawAmt, discAmt };
}

// Mirrors the client's defaultLineTaxRate() — used to force a cashier's line tax rate back
// to what the event actually specifies, ignoring whatever the client sent for that line.
function defaultLineTaxRate(event, tender) {
  if (!event) return 0;
  if (tender === 'cash' && event.cash_tax_rate != null) return Number(event.cash_tax_rate) || 0;
  return Number(event.tax_rate) || 0;
}

// Each stored line carries charityRule/charityPct/charityAmt for Reports' per-event charity
// wrap-up — charityAmt is profit-derived (amt = profit × pct), so the public shape strips all
// three per line the same way the sale itself hides `profit`. Without this, a cashier could
// back-calculate a line's exact profit from its charityAmt even though toPublicSale never
// lists it directly.
// creatorId/creatorName/materialCost are cost/accounting info — who's credited for a sale and
// its material cost basis — same visibility split as the charity fields: never shown on the
// public (cashier-facing) receipt/sale shape, only in toFullSale below, which Reports uses.
const stripLineCharity = (l) => { const { charityRule, charityPct, charityAmt, creatorId, creatorName, materialCost, ...rest } = l; return rest; };

// Public shape: everything a receipt needs, nothing about profit margins. `soldBy` is
// whatever was recorded at the time — if attribution was off then, it's null; turning the
// setting on later doesn't retroactively invent it for old sales.
const toPublicSale = (r) => ({
  id: r.id, eventId: r.event_id, test: !!r.test, taxIncluded: !!r.tax_included,
  lines: JSON.parse(r.lines_json).map(stripLineCharity), subtotal: r.subtotal, tax: r.tax, total: r.total,
  tender: r.tender, received: r.received, change: r.change, soldBy: r.user_name || null,
  // Which processor took the card payment is receipt-level info, not a profit figure — shown
  // to every role, same as tender itself. The fee it cost (card_fee) is not: that's profit
  // data, only in toFullSale below.
  cardProcessor: r.card_processor || null,
  clientSaleId: r.client_sale_id || null, createdAt: r.created_at,
});
const toFullSale = (r) => ({
  ...toPublicSale(r),
  lines: JSON.parse(r.lines_json), // unstripped — Reports' per-item charity breakdown needs these
  profit: r.profit, charityDue: r.charity_due, cardFee: r.card_fee,
});

// Any logged-in user: the Sell page's recent-sales list and receipts, and Reports' non-profit figures.
router.get('/', requireLogin, (req, res) => {
  const rows = db.prepare('SELECT * FROM sales ORDER BY created_at DESC').all();
  res.json(rows.map(toPublicSale));
});

// Reports (admin/manager/lead) needs profit per sale to compute cost breakdowns and "true profit."
router.get('/full', requireReports, (req, res) => {
  const rows = db.prepare('SELECT * FROM sales ORDER BY created_at DESC').all();
  res.json(rows.map(toFullSale));
});

// Checkout. Computes totals and profit server-side from the ticket lines (never trusts
// client-sent totals), and atomically decrements stock for every real (non-test, non-custom)
// line in the same transaction as recording the sale — a real transaction, so two cashiers
// checking out the same item at once settle correctly with no special handling.
router.post('/', requireLogin, (req, res) => {
  const b = req.body || {};
  const rawLines = Array.isArray(b.lines) ? b.lines : [];
  if (!rawLines.length) return res.status(400).json({ error: 'empty_ticket' });
  const included = !!b.taxIncluded;
  const test = !!b.test;

  // A sale completed offline and now syncing carries the client-generated id it was queued
  // under. If a sale with that id already exists, this is a retried sync (the first attempt's
  // response was lost, e.g. connectivity dropped right after) — return the existing sale
  // as-is rather than recording (and double-decrementing stock for) the same sale twice.
  const clientSaleId = typeof b.clientSaleId === 'string' && b.clientSaleId ? b.clientSaleId : null;
  // Set when this checkout came from a custom order's "Check out this order" button — see the
  // transaction below, where the sale is linked back to the order once it's actually recorded.
  const customOrderId = typeof b.customOrderId === 'string' && b.customOrderId ? b.customOrderId : null;
  if (clientSaleId) {
    const existing = db.prepare('SELECT * FROM sales WHERE client_sale_id = ?').get(clientSaleId);
    if (existing) return res.json(toPublicSale(existing));
  }

  // Cashier restrictions, enforced here rather than trusted from the UI: no custom (non-
  // catalog) items, no per-line tax-rate override — their ticket always uses the event's
  // actual configured rate regardless of what the client submits — and no discounts, which
  // the UI already doesn't offer them but a tampered request could still try to send.
  let lines = rawLines;
  if (req.user.role === 'cashier') {
    if (rawLines.some((l) => !l.itemId)) {
      return res.status(403).json({ error: 'custom_items_not_allowed', message: 'Custom items aren’t available on this account.' });
    }
    const event = b.eventId ? db.prepare('SELECT * FROM events WHERE id = ?').get(b.eventId) : null;
    const forcedRate = defaultLineTaxRate(event, b.tender || 'cash');
    lines = rawLines.map((l) => ({ ...l, taxRate: forcedRate, discountType: null, discountValue: null }));
  }

  // "Buy X get Y free" (server/routes/items.js's promo_buy_qty/promo_get_qty/
  // promo_free_item_id): the cashier now has to add the reward item to the ticket themselves —
  // this route no longer invents an extra line on its own. What stays authoritative here is
  // whether a line submitted at $0 (or fully discounted) for that item is actually earned, and
  // only for an item that's genuinely configured as SOME promo's reward target — an unrelated
  // manual 100%-off line (e.g. writing off a damaged item) is never touched, same discount
  // authority admin/manager always had. "Earned" is computed from the real (non-free) quantity
  // of whatever item(s) reward it, the same math as before. Anything claimed beyond that is
  // repriced back to the item's real catalog price outright, rather than split partially free/
  // partially paid within the one line.
  const freeClaimedItemIds = [...new Set(lines.filter((l) => l.itemId && isLineFree(l)).map((l) => l.itemId))];
  if (freeClaimedItemIds.length) {
    const ph = freeClaimedItemIds.map(() => '?').join(',');
    const rewardConfigs = db.prepare(`
      SELECT id, promo_buy_qty, promo_get_qty, promo_free_item_id FROM items
      WHERE promo_buy_qty IS NOT NULL AND promo_get_qty IS NOT NULL AND COALESCE(promo_free_item_id, id) IN (${ph})
    `).all(...freeClaimedItemIds);
    if (rewardConfigs.length) {
      // Real (non-free) quantity actually bought of each trigger item in this ticket — a free
      // line never itself counts toward earning more (see isLineFree above).
      const boughtQtyByItem = new Map();
      for (const l of lines) {
        if (!l.itemId || isLineFree(l)) continue;
        boughtQtyByItem.set(l.itemId, (boughtQtyByItem.get(l.itemId) || 0) + num(l.qty));
      }
      const earnedByRewardItem = new Map();
      for (const p of rewardConfigs) {
        const freeQty = Math.floor((boughtQtyByItem.get(p.id) || 0) / p.promo_buy_qty) * p.promo_get_qty;
        const targetId = p.promo_free_item_id || p.id;
        earnedByRewardItem.set(targetId, (earnedByRewardItem.get(targetId) || 0) + freeQty);
      }
      for (const l of lines) {
        if (!l.itemId || !isLineFree(l) || !earnedByRewardItem.has(l.itemId)) continue;
        const left = earnedByRewardItem.get(l.itemId);
        if (left >= num(l.qty)) { earnedByRewardItem.set(l.itemId, left - num(l.qty)); continue; }
        const real = db.prepare('SELECT price FROM items WHERE id = ?').get(l.itemId);
        if (real) l.price = real.price;
        l.discountType = null; l.discountValue = null;
        earnedByRewardItem.set(l.itemId, 0);
      }
    }
  }

  // This event's charity rules, loaded once rather than per line. category '' is the "all
  // sales" catch-all; any other category only applies to items tagged with that category.
  // A category-specific rule takes priority over the catch-all when an item matches both.
  const charityRules = b.eventId
    ? db.prepare('SELECT category, charity_pct FROM event_charity_rules WHERE event_id = ?').all(b.eventId)
    : [];
  const categoryRuleMap = new Map();
  let allSalesPct = null;
  for (const r of charityRules) {
    if (r.category === '') allSalesPct = r.charity_pct;
    else categoryRuleMap.set(r.category, r.charity_pct);
  }

  // Automatic discount rules (server/routes/discounts.js) — standalone ones (event_id NULL)
  // apply to every sale; this event's own ones only while it's the event on the sale. Loaded
  // once, same reasoning as charity rules just above. Precedence, most to least specific: this
  // event's category rule, then this event's all-items catch-all, then the standalone category
  // rule, then the standalone all-items catch-all — only one ever applies per line, never
  // stacked with another discount_rules match, same "first match wins" simplicity charity rules
  // already use. A line's own manual discount (discountType/discountValue) is a separate thing
  // entirely and always stacks on top of whichever of these matched (see lineTaxSplit).
  const eventDiscountRules = b.eventId
    ? db.prepare('SELECT category, discount_type, discount_value FROM discount_rules WHERE event_id = ?').all(b.eventId)
    : [];
  const standaloneDiscountRules = db.prepare('SELECT category, discount_type, discount_value FROM discount_rules WHERE event_id IS NULL').all();
  const eventDiscountCatMap = new Map();
  let eventDiscountAll = null;
  for (const r of eventDiscountRules) { if (r.category === '') eventDiscountAll = r; else eventDiscountCatMap.set(r.category, r); }
  const standaloneDiscountCatMap = new Map();
  let standaloneDiscountAll = null;
  for (const r of standaloneDiscountRules) { if (r.category === '') standaloneDiscountAll = r; else standaloneDiscountCatMap.set(r.category, r); }
  function findDiscountRule(itemCats) {
    for (const c of itemCats) if (eventDiscountCatMap.has(c)) return { ...eventDiscountCatMap.get(c), source: 'event', category: c };
    if (eventDiscountAll) return { ...eventDiscountAll, source: 'event', category: '' };
    for (const c of itemCats) if (standaloneDiscountCatMap.has(c)) return { ...standaloneDiscountCatMap.get(c), source: 'standalone', category: c };
    if (standaloneDiscountAll) return { ...standaloneDiscountAll, source: 'standalone', category: '' };
    return null;
  }

  let subtotal = 0, tax = 0, profit = 0, charityDue = 0;
  const stockChanges = [];
  // Aggregated per item/variant (`${table}:${id}` -> { have, qty, label }) rather than checked
  // per line — two separate ticket lines of the same combination have to be considered
  // together, not each individually "fine" against the same starting stock.
  const stockNeeded = new Map();
  const finalLines = [];
  for (const l of lines) {
    // Item + its categories are resolved up front now (not just inside the item block further
    // down, the way this used to work before discount rules existed) because the auto-discount
    // has to be known BEFORE lineTaxSplit runs — unlike charityRule/charityAmt below, which are
    // purely informational, this one changes what's actually charged. A custom (non-catalog)
    // line has no item/categories, so only an all-items catch-all rule can ever match it.
    let item = null, itemCats = [];
    if (l.itemId) {
      item = db.prepare('SELECT * FROM items WHERE id = ?').get(l.itemId);
      if (item) itemCats = db.prepare('SELECT category FROM item_categories WHERE item_id = ? ORDER BY category').all(l.itemId).map((r) => r.category);
    }
    const discountRule = findDiscountRule(itemCats);
    const autoDiscAmt = discountRule ? applyAutoDiscount(num(l.price) * num(l.qty), discountRule) : 0;

    const { sub, tax: lineTax, discAmt } = lineTaxSplit(l, included, autoDiscAmt);
    subtotal += sub; tax += lineTax;
    const discountType = discAmt > 0 ? (l.discountType === 'amt' ? 'amt' : 'pct') : null;
    const discountValue = discAmt > 0 ? Number(l.discountValue) || 0 : null;
    // charityRule records which rule produced charityAmt — the matched category, or '' for
    // the all-sales catch-all — so Reports can group a wrap-up report by it. Custom
    // (non-catalog) lines never get a charity figure: there's no known cost for them, so no
    // profit to take a percentage of.
    let charityRule = null, charityPct = null, charityAmt = 0;
    // A line's variantId is never trusted blindly — it has to actually resolve to a real
    // item_variants row that belongs to the claimed item, same defense-in-depth posture as
    // promo_free_item_id elsewhere in this file. A variant that doesn't resolve (deleted,
    // mismatched item) is silently treated as no variant, same as an unknown itemId already is.
    let variant = null;
    let lineName = l.name;
    // Snapshotted at checkout, same discipline as the variant label above — who's credited for
    // this sale, and what the item's own cost basis was at the time, never drifts later if the
    // item gets reassigned, its cost changes, or the creator is renamed/deleted. Reports' "owed
    // to each creator" breakdown (public/app.js's renderRptByCreator) reads these straight off
    // lines_json, never re-resolved live from the current item/creator rows.
    let creatorId = null, creatorName = null, materialCost = null;
    if (item) {
      if (l.variantId) variant = db.prepare('SELECT * FROM item_variants WHERE id = ? AND item_id = ?').get(l.variantId, l.itemId);
      if (variant) lineName = `${item.name} — ${variantLabel(JSON.parse(variant.values_json || '[]'))}`;
      const lineProfit = sub - item.cost * (Number(l.qty) || 0);
      profit += lineProfit;
      materialCost = item.cost;
      if (item.creator_id) {
        creatorId = item.creator_id;
        creatorName = db.prepare('SELECT name FROM creators WHERE id = ?').get(creatorId)?.name || null;
      }
      // Always decrement stock, test sale or not — items are split into independent real
      // and test catalogs (see schema.sql), so this only ever touches whichever side the
      // sold item itself belongs to. That's what lets a test sale actually exercise stock
      // changes, the whole point of a test item having its own stock in the first place.
      // A variant's stock is tracked completely independently of its parent item's own
      // stock (see schema.sql) — a variant line decrements item_variants, never items.
      const change = variant
        ? { table: 'item_variants', id: variant.id, qty: Number(l.qty) || 0 }
        : { table: 'items', id: l.itemId, qty: Number(l.qty) || 0 };
      stockChanges.push(change);
      const needKey = `${change.table}:${change.id}`;
      if (!stockNeeded.has(needKey)) stockNeeded.set(needKey, { have: variant ? variant.stock : item.stock, qty: 0, label: lineName });
      stockNeeded.get(needKey).qty += change.qty;
      // An item can belong to several categories now — the first one (alphabetically, via
      // the ORDER BY above) that has a matching rule wins. Same "first match" simplicity as
      // before, just checking a list instead of one string.
      const matchedCat = itemCats.find((c) => categoryRuleMap.has(c));
      let effectivePct = null;
      if (matchedCat) { effectivePct = categoryRuleMap.get(matchedCat); charityRule = matchedCat; }
      else if (allSalesPct != null) { effectivePct = allSalesPct; charityRule = ''; }
      if (effectivePct) {
        charityPct = effectivePct;
        charityAmt = Math.max(0, lineProfit) * effectivePct / 100;
        charityDue += charityAmt;
      }
    }
    finalLines.push({
      itemId: l.itemId || null, variantId: variant ? variant.id : null, name: lineName, price: Number(l.price) || 0, qty: Number(l.qty) || 0, taxRate: Number(l.taxRate) || 0,
      discountType, discountValue, discountAmt: discAmt,
      // autoDiscountRule mirrors charityRule's shape: the matched category, or '' for the
      // catch-all, or null if no automatic discount applied at all. autoDiscountSource records
      // which scope it came from ('event' or 'standalone') for receipts/reports to label it.
      autoDiscountRule: discountRule ? discountRule.category : null,
      autoDiscountSource: discountRule ? discountRule.source : null,
      autoDiscountType: discountRule ? discountRule.discount_type : null,
      autoDiscountValue: discountRule ? discountRule.discount_value : null,
      autoDiscountAmt: autoDiscAmt,
      charityRule, charityPct, charityAmt, creatorId, creatorName, materialCost,
    });
  }

  // Off by default (see server/routes/settings.js) — a sale always goes through regardless of
  // recorded stock unless an admin has explicitly opted into blocking it. On, this is the one
  // place that actually stops a checkout rather than letting it go negative; nothing has been
  // written yet at this point, so rejecting here leaves everything (including offline-queued
  // syncs that will simply retry once stock is fixed/the setting is flipped back) untouched.
  if (!getBool('allowNegativeStock', true)) {
    for (const { have, qty, label } of stockNeeded.values()) {
      if (have - qty < 0) {
        return res.status(409).json({ error: 'insufficient_stock', message: `Not enough stock for "${label}" — ${have} on hand, ${qty} requested. Turn on "Allow stock to go negative" in Settings → Inventory to sell past what's on record anyway.` });
      }
    }
  }

  const total = subtotal + tax;
  const received = b.tender === 'cash' ? (Number(b.received) || 0) : total;
  const change = b.tender === 'cash' ? Math.max(0, received - total) : 0;

  // The processor and fee rate are looked up server-side from b.cardProcessorId, never trusted
  // from the client directly — same reasoning as everything else computed here. Charged on the
  // full total (what actually hits the card), the way a real processor bills it. Picking no
  // processor (or the id not resolving — e.g. deleted between page load and checkout) just
  // means no fee is recorded, same as before this feature existed.
  let cardProcessorName = null, cardFee = 0;
  if (b.tender !== 'cash' && b.cardProcessorId) {
    const proc = db.prepare('SELECT * FROM card_processors WHERE id = ?').get(b.cardProcessorId);
    if (proc) {
      cardProcessorName = proc.name;
      cardFee = Math.round((total * (proc.fee_pct / 100) + proc.fee_fixed) * 100) / 100;
    }
  }

  const trackAttribution = getBool('trackSaleAttribution', true);
  // A synced offline sale carries the time it actually happened at the register, not when the
  // device finally reconnected — only trusted from the client for that specific path, never
  // for an ordinary online checkout, so there's no way to otherwise backdate a sale's figures
  // into a different reporting window.
  const createdAt = clientSaleId && Number(b.createdAt) > 0 ? Number(b.createdAt) : Date.now();
  const customerEmail = typeof b.customerEmail === 'string' ? b.customerEmail.trim() : '';
  const row = {
    id: uid(), event_id: b.eventId || null, test: test ? 1 : 0, tax_included: included ? 1 : 0,
    lines_json: JSON.stringify(finalLines),
    subtotal, tax, total, tender: b.tender || 'cash', received, change, profit, charity_due: charityDue,
    card_processor: cardProcessorName, card_fee: cardFee,
    user_id: trackAttribution ? req.user.id : null, user_name: trackAttribution ? req.user.name : null,
    client_sale_id: clientSaleId, customer_email: customerEmail || null, created_at: createdAt,
  };

  let saleId = row.id;
  const tx = db.transaction(() => {
    // Defense in depth against the UNIQUE index below — the pre-check above already covers
    // the normal case, this only matters if two syncs for the same queued sale somehow
    // overlapped. Falls back to the row that actually won, rather than erroring.
    if (clientSaleId) {
      const raced = db.prepare('SELECT id FROM sales WHERE client_sale_id = ?').get(clientSaleId);
      if (raced) { saleId = raced.id; return; }
    }
    db.prepare(`
      INSERT INTO sales (id, event_id, test, tax_included, lines_json, subtotal, tax, total, tender, received, change, profit, charity_due, card_processor, card_fee, user_id, user_name, client_sale_id, customer_email, created_at)
      VALUES (@id, @event_id, @test, @tax_included, @lines_json, @subtotal, @tax, @total, @tender, @received, @change, @profit, @charity_due, @card_processor, @card_fee, @user_id, @user_name, @client_sale_id, @customer_email, @created_at)
    `).run(row);
    // Never floored at 0 — a sale always goes through regardless of what stock is on record;
    // negative stock just means the count needs reconciling, not that checkout should stall.
    // c.table is always one of the two literal strings set above, never client input.
    for (const c of stockChanges) {
      db.prepare(`UPDATE ${c.table} SET stock = stock - ? WHERE id = ?`).run(c.qty, c.id);
    }
    // Rung up from a custom order's "Check out this order" button — links the order to the
    // sale that just paid for it and credits the full amount toward amount_paid, same
    // transaction as the sale itself so the two can never end up out of sync. Adds rather than
    // replaces amount_paid: an order can be partly paid by hand (a typed-in deposit) before
    // ever being checked out, or checked out more than once (a deposit sale, then a balance
    // sale) — this has to accumulate across however that happened, not overwrite it.
    if (customOrderId) {
      const order = db.prepare('SELECT id FROM custom_orders WHERE id = ?').get(customOrderId);
      if (order) {
        db.prepare('UPDATE custom_orders SET sale_id = ?, amount_paid = COALESCE(amount_paid, 0) + ?, updated_at = ? WHERE id = ?')
          .run(row.id, total, Date.now(), order.id);
      }
    }
  });
  tx();

  const saved = db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
  // Best-effort: an unconfigured or failing mail server never fails the checkout that just
  // succeeded. Not awaited into the response — the receipt lands a moment after "Sale
  // complete" rather than holding up the register.
  if (customerEmail && !test) emailReceipt(req, saved, customerEmail).catch(() => {});
  res.json(toPublicSale(saved));
});

// Sends the receipt (via the shop's own configured SMTP — server/lib/mail.js, Settings →
// Email alerts) and, separately, a one-click opt-in link for the maker's own mailing list —
// never silently adding anyone. A subscriber row starts 'pending' and only becomes
// 'confirmed' if the link is actually clicked (see server/routes/subscribers.js).
async function emailReceipt(req, sale, email) {
  const business = getSetting('brandingName', '') || 'Craftium';
  const lines = JSON.parse(sale.lines_json);
  const itemRows = lines.map((l) => `<tr><td>${l.qty} × ${escapeHtml(l.name)}</td><td style="text-align:right">$${(Number(l.price) * Number(l.qty)).toFixed(2)}</td></tr>`).join('');

  let existing = db.prepare('SELECT * FROM subscribers WHERE email = ? COLLATE NOCASE').get(email);
  if (!existing) {
    existing = {
      id: uid(), email, status: 'pending', source_sale_id: sale.id,
      confirm_token: crypto.randomBytes(24).toString('hex'), created_at: Date.now(), confirmed_at: null,
    };
    db.prepare(`
      INSERT INTO subscribers (id, email, status, source_sale_id, confirm_token, created_at, confirmed_at)
      VALUES (@id, @email, @status, @source_sale_id, @confirm_token, @created_at, @confirmed_at)
    `).run(existing);
  }
  const base = `${req.protocol}://${req.get('host')}`;
  const optInHtml = existing.status === 'confirmed' ? '' : `<p><a href="${base}/api/subscribers/confirm/${existing.confirm_token}">Want updates on upcoming fairs and new items from ${escapeHtml(business)}? Click here to stay posted.</a></p>`;

  await sendMail({
    to: email,
    subject: `Your receipt from ${business}`,
    html: `<h2>Thanks for your purchase!</h2><table>${itemRows}</table><p><b>Total: $${Number(sale.total).toFixed(2)}</b></p>${optInHtml}`,
    text: `Thanks for your purchase from ${business}! Total: $${Number(sale.total).toFixed(2)}`,
  });
}
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// Void a sale (Sell page), restoring stock atomically.
router.delete('/:id', requireLogin, (req, res) => {
  const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
  if (!sale) return res.status(404).json({ error: 'not_found' });
  const lines = JSON.parse(sale.lines_json);
  const tx = db.transaction(() => {
    // Snapshot the sale before it's gone — voiding has always deleted the row outright, which
    // otherwise leaves no trace a void ever happened (see Reports → Voids).
    db.prepare(`
      INSERT INTO voided_sales (id, original_sale_id, event_id, test, lines_json, subtotal, tax, total, tender, profit, card_processor, card_fee, sold_by_user_id, sold_by_user_name, sale_created_at, voided_by_user_id, voided_by_user_name, voided_at)
      VALUES (@id, @originalSaleId, @eventId, @test, @linesJson, @subtotal, @tax, @total, @tender, @profit, @cardProcessor, @cardFee, @soldByUserId, @soldByUserName, @saleCreatedAt, @voidedByUserId, @voidedByUserName, @voidedAt)
    `).run({
      id: uid(), originalSaleId: sale.id, eventId: sale.event_id, test: sale.test, linesJson: sale.lines_json,
      subtotal: sale.subtotal, tax: sale.tax, total: sale.total, tender: sale.tender, profit: sale.profit,
      cardProcessor: sale.card_processor, cardFee: sale.card_fee,
      soldByUserId: sale.user_id, soldByUserName: sale.user_name, saleCreatedAt: sale.created_at,
      voidedByUserId: req.user.id, voidedByUserName: req.user.name, voidedAt: Date.now(),
    });
    // Same reasoning as checkout: restoring stock is safe regardless of test or not, since
    // each item only ever belongs to one side of the real/test split. A line that sold a
    // variant restores that variant's own stock, never the parent item's.
    for (const l of lines) {
      if (!l.itemId) continue;
      if (l.variantId) db.prepare('UPDATE item_variants SET stock = stock + ? WHERE id = ?').run(Number(l.qty) || 0, l.variantId);
      else db.prepare('UPDATE items SET stock = stock + ? WHERE id = ?').run(Number(l.qty) || 0, l.itemId);
    }
    // Reverse the credit from checking out a custom order through this sale (see the checkout
    // transaction above) and detach the link — custom_orders.sale_id references sales(id), so
    // this also has to happen before the DELETE below regardless, or it would fail outright.
    db.prepare('UPDATE custom_orders SET sale_id = NULL, amount_paid = MAX(0, COALESCE(amount_paid, 0) - ?) WHERE sale_id = ?').run(sale.total, sale.id);
    db.prepare('DELETE FROM sales WHERE id = ?').run(sale.id);
  });
  tx();
  res.json({ ok: true });
});

// Already-returned quantity per line of a sale — any logged-in role (no profit data here,
// just quantities), used to cap how much of a line is still returnable before it's even sent.
// The POST below re-derives and re-validates this itself regardless; this is only for the UI.
router.get('/:id/returns', requireLogin, (req, res) => {
  const rows = db.prepare('SELECT lines_json FROM returns WHERE sale_id = ?').all(req.params.id);
  const byLine = new Map();
  for (const r of rows) {
    for (const l of JSON.parse(r.lines_json)) {
      byLine.set(l.lineIndex, (byLine.get(l.lineIndex) || 0) + num(l.qty));
    }
  }
  res.json([...byLine.entries()].map(([lineIndex, qtyReturned]) => ({ lineIndex, qtyReturned })));
});

// Process a return against a past sale — distinct from voiding (DELETE above): the sale stays
// exactly as recorded, this is a separate, later transaction against it. Each requested line is
// revalidated against the sale's own lines and whatever's already been returned against them
// (never trusting the client's idea of what's left), and its refund is computed from that
// line's own effective per-unit price (its original price net of any discount, spread evenly
// across its original quantity) so a partial-quantity return of a discounted line is prorated
// correctly rather than either losing or double-counting the discount.
router.post('/:id/return', requireLogin, (req, res) => {
  const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
  if (!sale) return res.status(404).json({ error: 'not_found' });
  const saleLines = JSON.parse(sale.lines_json);
  const requested = Array.isArray(req.body?.lines) ? req.body.lines : [];
  if (!requested.length) return res.status(400).json({ error: 'empty_return' });

  const already = new Map();
  for (const r of db.prepare('SELECT lines_json FROM returns WHERE sale_id = ?').all(sale.id)) {
    for (const l of JSON.parse(r.lines_json)) already.set(l.lineIndex, (already.get(l.lineIndex) || 0) + num(l.qty));
  }

  let subtotal = 0, tax = 0, profit = 0;
  const stockChanges = [];
  const finalLines = [];
  for (const entry of requested) {
    const lineIndex = Number(entry?.lineIndex);
    const qty = num(entry?.qty);
    const original = saleLines[lineIndex];
    if (!original || qty <= 0) return res.status(400).json({ error: 'invalid_line' });
    const maxReturnable = num(original.qty) - (already.get(lineIndex) || 0);
    if (qty > maxReturnable + 1e-9) {
      return res.status(400).json({ error: 'too_many', message: `Only ${maxReturnable} of “${original.name}” left to return.` });
    }
    const rawAmt = num(original.price) * num(original.qty);
    const discAmt = applyDiscount(original, rawAmt);
    // The original sale's auto-discount (if any) was already resolved once, at checkout, and
    // stored as a flat dollar amount on the line — re-matching categories/rules against
    // whatever's configured NOW would be wrong (a rule can change or be deleted after the
    // sale). Straight division prorates it evenly across the original quantity, same as discAmt
    // already does just below.
    const autoDiscAmt = num(original.autoDiscountAmt);
    const perUnit = num(original.qty) > 0 ? (rawAmt - discAmt - autoDiscAmt) / num(original.qty) : 0;
    const synthetic = { price: perUnit, qty, taxRate: num(original.taxRate) };
    const { sub, tax: lineTax } = lineTaxSplit(synthetic, !!sale.tax_included);
    subtotal += sub; tax += lineTax;
    if (original.itemId) {
      const item = db.prepare('SELECT cost FROM items WHERE id = ?').get(original.itemId);
      profit += sub - (item ? num(item.cost) : 0) * qty;
      // Restore into whichever pool the original sale actually took it from — the variant's
      // own stock if it sold one, never the parent item's. A variant removed since the
      // original sale just means there's nothing left to restore it into.
      if (original.variantId) {
        if (db.prepare('SELECT 1 FROM item_variants WHERE id = ?').get(original.variantId)) {
          stockChanges.push({ table: 'item_variants', id: original.variantId, qty });
        }
      } else {
        stockChanges.push({ table: 'items', id: original.itemId, qty });
      }
    }
    finalLines.push({ lineIndex, itemId: original.itemId || null, variantId: original.variantId || null, name: original.name, price: perUnit, qty, taxRate: num(original.taxRate) });
  }
  const total = subtotal + tax;
  const tender = req.body?.tender === 'cash' ? 'cash' : 'other';
  const row = {
    id: uid(), sale_id: sale.id, event_id: sale.event_id, test: sale.test, tax_included: sale.tax_included,
    lines_json: JSON.stringify(finalLines), subtotal, tax, total, profit,
    reason: String(req.body?.reason || '').trim() || null, tender,
    user_id: req.user.id, user_name: req.user.name, created_at: Date.now(),
  };
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO returns (id, sale_id, event_id, test, tax_included, lines_json, subtotal, tax, total, profit, reason, tender, user_id, user_name, created_at)
      VALUES (@id, @sale_id, @event_id, @test, @tax_included, @lines_json, @subtotal, @tax, @total, @profit, @reason, @tender, @user_id, @user_name, @created_at)
    `).run(row);
    // c.table is always one of the two literal strings set above, never client input.
    for (const c of stockChanges) db.prepare(`UPDATE ${c.table} SET stock = stock + ? WHERE id = ?`).run(c.qty, c.id);
  });
  tx();
  res.json({ ok: true, total });
});

// Void history for Reports — profit-bearing (same role level as /full), so it's never exposed
// to a cashier who can void their own sales but shouldn't see margin figures.
router.get('/voids', requireReports, (req, res) => {
  const rows = db.prepare('SELECT * FROM voided_sales ORDER BY voided_at DESC').all();
  res.json(rows.map((r) => ({
    id: r.id, originalSaleId: r.original_sale_id, eventId: r.event_id, test: !!r.test,
    lines: JSON.parse(r.lines_json), subtotal: r.subtotal, tax: r.tax, total: r.total, tender: r.tender,
    profit: r.profit, cardProcessor: r.card_processor || null, cardFee: r.card_fee,
    soldBy: r.sold_by_user_name || null, saleCreatedAt: r.sale_created_at,
    voidedBy: r.voided_by_user_name || null, voidedAt: r.voided_at,
  })));
});

// Shaped exactly like toFullSale's output but negated (negative qty on every line, negative
// subtotal/tax/total/profit) — Reports concatenates this straight into the same sales array it
// already has, and every existing revenue/profit/by-item/by-event computation there (none of
// which get touched for this) nets the return out correctly for free, the same arithmetic it'd
// use for a sale with a negative quantity on it. charityDue/cardFee are always 0: a return
// doesn't claw back a charity pledge or a processor's fee — see schema.sql's comment on this
// table for why those aren't modeled here.
const toReturnAsSale = (r) => ({
  id: r.id, eventId: r.event_id, test: !!r.test, taxIncluded: !!r.tax_included,
  lines: JSON.parse(r.lines_json).map((l) => ({ ...l, qty: -l.qty })),
  subtotal: -r.subtotal, tax: -r.tax, total: -r.total,
  tender: r.tender, received: -r.total, change: 0, soldBy: r.user_name || null,
  cardProcessor: null, clientSaleId: null, createdAt: r.created_at,
  profit: -r.profit, charityDue: 0, cardFee: 0,
  isReturn: true, originalSaleId: r.sale_id, reason: r.reason || '',
});
router.get('/returns', requireReports, (req, res) => {
  const rows = db.prepare('SELECT * FROM returns ORDER BY created_at DESC').all();
  res.json(rows.map(toReturnAsSale));
});

module.exports = router;
