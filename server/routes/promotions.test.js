// Standalone test (no test framework in this repo — same pattern as features.smoke.test.js)
// for "buy X get Y free" item promos: server/routes/items.js (config + validation) and
// server/routes/sales.js (the authoritative checkout-time computation).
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

  // --- Item-level config + validation (server/routes/items.js) ---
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

  // --- Checkout: same-item promo (buy 2 get 1 free), computed server-side ---
  const sale1 = await call('POST', '/api/sales', { tender: 'cash', taxIncluded: false, lines: [{ itemId: widget.data.id, name: 'Widget', price: 10, qty: 2, taxRate: 0 }] });
  assert(sale1.status === 200, `checkout with 2 Widgets succeeds (got ${JSON.stringify(sale1.data)})`);
  const freeLine1 = sale1.data.lines.find((l) => l.discountValue === 100);
  assert(!!freeLine1 && freeLine1.itemId === widget.data.id && freeLine1.qty === 1, `buying 2 (the threshold) added a free line for 1 more Widget (got ${JSON.stringify(sale1.data.lines)})`);
  assert(sale1.data.subtotal === 20, `the free line contributes $0 — subtotal is still just the 2 paid Widgets (got ${sale1.data.subtotal})`);
  const widgetAfter1 = (await call('GET', '/api/items/full')).data.find((it) => it.id === widget.data.id);
  assert(widgetAfter1.stock === 97, `stock dropped by 3 (2 paid + 1 free), not 2 (got ${widgetAfter1.stock})`);

  // An admin/manager sending their own already-100%-off line (they're trusted to apply any
  // manual discount) isn't itself treated as "bought" quantity — otherwise a discounted
  // line's qty would double as promo-qualifying qty, letting a 100%-off line compound into
  // an even bigger server-added free line on top of it.
  const forged = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: widget.data.id, name: 'Widget', price: 10, qty: 1, taxRate: 0 },
      { itemId: widget.data.id, name: 'Widget (manually discounted)', price: 10, qty: 5, taxRate: 0, discountType: 'pct', discountValue: 100 },
    ],
  });
  assert(forged.status === 200 && forged.data.subtotal === 10 && !forged.data.lines.some((l) => l.name.startsWith('🎁')), `the already-free line's qty doesn't itself count toward the buy-2 threshold — only the real 1 qty does, which isn't enough to add a server-generated free line too (got subtotal=${forged.data.subtotal}, lines=${JSON.stringify(forged.data.lines)})`);

  // Multiples of the buy quantity scale the free quantity too (buy 4 -> get 2 free).
  const sale2 = await call('POST', '/api/sales', { tender: 'cash', taxIncluded: false, lines: [{ itemId: widget.data.id, name: 'Widget', price: 10, qty: 4, taxRate: 0 }] });
  const freeLine2 = sale2.data.lines.find((l) => l.discountValue === 100);
  assert(freeLine2 && freeLine2.qty === 2, `buying 4 (two multiples of the buy-2 threshold) gives 2 free, not 1 (got ${JSON.stringify(sale2.data.lines)})`);

  // --- Checkout: different-item promo (coffee -> free cookie) ---
  const sale3 = await call('POST', '/api/sales', { tender: 'cash', taxIncluded: false, lines: [{ itemId: coffee.data.id, name: 'Coffee', price: 4, qty: 1, taxRate: 0 }] });
  const freeCookieLine = sale3.data.lines.find((l) => l.discountValue === 100);
  assert(freeCookieLine && freeCookieLine.itemId === cookie0.data.id && freeCookieLine.qty === 1, `buying 1 coffee gives a free cookie, a different item, not another coffee (got ${JSON.stringify(sale3.data.lines)})`);
  const cookieAfter = (await call('GET', '/api/items/full')).data.find((it) => it.id === cookie0.data.id);
  assert(cookieAfter.stock === 99, `the free cookie's own stock was decremented, same as any other line (got ${cookieAfter.stock})`);
  const coffeeAfterSale3 = (await call('GET', '/api/items/full')).data.find((it) => it.id === coffee.data.id);
  assert(coffeeAfterSale3.stock === 99, 'only the 1 paid coffee came off coffee stock — the free reward is a different item entirely');

  // --- Cashier role: promo still applies (their discount-stripping must only ever touch
  // lines a person actually added, never a server-generated one) ---
  const cashierUser = await call('POST', '/api/auth/users', { name: 'Cash Ier', username: 'cashier1', password: 'password123', role: 'cashier' });
  assert(cashierUser.status === 200, 'cashier account created');
  await call('POST', '/api/auth/logout');
  const cashierLogin = await call('POST', '/api/auth/login', { username: 'cashier1', password: 'password123' });
  assert(cashierLogin.status === 200, 'cashier logged in');

  const cashierSale = await call('POST', '/api/sales', { tender: 'cash', taxIncluded: false, lines: [{ itemId: widget.data.id, name: 'Widget', price: 10, qty: 2, taxRate: 0 }] });
  const cashierFreeLine = cashierSale.data?.lines?.find((l) => l.discountValue === 100);
  assert(cashierSale.status === 200 && cashierFreeLine && cashierFreeLine.qty === 1, `a cashier's sale still gets the promo's free line (got ${JSON.stringify(cashierSale.data)})`);

  // A cashier trying to mark their own line 100% off gets it stripped back to full price —
  // the existing, unmodified cashier protection (discountType/discountValue forced to null)
  // — so "forging" a free line just means paying full price for it, which then legitimately
  // (and correctly) earns exactly 3 free widgets of its own under buy-2-get-1, never 5.
  const cashierForged = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: widget.data.id, name: 'Widget', price: 10, qty: 1, taxRate: 0 },
      { itemId: widget.data.id, name: 'Widget (forged free)', price: 10, qty: 5, taxRate: 0, discountType: 'pct', discountValue: 100 },
    ],
  });
  const cashierForgedFree = cashierForged.data?.lines?.find((l) => l.discountValue === 100);
  assert(cashierForged.status === 200 && cashierForged.data.subtotal === 60 && cashierForgedFree?.qty === 3, `a cashier's forged 100%-off line is stripped back to full price (1 + 5 = 6 real units, $60), which then legitimately earns 3 free (floor(6/2)×1) — not the 5 they tried to claim for free (got subtotal=${cashierForged.data.subtotal}, lines=${JSON.stringify(cashierForged.data.lines)})`);

  await call('POST', '/api/auth/logout');
  await call('POST', '/api/auth/login', { username: 'admin', password: 'password123' });

  // --- Deleting a reward item clears the promo pointing at it, rather than leaving it dangling ---
  await call('DELETE', '/api/items/' + cookie0.data.id);
  const coffeeAfterDelete = (await call('GET', '/api/items/full')).data.find((it) => it.id === coffee.data.id);
  assert(coffeeAfterDelete.promoFreeItemId === null && coffeeAfterDelete.promoBuyQty === null, `deleting the reward item disables the whole promo on the item that named it, rather than falling back to "free item = same item" (which null promoFreeItemId also means) and accidentally giving away a free coffee instead of a free cookie (got ${JSON.stringify(coffeeAfterDelete)})`);
  const sale4 = await call('POST', '/api/sales', { tender: 'cash', taxIncluded: false, lines: [{ itemId: coffee.data.id, name: 'Coffee', price: 4, qty: 1, taxRate: 0 }] });
  assert(sale4.status === 200 && !sale4.data.lines.some((l) => l.discountValue === 100), 'after that, buying a coffee no longer tries to add a (now-deleted) free cookie');

  server.close();
  if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nAll promotions tests passed.');
}
main().catch((e) => { console.error(e); process.exit(1); });
