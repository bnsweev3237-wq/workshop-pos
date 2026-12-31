// The control-plane database itself — a single, ordinary (non-Proxied) better-sqlite3
// connection, same pattern as the old single-tenant db/index.js. It's never routed through the
// per-request tenant Proxy: control-plane code always knows exactly which db it means.
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { uid } = require('../lib/ids');
const { DATA_ROOT } = require('../tenancy/pool');

const CONTROL_DB_PATH = path.join(DATA_ROOT, 'control.db');

let db = null;
function getControlDb() {
  if (db) return db;
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  db = new Database(CONTROL_DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schema);
  migrate(db);
  return db;
}

// schema.sql's CREATE TABLE IF NOT EXISTS only covers a brand-new control.db — an
// already-deployed one (real tenants already in it) needs these added in place, same
// ensureColumn pattern server/db/migrate.js uses for per-tenant databases.
function migrate(cdb) {
  function ensureColumn(table, column, definition) {
    const cols = cdb.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      cdb.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }
  ensureColumn('tenants', 'owner_email', 'TEXT');
  ensureColumn('tenants', 'email_verified_at', 'INTEGER');
  ensureColumn('tenants', 'email_verify_token', 'TEXT');
  ensureColumn('tenants', 'email_verify_expires_at', 'INTEGER');
  ensureColumn('tenants', 'stripe_customer_id', 'TEXT');
  ensureColumn('tenants', 'stripe_subscription_id', 'TEXT');
  ensureColumn('tenants', 'stripe_subscription_status', 'TEXT');
  ensureColumn('tenants', 'canceled_at', 'INTEGER');
}

function newTenantId() {
  // t_ prefix + a uid with its hyphens stripped, so it always satisfies tenancy/pool.js's
  // ID_RE (used to build a filesystem path) without that regex needing to special-case uid()'s
  // own format.
  return 't_' + uid().replace(/-/g, '');
}

function getTenantBySlug(slug) {
  return getControlDb().prepare('SELECT * FROM tenants WHERE slug = ? COLLATE NOCASE').get(slug);
}
function getTenantById(id) {
  return getControlDb().prepare('SELECT * FROM tenants WHERE id = ?').get(id);
}
function listTenants({ status } = {}) {
  const cdb = getControlDb();
  if (status) return cdb.prepare('SELECT * FROM tenants WHERE status = ? ORDER BY created_at').all(status);
  return cdb.prepare('SELECT * FROM tenants ORDER BY created_at').all();
}
function insertTenant(row) {
  getControlDb().prepare(`
    INSERT INTO tenants (
      id, slug, business_name, status, plan, owner_email,
      email_verified_at, email_verify_token, email_verify_expires_at,
      created_at, updated_at
    )
    VALUES (
      @id, @slug, @business_name, @status, @plan, @owner_email,
      @email_verified_at, @email_verify_token, @email_verify_expires_at,
      @created_at, @updated_at
    )
  `).run({
    email_verified_at: null, email_verify_token: null, email_verify_expires_at: null,
    ...row,
  });
}
function updateTenantStatus(id, status) {
  getControlDb().prepare('UPDATE tenants SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id);
}
function updateTenantPlan(id, plan) {
  getControlDb().prepare('UPDATE tenants SET plan = ?, updated_at = ? WHERE id = ?').run(plan, Date.now(), id);
}
function deleteTenantRow(id) {
  getControlDb().prepare('DELETE FROM tenants WHERE id = ?').run(id);
}
// Mints/replaces the one active verification link for a tenant — resending (server/routes/
// auth.js's POST /resend-verification) calls this again, which invalidates whatever token
// existed before (there's only ever one column to hold it).
function setTenantEmailVerification(id, token, expiresAt) {
  getControlDb().prepare('UPDATE tenants SET email_verify_token = ?, email_verify_expires_at = ? WHERE id = ?').run(token, expiresAt, id);
}
function markTenantEmailVerified(id) {
  getControlDb().prepare('UPDATE tenants SET email_verified_at = ?, email_verify_token = NULL, email_verify_expires_at = NULL, updated_at = ? WHERE id = ?')
    .run(Date.now(), Date.now(), id);
}
// ---- Stripe billing (server/lib/billing.js) ----
function getTenantByStripeCustomerId(customerId) {
  return getControlDb().prepare('SELECT * FROM tenants WHERE stripe_customer_id = ?').get(customerId);
}
function setTenantStripeCustomer(id, customerId) {
  getControlDb().prepare('UPDATE tenants SET stripe_customer_id = ?, updated_at = ? WHERE id = ?').run(customerId, Date.now(), id);
}
// Called from the webhook handler once a subscription's status/price is known — plan is
// whatever billing.js resolved the current price to (falling back to the tenant's existing
// plan when the subscription doesn't map to a known one, e.g. mid-downgrade-grace), status is
// Stripe's own subscription status string, stored as-is for display.
// canceledAt follows whatever server/lib/billing.js#applyWebhookEvent worked out: a timestamp
// the moment a subscription first goes canceled-like, null the moment it's back in good
// standing, or left as the tenant's existing value in between (still canceled, or never was).
function updateTenantSubscription(id, { subscriptionId, status, plan, canceledAt }) {
  getControlDb().prepare('UPDATE tenants SET stripe_subscription_id = ?, stripe_subscription_status = ?, plan = ?, canceled_at = ?, updated_at = ? WHERE id = ?')
    .run(subscriptionId, status, plan, canceledAt, Date.now(), id);
}
// Testing/support convenience, and used by server/routes/billing.test.js to simulate a
// cancellation that happened 30+ days ago without actually waiting — real traffic only ever
// reaches this indirectly, through updateTenantSubscription above.
function setTenantCanceledAt(id, canceledAt) {
  getControlDb().prepare('UPDATE tenants SET canceled_at = ?, updated_at = ? WHERE id = ?').run(canceledAt, Date.now(), id);
}
// Tenants whose Stripe subscription has been canceled-like since before cutoffMs — the
// server/tenancy/deletion.js review queue. Excludes anything already deleted so a tenant
// doesn't linger in the list forever after being cleaned up.
function listTenantsPendingDeletion(cutoffMs) {
  return getControlDb().prepare(`
    SELECT * FROM tenants
    WHERE canceled_at IS NOT NULL AND canceled_at <= ? AND status != 'deleted'
    ORDER BY canceled_at
  `).all(cutoffMs);
}
// Trial tenants that have never had a real subscription (canceled_at IS NULL distinguishes
// this from a tenant that subscribed, canceled, and fell back to the trial plan — that one's
// governed by listTenantsPendingDeletion above instead) and are old enough for
// server/tenancy/trialLifecycle.js's automatic 30-day disable / 45-day delete.
function listTrialTenantsForAutoDisable(cutoffCreatedAt) {
  return getControlDb().prepare(`
    SELECT * FROM tenants
    WHERE plan = 'trial' AND status = 'active' AND canceled_at IS NULL AND created_at <= ?
  `).all(cutoffCreatedAt);
}
function listTrialTenantsForAutoDelete(cutoffCreatedAt) {
  return getControlDb().prepare(`
    SELECT * FROM tenants
    WHERE plan = 'trial' AND status != 'deleted' AND canceled_at IS NULL AND created_at <= ?
  `).all(cutoffCreatedAt);
}
// The 2-year "no new trial with this email" block (server/tenancy/trialLifecycle.js) — keyed
// off the audit_log entry the auto-delete sweep leaves behind, joined back to the (still-
// surviving, just status='deleted') control-plane row for its owner_email, rather than a
// separate table: the tenant row already outlives its own data directory being wiped, so
// there's nowhere else this needs to live. A tenant that converted (or was deleted some other
// way, e.g. the admin-reviewed cancellation queue) never gets this action logged, so it never
// blocks a legitimate second signup.
function hasRecentTrialExpiryBlock(email, cutoffAt) {
  if (!email) return false;
  const row = getControlDb().prepare(`
    SELECT 1 FROM audit_log a JOIN tenants t ON t.id = a.tenant_id
    WHERE a.action = 'tenant_deleted_trial_expired' AND a.at >= ? AND lower(t.owner_email) = lower(?)
    LIMIT 1
  `).get(cutoffAt, email);
  return !!row;
}
function addAuditLog(tenantId, actor, action, detail) {
  getControlDb().prepare('INSERT INTO audit_log (id, tenant_id, actor, action, detail_json, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(uid(), tenantId, actor || null, action, detail ? JSON.stringify(detail) : null, Date.now());
}

// ---- Platform settings (currently just outgoing mail config — server/lib/platformMail.js) —
// same key/value shape as server/lib/settings.js, just at the control-plane level. ----
function getPlatformSetting(key, fallback) {
  const row = getControlDb().prepare('SELECT value FROM platform_settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}
function setPlatformSetting(key, value) {
  getControlDb().prepare('INSERT INTO platform_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

// ---- Platform staff accounts (server/lib/platformUsers.js inserts rows; these just read/manage) ----
function getPlatformUserByUsername(username) {
  return getControlDb().prepare('SELECT * FROM platform_users WHERE username = ? COLLATE NOCASE').get(username);
}
function listPlatformUsers() {
  return getControlDb().prepare('SELECT id, username, role, created_at FROM platform_users ORDER BY created_at').all();
}
function deletePlatformUserRow(id) {
  return getControlDb().prepare('DELETE FROM platform_users WHERE id = ?').run(id);
}

// ---- Support sessions (the impersonation mechanism — see server/routes/auth.js's
// /impersonate/:token consume route and server/routes/platformAdmin.js's mint route) ----
function insertSupportSession(row) {
  getControlDb().prepare(`
    INSERT INTO support_sessions (id, tenant_id, platform_user_id, created_at, expires_at)
    VALUES (@id, @tenant_id, @platform_user_id, @created_at, @expires_at)
  `).run(row);
}
function getSupportSession(id) {
  return getControlDb().prepare('SELECT * FROM support_sessions WHERE id = ?').get(id);
}
function markSupportSessionConsumed(id, consumedAt = Date.now()) {
  getControlDb().prepare('UPDATE support_sessions SET consumed_at = ? WHERE id = ?').run(consumedAt, id);
}
// The "while a support session is active" banner — a safety cap (maxAgeMs) treats a consumed
// session as ended once it's old enough even if nobody explicitly ended it, so a forgotten tab
// doesn't show the banner forever.
function getActiveSupportSessionForTenant(tenantId, maxAgeMs) {
  return getControlDb().prepare(`
    SELECT * FROM support_sessions
    WHERE tenant_id = ? AND consumed_at IS NOT NULL AND ended_at IS NULL AND consumed_at > ?
    ORDER BY consumed_at DESC LIMIT 1
  `).get(tenantId, Date.now() - maxAgeMs);
}
// Either side (the support agent's own session, or the tenant's real admin) can end it —
// neither needs to know the token id, just which tenant they're on.
function endActiveSupportSessionForTenant(tenantId) {
  getControlDb().prepare('UPDATE support_sessions SET ended_at = ? WHERE tenant_id = ? AND consumed_at IS NOT NULL AND ended_at IS NULL')
    .run(Date.now(), tenantId);
}

// ---- Premium add-ons (server/lib/shopifyBilling.js and friends) — one row per
// tenant/addon_key, independent of the tenant's own plan subscription (server/lib/billing.js). ----
function getTenantAddon(tenantId, addonKey) {
  return getControlDb().prepare('SELECT * FROM tenant_addons WHERE tenant_id = ? AND addon_key = ?').get(tenantId, addonKey);
}
function getTenantAddonByStripeSubscriptionId(subscriptionId) {
  return getControlDb().prepare('SELECT * FROM tenant_addons WHERE stripe_subscription_id = ?').get(subscriptionId);
}
// Upserts so the first checkout (no row yet) and every later webhook update (row already
// exists) go through the same call — same ON CONFLICT pattern as setPlatformSetting above.
function upsertTenantAddon(tenantId, addonKey, { stripeSubscriptionId, status }) {
  const now = Date.now();
  getControlDb().prepare(`
    INSERT INTO tenant_addons (tenant_id, addon_key, stripe_subscription_id, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id, addon_key) DO UPDATE SET
      stripe_subscription_id = excluded.stripe_subscription_id, status = excluded.status, updated_at = excluded.updated_at
  `).run(tenantId, addonKey, stripeSubscriptionId || null, status, now, now);
}

module.exports = {
  getControlDb, CONTROL_DB_PATH, newTenantId, getTenantBySlug, getTenantById, listTenants,
  insertTenant, updateTenantStatus, updateTenantPlan, deleteTenantRow, addAuditLog,
  setTenantEmailVerification, markTenantEmailVerified,
  getTenantByStripeCustomerId, setTenantStripeCustomer, updateTenantSubscription,
  setTenantCanceledAt, listTenantsPendingDeletion,
  listTrialTenantsForAutoDisable, listTrialTenantsForAutoDelete, hasRecentTrialExpiryBlock,
  getPlatformSetting, setPlatformSetting,
  getPlatformUserByUsername, listPlatformUsers, deletePlatformUserRow,
  insertSupportSession, getSupportSession, markSupportSessionConsumed,
  getActiveSupportSessionForTenant, endActiveSupportSessionForTenant,
  getTenantAddon, getTenantAddonByStripeSubscriptionId, upsertTenantAddon,
};
