// Shopify Sync's two platform-wide endpoints — the OAuth callback and the orders webhook. Both
// are hit by Shopify's own servers directly at one fixed URL (registered once: the callback in
// the Partner Dashboard's redirect-URI allowlist, the webhook address when server/routes/
// shopify.js's /connect flow finishes — see below), so neither has a tenant Host header or
// session cookie to resolve a tenant from the normal way. Which tenant a given request is for
// instead travels in-band: the OAuth state param (signed, see server/lib/shopify.js) for the
// callback, and the URL path itself for the webhook. Each then pins that one tenant's own
// connection open with server/tenancy/pool.js's withTenant() to actually read/write its data —
// the same AsyncLocalStorage context server/tenancy/dbContext.js sets up per-request for
// ordinary tenant-subdomain traffic, just entered manually here instead.
//
// Mounted only on the platform host (see the router.use guard below, same as
// server/routes/platform.js) and only in multi-tenant mode — see server/index.js.
const express = require('express');
const { baseDomain } = require('../tenancy/resolveTenant');
const { withTenant } = require('../tenancy/pool');
const controlDb = require('../control/db');
const shopify = require('../lib/shopify');
const shopifyToken = require('../lib/shopifyToken');

const router = express.Router();

router.use((req, res, next) => {
  if (!req.platformHost) return res.status(404).json({ error: 'not_found' });
  next();
});

function tenantLoginUrl(tenant) {
  return `https://${tenant.slug}.${baseDomain()}/`;
}

function webhookUrlFor(tenantId) {
  return `https://${baseDomain()}/api/platform/shopify/webhooks/orders-create/${tenantId}`;
}

// The merchant lands back here straight from Shopify's own authorize page after approving (or
// declining) access — there is no good UI to show mid-flow, only somewhere sensible to send
// them next, so every outcome below ends in a redirect back to their shop's own login page with
// a query flag server/public/app.js (via the Settings card — task #22) reads to show a
// success/error toast; it never 500s/renders JSON for what's fundamentally a browser redirect.
router.get('/callback', async (req, res) => {
  const query = req.query || {};
  const fallbackRedirect = () => res.redirect(`https://${baseDomain()}/`);

  if (!shopify.isShopifyAppConfigured()) return fallbackRedirect();
  if (!shopify.verifyCallbackHmac(query)) { console.error('Shopify OAuth callback: bad hmac'); return fallbackRedirect(); }

  const state = shopify.verifyState(query.state);
  if (!state || !state.tenantId || !state.shop || state.shop !== query.shop) {
    console.error('Shopify OAuth callback: missing/expired/mismatched state');
    return fallbackRedirect();
  }
  const shop = state.shop;
  if (!shopify.isValidShopDomain(shop) || shop !== query.shop) return fallbackRedirect();

  const tenant = controlDb.getTenantById(state.tenantId);
  if (!tenant) { console.error(`Shopify OAuth callback: tenant ${state.tenantId} no longer exists`); return fallbackRedirect(); }
  const redirectTo = (suffix) => res.redirect(`${tenantLoginUrl(tenant)}?${suffix}`);

  let tokenResponse;
  try {
    tokenResponse = await shopify.exchangeCodeForToken({ shop, code: query.code });
  } catch (err) {
    console.error('Shopify OAuth token exchange failed:', err);
    return redirectTo('shopify=error');
  }

  const { access_token: accessToken, refresh_token: refreshToken, scope, expires_in: expiresIn, refresh_token_expires_in: refreshExpiresIn } = tokenResponse;
  let locationId = null;
  try {
    locationId = await shopify.getPrimaryLocationId(shop, accessToken);
  } catch (err) {
    // Not fatal — the connection is still usable (push listing can fall back to asking again
    // later); logged because inventory sync needs a location id to actually push stock.
    console.error(`Shopify OAuth: couldn't fetch a primary location for ${shop}:`, err);
  }

  try {
    await withTenant(tenant.id, async () => {
      const db = require('../db');
      const now = Date.now();
      db.prepare(`
        INSERT INTO shopify_connection (
          id, shop_domain, access_token_encrypted, refresh_token_encrypted,
          access_token_expires_at, refresh_token_expires_at, scope, location_id, connected_at
        )
        VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          shop_domain = excluded.shop_domain, access_token_encrypted = excluded.access_token_encrypted,
          refresh_token_encrypted = excluded.refresh_token_encrypted,
          access_token_expires_at = excluded.access_token_expires_at,
          refresh_token_expires_at = excluded.refresh_token_expires_at,
          scope = excluded.scope, location_id = excluded.location_id, connected_at = excluded.connected_at,
          last_sync_error = NULL
      `).run(
        shop, shopifyToken.encrypt(accessToken), shopifyToken.encrypt(refreshToken),
        now + Number(expiresIn || 3600) * 1000, now + Number(refreshExpiresIn || 90 * 24 * 3600) * 1000,
        scope || null, locationId, now,
      );
    });
  } catch (err) {
    console.error('Shopify OAuth: failed to store the connection:', err);
    return redirectTo('shopify=error');
  }

  try {
    await shopify.registerOrderWebhook(shop, accessToken, webhookUrlFor(tenant.id));
  } catch (err) {
    // Also not fatal to the connection itself — inventory still syncs outbound (Craftium ->
    // Shopify) without it; only inbound (a Shopify sale decrementing Craftium stock) needs it.
    console.error(`Shopify OAuth: couldn't register the orders webhook for ${shop}:`, err);
  }

  redirectTo('shopify=connected');
});

// Shopify's own inventory-decrement signal — see server/lib/shopify.js's registerOrderWebhook
// for where this URL gets registered with Shopify, and server/index.js for why this path is
// mounted ahead of the global JSON body-parser (the signature covers the raw, untouched body).
// Deliberately inventory-only, per the product scope this add-on was built to: this never
// creates a Reports-visible sale record for a Shopify order, only a stock movement — see
// server/db/schema.sql's own comment on shopify_item_links, and the Settings copy task #22
// still needs to add spelling this out for the merchant.
router.post('/webhooks/orders-create/:tenantId', async (req, res) => {
  if (!shopify.isShopifyAppConfigured()) return res.status(503).end();
  const rawBody = req.body; // Buffer — see server/index.js's express.raw() mount for this path.
  if (!shopify.verifyWebhookHmac(rawBody, req.headers['x-shopify-hmac-sha256'])) {
    console.error('Shopify orders webhook: bad hmac');
    return res.status(401).end();
  }
  let order;
  try { order = JSON.parse(rawBody.toString('utf8')); } catch { return res.status(400).end(); }

  const tenantId = req.params.tenantId;
  try {
    await withTenant(tenantId, async () => {
      const db = require('../db');
      const now = Date.now();
      const orderId = String(order.id);

      const apply = db.transaction(() => {
        // Already processed (a Shopify redelivery of the same order) — a no-op, not an error:
        // this isn't "last_sync_error" territory, just the retry doing nothing the second time.
        const already = db.prepare('SELECT 1 FROM shopify_processed_orders WHERE shopify_order_id = ?').get(orderId);
        if (already) return;
        db.prepare('INSERT INTO shopify_processed_orders (shopify_order_id, processed_at) VALUES (?, ?)').run(orderId, now);

        const decrementVariantStmt = db.prepare(`
          UPDATE item_variants SET stock = MAX(0, stock - ?) WHERE id = (
            SELECT variant_id FROM shopify_item_links WHERE shopify_variant_id = ? AND variant_id IS NOT NULL
          )
        `);
        const decrementItemStmt = db.prepare(`
          UPDATE items SET stock = MAX(0, stock - ?) WHERE id = (
            SELECT item_id FROM shopify_item_links WHERE shopify_variant_id = ? AND variant_id IS NULL
          )
        `);
        const lineItems = Array.isArray(order.line_items) ? order.line_items : [];
        for (const li of lineItems) {
          if (!li.variant_id) continue;
          const shopifyVariantId = String(li.variant_id);
          const qty = Number(li.quantity) || 0;
          if (qty <= 0) continue;
          decrementVariantStmt.run(qty, shopifyVariantId);
          decrementItemStmt.run(qty, shopifyVariantId);
        }
      });
      apply();
      db.prepare("UPDATE shopify_connection SET last_sync_error = NULL, last_sync_at = ? WHERE id = 'default'").run(now);
    });
  } catch (err) {
    console.error(`Shopify orders webhook: failed to apply order ${order.id} for tenant ${tenantId}:`, err);
    try {
      await withTenant(tenantId, async () => {
        const db = require('../db');
        db.prepare("UPDATE shopify_connection SET last_sync_error = ?, last_sync_at = ? WHERE id = 'default'").run(String(err.message || err).slice(0, 500), Date.now());
      });
    } catch { /* the outer failure already logged — this is best-effort */ }
    // Still 200 — Shopify retries on non-2xx, and retrying won't fix a bug in this handler, only
    // spam the log; the admin's own "Last sync error" (set above, surfaced by task #22) is the
    // real signal to act on.
  }
  res.status(200).end();
});

module.exports = router;
