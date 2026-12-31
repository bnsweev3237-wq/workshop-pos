// Standalone test (no test framework in this repo) for the Shopify Sync add-on billing
// groundwork — mirrors server/routes/billing.test.js's hand-built-event approach but doesn't
// need a real HTTP server or Stripe signature verification, since this file's applyWebhookEvent
// is already a plain function taking an already-verified event object (same shape
// server/lib/billing.js's own applyWebhookEvent takes).
// Run with: node server/lib/shopifyBilling.test.js
const os = require('os');
const fs = require('fs');
const path = require('path');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-shopify-billing-test-'));
  process.env.CRAFTIUM_MODE = 'multi-tenant';
  process.env.CRAFTIUM_DATA_ROOT = dataDir;
  process.env.CRAFTIUM_SESSION_SECRET = 'x'.repeat(40);
  delete process.env.CRAFTIUM_STRIPE_SECRET_KEY;
  delete process.env.CRAFTIUM_STRIPE_PRICE_SHOPIFY_ADDON;

  const controlDb = require('../control/db');
  const billing = require('./billing');
  const shopifyBilling = require('./shopifyBilling');

  // ---- Unconfigured (the real state of every install today — no Stripe account connected) ----
  assert(!shopifyBilling.isShopifyAddonConfigured(), 'unconfigured with no Stripe secret key or addon price set at all');
  try {
    await shopifyBilling.createAddonCheckoutSession({ tenant: { id: 't1' }, successUrl: 'x', cancelUrl: 'y' });
    assert(false, 'createAddonCheckoutSession should have thrown when unconfigured');
  } catch (err) {
    assert(err instanceof shopifyBilling.ShopifyBillingError && err.code === 'not_configured', 'createAddonCheckoutSession throws not_configured when unconfigured, rather than erroring some other way');
  }
  try {
    await shopifyBilling.createAddonPortalSession({ tenant: { id: 't1' }, returnUrl: 'x' });
    assert(false, 'createAddonPortalSession should have thrown when unconfigured');
  } catch (err) {
    assert(err instanceof shopifyBilling.ShopifyBillingError && !(err instanceof billing.BillingError), 'createAddonPortalSession normalizes billing.js\'s own BillingError into this module\'s ShopifyBillingError, so a caller only ever catches one class from this file');
  }

  const tenantId = controlDb.newTenantId();
  controlDb.insertTenant({
    id: tenantId, slug: 'addon-test-shop', business_name: 'Addon Test Shop', status: 'active', plan: 'pro',
    feature_flags_override_json: null, usage_caps_override_json: null, owner_contact: null,
    owner_email: 'owner@example.com', email_verified_at: Date.now(), email_verify_token: null, email_verify_expires_at: null,
    created_at: Date.now(), updated_at: Date.now(),
  });
  assert(!shopifyBilling.isShopifySyncActive(tenantId), 'a tenant with no tenant_addons row at all is not treated as having Shopify Sync active');

  // ---- An add-on subscription event (kind: 'shopify_addon') activates the add-on, and ONLY
  // the add-on — never touches the tenant's own plan or its plan-subscription columns. ----
  const addonSub = { id: 'sub_addon_1', customer: 'cus_whatever', status: 'active', metadata: { tenantId, kind: shopifyBilling.ADDON_KEY } };
  await shopifyBilling.applyWebhookEvent({ type: 'customer.subscription.created', data: { object: addonSub } });
  assert(shopifyBilling.isShopifySyncActive(tenantId), 'an active shopify_addon subscription event turns Shopify Sync on for that tenant');
  const tenantAfterAddon = controlDb.getTenantById(tenantId);
  assert(tenantAfterAddon.plan === 'pro', 'the tenant\'s plan is completely untouched by an add-on subscription event');
  assert(tenantAfterAddon.stripe_subscription_id === null, 'the tenant\'s own (plan) stripe_subscription_id column is never written by an add-on event');

  // ---- billing.js's own applyWebhookEvent must ignore this same add-on event rather than
  // misreading it as a plan-subscription change (the bug this metadata.kind guard exists to
  // prevent) ----
  await billing.applyWebhookEvent({ type: 'customer.subscription.created', data: { object: addonSub } });
  const tenantAfterPlanHandler = controlDb.getTenantById(tenantId);
  assert(tenantAfterPlanHandler.stripe_subscription_id === null, 'billing.js#applyWebhookEvent ignores a shopify_addon-tagged event instead of overwriting the tenant\'s plan-subscription columns with the add-on\'s subscription id');
  assert(tenantAfterPlanHandler.plan === 'pro', 'billing.js#applyWebhookEvent leaves the plan itself alone for an add-on event');

  // ---- Cancellation turns the add-on off ----
  await shopifyBilling.applyWebhookEvent({ type: 'customer.subscription.deleted', data: { object: addonSub } });
  assert(!shopifyBilling.isShopifySyncActive(tenantId), 'a canceled add-on subscription event turns Shopify Sync back off for that tenant');

  // ---- A plan-subscription event (kind: 'plan', or no kind at all — an older subscription)
  // must NOT be picked up by shopifyBilling's own applyWebhookEvent ----
  const planSub = { id: 'sub_plan_1', customer: 'cus_whatever', status: 'active', metadata: { tenantId, kind: 'plan' } };
  await shopifyBilling.applyWebhookEvent({ type: 'customer.subscription.created', data: { object: planSub } });
  assert(!shopifyBilling.isShopifySyncActive(tenantId), 'a plan-kind subscription event is ignored by shopifyBilling\'s own applyWebhookEvent, not mistaken for an add-on activation');

  if (failures > 0) { console.error(`\n${failures} assertion(s) failed.`); process.exit(1); }
  console.log('\nAll assertions passed.');
}

main();
