// Standalone smoke test (no test framework in this repo, same convention as
// creators.smoke.test.js) for the Items tab's bulk-action endpoint (server/routes/items.js's
// POST /api/items/bulk) and the "inactive" flag it, and the single-item editor, can set.
// Run with: node server/routes/bulkItems.smoke.test.js

const path = require('path');
const fs = require('fs');
const os = require('os');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-bulk-items-smoke-'));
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

  const a = await call('POST', '/api/items', { name: 'Mug', price: 10, cost: 2, stock: 5 });
  const b = await call('POST', '/api/items', { name: 'Bowl', price: 20, cost: 4, stock: 3 });
  const c = await call('POST', '/api/items', { name: 'Plate', price: 30, cost: 6, stock: 1 });
  const ids = [a.data.id, b.data.id, c.data.id];

  // --- Bulk assign creator ---
  const jamie = await call('POST', '/api/creators', { name: 'Jamie' });
  const assignRes = await call('POST', '/api/items/bulk', { ids, action: 'creator', creatorId: jamie.data.id });
  assert(assignRes.status === 200, 'bulk creator-assign request succeeds');
  const afterAssign = (await call('GET', '/api/items/full')).data;
  assert(ids.every((id) => afterAssign.find((it) => it.id === id).creatorId === jamie.data.id), 'all three items are now credited to the same creator');

  const clearRes = await call('POST', '/api/items/bulk', { ids: [a.data.id], action: 'creator', creatorId: null });
  assert(clearRes.status === 200, 'bulk creator-clear request succeeds');
  const mugAfterClear = (await call('GET', '/api/items/full')).data.find((it) => it.id === a.data.id);
  assert(mugAfterClear.creatorId === null, 'clearing the creator in bulk (creatorId: null) drops it back to uncredited');

  // --- Bulk price % change ---
  const incRes = await call('POST', '/api/items/bulk', { ids, action: 'price', pct: 10 });
  assert(incRes.status === 200, 'bulk +10% price change succeeds');
  const afterInc = (await call('GET', '/api/items/full')).data;
  assert(afterInc.find((it) => it.id === a.data.id).price === 11 && afterInc.find((it) => it.id === b.data.id).price === 22 && afterInc.find((it) => it.id === c.data.id).price === 33,
    `+10% scales each item's own price independently (got ${JSON.stringify(afterInc.filter((it) => ids.includes(it.id)).map((it) => it.price))})`);

  const decRes = await call('POST', '/api/items/bulk', { ids: [a.data.id], action: 'price', pct: -200 });
  assert(decRes.status === 400, 'a decrease of 100% or more is rejected rather than silently zeroing the price');
  const mugUnchangedAfterRejectedDrop = (await call('GET', '/api/items/full')).data.find((it) => it.id === a.data.id);
  assert(mugUnchangedAfterRejectedDrop.price === 11, 'the rejected request left the price exactly as it was');

  const badPct = await call('POST', '/api/items/bulk', { ids, action: 'price', pct: 'not-a-number' });
  assert(badPct.status === 400, 'a non-numeric pct is rejected');

  // --- Bulk mark inactive / active ---
  const inactiveRes = await call('POST', '/api/items/bulk', { ids: [b.data.id, c.data.id], action: 'inactive', inactive: true });
  assert(inactiveRes.status === 200, 'bulk mark-inactive succeeds');
  const publicAfterInactive = (await call('GET', '/api/items')).data;
  assert(!publicAfterInactive.some((it) => it.id === b.data.id) && !publicAfterInactive.some((it) => it.id === c.data.id),
    'inactive items are excluded entirely from the public (Sell-page) item list');
  assert(publicAfterInactive.some((it) => it.id === a.data.id), 'the still-active item is unaffected and still listed');
  const fullAfterInactive = (await call('GET', '/api/items/full')).data;
  assert(fullAfterInactive.find((it) => it.id === b.data.id).inactive === true, 'the full (Items-tab) shape still shows the inactive item, flagged');

  const reactivateRes = await call('POST', '/api/items/bulk', { ids: [b.data.id], action: 'inactive', inactive: false });
  assert(reactivateRes.status === 200, 'bulk mark-active (reactivate) succeeds');
  const publicAfterReactivate = (await call('GET', '/api/items')).data;
  assert(publicAfterReactivate.some((it) => it.id === b.data.id), 'reactivating brings the item back to the public item list');
  assert(!publicAfterReactivate.some((it) => it.id === c.data.id), 'the item left inactive is still excluded');

  // --- Single-item editor can also set the flag directly ---
  const soloInactive = await call('POST', '/api/items', { id: c.data.id, name: 'Plate', price: 30, cost: 6, stock: 1, inactive: false });
  assert(soloInactive.status === 200 && soloInactive.data.inactive === false, 'the single-item save route can flip the flag back off too, not just the bulk one');

  // --- Bulk set/clear "hide from Sell page when out of stock" ---
  const hideRes = await call('POST', '/api/items/bulk', { ids: [b.data.id, c.data.id], action: 'hideOutOfStock', hideOutOfStock: true });
  assert(hideRes.status === 200, 'bulk hideOutOfStock-on succeeds');
  const fullAfterHide = (await call('GET', '/api/items/full')).data;
  assert(fullAfterHide.find((it) => it.id === b.data.id).hideOutOfStock === true && fullAfterHide.find((it) => it.id === c.data.id).hideOutOfStock === true,
    'both selected items now carry the flag');
  assert(fullAfterHide.find((it) => it.id === a.data.id).hideOutOfStock === false, 'the item not included in the selection is unaffected');
  const publicAfterHide = (await call('GET', '/api/items')).data;
  assert(publicAfterHide.find((it) => it.id === a.data.id).hideOutOfStock === false, 'the flag also rides along on the public (Sell-page) item shape, not just the full one');

  const unhideRes = await call('POST', '/api/items/bulk', { ids: [b.data.id], action: 'hideOutOfStock', hideOutOfStock: false });
  assert(unhideRes.status === 200, 'bulk hideOutOfStock-off succeeds');
  const fullAfterUnhide = (await call('GET', '/api/items/full')).data;
  assert(fullAfterUnhide.find((it) => it.id === b.data.id).hideOutOfStock === false, 'clearing the flag in bulk drops it from just that item');
  assert(fullAfterUnhide.find((it) => it.id === c.data.id).hideOutOfStock === true, 'the item not included in the clear request keeps the flag');

  // --- Bulk category add/remove ---
  const catAddRes = await call('POST', '/api/items/bulk', { ids, action: 'category', category: 'Holiday', op: 'add' });
  assert(catAddRes.status === 200, 'bulk category-add succeeds');
  const afterCatAdd = (await call('GET', '/api/items/full')).data;
  assert(ids.every((id) => afterCatAdd.find((it) => it.id === id).categories.includes('Holiday')), 'all three items now carry the added category');

  const catRemoveRes = await call('POST', '/api/items/bulk', { ids: [a.data.id], action: 'category', category: 'Holiday', op: 'remove' });
  assert(catRemoveRes.status === 200, 'bulk category-remove succeeds');
  const mugAfterCatRemove = (await call('GET', '/api/items/full')).data.find((it) => it.id === a.data.id);
  assert(!mugAfterCatRemove.categories.includes('Holiday'), 'removing the category in bulk drops it from just that item');
  const bowlStillHasCat = (await call('GET', '/api/items/full')).data.find((it) => it.id === b.data.id);
  assert(bowlStillHasCat.categories.includes('Holiday'), 'an item not included in the remove request keeps the category');

  // --- Bulk delete ---
  const delRes = await call('POST', '/api/items/bulk', { ids: [a.data.id, b.data.id], action: 'delete' });
  assert(delRes.status === 200, 'bulk delete succeeds');
  const afterDelete = (await call('GET', '/api/items/full')).data;
  assert(!afterDelete.some((it) => it.id === a.data.id) && !afterDelete.some((it) => it.id === b.data.id), 'both deleted items are gone');
  assert(afterDelete.some((it) => it.id === c.data.id), 'the item not included in the delete request survives');

  // --- Edge cases ---
  const noIds = await call('POST', '/api/items/bulk', { ids: [], action: 'inactive', inactive: true });
  assert(noIds.status === 400, 'an empty selection is rejected');
  const badAction = await call('POST', '/api/items/bulk', { ids: [c.data.id], action: 'not_a_real_action' });
  assert(badAction.status === 400, 'an unrecognized action is rejected');
  const plateStillThere = (await call('GET', '/api/items/full')).data.find((it) => it.id === c.data.id);
  assert(plateStillThere, 'the rejected bad-action request made no partial change — the item is untouched, not half-deleted');

  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });

  if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nAll bulk-items tests passed.');
}
main().catch((e) => { console.error(e); process.exit(1); });
