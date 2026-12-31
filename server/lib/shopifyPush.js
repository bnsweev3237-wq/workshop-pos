// Shopify Sync's outbound side — "List on Shopify" (server/routes/shopify.js) and the periodic
// stock reconciliation job (server/lib/shopifySyncJob.js) both funnel through here. Everything
// in this file assumes it's already running inside a resolved tenant context (require('../db')
// works) with an active, connected Shopify Sync add-on — callers are responsible for checking
// both before calling in, same as every other tenant-scoped lib in this app.
//
// Variants map onto a single Shopify option ("Options") carrying the same combined label
// server/lib/variants.js's variantLabel() already uses everywhere else in this app (the price
// tag, the Items tab), rather than splitting into Shopify's separate option1/option2/option3 —
// this app allows more variant dimensions than Shopify's hard limit of 3, so one combined
// dimension is the only mapping that always works, not just for simple cases.
//
// Deliberately doesn't push a product image yet (item.photo) — a real v1 limitation, not an
// oversight; see server/routes/shopify.js's Settings copy (task #22) for where that should be
// documented alongside the "inventory only, not sales" limitation.
const db = require('../db');
const { uid } = require('./ids');
const { variantLabel } = require('./variants');
const shopify = require('./shopify');
const shopifyToken = require('./shopifyToken');

class ShopifyPushError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Shopify's access tokens expire in ~1 hour (see server/lib/shopify.js's refreshAccessToken) —
// refresh proactively, well before that, rather than reacting to a 401 mid-request. Keyed by
// shop domain so two near-simultaneous calls (a manual "List on Shopify" click landing right as
// the periodic sync job runs, say) share one in-flight refresh instead of racing Shopify with
// two — Shopify's own guidance is to refresh one store at a time, since whichever refresh
// token lands second there invalidates the other's result.
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const refreshesInFlight = new Map();

async function refreshConnection(connection) {
  const shop = connection.shop_domain;
  if (refreshesInFlight.has(shop)) return refreshesInFlight.get(shop);
  const refreshToken = shopifyToken.decrypt(connection.refresh_token_encrypted);
  const promise = (async () => {
    const result = await shopify.refreshAccessToken({ shop, refreshToken });
    const now = Date.now();
    const newExpiresAt = now + Number(result.expires_in || 3600) * 1000;
    const newRefreshExpiresAt = now + Number(result.refresh_token_expires_in || 90 * 24 * 3600) * 1000;
    db.prepare(`
      UPDATE shopify_connection SET
        access_token_encrypted = ?, refresh_token_encrypted = ?,
        access_token_expires_at = ?, refresh_token_expires_at = ?
      WHERE id = 'default'
    `).run(shopifyToken.encrypt(result.access_token), shopifyToken.encrypt(result.refresh_token), newExpiresAt, newRefreshExpiresAt);
    return { accessToken: result.access_token, accessTokenExpiresAt: newExpiresAt };
  })();
  refreshesInFlight.set(shop, promise);
  try {
    return await promise;
  } finally {
    refreshesInFlight.delete(shop);
  }
}

async function getConnection() {
  const connection = db.prepare('SELECT * FROM shopify_connection WHERE id = ?').get('default');
  if (!connection) throw new ShopifyPushError('not_connected', 'Connect a Shopify store first.');
  const needsRefresh = !connection.access_token_expires_at || connection.access_token_expires_at - Date.now() < REFRESH_MARGIN_MS;
  if (needsRefresh && connection.refresh_token_encrypted) {
    const { accessToken } = await refreshConnection(connection);
    return { ...connection, accessToken };
  }
  return { ...connection, accessToken: shopifyToken.decrypt(connection.access_token_encrypted) };
}

function getItemWithVariants(itemId) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
  if (!item) return null;
  const variants = db.prepare('SELECT * FROM item_variants WHERE item_id = ? ORDER BY sort_order').all(itemId);
  return { item, variants };
}

function priceOf(item, variant) {
  const cents = (variant && variant.price_override != null) ? variant.price_override : item.price;
  return (Number(cents) || 0).toFixed(2);
}

function existingLinksFor(itemId) {
  return db.prepare('SELECT * FROM shopify_item_links WHERE item_id = ?').all(itemId);
}

// Creates the product fresh, or — if this item already has links from a previous list/relist —
// updates the same Shopify product + variants in place rather than creating a duplicate.
async function listItem(itemId) {
  const connection = await getConnection();
  const found = getItemWithVariants(itemId);
  if (!found) throw new ShopifyPushError('item_not_found', 'That item no longer exists.');
  const { item, variants } = found;

  // inventory_management: 'shopify' is required for Shopify to treat this variant as tracked at
  // all — without it a variant defaults to untracked ("Inventory not tracked" in the Shopify
  // admin), and a later POST /inventory_levels/set.json against it is a silent no-op. deny means
  // Shopify itself blocks a sale once stock hits 0, instead of letting it oversell and relying
  // only on this app's own periodic/webhook sync to catch up.
  const hasVariants = variants.length > 0;
  const shopifyVariants = hasVariants
    ? variants.map((v) => ({ option1: variantLabel(JSON.parse(v.values_json || '[]')) || 'Default', price: priceOf(item, v), sku: v.item_no, inventory_management: 'shopify', inventory_policy: 'deny' }))
    : [{ price: priceOf(item, null), sku: item.item_no, inventory_management: 'shopify', inventory_policy: 'deny' }];

  const existingLinks = existingLinksFor(itemId);
  const existingProductId = existingLinks[0] ? existingLinks[0].shopify_product_id : null;

  const productBody = {
    product: {
      title: item.name || 'Untitled item',
      ...(hasVariants ? { options: [{ name: 'Options' }] } : {}),
      variants: shopifyVariants,
    },
  };

  const result = existingProductId
    ? await shopify.apiRequest(connection.shop_domain, connection.accessToken, 'PUT', `/products/${existingProductId}.json`, productBody)
    : await shopify.apiRequest(connection.shop_domain, connection.accessToken, 'POST', '/products.json', productBody);
  const product = result.product;

  // Reconcile links: delete and re-insert rather than trying to diff variant-by-variant — this
  // item's own variant set (added/removed combinations) is the source of truth every time.
  const deleteLinks = db.transaction(() => {
    db.prepare('DELETE FROM shopify_item_links WHERE item_id = ?').run(itemId);
    const insert = db.prepare(`
      INSERT INTO shopify_item_links (id, item_id, variant_id, shopify_product_id, shopify_variant_id, shopify_inventory_item_id, last_pushed_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    if (hasVariants) {
      variants.forEach((v, i) => insert.run(uid(), itemId, v.id, String(product.id), String(product.variants[i].id), String(product.variants[i].inventory_item_id), now, now));
    } else {
      insert.run(uid(), itemId, null, String(product.id), String(product.variants[0].id), String(product.variants[0].inventory_item_id), now, now);
    }
  });
  deleteLinks();

  await pushInventoryForItem(itemId, connection);
  return { shopifyProductId: String(product.id) };
}

async function unlistItem(itemId) {
  const connection = await getConnection();
  const links = existingLinksFor(itemId);
  if (links.length === 0) return;
  const productId = links[0].shopify_product_id;
  try {
    await shopify.apiRequest(connection.shop_domain, connection.accessToken, 'DELETE', `/products/${productId}.json`);
  } catch (err) {
    // A product already removed on the Shopify side (deleted directly in the Shopify admin)
    // shouldn't block clearing our own now-stale links — log and continue either way.
    console.error(`Shopify unlist: couldn't delete product ${productId} on Shopify (clearing the local link anyway):`, err);
  }
  db.prepare('DELETE FROM shopify_item_links WHERE item_id = ?').run(itemId);
}

// Pushes this one item's current stock (every linked variant, or its own single link) to
// Shopify. Takes an already-fetched connection when the caller has one handy (listItem, just
// above) to avoid decrypting the token twice in the same request.
async function pushInventoryForItem(itemId, connection) {
  const conn = connection || (await getConnection());
  if (!conn.location_id) return; // nothing to push against — see getPrimaryLocationId's own comment
  const links = existingLinksFor(itemId);
  for (const link of links) {
    const stockRow = link.variant_id
      ? db.prepare('SELECT stock FROM item_variants WHERE id = ?').get(link.variant_id)
      : db.prepare('SELECT stock FROM items WHERE id = ?').get(link.item_id);
    if (!stockRow) continue;
    await pushInventoryLevel(conn, link, Math.max(0, Math.round(Number(stockRow.stock) || 0)));
  }
}

async function pushInventoryLevel(connection, link, available) {
  if (!link.shopify_inventory_item_id) return; // a link from before this column existed — relist to pick it up
  await shopify.apiRequest(connection.shop_domain, connection.accessToken, 'POST', '/inventory_levels/set.json', {
    location_id: Number(connection.location_id),
    inventory_item_id: Number(link.shopify_inventory_item_id),
    available,
  });
  db.prepare('UPDATE shopify_item_links SET last_pushed_at = ? WHERE id = ?').run(Date.now(), link.id);
}

module.exports = { ShopifyPushError, listItem, unlistItem, pushInventoryForItem, getConnection };
