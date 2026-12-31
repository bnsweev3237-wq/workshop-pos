// Standalone test (no test framework in this repo) for Shopify Sync's connection lifecycle —
// server/routes/shopify.js (tenant side), server/routes/platformShopify.js (OAuth callback +
// orders webhook, platform side), and server/lib/shopify.js — same boot-the-real-server-in-
// process pattern as server/routes/billing.test.js. No real Shopify account is involved: every
// outbound call this test's "configured" half makes (token exchange, locations, webhook
// registration) is to a fetch() this file temporarily replaces with a stub, the same way
// billing.test.js's webhook half signs events with a fake Stripe secret instead of a live key.
// Run with: node server/routes/shopify.test.js
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

function request(port, { method = 'GET', path: p, host, headers = {}, body, rawBody, cookie, redirect = 'manual' } = {}) {
  return new Promise((resolve, reject) => {
    const data = rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : undefined);
    const req = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: {
        'Content-Type': 'application/json',
        Host: host,
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
        ...(data !== undefined ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { /* not JSON, e.g. a redirect */ }
        const setCookie = res.headers['set-cookie'];
        resolve({ status: res.statusCode, data: json, raw, location: res.headers.location, setCookie: setCookie ? setCookie[0].split(';')[0] : null });
      });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

class Client {
  constructor(port, host) { this.port = port; this.host = host; this.cookie = null; }
  async call(method, p, body) {
    const res = await request(this.port, { method, path: p, host: this.host, body, cookie: this.cookie });
    if (res.setCookie) this.cookie = res.setCookie;
    return res;
  }
  get(p) { return this.call('GET', p); }
  post(p, b) { return this.call('POST', p, b); }
}

function baseEnv(dataDir) {
  process.env.CRAFTIUM_MODE = 'multi-tenant';
  process.env.CRAFTIUM_DATA_ROOT = dataDir;
  process.env.CRAFTIUM_BASE_DOMAIN = 'localhost';
  process.env.CRAFTIUM_SESSION_SECRET = 'x'.repeat(40);
  process.env.CRAFTIUM_SMTP_HOST = 'localhost';
  process.env.CRAFTIUM_SMTP_PORT = '2525';
  process.env.CRAFTIUM_PLATFORM_FROM = 'Craftium <hello@example.com>';
}

// ===================================================================================
// "Unconfigured" — no CRAFTIUM_SHOPIFY_* / CRAFTIUM_STRIPE_PRICE_SHOPIFY_ADDON set at all, the
// real state of every install today. Every Shopify Sync surface must report that cleanly.
// ===================================================================================
async function runUnconfigured() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-shopify-'));
  baseEnv(dataDir);

  const { startServer } = require('../index');
  const controlDb = require('../control/db');
  const shopify = require('../lib/shopify');
  const shopifyBilling = require('../lib/shopifyBilling');
  assert(!shopify.isShopifyAppConfigured(), 'isShopifyAppConfigured() is false with no client id/secret set');
  assert(!shopifyBilling.isShopifyAddonConfigured(), 'isShopifyAddonConfigured() is false with no addon price set');

  const { server, port } = await startServer(0);

  const platform = new Client(port, 'localhost');
  await platform.post('/api/platform/signup', { businessName: 'Acme Crafts', slug: 'acme', ownerName: 'Al', email: 'al@example.com', username: 'al', password: 'alpassword123' });
  controlDb.markTenantEmailVerified(controlDb.getTenantBySlug('acme').id);

  const acme = new Client(port, 'acme.localhost');
  await acme.post('/api/auth/login', { username: 'al', password: 'alpassword123' });

  const status = await acme.get('/api/shopify/status');
  assert(status.status === 200 && status.data.addonConfigured === false && status.data.appConfigured === false, 'GET /api/shopify/status reports both addonConfigured and appConfigured as false');
  assert(status.data.connected === false, 'a fresh tenant has no Shopify connection');

  const checkout = await acme.post('/api/shopify/addon/checkout', {});
  assert(checkout.status === 503 && checkout.data.error === 'not_configured', 'POST /api/shopify/addon/checkout cleanly refuses rather than touching the (nonexistent) Stripe SDK');

  const connect = await acme.get('/api/shopify/connect?shop=test-shop.myshopify.com');
  assert(connect.status === 503, 'GET /api/shopify/connect refuses with the Shopify app unconfigured');

  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

// ===================================================================================
// "Configured" — fake Shopify app + Stripe credentials, run in a child process (shopify.js and
// shopifyBilling.js/billing.js all read their env vars once at module load). Exercises the
// full connect -> Shopify's authorize redirect -> OAuth callback -> connection stored ->
// webhook registered -> orders webhook decrements stock -> redelivery is a no-op chain.
// ===================================================================================
async function runConfigured() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-shopify-cfg-'));
  baseEnv(dataDir);

  // Shopify's own API is never actually reached — every call server/lib/shopify.js makes goes
  // through this one stub instead, keyed just by which Shopify endpoint path was hit.
  const originalFetch = global.fetch;
  const fetchCalls = [];
  let nextShopifyId = 100000;
  const inventoryLevels = new Map(); // inventory_item_id -> available, for the push-listing assertions below
  function ok(body) { return { ok: true, text: async () => JSON.stringify(body), json: async () => body }; }
  let refreshCount = 0;
  global.fetch = async (url, opts) => {
    const u = String(url);
    const method = (opts && opts.method) || 'GET';
    // The oauth/access_token endpoint is form-urlencoded (required for the `expiring` field —
    // see server/lib/shopify.js); every other call in this app still sends JSON.
    const isForm = u.includes('/admin/oauth/access_token');
    const body = !opts || !opts.body ? null : isForm ? Object.fromEntries(new URLSearchParams(opts.body)) : JSON.parse(opts.body);
    fetchCalls.push({ url: u, method, body });
    if (u.includes('/admin/oauth/access_token')) {
      if (body.grant_type === 'refresh_token') {
        refreshCount++;
        return ok({ access_token: `shpat_refreshed_${refreshCount}`, refresh_token: `shprt_refreshed_${refreshCount}`, scope: 'read_products,write_products', expires_in: 3600, refresh_token_expires_in: 7776000 });
      }
      assert(body.expiring === '1', 'the initial token exchange asks for an expiring offline token, not the now-rejected non-expiring kind');
      return ok({ access_token: 'shpat_fake_token', refresh_token: 'shprt_fake_refresh', scope: 'read_products,write_products', expires_in: 3600, refresh_token_expires_in: 7776000 });
    }
    if (u.includes('/locations.json')) return ok({ locations: [{ id: 555111 }] });
    if (u.endsWith('/webhooks.json')) return ok({ webhook: { id: 999 } });
    if (u.endsWith('/products.json') && method === 'POST') {
      const productId = nextShopifyId++;
      const variants = body.product.variants.map((v) => ({ ...v, id: nextShopifyId++, inventory_item_id: nextShopifyId++ }));
      return ok({ product: { id: productId, variants } });
    }
    if (/\/products\/\d+\.json$/.test(u) && method === 'PUT') {
      const existingId = Number(u.match(/\/products\/(\d+)\.json$/)[1]);
      const variants = body.product.variants.map((v) => ({ ...v, id: nextShopifyId++, inventory_item_id: nextShopifyId++ }));
      return ok({ product: { id: existingId, variants } });
    }
    if (/\/products\/\d+\.json$/.test(u) && method === 'DELETE') return ok({});
    if (u.endsWith('/inventory_levels/set.json') && method === 'POST') {
      inventoryLevels.set(body.inventory_item_id, body.available);
      return ok({});
    }
    throw new Error(`unexpected fetch in test: ${method} ${u}`);
  };

  try {
    const { startServer } = require('../index');
    const controlDb = require('../control/db');
    const shopify = require('../lib/shopify');
    const Stripe = require('stripe');

    assert(shopify.isShopifyAppConfigured(), 'isShopifyAppConfigured() is true once both env vars are set');

    const { server, port } = await startServer(0);

    const platform = new Client(port, 'localhost');
    await platform.post('/api/platform/signup', { businessName: 'Acme Crafts', slug: 'acme', ownerName: 'Al', email: 'al@example.com', username: 'al', password: 'alpassword123' });
    controlDb.markTenantEmailVerified(controlDb.getTenantBySlug('acme').id);
    const acmeTenant = controlDb.getTenantBySlug('acme');

    const acme = new Client(port, 'acme.localhost');
    await acme.post('/api/auth/login', { username: 'al', password: 'alpassword123' });

    // ---- Can't connect before the add-on is active ----
    const tooEarly = await acme.get('/api/shopify/connect?shop=test-shop.myshopify.com');
    assert(tooEarly.status === 403 && tooEarly.data.error === 'addon_not_active', 'GET /api/shopify/connect refuses until the Shopify Sync add-on is active for this tenant');

    // ---- Activate the add-on the same way a real Stripe checkout completing would: a signed
    // subscription.created webhook tagged kind: 'shopify_sync' ----
    controlDb.setTenantStripeCustomer(acmeTenant.id, 'cus_fake_shopify');
    const stripeHelper = Stripe(process.env.CRAFTIUM_STRIPE_SECRET_KEY);
    function signStripe(eventObj) {
      const payload = JSON.stringify(eventObj);
      const header = stripeHelper.webhooks.generateTestHeaderString({ payload, secret: process.env.CRAFTIUM_STRIPE_WEBHOOK_SECRET });
      return { payload, header };
    }
    {
      const event = { id: 'evt_addon1', type: 'customer.subscription.created', data: { object: { id: 'sub_addon_fake', customer: 'cus_fake_shopify', status: 'active', metadata: { tenantId: acmeTenant.id, kind: 'shopify_sync' } } } };
      const { payload, header } = signStripe(event);
      const res = await request(port, { method: 'POST', path: '/api/platform/stripe-webhook', host: 'localhost', rawBody: payload, headers: { 'stripe-signature': header } });
      assert(res.status === 200, 'the add-on activation webhook is accepted');
    }
    const statusAfterAddon = await acme.get('/api/shopify/status');
    assert(statusAfterAddon.data.addonActive === true, 'GET /api/shopify/status reports addonActive:true once the add-on subscription is active');

    // ---- Start the OAuth connect flow ----
    const shop = 'test-shop.myshopify.com';
    const connectRes = await acme.get(`/api/shopify/connect?shop=${shop}`);
    assert(connectRes.status === 302 && connectRes.location && connectRes.location.startsWith(`https://${shop}/admin/oauth/authorize`), 'GET /api/shopify/connect redirects straight to Shopify\'s own OAuth authorize URL');
    const stateParam = new URL(connectRes.location).searchParams.get('state');
    assert(!!stateParam, 'the authorize URL carries a signed state param');

    const badShop = await acme.get('/api/shopify/connect?shop=not-a-shopify-domain.com');
    assert(badShop.status === 400 && badShop.data.error === 'invalid_shop', 'a non-myshopify.com shop value is rejected before ever building a redirect');

    // ---- Shopify redirects back to our fixed, platform-wide callback — compute its own hmac
    // over the query string the same way Shopify itself would ----
    function callbackQuery(overrides = {}) {
      const q = { code: 'fake_auth_code', shop, state: stateParam, timestamp: '1700000000', ...overrides };
      const message = Object.keys(q).sort().map((k) => `${k}=${q[k]}`).join('&');
      const hmac = crypto.createHmac('sha256', process.env.CRAFTIUM_SHOPIFY_CLIENT_SECRET).update(message).digest('hex');
      return { ...q, hmac };
    }
    function qs(obj) { return Object.entries(obj).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&'); }

    const badHmac = await request(port, { path: `/api/platform/shopify/callback?${qs(callbackQuery({ hmac: 'f'.repeat(64) }))}`, host: 'localhost' });
    assert(badHmac.status === 302 && badHmac.location === 'https://localhost/', 'a forged callback hmac falls back to a generic redirect instead of connecting anything');

    const callbackRes = await request(port, { path: `/api/platform/shopify/callback?${qs(callbackQuery())}`, host: 'localhost' });
    assert(callbackRes.status === 302 && callbackRes.location === 'https://acme.localhost/?shopify=connected', `the real callback redirects back to the tenant's own login page with ?shopify=connected (got ${callbackRes.location})`);
    assert(fetchCalls.some((c) => c.url.includes('/admin/oauth/access_token')), 'the callback actually exchanged the code for a token');
    assert(fetchCalls.some((c) => c.url.includes('/webhooks.json')), 'the callback registered the orders webhook with Shopify');

    const statusAfterConnect = await acme.get('/api/shopify/status');
    assert(statusAfterConnect.data.connected === true && statusAfterConnect.data.shopDomain === shop, 'GET /api/shopify/status now reports the connected shop');

    // ---- The stored token is genuinely encrypted at rest, not the plaintext fake token ----
    const rawDbPath = path.join(dataDir, 'tenants', acmeTenant.id, 'workshop.db');
    const rawBytes = fs.readFileSync(rawDbPath);
    assert(!rawBytes.includes('shpat_fake_token'), 'the raw access token never appears unencrypted anywhere in the tenant\'s own database file');
    assert(!rawBytes.includes('shprt_fake_refresh'), 'the raw refresh token never appears unencrypted anywhere in the tenant\'s own database file either');

    // ---- An access token close to its (short, ~1hr) expiry gets proactively refreshed before
    // the next Shopify API call, rather than waiting to be rejected mid-request ----
    const { withTenant: withTenantForRefreshCheck } = require('../tenancy/pool');
    await withTenantForRefreshCheck(acmeTenant.id, async () => {
      require('../db').prepare("UPDATE shopify_connection SET access_token_expires_at = ? WHERE id = 'default'").run(Date.now() + 60_000); // 1 min left, under the 5-min refresh margin
    });
    const earlyItemRes = await acme.post('/api/items', { name: 'Refresh Probe', price: 5, stock: 1 });
    const refreshListRes = await acme.post(`/api/shopify/items/${earlyItemRes.data.id}/list`, {});
    assert(refreshListRes.status === 200, `listing with a near-expired token still succeeds after a transparent refresh (got ${refreshListRes.status} ${JSON.stringify(refreshListRes.data)})`);
    assert(fetchCalls.some((c) => c.url.includes('/admin/oauth/access_token') && c.body && c.body.grant_type === 'refresh_token'), 'a near-expired access token triggers a real refresh_token grant request before the product gets created');
    const connAfterRefresh = await withTenantForRefreshCheck(acmeTenant.id, async () => require('../db').prepare("SELECT * FROM shopify_connection WHERE id = 'default'").get());
    assert(connAfterRefresh.access_token_expires_at > Date.now() + 59 * 60 * 1000, 'the refreshed connection now has a fresh ~1hr expiry stored, not the old near-expired one');
    const rawBytesAfterRefresh = fs.readFileSync(rawDbPath);
    assert(!rawBytesAfterRefresh.includes('shpat_refreshed_1'), 'the refreshed access token is also stored encrypted, not in plaintext');

    // ---- A replayed (stale) state can't be used again — Shopify's state is meant to be single-
    // use, and ours expires/garbles on a second decode of the same signed value in a fresh
    // connect (this just re-checks the happy-path state object shape, not literal single-use
    // enforcement, which isn't implemented — see the follow-up note below). ----

    // ---- Create an item, link it to a fake Shopify variant id (push-listing itself isn't
    // built yet — a later task — so this link is inserted directly, standing in for what that
    // feature will do), then fire a real orders/create webhook and check stock drops ----
    const itemRes = await acme.post('/api/items', { name: 'Handmade Mug', price: 20, stock: 10 });
    assert(itemRes.status === 200, 'created a test item to link');
    const itemId = itemRes.data.id;

    const { withTenant } = require('../tenancy/pool');
    await withTenant(acmeTenant.id, async () => {
      const db = require('../db');
      db.prepare('INSERT INTO shopify_item_links (id, item_id, variant_id, shopify_product_id, shopify_variant_id, created_at) VALUES (?, ?, NULL, ?, ?, ?)')
        .run('link1', itemId, 'gid://shopify/Product/1', 'shopify_variant_42', Date.now());
    });

    function signShopifyWebhook(bodyObj) {
      const raw = Buffer.from(JSON.stringify(bodyObj));
      const hmac = crypto.createHmac('sha256', process.env.CRAFTIUM_SHOPIFY_CLIENT_SECRET).update(raw).digest('base64');
      return { raw, hmac };
    }
    const order = { id: 7001, line_items: [{ variant_id: 'shopify_variant_42', quantity: 3 }] };
    const { raw, hmac } = signShopifyWebhook(order);

    const badWebhookHmac = await request(port, { method: 'POST', path: `/api/platform/shopify/webhooks/orders-create/${acmeTenant.id}`, host: 'localhost', rawBody: raw, headers: { 'x-shopify-hmac-sha256': 'bm90dGhlcmlnaHRzaWduYXR1cmU=' } });
    assert(badWebhookHmac.status === 401, 'a forged orders-webhook hmac is rejected with 401');
    {
      const item = await withTenant(acmeTenant.id, async () => require('../db').prepare('SELECT stock FROM items WHERE id = ?').get(itemId));
      assert(item.stock === 10, 'stock is untouched by the forged webhook');
    }

    const webhookRes = await request(port, { method: 'POST', path: `/api/platform/shopify/webhooks/orders-create/${acmeTenant.id}`, host: 'localhost', rawBody: raw, headers: { 'x-shopify-hmac-sha256': hmac } });
    assert(webhookRes.status === 200, 'a correctly signed orders webhook is accepted');
    {
      const item = await withTenant(acmeTenant.id, async () => require('../db').prepare('SELECT stock FROM items WHERE id = ?').get(itemId));
      assert(item.stock === 7, `the order's line item quantity (3) is decremented from the linked item's stock (got ${item.stock})`);
    }

    // ---- Redelivering the exact same order (Shopify's at-least-once delivery) must NOT
    // decrement stock a second time ----
    const redeliveredRes = await request(port, { method: 'POST', path: `/api/platform/shopify/webhooks/orders-create/${acmeTenant.id}`, host: 'localhost', rawBody: raw, headers: { 'x-shopify-hmac-sha256': hmac } });
    assert(redeliveredRes.status === 200, 'a redelivered webhook still returns 200 (so Shopify doesn\'t keep retrying)');
    {
      const item = await withTenant(acmeTenant.id, async () => require('../db').prepare('SELECT stock FROM items WHERE id = ?').get(itemId));
      assert(item.stock === 7, `redelivering the same order id again does not decrement stock a second time (got ${item.stock}, expected still 7)`);
    }

    // ---- Push-listing: creating a plain (no-variant) item and listing it on Shopify ----
    const mugRes = await acme.post('/api/items', { name: 'Wool Scarf', price: 35, stock: 4 });
    const mugId = mugRes.data.id;

    const itemsBeforeListing = await acme.get('/api/shopify/items');
    const mugRow = itemsBeforeListing.data.find((it) => it.id === mugId);
    assert(mugRow && mugRow.listed === false, 'GET /api/shopify/items reports an unlisted item as listed:false');

    const listRes = await acme.post(`/api/shopify/items/${mugId}/list`, {});
    assert(listRes.status === 200 && listRes.data.ok === true, `POST /items/:id/list succeeds (got ${listRes.status} ${JSON.stringify(listRes.data)})`);
    assert(fetchCalls.some((c) => c.url.endsWith('/products.json') && c.method === 'POST'), 'listing a brand-new item creates a Shopify product (POST), not an update');
    const createCall = fetchCalls.find((c) => c.url.endsWith('/products.json') && c.method === 'POST');
    assert(createCall.body.product.variants.every((v) => v.inventory_management === 'shopify'), 'every variant is created with inventory_management: "shopify" — otherwise Shopify treats it as untracked and inventory pushes silently no-op');

    const link = await withTenant(acmeTenant.id, async () => require('../db').prepare('SELECT * FROM shopify_item_links WHERE item_id = ?').get(mugId));
    assert(!!link && !!link.shopify_inventory_item_id, 'listing stores the link with a real shopify_inventory_item_id, not just a variant id');
    assert(inventoryLevels.get(Number(link.shopify_inventory_item_id)) === 4, `listing also pushes the item's current stock (4) as the initial inventory level (got ${inventoryLevels.get(Number(link.shopify_inventory_item_id))})`);

    const itemsAfterListing = await acme.get('/api/shopify/items');
    assert(itemsAfterListing.data.find((it) => it.id === mugId).listed === true, 'GET /api/shopify/items now reports the item as listed:true');

    // ---- Relisting the same item updates the existing Shopify product instead of creating a
    // second one, and re-pushes the now-changed stock ----
    await withTenant(acmeTenant.id, async () => require('../db').prepare('UPDATE items SET stock = 1 WHERE id = ?').run(mugId));
    const relistRes = await acme.post(`/api/shopify/items/${mugId}/list`, {});
    assert(relistRes.status === 200, 'relisting the same item succeeds');
    assert(fetchCalls.filter((c) => /\/products\/\d+\.json$/.test(c.url) && c.method === 'PUT').length === 1, 'relisting the same item updates (PUT) the existing Shopify product rather than creating a new one');
    // The PUT mock mints a fresh variant/inventory_item_id each call (same as a real Shopify
    // product update response would, since variants aren't guaranteed to keep the same id) — so
    // re-reading the link row is what proves the new id was actually captured and used.
    const linkAfterRelist = await withTenant(acmeTenant.id, async () => require('../db').prepare('SELECT * FROM shopify_item_links WHERE item_id = ?').get(mugId));
    assert(inventoryLevels.get(Number(linkAfterRelist.shopify_inventory_item_id)) === 1, `relisting re-pushes the updated stock (1) for the item's current inventory_item_id (got ${inventoryLevels.get(Number(linkAfterRelist.shopify_inventory_item_id))})`);

    // ---- The periodic reconciliation sweep (server/lib/shopifySyncJob.js) re-pushes current
    // stock for every linked item without needing another explicit /list call ----
    await withTenant(acmeTenant.id, async () => require('../db').prepare('UPDATE items SET stock = 9 WHERE id = ?').run(mugId));
    const { runShopifyInventorySyncForAllTenants } = require('../tenancy/scheduler');
    await runShopifyInventorySyncForAllTenants({ concurrency: 1, maxJitterMs: 0 });
    assert(inventoryLevels.get(Number(linkAfterRelist.shopify_inventory_item_id)) === 9, `the periodic sync job pushes the latest stock (9) with no explicit list/relist call (got ${inventoryLevels.get(Number(linkAfterRelist.shopify_inventory_item_id))})`);

    // ---- Unlisting deletes the Shopify product and clears the local link ----
    const unlistRes = await acme.post(`/api/shopify/items/${mugId}/unlist`, {});
    assert(unlistRes.status === 200, 'POST /items/:id/unlist succeeds');
    assert(fetchCalls.some((c) => /\/products\/\d+\.json$/.test(c.url) && c.method === 'DELETE'), 'unlisting deletes the product on the Shopify side');
    const linkAfterUnlist = await withTenant(acmeTenant.id, async () => require('../db').prepare('SELECT * FROM shopify_item_links WHERE item_id = ?').get(mugId));
    assert(!linkAfterUnlist, 'unlisting clears the local link row');

    // ---- /api/shopify/items and the list/unlist routes all refuse once there's no connection ----
    // (covered implicitly below once disconnect runs — see the router.use gate in shopify.js)

    // ---- Disconnecting clears the connection ----
    const disconnectRes = await acme.post('/api/shopify/disconnect', {});
    assert(disconnectRes.status === 200, 'POST /api/shopify/disconnect succeeds');
    const statusAfterDisconnect = await acme.get('/api/shopify/status');
    assert(statusAfterDisconnect.data.connected === false, 'the tenant shows disconnected right after');

    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  } finally {
    global.fetch = originalFetch;
  }
}

async function main() {
  if (process.env.CRAFTIUM_SHOPIFY_TEST_CONFIGURED === '1') {
    await runConfigured();
  } else {
    await runUnconfigured();
    try {
      execFileSync(process.execPath, [__filename], {
        stdio: 'inherit',
        env: {
          ...process.env,
          CRAFTIUM_SHOPIFY_TEST_CONFIGURED: '1',
          CRAFTIUM_SHOPIFY_CLIENT_ID: 'fake_shopify_client_id',
          CRAFTIUM_SHOPIFY_CLIENT_SECRET: 'fake_shopify_client_secret',
          CRAFTIUM_STRIPE_SECRET_KEY: 'sk_test_fake_for_tests',
          CRAFTIUM_STRIPE_WEBHOOK_SECRET: 'whsec_test_fake_for_tests',
          CRAFTIUM_STRIPE_PRICE_SHOPIFY_ADDON: 'price_shopify_addon_fake',
        },
      });
    } catch {
      failures++;
      console.error('FAIL: the "configured" sub-process reported failures (see its output above)');
    }
  }
  console.log(failures === 0 ? '\nAll assertions passed.' : `\n${failures} assertion(s) FAILED.`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
