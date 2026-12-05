// Standalone smoke test (no test framework in this repo, same convention as
// features.smoke.test.js) for item variants: user-defined dimensions combined into
// independently-stocked, independently-priceable combinations, across the item editor,
// checkout, custom orders, and consignment.
// Run with: node server/routes/variants.smoke.test.js

const path = require('path');
const fs = require('fs');
const os = require('os');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-variants-smoke-'));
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

  // --- Creating an item with variant groups generates the matrix, each with its own stock ---
  const created = await call('POST', '/api/items', {
    name: 'Scrunchie', price: 6, cost: 1, stock: 0,
    variantGroups: [{ name: 'Color', values: ['Red', 'Blue'] }],
    variants: [
      { values: ['Red'], stock: 10, low: 2 },
      { values: ['Blue'], stock: 5, priceOverride: 7.5 },
    ],
  });
  assert(created.status === 200, 'item with variants created');
  assert(created.data.variantGroups.length === 1 && created.data.variantGroups[0].name === 'Color', 'variantGroups round-trips');
  assert(created.data.variants.length === 2, `both variant rows were created (got ${created.data.variants.length})`);
  const redV = created.data.variants.find((v) => v.values[0] === 'Red');
  const blueV = created.data.variants.find((v) => v.values[0] === 'Blue');
  assert(redV.stock === 10 && redV.low === 2 && redV.priceOverride == null, `Red variant stored correctly (got ${JSON.stringify(redV)})`);
  assert(blueV.stock === 5 && blueV.priceOverride === 7.5, `Blue variant stored correctly (got ${JSON.stringify(blueV)})`);
  assert(!!redV.itemNo && redV.itemNo !== created.data.itemNo && redV.itemNo !== blueV.itemNo, 'each variant got its own item number, distinct from the item\'s own and each other\'s');
  assert(created.data.stock === 0, 'the item\'s own stock is untouched by its variants\' stock');

  // Public (Sell-page) shape resolves price (override ?? item price) rather than leaving it raw
  const pubList = await call('GET', '/api/items');
  const pubItem = pubList.data.find((it) => it.id === created.data.id);
  const pubRed = pubItem.variants.find((v) => v.values[0] === 'Red'), pubBlue = pubItem.variants.find((v) => v.values[0] === 'Blue');
  assert(pubRed.price === 6, `Red has no override, resolves to the item's own price (got ${pubRed.price})`);
  assert(pubBlue.price === 7.5, `Blue's override wins (got ${pubBlue.price})`);

  // --- Editing: update in place (keep stock+itemNo), add a new one, drop one not resubmitted ---
  const edited = await call('POST', '/api/items', {
    id: created.data.id, name: 'Scrunchie', price: 6, cost: 1, stock: 0,
    variantGroups: [{ name: 'Color', values: ['Red', 'Blue', 'Green'] }],
    variants: [
      { id: redV.id, values: ['Red'], stock: 10, low: 2 }, // unchanged, resubmitted
      { values: ['Green'], stock: 3 }, // new
      // Blue deliberately omitted — should be removed
    ],
  });
  assert(edited.data.variants.length === 2, `edit reconciles to exactly 2 rows (Red kept, Blue dropped, Green added) (got ${edited.data.variants.length})`);
  const redAfter = edited.data.variants.find((v) => v.values[0] === 'Red');
  assert(redAfter.id === redV.id && redAfter.itemNo === redV.itemNo, 'Red kept its id and item number across the edit (resolved by submitted id, not recreated)');
  assert(!edited.data.variants.some((v) => v.values[0] === 'Blue'), 'Blue, not resubmitted, was removed');
  assert(edited.data.variants.some((v) => v.values[0] === 'Green'), 'Green, newly submitted with no id, was created');

  // --- Checkout: a variant line decrements the variant's own stock, never the item's ---
  const saleVariant = edited.data.variants.find((v) => v.values[0] === 'Red');
  const sale = await call('POST', '/api/sales', {
    test: false, tender: 'cash', taxIncluded: false,
    lines: [{ itemId: created.data.id, variantId: saleVariant.id, name: 'Scrunchie', price: 6, qty: 3, taxRate: 0 }],
  });
  assert(sale.status === 200, 'variant sale checks out');
  const afterSale = await call('GET', '/api/items/full');
  const itemAfterSale = afterSale.data.find((it) => it.id === created.data.id);
  assert(itemAfterSale.stock === 0, 'the item\'s own stock is still untouched by a variant sale');
  assert(itemAfterSale.variants.find((v) => v.id === saleVariant.id).stock === 7, `the variant's own stock dropped by 3 (10 -> 7) (got ${itemAfterSale.variants.find((v) => v.id === saleVariant.id).stock})`);
  assert(sale.data.lines[0].name === 'Scrunchie — Red', `the receipt line's name is composed server-side with the variant label (got "${sale.data.lines[0].name}")`);

  // --- Void restores the variant's own stock, not the item's ---
  const voided = await call('DELETE', '/api/sales/' + sale.data.id);
  assert(voided.status === 200, 'voiding the variant sale succeeds');
  const afterVoid = await call('GET', '/api/items/full');
  assert(afterVoid.data.find((it) => it.id === created.data.id).variants.find((v) => v.id === saleVariant.id).stock === 10, 'voiding restored the variant\'s stock back to 10');

  // --- Return: sell again, then return half, restoring into the variant's own stock ---
  const sale2 = await call('POST', '/api/sales', {
    test: false, tender: 'cash', taxIncluded: false,
    lines: [{ itemId: created.data.id, variantId: saleVariant.id, name: 'Scrunchie', price: 6, qty: 4, taxRate: 0 }],
  });
  const ret = await call('POST', `/api/sales/${sale2.data.id}/return`, { lines: [{ lineIndex: 0, qty: 2 }], tender: 'cash' });
  assert(ret.status === 200, 'returning part of a variant line succeeds');
  const afterReturn = await call('GET', '/api/items/full');
  assert(afterReturn.data.find((it) => it.id === created.data.id).variants.find((v) => v.id === saleVariant.id).stock === 8, `return restored 2 of the 4 sold back to the variant (10 - 4 + 2 = 8) (got ${afterReturn.data.find((it) => it.id === created.data.id).variants.find((v) => v.id === saleVariant.id).stock})`);

  // --- Public lookup (QR/barcode scan target) falls back to a variant's own item number ---
  const lookupVariant = await (await fetch(`${base}/api/items/lookup/${saleVariant.itemNo}`)).json();
  assert(lookupVariant.name === 'Scrunchie — Red', `variant lookup composes the label into the name (got ${JSON.stringify(lookupVariant)})`);
  assert(lookupVariant.price === 6, 'variant lookup resolves price (no override here, falls back to item price)');

  // --- Custom orders: adding a line with a variantId resolves price override + composes name ---
  const order = await call('POST', '/api/custom-orders', { customerName: 'Jamie' });
  const orderItems = await call('POST', `/api/custom-orders/${order.data.id}/items`, {
    items: [{ itemId: created.data.id, variantId: saleVariant.id, qty: 1 }],
  });
  assert(orderItems.status === 200 && orderItems.data.items.length === 1, 'order line with a variantId was accepted');
  assert(orderItems.data.items[0].itemName === 'Scrunchie — Red', `order line's itemName composes the variant label (got "${orderItems.data.items[0].itemName}")`);
  assert(orderItems.data.items[0].variantId === saleVariant.id, 'order line carries the variantId through');
  assert(orderItems.data.items[0].price === 6, 'order line price falls back to the item\'s own price (no override on Red)');

  // --- Consignment: sending a variant decrements the variant's own stock, with price/cost
  // fallback to the variant's override (if any) / item price, cost always from the item ---
  const partner = await call('POST', '/api/consignment/partners', { name: 'Craft Fair Co-op', commissionPct: 20 });
  const sent = await call('POST', '/api/consignment/items', { partnerId: partner.data.id, itemId: created.data.id, variantId: saleVariant.id, qtySent: 3 });
  assert(sent.status === 200, 'sending a variant to consignment succeeds');
  assert(sent.data.variantId === saleVariant.id, 'consignment row carries the variantId');
  assert(sent.data.name === 'Scrunchie — Red', `consignment row's name composes the variant label (got "${sent.data.name}")`);
  assert(sent.data.price === 6 && sent.data.cost === 1, `price falls back to item price (no override), cost is always the item's own (got price=${sent.data.price}, cost=${sent.data.cost})`);
  const afterSend = await call('GET', '/api/items/full');
  const redAfterSend = afterSend.data.find((it) => it.id === created.data.id).variants.find((v) => v.id === saleVariant.id);
  assert(redAfterSend.stock === 5, `sending 3 to consignment dropped the variant's stock from 8 to 5 (got ${redAfterSend.stock})`);
  const itemStockUnaffected = afterSend.data.find((it) => it.id === created.data.id).stock;
  assert(itemStockUnaffected === 0, 'the item\'s own stock is still untouched by a variant consignment send');

  const removed = await call('DELETE', '/api/consignment/items/' + sent.data.id);
  assert(removed.status === 200, 'removing the consignment entry succeeds');
  const afterRemove = await call('GET', '/api/items/full');
  assert(afterRemove.data.find((it) => it.id === created.data.id).variants.find((v) => v.id === saleVariant.id).stock === 8, 'removing the (fully unsold) consignment entry restored the variant\'s stock to 8');

  // --- Deleting the item cleans up its variants and detaches any remaining references ---
  const del = await call('DELETE', '/api/items/' + created.data.id);
  assert(del.status === 200, 'deleting a variant-bearing item succeeds');
  const orderAfterDelete = await call('GET', '/api/custom-orders');
  const orderRow = orderAfterDelete.data.find((o) => o.id === order.data.id);
  assert(orderRow.items[0].variantId === null && orderRow.items[0].itemId === null, 'the order line survives the item delete, detached (itemId and variantId both nulled), keeping its own snapshot');
  assert(orderRow.items[0].itemName === 'Scrunchie — Red', 'the detached order line still shows its frozen name');

  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });

  if (failures > 0) { console.error(`\n${failures} assertion(s) failed.`); process.exit(1); }
  console.log('\nAll assertions passed.');
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
