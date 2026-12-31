// Shopify Sync — tenant-facing side (buying the add-on, connecting/disconnecting a store,
// listing items). The OAuth callback and the inbound orders webhook live in
// server/routes/platformShopify.js instead: both are hit directly by Shopify at one fixed,
// platform-wide URL with no tenant Host header to resolve, unlike everything in this file,
// which only ever runs on the tenant's own subdomain with req.tenant already set.
//
// A multi-tenant SaaS concept only, same as server/routes/billing.js — a self-hosted/desktop
// single-tenant install has no tenant to buy an add-on for.
const express = require('express');
const db = require('../db');
const { requireAdmin } = require('../middleware/auth');
const { isMultiTenant } = require('../mode');
const { baseDomain } = require('../tenancy/resolveTenant');
const controlDb = require('../control/db');
const shopifyBilling = require('../lib/shopifyBilling');
const shopify = require('../lib/shopify');
const shopifyPush = require('../lib/shopifyPush');

const router = express.Router();

router.use((req, res, next) => {
  if (!isMultiTenant) return res.status(404).json({ error: 'not_found' });
  next();
});

function originFor(req, tenant) {
  const host = req.headers.host || `${tenant.slug}.${baseDomain()}`;
  return `${req.secure ? 'https' : 'http'}://${host}`;
}

// Always https, unlike originFor above — Shopify requires a TLS redirect_uri for OAuth
// regardless of how this server itself is reached locally, and this is one fixed URL
// (registered once in the Shopify Partner Dashboard's redirect-URI allowlist), not one that
// needs to vary with the current request the way a tenant-subdomain redirect does.
function platformShopifyCallbackUrl() {
  return `https://${baseDomain()}/api/platform/shopify/callback`;
}

function getConnection() {
  return db.prepare('SELECT * FROM shopify_connection WHERE id = ?').get('default');
}

router.get('/status', requireAdmin, (req, res) => {
  const connection = getConnection();
  const listedCount = db.prepare('SELECT COUNT(*) AS n FROM shopify_item_links').get().n;
  res.json({
    addonConfigured: shopifyBilling.isShopifyAddonConfigured(),
    addonActive: shopifyBilling.isShopifySyncActive(req.tenant.id),
    appConfigured: shopify.isShopifyAppConfigured(),
    connected: !!connection,
    shopDomain: connection ? connection.shop_domain : null,
    connectedAt: connection ? connection.connected_at : null,
    lastSyncError: connection ? connection.last_sync_error : null,
    listedItemCount: listedCount,
  });
});

router.post('/addon/checkout', requireAdmin, async (req, res) => {
  const tenant = controlDb.getTenantById(req.tenant.id);
  const origin = originFor(req, tenant);
  try {
    const { url } = await shopifyBilling.createAddonCheckoutSession({
      tenant, successUrl: `${origin}/?shopify_addon=success`, cancelUrl: `${origin}/?shopify_addon=cancel`,
    });
    res.json({ url });
  } catch (err) {
    if (err instanceof shopifyBilling.ShopifyBillingError) return res.status(err.code === 'not_configured' ? 503 : 400).json({ error: err.code, message: err.message });
    console.error('Shopify add-on checkout session creation failed:', err);
    res.status(502).json({ error: 'checkout_failed', message: 'Could not start checkout — try again.' });
  }
});

router.post('/addon/portal', requireAdmin, async (req, res) => {
  const tenant = controlDb.getTenantById(req.tenant.id);
  const origin = originFor(req, tenant);
  try {
    const { url } = await shopifyBilling.createAddonPortalSession({ tenant, returnUrl: `${origin}/` });
    res.json({ url });
  } catch (err) {
    if (err instanceof shopifyBilling.ShopifyBillingError) return res.status(err.code === 'not_configured' ? 503 : 400).json({ error: err.code, message: err.message });
    console.error('Shopify add-on portal session creation failed:', err);
    res.status(502).json({ error: 'portal_failed', message: 'Could not open the billing portal — try again.' });
  }
});

// Starts the OAuth dance — redirects the admin's own browser straight to Shopify, who redirects
// it on to platformShopify.js's /callback once the merchant approves access on their own store.
router.get('/connect', requireAdmin, (req, res) => {
  if (!shopify.isShopifyAppConfigured()) return res.status(503).json({ error: 'not_configured', message: 'Shopify Sync isn’t set up on this platform yet.' });
  if (!shopifyBilling.isShopifySyncActive(req.tenant.id)) return res.status(403).json({ error: 'addon_not_active', message: 'Shopify Sync isn’t active on this account yet — subscribe first.' });
  const shop = String((req.query || {}).shop || '').trim().toLowerCase();
  if (!shopify.isValidShopDomain(shop)) return res.status(400).json({ error: 'invalid_shop', message: 'Enter your shop as yourshop.myshopify.com.' });
  const url = shopify.authorizeUrl({ shop, tenantId: req.tenant.id, redirectUri: platformShopifyCallbackUrl() });
  res.redirect(url);
});

router.post('/disconnect', requireAdmin, (req, res) => {
  // Clears the links along with the connection itself — a reconnect (to the same shop or a
  // different one) always starts from a clean slate rather than carrying over product/variant
  // ids that may not even exist, or belong to a different store, once reconnected.
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM shopify_connection WHERE id = ?').run('default');
    db.prepare('DELETE FROM shopify_item_links').run();
  });
  tx();
  res.json({ ok: true });
});

// Every route below needs an actual connected store to push to or pull from — the add-on being
// active isn't enough on its own (see /connect above for that half of the gate).
router.use((req, res, next) => {
  if (!getConnection()) return res.status(409).json({ error: 'not_connected', message: 'Connect a Shopify store first.' });
  next();
});

router.get('/items', requireAdmin, (req, res) => {
  // Real catalog only (test = 0) — same restriction as everywhere else real stock/sales
  // numbers are shown; practice items in test mode have nothing to do with a real Shopify store.
  const items = db.prepare('SELECT id, name, item_no, price, stock FROM items WHERE test = 0 AND inactive = 0 ORDER BY name').all();
  const links = db.prepare('SELECT item_id, shopify_product_id, last_pushed_at FROM shopify_item_links GROUP BY item_id').all();
  const linkByItem = new Map(links.map((l) => [l.item_id, l]));
  res.json(items.map((it) => ({
    id: it.id, name: it.name, itemNo: it.item_no, price: it.price, stock: it.stock,
    listed: linkByItem.has(it.id), lastPushedAt: linkByItem.has(it.id) ? linkByItem.get(it.id).last_pushed_at : null,
  })));
});

router.post('/items/:itemId/list', requireAdmin, async (req, res) => {
  try {
    const result = await shopifyPush.listItem(req.params.itemId);
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof shopifyPush.ShopifyPushError) return res.status(err.code === 'item_not_found' ? 404 : 400).json({ error: err.code, message: err.message });
    console.error(`Shopify list failed for item ${req.params.itemId}:`, err);
    res.status(502).json({ error: 'list_failed', message: 'Couldn’t list this item on Shopify — try again.' });
  }
});

router.post('/items/:itemId/unlist', requireAdmin, async (req, res) => {
  try {
    await shopifyPush.unlistItem(req.params.itemId);
    res.json({ ok: true });
  } catch (err) {
    console.error(`Shopify unlist failed for item ${req.params.itemId}:`, err);
    res.status(502).json({ error: 'unlist_failed', message: 'Couldn’t remove this item from Shopify — try again.' });
  }
});

module.exports = router;
