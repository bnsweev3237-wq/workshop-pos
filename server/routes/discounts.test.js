// Standalone test (no test framework in this repo — same pattern as promotions.test.js) for
// automatic category/event discount rules: server/routes/discounts.js (CRUD) and
// server/routes/sales.js (the authoritative checkout-time matching + application). Unlike the
// manual per-line discount or "buy X get Y free", this one is matched and applied server-side
// against a ticket line's item category with no cashier action at all.
// Run with: node server/routes/discounts.test.js

const path = require('path');
const fs = require('fs');
const os = require('os');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-discounts-'));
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

  const ring = await call('POST', '/api/items', { itemType: 'resale', name: 'Ring', price: 100, cost: 20, stock: 50, categories: ['Jewelry'] });
  const mug = await call('POST', '/api/items', { itemType: 'resale', name: 'Mug', price: 20, cost: 5, stock: 50 });
  assert(ring.status === 200 && ring.data.categories.includes('Jewelry'), 'seeded a Jewelry-category item');

  // --- Validation ---
  const noTarget = await call('POST', '/api/discount-rules', { discountType: 'pct', discountValue: 10 });
  assert(noTarget.status === 400, 'a rule with no category and allItems not set is rejected');
  const zeroValue = await call('POST', '/api/discount-rules', { category: 'Jewelry', discountType: 'pct', discountValue: 0 });
  assert(zeroValue.status === 400, 'a rule with a discount value of 0 is rejected');
  const badEvent = await call('POST', '/api/discount-rules', { eventId: 'not-a-real-id', category: 'Jewelry', discountType: 'pct', discountValue: 10 });
  assert(badEvent.status === 400, 'a rule naming an event id that does not exist is rejected');

  // --- Standalone rule: 10% off Jewelry, no event, always active ---
  const standalone = await call('POST', '/api/discount-rules', { category: 'Jewelry', discountType: 'pct', discountValue: 10 });
  assert(standalone.status === 200 && standalone.data.eventId === null && standalone.data.category === 'Jewelry' && standalone.data.discountType === 'pct' && standalone.data.discountValue === 10, `standalone 10% Jewelry rule created (got ${JSON.stringify(standalone.data)})`);

  const standaloneList = await call('GET', '/api/discount-rules');
  assert(standaloneList.status === 200 && standaloneList.data.length === 1, 'GET with no eventId lists only standalone rules');

  // Re-posting the same category upserts in place rather than creating a second row.
  const standaloneUpdate = await call('POST', '/api/discount-rules', { category: 'Jewelry', discountType: 'pct', discountValue: 20 });
  assert(standaloneUpdate.status === 200 && standaloneUpdate.data.id === standalone.data.id && standaloneUpdate.data.discountValue === 20, 'posting the same standalone category again updates it in place, not a duplicate');
  const standaloneListAfter = await call('GET', '/api/discount-rules');
  assert(standaloneListAfter.data.length === 1, 'still only one standalone rule after the update');
  // Reset back to 10% for the rest of this file's expectations.
  await call('POST', '/api/discount-rules', { category: 'Jewelry', discountType: 'pct', discountValue: 10 });

  // --- Checkout with no event: Jewelry line gets the standalone 10% off, Mug untouched ---
  const sale1 = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [
      { itemId: ring.data.id, name: 'Ring', price: 100, qty: 2, taxRate: 0 },
      { itemId: mug.data.id, name: 'Mug', price: 20, qty: 1, taxRate: 0 },
    ],
  });
  assert(sale1.status === 200 && sale1.data.subtotal === 200, `standalone 10% off 2 Rings ($20 off $200) + untouched Mug ($20) = $200 subtotal (got ${sale1.data.subtotal})`);
  const ringLine1 = sale1.data.lines.find((l) => l.itemId === ring.data.id);
  assert(ringLine1.autoDiscountRule === 'Jewelry' && ringLine1.autoDiscountSource === 'standalone' && ringLine1.autoDiscountAmt === 20, `Ring line snapshots the matched standalone rule (got ${JSON.stringify(ringLine1)})`);
  const mugLine1 = sale1.data.lines.find((l) => l.itemId === mug.data.id);
  assert(mugLine1.autoDiscountRule === null && mugLine1.autoDiscountAmt === 0, 'Mug line (no matching category) carries no auto-discount');

  // --- Event-scoped rule beats the standalone one for the same category ---
  const event = await call('POST', '/api/events', { name: 'Fair', start: '2026-12-18', cost: 0, status: 'open', itemScope: 'all' });
  assert(event.status === 200, 'event created');
  const eventRule = await call('POST', '/api/discount-rules', { eventId: event.data.id, category: 'Jewelry', discountType: 'pct', discountValue: 25 });
  assert(eventRule.status === 200 && eventRule.data.eventId === event.data.id, 'event-scoped 25% Jewelry rule created');

  const sale2 = await call('POST', '/api/sales', {
    eventId: event.data.id, tender: 'cash', taxIncluded: false,
    lines: [{ itemId: ring.data.id, name: 'Ring', price: 100, qty: 1, taxRate: 0 }],
  });
  assert(sale2.status === 200 && sale2.data.subtotal === 75, `event's own 25% rule beats the standalone 10% rule (got ${sale2.data.subtotal})`);
  assert(sale2.data.lines[0].autoDiscountSource === 'event', 'the winning rule is recorded as event-scoped, not standalone');

  // A sale with NO eventId still only sees the standalone rule (event rules never leak outside
  // their own event).
  const sale2b = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [{ itemId: ring.data.id, name: 'Ring', price: 100, qty: 1, taxRate: 0 }],
  });
  assert(sale2b.status === 200 && sale2b.data.subtotal === 90, `with no event on the sale, only the standalone 10% applies, not the event's 25% (got ${sale2b.data.subtotal})`);

  // --- Stacking: auto-discount comes off first, manual per-line discount takes a further cut ---
  const sale3 = await call('POST', '/api/sales', {
    eventId: event.data.id, tender: 'cash', taxIncluded: false,
    lines: [{ itemId: ring.data.id, name: 'Ring', price: 100, qty: 1, taxRate: 0, discountType: 'pct', discountValue: 10 }],
  });
  // 100 -> auto 25% off -> 75 -> manual 10% off remaining 75 -> 67.5
  assert(sale3.status === 200 && sale3.data.subtotal === 67.5, `auto (25%) and manual (10%) discounts stack sequentially: 100 -> 75 -> 67.5 (got ${sale3.data.subtotal})`);

  // --- All-items catch-all (standalone) applies even to a custom, non-catalog line ---
  const catchAll = await call('POST', '/api/discount-rules', { allItems: true, discountType: 'amt', discountValue: 5 });
  assert(catchAll.status === 200 && catchAll.data.allItems === true && catchAll.data.category === '', 'standalone all-items catch-all rule created');
  const sale4 = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [{ itemId: null, name: 'Custom thing', price: 50, qty: 1, taxRate: 0 }],
  });
  assert(sale4.status === 200 && sale4.data.subtotal === 45, `$5-off-everything catch-all applies even to a custom (non-catalog) line (got ${sale4.data.subtotal})`);

  // --- Return proration: the original sale's auto-discount is reused, not re-matched ---
  // Change the standalone rule's category Jewelry value AFTER the sale, then return it — the
  // refund must still reflect what was ACTUALLY charged at checkout, not today's rule.
  await call('POST', '/api/discount-rules', { category: 'Jewelry', discountType: 'pct', discountValue: 50 });
  const ret = await call('POST', `/api/sales/${sale1.data.id}/return`, { lines: [{ lineIndex: 0, qty: 1 }], reason: 'test' });
  assert(ret.status === 200 && ret.data.total === 90, `returning 1 of 2 Rings from sale1 refunds $90 (the original 10%-off price), not re-matched against the now-50% rule (got ${ret.data.total})`);
  await call('POST', '/api/discount-rules', { category: 'Jewelry', discountType: 'pct', discountValue: 10 }); // restore

  // --- Event delete cascades discount_rules cleanup ---
  await call('DELETE', '/api/events/' + event.data.id);
  const afterEventDelete = await call('GET', `/api/discount-rules?eventId=${event.data.id}`);
  assert(afterEventDelete.status === 200 && afterEventDelete.data.length === 0, 'deleting the event removes its own discount rules');
  const standaloneStillThere = await call('GET', '/api/discount-rules');
  assert(standaloneStillThere.data.some((r) => r.category === 'Jewelry'), 'the standalone Jewelry rule is untouched by the event delete');

  // --- Event clone copies its own discount rules, not the standalone list ---
  const event2 = await call('POST', '/api/events', { name: 'Fair 2', start: '2026-12-19', cost: 0, status: 'draft', itemScope: 'all' });
  await call('POST', '/api/discount-rules', { eventId: event2.data.id, category: 'Jewelry', discountType: 'pct', discountValue: 40 });
  const clone = await call('POST', `/api/events/${event2.data.id}/clone`);
  assert(clone.status === 200, 'event cloned');
  const clonedRules = await call('GET', `/api/discount-rules?eventId=${clone.data.id}`);
  assert(clonedRules.status === 200 && clonedRules.data.length === 1 && clonedRules.data[0].category === 'Jewelry' && clonedRules.data[0].discountValue === 40, `clone carries the source event's own discount rule (got ${JSON.stringify(clonedRules.data)})`);

  // --- Delete ---
  const del = await call('DELETE', '/api/discount-rules/' + catchAll.data.id);
  assert(del.status === 200, 'catch-all rule deleted');
  const afterDelete = await call('GET', '/api/discount-rules');
  assert(!afterDelete.data.some((r) => r.id === catchAll.data.id), 'deleted rule no longer listed');

  server.close();
  if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nAll discount-rules tests passed.');
}
main().catch((e) => { console.error(e); process.exit(1); });
