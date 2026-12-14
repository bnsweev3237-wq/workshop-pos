// Standalone test (no test framework in this repo — same pattern as features.smoke.test.js)
// for "buy X get Y free" item promos: server/routes/items.js (config + validation) and
// server/routes/sales.js (the authoritative checkout-time computation). The cashier no longer
// gets the reward item auto-added to their ticket — they add it themselves, like any other
// item — and checkout honors that line at $0 only up to what's actually earned.
// Run with: node server/routes/promotions.test.js

const path = require('path');
const fs = require('fs');
const os = require('os');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-promo-'));
process.env.WORKSHOP_DATA_DIR = dataDir;

const { startServer } = require('../index');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

async function main() {
  const { server, port } = await startServer(0);
  const base = `http://localhost:${port}`;
  let cookie = '';
  async function call(method, p, body) {
    const res = await fetch(base + p, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, data };
  }

  const setup = await call('POST', '/api/auth/setup', { name: 'Admin', username: 'admin', password: 'password123' });
  assert(setup.status === 200, 'admin account created');

  // --- Item-level config + validation (server/routes/items.js) — unchanged by this rework ---
  const widget = await call('POST', '/api/items', { name: 'Widget', price: 10, cost: 2, stock: 100, promoBuyQty: 2, promoGetQty: 1 });
  assert(widget.status === 200 && widget.data.promoBuyQty === 2 && widget.data.promoGetQty === 1 && widget.data.promoFreeItemId === null, `item stores a same-item "buy 2 get 1 free" promo (got ${JSON.stringify({ b: widget.data.promoBuyQty, g: widget.data.promoGetQty, f: widget.data.promoFreeItemId })})`);

  const halfSet = await call('POST', '/api/items', { name: 'Gadget', price: 5, cost: 1, stock: 100, promoBuyQty: 3 });
  assert(halfSet.status === 200 && halfSet.data.promoBuyQty === null && halfSet.data.promoGetQty === null, 'a half-filled promo (buy qty with no get qty) is stored as no promo at all');

  const bogusTarget = await call('POST', '/api/items', { name: 'Gizmo', price: 5, cost: 1, stock: 100, promoBuyQty: 1, promoGetQty: 1, promoFreeItemId: 'not-a-real-id' });
  assert(bogusTarget.status === 200 && bogusTarget.data.promoBuyQty === 1 && bogusTarget.data.promoFreeItemId === null, 'a promo reward item id that does not exist falls back to "same item" rather than failing the save');

  const cookie0 = await call('POST', '/api/items', { name: 'Free Cookie', price: 3, cost: 0.5, stock: 100 });
  const coffee = await call('POST', '/api/items', { name: 'Coffee', price: 4, cost: 1, stock: 100, promoBuyQty: 1, promoGetQty: 1, promoFreeItemId: cookie0.data.id });
  assert(coffee.status === 200 && coffee.data.promoFreeItemId === cookie0.data.id, 'a promo naming a real, different item as the reward is stored as given');

  const listed = await call('GET', '/api/items');
  const coffeeListed = listed.data.find((it) => it.id === coffee.data.id);
  assert(coffeeListed && coffeeListed.promoFreeItemName === 'Free Cookie', `the public item list resolves the reward item's name for display (got ${JSON.stringify(coffeeListed)})`);

  // --- Checkout: buying enough of the trigger item alone never auto-adds anything anymore ---
  const noAutoAdd = await call('POST', '/api/sales', { tender: 'cash', taxIncluded: false, lines: [{ itemId: widget.data.id, name: 'Widget', price: 10, qty: 2, taxRate: 0 }] });
  assert(noAutoAdd.status === 200 && noAutoAdd.data.lines.length === 1 && noAutoAdd.data.subtotal === 20, `buying 2 Widgets alone no longer auto-adds a free line — just the 2 paid (got ${JSON.stringify(noAutoAdd.data.lines)})`);
  const widgetAfterNoAuto = (await call('GET', '/api/items/full')).data.find((it) => it.id === widget.data.id);
  assert(widgetAfterNoAuto.stock === 98, `stock only dropped by the 2 actually sold, nothing extra (got ${widgetAfterNoAuto.stock})`);

  // --- Checkout: same-item promo — manually adding the reward at $0 is honored once earned ---
  const sale1 = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: widget.data.id, name: 'Widget', price: 10, qty: 2, taxRate: 0 },
      { itemId: widget.data.id, name: '🎁 Widget — free', price: 0, qty: 1, taxRate: 0 },
    ],
  });
  assert(sale1.status === 200, `checkout with 2 paid + 1 manually-added free Widget succeeds (got ${JSON.stringify(sale1.data)})`);
  const freeLine1 = sale1.data.lines.find((l) => l.price === 0);
  assert(!!freeLine1 && freeLine1.qty === 1, `the manually-added $0 line is honored as-is, since 2 bought earns exactly 1 free (got ${JSON.stringify(sale1.data.lines)})`);
  assert(sale1.data.subtotal === 20, `the free line still contributes $0 — subtotal is just the 2 paid Widgets (got ${sale1.data.subtotal})`);
  const widgetAfter1 = (await call('GET', '/api/items/full')).data.find((it) => it.id === widget.data.id);
  assert(widgetAfter1.stock === 95, `stock dropped by 3 (2 paid + 1 free), not 2 (got ${widgetAfter1.stock})`);

  // --- Over-claiming: adding more free than earned reprices the WHOLE claimed-free line back
  // to full, rather than honoring any part of it ---
  const overClaim = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: widget.data.id, name: 'Widget', price: 10, qty: 2, taxRate: 0 }, // earns 1
      { itemId: widget.data.id, name: '🎁 Widget — free', price: 0, qty: 2, taxRate: 0 }, // claims 2
    ],
  });
  assert(overClaim.status === 200 && overClaim.data.subtotal === 40, `claiming 2 free when only 1 is earned reprices that whole line to full (2 + 2 Widgets at $10 = $40, got ${overClaim.data.subtotal})`);
  assert(!overClaim.data.lines.some((l) => l.price === 0), 'no line in that sale is left at $0 after the over-claim is rejected');

  // A manual 100%-off line on an item that has NOTHING to do with any promo is never touched —
  // the same discount authority admin/manager always had, unrelated to this rework.
  const unrelatedFree = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [{ itemId: halfSet.data.id, name: 'Gadget (damaged, written off)', price: 5, qty: 1, taxRate: 0, discountType: 'pct', discountValue: 100 }],
  });
  assert(unrelatedFree.status === 200 && unrelatedFree.data.subtotal === 0, `a manual 100%-off line on a non-promo item is left alone, still $0 (got ${unrelatedFree.data.subtotal})`);

  // Multiples of the buy quantity scale the free quantity too (buy 4 -> get 2 free) — still
  // only honored up to that if actually claimed.
  const sale2 = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: widget.data.id, name: 'Widget', price: 10, qty: 4, taxRate: 0 },
      { itemId: widget.data.id, name: '🎁 Widget — free', price: 0, qty: 2, taxRate: 0 },
    ],
  });
  const freeLine2 = sale2.data.lines.find((l) => l.price === 0);
  assert(freeLine2 && freeLine2.qty === 2, `buying 4 (two multiples of the buy-2 threshold) and claiming 2 free is honored in full (got ${JSON.stringify(sale2.data.lines)})`);

  // --- Checkout: different-item promo (coffee -> free cookie), manually added ---
  const sale3 = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: coffee.data.id, name: 'Coffee', price: 4, qty: 1, taxRate: 0 },
      { itemId: cookie0.data.id, name: '🎁 Free Cookie — free', price: 0, qty: 1, taxRate: 0 },
    ],
  });
  const freeCookieLine = sale3.data.lines.find((l) => l.price === 0);
  assert(freeCookieLine && freeCookieLine.itemId === cookie0.data.id && freeCookieLine.qty === 1, `buying 1 coffee and manually adding a free cookie is honored, a different item, not another coffee (got ${JSON.stringify(sale3.data.lines)})`);
  const cookieAfter = (await call('GET', '/api/items/full')).data.find((it) => it.id === cookie0.data.id);
  assert(cookieAfter.stock === 99, `the free cookie's own stock was decremented, same as any other line (got ${cookieAfter.stock})`);
  const coffeeAfterSale3 = (await call('GET', '/api/items/full')).data.find((it) => it.id === coffee.data.id);
  assert(coffeeAfterSale3.stock === 99, 'only the 1 paid coffee came off coffee stock — the free reward is a different item entirely');

  // Trying to claim a free cookie with NO coffee bought in the same ticket at all is rejected —
  // there is nothing earned to cover it.
  const noTrigger = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [{ itemId: cookie0.data.id, name: '🎁 Free Cookie — free', price: 0, qty: 1, taxRate: 0 }],
  });
  assert(noTrigger.status === 200 && noTrigger.data.subtotal === 3, `claiming a free cookie with no coffee bought at all in this ticket is rejected — charged full price instead (got ${noTrigger.data.subtotal})`);

  // --- Cashier role: can add the reward item at $0 themselves (price isn't a "discount" field,
  // so the existing cashier no-discounts rule doesn't touch it) — but is bound by the exact same
  // earned-quantity check as anyone else ---
  const cashierUser = await call('POST', '/api/auth/users', { name: 'Cash Ier', username: 'cashier1', password: 'password123', role: 'cashier' });
  assert(cashierUser.status === 200, 'cashier account created');
  await call('POST', '/api/auth/logout');
  const cashierLogin = await call('POST', '/api/auth/login', { username: 'cashier1', password: 'password123' });
  assert(cashierLogin.status === 200, 'cashier logged in');

  const cashierSale = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: widget.data.id, name: 'Widget', price: 10, qty: 2, taxRate: 0 },
      { itemId: widget.data.id, name: '🎁 Widget — free', price: 0, qty: 1, taxRate: 0 },
    ],
  });
  const cashierFreeLine = cashierSale.data?.lines?.find((l) => l.price === 0);
  assert(cashierSale.status === 200 && cashierFreeLine && cashierFreeLine.qty === 1, `a cashier manually adding the reward item once it's earned is honored the same way (got ${JSON.stringify(cashierSale.data)})`);

  const cashierOverClaim = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: widget.data.id, name: 'Widget', price: 10, qty: 1, taxRate: 0 },
      { itemId: widget.data.id, name: '🎁 Widget — free', price: 0, qty: 5, taxRate: 0 },
    ],
  });
  assert(cashierOverClaim.status === 200 && cashierOverClaim.data.subtotal === 60, `a cashier claiming 5 free with only 1 Widget bought (earns 0) is rejected the same way — charged full price for all 6 (got ${cashierOverClaim.data.subtotal})`);

  await call('POST', '/api/auth/logout');
  await call('POST', '/api/auth/login', { username: 'admin', password: 'password123' });

  // --- Deleting a reward item clears the promo pointing at it, rather than leaving it dangling ---
  await call('DELETE', '/api/items/' + cookie0.data.id);
  const coffeeAfterDelete = (await call('GET', '/api/items/full')).data.find((it) => it.id === coffee.data.id);
  assert(coffeeAfterDelete.promoFreeItemId === null && coffeeAfterDelete.promoBuyQty === null, `deleting the reward item disables the whole promo on the item that named it, rather than falling back to "free item = same item" (which null promoFreeItemId also means) and accidentally giving away a free coffee instead of a free cookie (got ${JSON.stringify(coffeeAfterDelete)})`);
  // With the promo itself gone, coffee is no longer a reward target of anything at all — a $0
  // line for it is indistinguishable from an ordinary manual discount (same as the unrelated-
  // item case above) and is left alone rather than repriced, since there's no promo relationship
  // left to check it against.
  const sale4 = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: coffee.data.id, name: 'Coffee', price: 4, qty: 1, taxRate: 0 },
      { itemId: coffee.data.id, name: 'Coffee (manually discounted)', price: 0, qty: 1, taxRate: 0 },
    ],
  });
  assert(sale4.status === 200 && sale4.data.subtotal === 4, `with the promo gone, a $0 coffee line is just an ordinary manual discount now — only the 1 paid coffee counts (got ${sale4.data.subtotal})`);

  server.close();
  if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nAll promotions tests passed.');
}
main().catch((e) => { console.error(e); process.exit(1); });
