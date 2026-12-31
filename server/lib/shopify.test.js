// Standalone test (no test framework in this repo) for server/lib/shopify.js's pure/stateless
// logic — state signing, the two separate HMAC checks (OAuth callback vs. webhook), and shop
// domain validation. No real Shopify account or network call is involved anywhere here.
// Run with: node server/lib/shopify.test.js
const crypto = require('crypto');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

function main() {
  process.env.CRAFTIUM_MODE = 'multi-tenant';
  process.env.CRAFTIUM_SESSION_SECRET = 'x'.repeat(40);
  process.env.CRAFTIUM_SHOPIFY_CLIENT_ID = 'test_client_id';
  process.env.CRAFTIUM_SHOPIFY_CLIENT_SECRET = 'test_client_secret';
  const shopify = require('./shopify');

  assert(shopify.isShopifyAppConfigured(), 'configured once both env vars are set');

  // ---- shop domain validation ----
  assert(shopify.isValidShopDomain('cool-crafts.myshopify.com'), 'a real-shaped shop domain is valid');
  assert(!shopify.isValidShopDomain('cool-crafts.com'), 'a non-myshopify.com domain is rejected');
  assert(!shopify.isValidShopDomain('https://cool-crafts.myshopify.com'), 'a domain with a scheme prefix is rejected (must be the bare host)');
  assert(!shopify.isValidShopDomain('../../etc/passwd'), 'a path-traversal-shaped string is rejected outright');

  // ---- state signing (the OAuth connect -> callback round trip's only CSRF/identity proof) ----
  const state = shopify.authorizeUrl({ shop: 'cool-crafts.myshopify.com', tenantId: 't_abc123', redirectUri: 'https://app.example.com/cb' }).match(/state=([^&]+)/)[1];
  const decoded = shopify.verifyState(decodeURIComponent(state));
  assert(decoded && decoded.tenantId === 't_abc123' && decoded.shop === 'cool-crafts.myshopify.com', 'a freshly signed state round-trips back to the exact tenantId/shop it was signed with');
  assert(shopify.verifyState(decodeURIComponent(state) + 'x') === null, 'a tampered state fails verification');
  assert(shopify.verifyState('not-even-the-right-shape') === null, 'a garbage state string fails verification without throwing');
  assert(shopify.verifyState(null) === null, 'a missing state fails verification without throwing');

  // ---- OAuth callback HMAC (Shopify's own query-string signature, distinct from webhook HMAC) ----
  const query = { code: 'abc', shop: 'cool-crafts.myshopify.com', state: 'xyz', timestamp: '1700000000' };
  const message = Object.keys(query).sort().map((k) => `${k}=${query[k]}`).join('&');
  const validHmac = crypto.createHmac('sha256', 'test_client_secret').update(message).digest('hex');
  assert(shopify.verifyCallbackHmac({ ...query, hmac: validHmac }), 'a correctly signed OAuth callback query passes verification');
  assert(!shopify.verifyCallbackHmac({ ...query, hmac: 'f'.repeat(64) }), 'a forged OAuth callback hmac is rejected');
  assert(!shopify.verifyCallbackHmac({ ...query }), 'a callback query with no hmac at all is rejected, not treated as valid');

  // ---- Webhook HMAC (over the raw body, same as every other webhook signature in this app) ----
  const rawBody = Buffer.from(JSON.stringify({ id: 123, line_items: [] }));
  const validWebhookHmac = crypto.createHmac('sha256', 'test_client_secret').update(rawBody).digest('base64');
  assert(shopify.verifyWebhookHmac(rawBody, validWebhookHmac), 'a correctly signed webhook body passes verification');
  assert(!shopify.verifyWebhookHmac(rawBody, 'bm90dGhlcmlnaHRzaWduYXR1cmU='), 'a forged webhook hmac is rejected');
  assert(!shopify.verifyWebhookHmac(rawBody, undefined), 'a webhook with no hmac header at all is rejected, not treated as valid');

  if (failures > 0) { console.error(`\n${failures} assertion(s) failed.`); process.exit(1); }
  console.log('\nAll assertions passed.');
}

main();
