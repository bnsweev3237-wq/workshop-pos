// Automatic lifecycle for a trial that never converts — no admin review step, unlike
// server/tenancy/deletion.js's Stripe-cancellation queue: a trial that goes nowhere is low-
// stakes and high-volume, so a human looking at every one of them would defeat the point.
// A tenant with canceled_at set has (or had) a real subscription — that's deletion.js's
// territory, not this one — so everything here only ever touches plan='trial' && canceled_at
// IS NULL tenants (server/control/db.js's listTrialTenantsForAutoDisable/AutoDelete).
const controlDb = require('../control/db');
const { wipeTenantData } = require('./deletion');

const TRIAL_DISABLE_MS = 30 * 24 * 60 * 60 * 1000;
const TRIAL_DELETE_MS = 45 * 24 * 60 * 60 * 1000;
const TRIAL_EMAIL_BLOCK_MS = 2 * 365 * 24 * 60 * 60 * 1000;

// Blocks a brand-new signup with the same email as a trial this sweep already deleted for
// never converting, for 2 years — see server/tenancy/provision.js. Does not block someone
// who converted, or whose tenant was removed some other way (the audit action name is
// specific to this flow), so a legitimate repeat customer is never caught by this.
function emailBlockedFromNewTrial(email, now = Date.now()) {
  return controlDb.hasRecentTrialExpiryBlock(email, now - TRIAL_EMAIL_BLOCK_MS);
}

// Runs once a day (see scheduleTrialLifecycleSweep in server/tenancy/scheduler.js). Disables
// first, deletes second, same order a tenant would actually experience them in — a tenant
// already past 45 days gets both steps applied in the same run rather than waiting for a
// separate disable pass first.
async function runTrialLifecycleSweep(now = Date.now()) {
  const toDisable = controlDb.listTrialTenantsForAutoDisable(now - TRIAL_DISABLE_MS);
  for (const t of toDisable) {
    controlDb.updateTenantStatus(t.id, 'suspended');
    controlDb.addAuditLog(t.id, null, 'trial_expired_disabled', {
      slug: t.slug, businessName: t.business_name, daysSinceSignup: Math.floor((now - t.created_at) / (24 * 60 * 60 * 1000)),
    });
  }
  const toDelete = controlDb.listTrialTenantsForAutoDelete(now - TRIAL_DELETE_MS);
  for (const t of toDelete) {
    controlDb.updateTenantStatus(t.id, 'deleted');
    wipeTenantData(t);
    controlDb.addAuditLog(t.id, null, 'tenant_deleted_trial_expired', {
      slug: t.slug, businessName: t.business_name, createdAt: t.created_at,
    });
  }
  return { disabled: toDisable.length, deleted: toDelete.length };
}

module.exports = { TRIAL_DISABLE_MS, TRIAL_DELETE_MS, TRIAL_EMAIL_BLOCK_MS, emailBlockedFromNewTrial, runTrialLifecycleSweep };
