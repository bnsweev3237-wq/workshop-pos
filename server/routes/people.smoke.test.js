// Standalone smoke test (no test framework in this repo, same convention as
// features.smoke.test.js) for assigning an item to a person (server/routes/people.js,
// items.person_id) and the per-line snapshot (server/routes/sales.js) that the Reports "By
// person" material-cost-owed breakdown is built from.
// Run with: node server/routes/people.smoke.test.js

const path = require('path');
const fs = require('fs');
const os = require('os');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-people-smoke-'));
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

  // --- Managed list (server/routes/people.js) ---
  const jamie = await call('POST', '/api/people', { name: 'Jamie' });
  assert(jamie.status === 200 && jamie.data.name === 'Jamie', `a person can be added (got ${JSON.stringify(jamie.data)})`);
  const blank = await call('POST', '/api/people', { name: '   ' });
  assert(blank.status === 400, 'a blank name is rejected');
  const list = await call('GET', '/api/people');
  assert(list.status === 200 && list.data.some((p) => p.id === jamie.data.id), 'the new person shows up in the list');

  // --- Assigning an item to a person ---
  const earrings = await call('POST', '/api/items', { name: 'Earrings', price: 20, cost: 5, stock: 10, personId: jamie.data.id });
  assert(earrings.status === 200 && earrings.data.personId === jamie.data.id && earrings.data.personName === 'Jamie', `the item stores and resolves the assigned person (got ${JSON.stringify({ id: earrings.data.personId, name: earrings.data.personName })})`);

  const bogusPerson = await call('POST', '/api/items', { name: 'Bracelet', price: 15, cost: 3, stock: 10, personId: 'not-a-real-id' });
  assert(bogusPerson.status === 200 && bogusPerson.data.personId === null, 'an unknown person id is silently dropped to unassigned rather than failing the save');

  const fullList = await call('GET', '/api/items/full');
  assert(fullList.data.find((it) => it.id === earrings.data.id)?.personName === 'Jamie', 'the batch (full list) shape also resolves the assigned person\'s name');

  // --- Snapshot onto a sale line (server/routes/sales.js) ---
  const sale = await call('POST', '/api/sales', {
    tender: 'cash', taxIncluded: false,
    lines: [{ itemId: earrings.data.id, name: 'Earrings', price: 20, qty: 2, taxRate: 0 }],
  });
  assert(sale.status === 200, 'checkout succeeds');
  const publicLine = sale.data.lines.find((l) => l.itemId === earrings.data.id);
  assert(publicLine.personId === undefined && publicLine.materialCost === undefined, 'the public (receipt-facing) sale shape never exposes personId/materialCost — cost/accounting info, same visibility as the charity fields');
  const fullSale = (await call('GET', '/api/sales/full')).data.find((s) => s.id === sale.data.id);
  const line = fullSale.lines.find((l) => l.itemId === earrings.data.id);
  assert(line.personId === jamie.data.id && line.personName === 'Jamie' && line.materialCost === 5, `the full (Reports-facing) sale shape carries personId/personName/materialCost (got ${JSON.stringify({ p: line.personId, n: line.personName, c: line.materialCost })})`);

  // --- Reassigning/deleting the person never rewrites a past sale's own snapshot ---
  const morgan = await call('POST', '/api/people', { name: 'Morgan' });
  await call('POST', '/api/items', { id: earrings.data.id, name: 'Earrings', price: 20, cost: 5, stock: 8, personId: morgan.data.id });
  const fullSaleAfterReassign = (await call('GET', '/api/sales/full')).data.find((s) => s.id === sale.data.id);
  assert(fullSaleAfterReassign.lines[0].personName === 'Jamie', 'reassigning the item to someone else doesn\'t rewrite the already-recorded sale\'s snapshot');

  await call('DELETE', '/api/people/' + morgan.data.id);
  const earringsAfterDelete = (await call('GET', '/api/items/full')).data.find((it) => it.id === earrings.data.id);
  assert(earringsAfterDelete.personId === null, 'deleting the currently-assigned person clears the item back to unassigned, rather than leaving a dangling id');
  const fullSaleAfterDelete = (await call('GET', '/api/sales/full')).data.find((s) => s.id === sale.data.id);
  assert(fullSaleAfterDelete.lines[0].personName === 'Jamie', 'deleting the person still doesn\'t touch the already-recorded sale\'s own snapshot');

  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });

  if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nAll people/material-cost tests passed.');
}
main().catch((e) => { console.error(e); process.exit(1); });
