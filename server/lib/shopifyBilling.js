// Shopify Sync's own billing — a premium add-on purchased independently of a tenant's plan
// (server/lib/plans.js), as its own separate Stripe subscription on the same customer rather
// than a second line item on the plan subscription server/lib/billing.js already manages. Kept
// fully separate on purpose: this file never touches tenants.stripe_subscription_id/status (the
// plan subscription's own columns), only the tenant_addons table — see
// server/control/schema.sql. Deliberately inert with no CRAFTIUM_STRIPE_PRICE_SHOPIFY_ADDON set,
// same convention as server/lib/billing.js with no CRAFTIUM_STRIPE_SECRET_KEY.
const controlDb = require('../control/db');
const billing = require('./billing');

const ADDON_KEY = 'shopify_sync';
const SHOPIFY_ADDON_PRICE = process.env.CRAFTIUM_STRIPE_PRICE_SHOPIFY_ADDON || '';

function isShopifyAddonConfigured() {
  return billing.isBillingConfigured() && !!SHOPIFY_ADDON_PRICE;
}

// 'active'/'trialing' is the only status this (or the Settings UI) treats as "on" — everything
// else (never subscribed, past_due, canceled, ...) is "off", same binary the Shopify Sync
// Settings card and server/routes/shopify.js gate the feature on. Unlike a tenant's plan
// (server/lib/plans.js), there's no separate "still works but degraded" state for an add-on:
// it's either fully available or not offered at all.
function isShopifySyncActive(tenantId) {
  const addon = controlDb.getTenantAddon(tenantId, ADDON_KEY);
  return !!addon && (addon.status === 'active' || addon.status === 'trialing');
}

class ShopifyBillingError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Mints (or reuses) the tenant's existing Stripe customer — the same one server/lib/billing.js
// uses for the plan subscription, since this is one Stripe customer per tenant, just two
// subscriptions on it — and starts a Checkout session for the add-on's own single price.
async function createAddonCheckoutSession({ tenant, successUrl, cancelUrl }) {
  if (!isShopifyAddonConfigured()) throw new ShopifyBillingError('not_configured', 'Shopify Sync isn’t available to purchase yet.');
  const stripe = billing.stripeClient();
  let customerId = tenant.stripe_customer_id;
  if (!customerId) {
    const customer = await stripe.customers.create({
      email: tenant.owner_email || undefined,
      name: tenant.business_name,
      metadata: { tenantId: tenant.id, slug: tenant.slug },
    });
    customerId = customer.id;
    controlDb.setTenantStripeCustomer(tenant.id, customerId);
  }
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer: customerId,
    line_items: [{ price: SHOPIFY_ADDON_PRICE, quantity: 1 }],
    success_url: successUrl,
    cancel_url: cancelUrl,
    // kind: 'shopify_addon' is what server/lib/billing.js#applyWebhookEvent checks to ignore
    // this subscription's events entirely, and what applyWebhookEvent below requires to accept
    // one — the two files only ever act on their own kind.
    subscription_data: { metadata: { tenantId: tenant.id, kind: ADDON_KEY } },
  });
  return { url: session.url };
}

// Same Stripe-hosted "manage my subscription" page server/lib/billing.js's createPortalSession
// opens — one customer, one portal, covers every subscription on it (plan and add-on both), so
// there's nothing addon-specific to configure here beyond reusing the same call. Re-thrown as
// this file's own ShopifyBillingError (same code/message) so a caller only ever has to catch one
// error class from this module's functions, never billing.js's BillingError underneath too.
async function createAddonPortalSession({ tenant, returnUrl }) {
  try {
    return await billing.createPortalSession({ tenant, returnUrl });
  } catch (err) {
    if (err instanceof billing.BillingError) throw new ShopifyBillingError(err.code, err.message);
    throw err;
  }
}

// The actual add-on-status-sync policy — the add-on equivalent of billing.js's own
// applyWebhookEvent, called from the same webhook route (server/routes/platform.js) right after
// it. Only ever acts on a subscription explicitly tagged kind: 'shopify_addon'; anything else
// (including a plan subscription event, or one with no kind at all) is left alone — that's
// billing.js's own job. Unlike the plan subscription, there's no "fall back to a default" on
// cancellation: the tenant_addons row's status just reflects Stripe's own status string, and
// isShopifySyncActive() above is what actually decides whether the feature is still available.
async function applyWebhookEvent(event) {
  const obj = event.data && event.data.object;
  if (!obj || !obj.metadata || obj.metadata.kind !== ADDON_KEY) return;

  if (event.type === 'customer.subscription.created' || event.type === 'customer.subscription.updated') {
    const tenantId = obj.metadata.tenantId;
    if (!tenantId) { console.error(`Shopify addon webhook: subscription ${obj.id} has no tenantId in metadata`); return; }
    controlDb.upsertTenantAddon(tenantId, ADDON_KEY, { stripeSubscriptionId: obj.id, status: obj.status });
    return;
  }

  if (event.type === 'customer.subscription.deleted') {
    const tenantId = obj.metadata.tenantId;
    if (!tenantId) { console.error(`Shopify addon webhook: subscription ${obj.id} has no tenantId in metadata`); return; }
    controlDb.upsertTenantAddon(tenantId, ADDON_KEY, { stripeSubscriptionId: obj.id, status: 'canceled' });
  }
}

module.exports = {
  ADDON_KEY, isShopifyAddonConfigured, isShopifySyncActive,
  createAddonCheckoutSession, createAddonPortalSession, applyWebhookEvent, ShopifyBillingError,
};
