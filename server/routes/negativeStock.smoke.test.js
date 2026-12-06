// Standalone smoke test (no test framework in this repo, same convention as
// features.smoke.test.js) for the "Allow stock to go negative" admin setting
// (server/routes/settings.js's allowNegativeStock) — on by default, matching every one of
// these surfaces' original unconditional behavior; this file is specifically about what
// changes once an admin turns it off.
// Run with: node server/routes/negativeStock.smoke.test.js

const path = require('path');
const fs = require('fs');
const os = require('os');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-negstock-smoke-'));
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

  async function call(method, path, body) {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, data };
  }

  const setup = await call('POST', '/api/auth/setup', { name: 'Admin', username: 'admin', password: 'password123' });
  assert(setup.status === 200, 'admin account created');

  // --- Default: on, exactly as before this setting existed ---
  const defaults = await call('GET', '/api/settings');
  assert(defaults.data.allowNegativeStock === true, 'allowNegativeStock defaults to true');

  const widget = await call('POST', '/api/items', { name: 'Widget', price: 10, cost: 1, stock: 2 });

  // Still goes through while the setting is on (unchanged behavior).
  const saleOk = await call('POST', '/api/sales', {
    test: false, tender: 'cash', taxIncluded: false,
    lines: [{ itemId: widget.data.id, name: 'Widget', price: 10, qty: 5, taxRate: 0 }],
  });
  assert(saleOk.status === 200, 'with the setting on, selling more than on hand still checks out');

  // --- Turn it off ---
  const turnedOff = await call('POST', '/api/settings', { allowNegativeStock: false });
  assert(turnedOff.data.allowNegativeStock === false, 'the setting can be turned off');

  // Restock to a known positive number so the next checks are about the limit, not more negative math.
  await call('POST', '/api/items', { id: widget.data.id, name: 'Widget', price: 10, cost: 1, stock: 3 });
  const blockedSale = await call('POST', '/api/sales', {
    test: false, tender: 'cash', taxIncluded: false,
    lines: [{ itemId: widget.data.id, name: 'Widget', price: 10, qty: 5, taxRate: 0 }],
  });
  assert(blockedSale.status === 409 && blockedSale.data.error === 'insufficient_stock', `selling more than on hand is now rejected (got status=${blockedSale.status}, body=${JSON.stringify(blockedSale.data)})`);
  const stillThree = (await call('GET', '/api/items/full')).data.find((it) => it.id === widget.data.id);
  assert(stillThree.stock === 3, 'a rejected sale leaves stock completely untouched');
  const exactSale = await call('POST', '/api/sales', {
    test: false, tender: 'cash', taxIncluded: false,
    lines: [{ itemId: widget.data.id, name: 'Widget', price: 10, qty: 3, taxRate: 0 }],
  });
  assert(exactSale.status === 200, 'selling exactly what is on hand (down to 0) still goes through');

  // --- Variant: same blocking, independent of the item's own stock (a separate item, so the
  // plain-item checks above never have to worry about variant reconciliation-by-id deleting
  // anything they reuse later) ---
  const scrunchie = await call('POST', '/api/items', {
    name: 'Scrunchie', price: 10, cost: 1, stock: 0,
    variantGroups: [{ name: 'Color', values: ['Red'] }],
    variants: [{ values: ['Red'], stock: 2 }],
  });
  const redVariant = scrunchie.data.variants[0];
  const blockedVariantSale = await call('POST', '/api/sales', {
    test: false, tender: 'cash', taxIncluded: false,
    lines: [{ itemId: scrunchie.data.id, variantId: redVariant.id, name: 'Scrunchie — Red', price: 10, qty: 3, taxRate: 0 }],
  });
  assert(blockedVariantSale.status === 409, `selling more of a specific variant than it has on hand is also rejected (got status=${blockedVariantSale.status}, body=${JSON.stringify(blockedVariantSale.data)})`);
  const okVariantSale = await call('POST', '/api/sales', {
    test: false, tender: 'cash', taxIncluded: false,
    lines: [{ itemId: scrunchie.data.id, variantId: redVariant.id, name: 'Scrunchie — Red', price: 10, qty: 2, taxRate: 0 }],
  });
  assert(okVariantSale.status === 200, `selling exactly what the variant has on hand still goes through (got status=${okVariantSale.status}, body=${JSON.stringify(okVariantSale.data)})`);

  // Two lines of the same combination in one ticket are checked together, not independently.
  await call('POST', '/api/items', {
    id: scrunchie.data.id, name: 'Scrunchie', price: 10, cost: 1, stock: 0,
    variantGroups: [{ name: 'Color', values: ['Red'] }],
    variants: [{ id: redVariant.id, values: ['Red'], stock: 4 }],
  });
  const combinedTooMuch = await call('POST', '/api/sales', {
    test: false, tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: scrunchie.data.id, variantId: redVariant.id, name: 'Scrunchie — Red', price: 10, qty: 3, taxRate: 0 },
      { itemId: scrunchie.data.id, variantId: redVariant.id, name: 'Scrunchie — Red', price: 10, qty: 3, taxRate: 0 },
    ],
  });
  assert(combinedTooMuch.status === 409, 'two lines of the same variant (3 + 3 against 4 on hand) are blocked together, not checked one at a time');

  // --- Items tab manual "Sell" action: same blocking ---
  const manualSellBlocked = await call('POST', `/api/items/${widget.data.id}/sell`, { qty: 999 });
  assert(manualSellBlocked.status === 409, 'the manual "Sell" action is blocked the same way');

  // --- Consignment: sending more than on hand is blocked; adjusting Sent up past stock is too ---
  const partner = await call('POST', '/api/consignment/partners', { name: 'Shop' });
  await call('POST', '/api/items', { id: widget.data.id, name: 'Widget', price: 10, cost: 1, stock: 2 });
  const sendBlocked = await call('POST', '/api/consignment/items', { partnerId: partner.data.id, itemId: widget.data.id, qtySent: 5 });
  assert(sendBlocked.status === 409, 'sending more to consignment than on hand is blocked');
  const sendOk = await call('POST', '/api/consignment/items', { partnerId: partner.data.id, itemId: widget.data.id, qtySent: 2 });
  assert(sendOk.status === 200, 'sending exactly what is on hand still goes through');
  const adjustBlocked = await call('POST', `/api/consignment/items/${sendOk.data.id}/adjust`, { qtySent: 999 });
  assert(adjustBlocked.status === 409, 'increasing Sent past what is on hand is blocked the same way');

  // --- Turn it back on: every one of the above goes back to never being blocked ---
  await call('POST', '/api/settings', { allowNegativeStock: true });
  const unblockedSale = await call('POST', '/api/sales', {
    test: false, tender: 'cash', taxIncluded: false,
    lines: [{ itemId: widget.data.id, name: 'Widget', price: 10, qty: 999, taxRate: 0 }],
  });
  assert(unblockedSale.status === 200, 'turning the setting back on immediately un-blocks the same oversell');

  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });

  if (failures > 0) { console.error(`\n${failures} assertion(s) failed.`); process.exit(1); }
  console.log('\nAll assertions passed.');
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
