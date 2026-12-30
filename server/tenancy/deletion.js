// The automated side of the Terms/Privacy pages' promise ("we keep your data for 30 days after
// your shop closes, then delete it"): working out which tenants are past that window, and
// actually deleting one once a platform admin confirms (see server/routes/platformAdmin.js's
// POST /tenants/:id/delete) — nothing here deletes anything on its own. "Closed" specifically
// means a canceled-like Stripe subscription (tenants.canceled_at — set by
// server/lib/billing.js#applyWebhookEvent), not an admin-suspended tenant, which is a separate,
// reversible, unrelated state.
const fs = require('fs');
const path = require('path');
const controlDb = require('../control/db');
const pool = require('./pool');

const DELETION_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

class DeletionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Everything whose cancellation clock has run out and hasn't been dealt with yet — the admin
// console's review queue. Recomputed fresh on every call (no separate "flagged" state to drift
// out of sync with canceled_at), so a tenant drops off this list the moment it's reactivated,
// no cleanup step needed.
function listPendingDeletions(now = Date.now()) {
  return controlDb.listTenantsPendingDeletion(now - DELETION_GRACE_MS).map((t) => ({
    id: t.id, slug: t.slug, businessName: t.business_name,
    canceledAt: t.canceled_at, daysSinceCanceled: Math.floor((now - t.canceled_at) / (24 * 60 * 60 * 1000)),
  }));
}

// True once a tenant has been canceled-like for at least DELETION_GRACE_MS — the one check that
// actually gates deleteTenantPermanently below, independent of whatever a caller claims.
function isEligibleForDeletion(tenant, now = Date.now()) {
  return !!tenant && tenant.status !== 'deleted' && !!tenant.canceled_at && tenant.canceled_at <= now - DELETION_GRACE_MS;
}

// The one function that actually destroys a tenant's data. Re-checks eligibility itself —
// never trusts a caller's own judgment that 30 days have passed — so even a route bug or a bad
// tenant id can't turn this into "delete whichever tenant I was told to." Order matters: status
// flips to 'deleted' (blocking every new request — see resolveTenant.js) before the connection
// closes and the files go, so nothing can be mid-write when the directory disappears.
async function deleteTenantPermanently(tenantId, { actor } = {}) {
  const tenant = controlDb.getTenantById(tenantId);
  if (!tenant) throw new DeletionError('not_found', 'No tenant with that id.');
  if (!isEligibleForDeletion(tenant)) {
    throw new DeletionError('not_eligible', 'This tenant hasn\u2019t had a canceled subscription for 30 days yet \u2014 can\u2019t delete it.');
  }
  controlDb.updateTenantStatus(tenantId, 'deleted');
  pool.closeTenant(tenantId);
  const dir = path.dirname(pool.dbPathFor(tenantId));
  try { fs.rmSync(dir, { recursive: true, force: true }); }
  catch (err) {
    // The row is already marked 'deleted' (so the tenant is unreachable either way) — log it
    // rather than leave the caller thinking nothing happened, but don't crash the request over
    // a filesystem error on what's already an inert tenant.
    console.error(`Failed to remove data directory for deleted tenant ${tenant.slug} (${tenantId}):`, err.message);
  }
  controlDb.addAuditLog(tenantId, actor || null, 'tenant_deleted_permanently', {
    slug: tenant.slug, businessName: tenant.business_name, canceledAt: tenant.canceled_at,
  });
}

module.exports = { DELETION_GRACE_MS, DeletionError, listPendingDeletions, isEligibleForDeletion, deleteTenantPermanently };
