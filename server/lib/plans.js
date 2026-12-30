// Plan content for multi-tenant mode — what each named plan includes. No self-serve purchase
// path for a tenant to change its own plan beyond Stripe Checkout (server/lib/billing.js); an
// operator can also assign one directly (scripts/tenant-admin.js set-plan). This is what
// server/lib/license.js reads from in multi-tenant mode, behind the same
// hasFeature()/checkUsageCap()/requireFeature() call sites every route already uses.
//
// usageCaps keys read by server/lib/license.js#checkUsageCap, called with a tenant's current
// count of whatever the cap is on — a key simply absent from a plan's usageCaps means
// unlimited (checkUsageCap treats a missing/null limit as always-ok).
//
// staffAccountsByRole replaces a single flat "how many staff accounts total" cap with a cap
// per role (server/middleware/auth.js's ROLES: admin/manager/lead/cashier) — Pro and Cosigner
// both need to say "1 admin AND 1 manager AND 2 cashiers", not just "4 accounts total", so
// server/routes/auth.js's POST /users and POST /users/:id/role check the target role's own
// count against staffAccountsByRole[role], not a combined total. A role absent from the map
// (or present with 0) means that role can't be created on this plan at all — see 'lead' below,
// which only exists on Cosigner; an admin/manager/cashier count is always present (even if 0)
// so an unlimited plan still doesn't accidentally grant an unlisted role.
const PLANS = {
  trial: {
    featureFlags: { sell: true, customOrders: true, consignment: true },
    usageCaps: { staffAccountsByRole: { admin: 1, manager: 0, lead: 0, cashier: 0 } },
  },
  basic: {
    // "Materials and Items only, manual inventory, no sales" — Sell, Custom Orders and
    // Consignment (anything that ends in a recorded sale) are all off; Materials/Items/
    // Calculator/Reports stay on since they're not feature-flagged, just capped below.
    featureFlags: { sell: false, customOrders: false, consignment: false },
    usageCaps: { items: 150, materials: 400, staffAccountsByRole: { admin: 1, manager: 0, lead: 0, cashier: 0 } },
  },
  pro: {
    featureFlags: { sell: true, customOrders: true, consignment: false },
    usageCaps: { staffAccountsByRole: { admin: 1, manager: 1, lead: 0, cashier: 2 } },
  },
  // cosigner: the "everything" tier, with per-tenant seat overrides expected on top of these
  // defaults (feature_flags_override_json / usage_caps_override_json — see resolveEntitlements
  // below and the admin console's "Extra seats" editor) for a customer who's bought more
  // accounts than the plan default. The lead role only ever exists on this plan or above.
  cosigner: {
    featureFlags: { sell: true, customOrders: true, consignment: true },
    usageCaps: { staffAccountsByRole: { admin: 2, manager: 2, lead: 2, cashier: 5 } },
  },
};

// Unknown plan name (e.g. a row written by an older version of this file) falls back to the
// most restrictive shape rather than throwing — a request should get "no extra features", not
// a 500, if a tenant's plan string doesn't match anything defined here.
function planContent(planName) {
  return PLANS[planName] || { featureFlags: {}, usageCaps: { staffAccountsByRole: { admin: 1, manager: 0, lead: 0, cashier: 0 } } };
}

// A tenant row's nullable override columns (server/control/schema.sql) layer on top of its
// plan's defaults — e.g. a one-off seat grant without changing its plan. staffAccountsByRole
// is merged key-by-key (an override of just { cashier: 7 } doesn't wipe out the plan's admin/
// manager/lead numbers), everything else replaces wholesale same as before.
function resolveEntitlements(tenant) {
  const base = planContent(tenant.plan);
  let flagOverrides = {}, capOverrides = {};
  try { if (tenant.feature_flags_override_json) flagOverrides = JSON.parse(tenant.feature_flags_override_json); } catch { /* ignore malformed override */ }
  try { if (tenant.usage_caps_override_json) capOverrides = JSON.parse(tenant.usage_caps_override_json); } catch { /* ignore malformed override */ }
  const { staffAccountsByRole: roleCapOverride, ...otherCapOverrides } = capOverrides;
  return {
    featureFlags: { ...base.featureFlags, ...flagOverrides },
    usageCaps: {
      ...base.usageCaps,
      ...otherCapOverrides,
      staffAccountsByRole: { ...(base.usageCaps.staffAccountsByRole || {}), ...(roleCapOverride || {}) },
    },
  };
}

module.exports = { PLANS, planContent, resolveEntitlements };
