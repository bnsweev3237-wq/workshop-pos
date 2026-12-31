// Periodic reconciliation for Shopify Sync's inventory push — the only thing keeping a
// connected store's Shopify-side stock numbers in line with Craftium's. Deliberately a sweep
// on a timer (run across every tenant by server/tenancy/scheduler.js, same as the daily
// backup/low-stock jobs there) rather than a push wired into every stock-mutating code path
// (sales checkout, consignment send/return, custom order checkout, manual item editor, the
// orders webhook's own decrement) — those are spread across several files this add-on has no
// reason to touch, and a few minutes of lag here is an acceptable tradeoff for not adding an
// outbound Shopify API call (which can fail, rate-limit, or just be slow) into the middle of
// an in-person checkout flow.
//
// Only ever called for one already-pool-acquired tenant at a time (see forEachActiveTenant in
// server/tenancy/scheduler.js) — require('../db') inside here resolves to that tenant.
async function syncShopifyInventoryForCurrentTenant(tenant) {
  const shopifyBilling = require('./shopifyBilling');
  if (!shopifyBilling.isShopifySyncActive(tenant.id)) return;
  const db = require('../db');
  const connection = db.prepare('SELECT 1 FROM shopify_connection WHERE id = ?').get('default');
  if (!connection) return;
  const shopifyPush = require('./shopifyPush');
  const itemIds = db.prepare('SELECT DISTINCT item_id FROM shopify_item_links').all().map((r) => r.item_id);
  for (const itemId of itemIds) {
    try {
      await shopifyPush.pushInventoryForItem(itemId);
    } catch (err) {
      console.error(`Shopify inventory sync: item ${itemId} for tenant ${tenant.slug} failed:`, err);
      db.prepare("UPDATE shopify_connection SET last_sync_error = ? WHERE id = 'default'").run(String(err.message || err).slice(0, 500));
    }
  }
}

module.exports = { syncShopifyInventoryForCurrentTenant };
