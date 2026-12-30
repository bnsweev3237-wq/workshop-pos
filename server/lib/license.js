const { getSetting, setSetting } = require('./settings');
const { isMultiTenant } = require('../mode');

// Licensing for the self-hosted (desktop/VPS) "Stand Alone" product — see licensing/README.md
// for the server side of this. Still inert for every install that's never set
// LICENSE_SERVER_URL (the desktop app and every existing deploy, by default): with no key
// and/or no server configured, every check below resolves "allowed" exactly like the app
// behaved before any of this existed. Only once an operator deliberately configures
// LICENSE_SERVER_URL (necessary to phone home at all) does isLicenseActive() below start
// actually blocking anything — see server/index.js's createSingleTenantApp().
//
// This whole phone-home scheme is for SELF-HOSTED installs checking in with the vendor's own
// licensing/ service (a separate thing the vendor runs, not shipped to customers). In
// multi-tenant mode there's nothing to phone home for — the tenant and its plan both already
// live in this same process's control-plane database — so getLicenseStatus() takes a
// completely different, synchronous path below. hasFeature()/checkUsageCap()/requireFeature()
// are unchanged either way: every call site (e.g. requireFeature('consignment') in
// routes/consignment.js) keeps working without modification.
const LICENSE_SERVER_URL = process.env.LICENSE_SERVER_URL || '';
const GRACE_MS = 30 * 24 * 60 * 60 * 1000; // how long a cached license stays valid with no successful recheck
const CHECK_TIMEOUT_MS = 10_000;

function getLicenseKey() {
  return getSetting('licenseKey', '');
}

function setLicenseKey(key) {
  setSetting('licenseKey', String(key || '').trim());
  // A new key invalidates whatever was cached under the old one — rather than show stale
  // tier/flags from a previous key until the next scheduled check, go back to "unchecked"
  // immediately; the caller (the route) always triggers an immediate checkLicense() right
  // after this, so this window is normally invisible.
  setSetting('licenseCache', '');
  setSetting('licenseLastGoodAt', '');
}

function clearLicense() {
  setSetting('licenseKey', '');
  setSetting('licenseCache', '');
  setSetting('licenseLastGoodAt', '');
}

function getCachedResult() {
  const raw = getSetting('licenseCache', '');
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Multi-tenant mode's entitlement source: the current request's tenant (resolved from
// AsyncLocalStorage, the same context the db Proxy reads — see server/tenancy/context.js and
// server/db/index.js), read fresh from the control db on every call so an operator's plan
// change (scripts/tenant-admin.js set-plan) takes effect on the very next request, no caching
// or re-check needed. Shaped to match the self-hosted path's return value exactly, so every
// caller (hasFeature, checkUsageCap, the Settings UI) works unmodified either way.
function getMultiTenantLicenseStatus() {
  const { tenantContext } = require('../tenancy/context');
  const store = tenantContext.getStore();
  if (!store) {
    // No tenant context (e.g. a background job not run through pool.withTenant, or the
    // platform host) — nothing to be entitled to; default-deny rather than default-allow,
    // since "no tenant" is never a legitimate state to grant tenant-scoped features in.
    return { configured: true, status: 'no_tenant', tier: '', featureFlags: {}, usageCaps: {}, licensedTo: '', checkedAt: Date.now(), lastGoodAt: Date.now(), degraded: true };
  }
  const { getTenantById } = require('../control/db');
  const { resolveEntitlements } = require('./plans');
  const tenant = getTenantById(store.tenantId);
  if (!tenant || tenant.status !== 'active') {
    return { configured: true, status: tenant ? tenant.status : 'unknown', tier: '', featureFlags: {}, usageCaps: {}, licensedTo: '', checkedAt: Date.now(), lastGoodAt: Date.now(), degraded: true };
  }
  const { featureFlags, usageCaps } = resolveEntitlements(tenant);
  return { configured: true, status: 'active', tier: tenant.plan, featureFlags, usageCaps, licensedTo: tenant.business_name, checkedAt: Date.now(), lastGoodAt: Date.now(), degraded: false };
}

// The one function routes/UI actually read. Normalizes "no key", "never checked yet", "a
// cached result that's aged past the grace window", etc. into one shape so callers don't
// each have to reconstruct this logic.
function getLicenseStatus() {
  if (isMultiTenant) return getMultiTenantLicenseStatus();
  const key = getLicenseKey();
  if (!key) {
    return { configured: false, status: 'unlicensed', tier: '', featureFlags: {}, usageCaps: {}, licensedTo: '', checkedAt: null, lastGoodAt: null, degraded: false };
  }
  const cached = getCachedResult();
  const lastGoodAtRaw = getSetting('licenseLastGoodAt', '');
  const lastGoodAt = lastGoodAtRaw ? Number(lastGoodAtRaw) : null;
  if (!cached) {
    return { configured: true, status: 'unchecked', tier: '', featureFlags: {}, usageCaps: {}, licensedTo: '', checkedAt: null, lastGoodAt: null, degraded: false };
  }
  const degraded = cached.status === 'active' && !!lastGoodAt && (Date.now() - lastGoodAt) > GRACE_MS;
  return { configured: true, ...cached, lastGoodAt, degraded };
}

// Shared by the daily scheduler and the "Check now" button — same check either way. Resolves
// successfully even when there's nothing to check (no key, or no server configured) since
// that's this app's normal, supported state today, not a failure.
async function checkLicense() {
  if (isMultiTenant) return getLicenseStatus(); // nothing to phone home for — see getMultiTenantLicenseStatus above
  const key = getLicenseKey();
  if (!key) return getLicenseStatus();
  if (!LICENSE_SERVER_URL) return getLicenseStatus();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  try {
    const res = await fetch(`${LICENSE_SERVER_URL.replace(/\/+$/, '')}/api/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
      signal: controller.signal,
    });
    if (res.status === 404) {
      // An authoritative "this key doesn't exist" — distinct from a network failure, so it's
      // not covered by the grace period; it takes effect immediately.
      setSetting('licenseCache', JSON.stringify({ status: 'invalid_key', tier: '', featureFlags: {}, usageCaps: {}, licensedTo: '', checkedAt: Date.now() }));
      return getLicenseStatus();
    }
    if (!res.ok) throw new Error(`license server returned ${res.status}`);
    const body = await res.json();
    setSetting('licenseCache', JSON.stringify({
      status: body.status, tier: body.tier || '', featureFlags: body.featureFlags || {},
      usageCaps: body.usageCaps || {}, licensedTo: body.licensedTo || '', checkedAt: Date.now(),
    }));
    setSetting('licenseLastGoodAt', String(Date.now()));
    return getLicenseStatus();
  } catch {
    // Unreachable, timed out, bad response — keep whatever was last cached as-is (don't
    // overwrite good data with nothing) and let the grace period in getLicenseStatus() decide
    // whether that's still good enough to keep running on.
    return getLicenseStatus();
  } finally {
    clearTimeout(timer);
  }
}

// Default-allow when unlicensed (today's behavior, unchanged), default-deny for an explicitly
// restricted or degraded license, and otherwise an explicit allow-list — a flag not mentioned
// in the license's featureFlags is treated as not included, not as included-by-omission.
function hasFeature(flagName) {
  const s = getLicenseStatus();
  if (!s.configured) return true;
  if (s.status === 'invalid_key' || s.status === 'suspended' || s.status === 'revoked') return false;
  if (s.degraded) return false;
  return !!s.featureFlags[flagName];
}

// limit is null for "unlimited" (or unlicensed). ok is whether currentCount still has room.
function checkUsageCap(capName, currentCount) {
  const s = getLicenseStatus();
  if (!s.configured) return { ok: true, limit: null };
  if (s.status === 'invalid_key' || s.status === 'suspended' || s.status === 'revoked' || s.degraded) {
    return { ok: false, limit: 0, reason: 'license_restricted' };
  }
  const limit = s.usageCaps[capName];
  if (limit == null) return { ok: true, limit: null };
  return { ok: currentCount < limit, limit };
}

// Same idea as checkUsageCap, but for a per-role seat count (server/lib/plans.js's
// staffAccountsByRole) rather than a single flat number — a role missing from the map (or
// capped at 0) can't be created at all on this plan, which a bare "limit == null means
// unlimited" read of checkUsageCap would get backwards for an unlicensed/default-allow
// install, so this stays a separate function instead of overloading that one.
function checkRoleSeatCap(role, currentCountForRole) {
  const s = getLicenseStatus();
  if (!s.configured) return { ok: true, limit: null };
  if (s.status === 'invalid_key' || s.status === 'suspended' || s.status === 'revoked' || s.degraded) {
    return { ok: false, limit: 0, reason: 'license_restricted' };
  }
  const byRole = s.usageCaps.staffAccountsByRole;
  if (byRole == null) return { ok: true, limit: null };
  const limit = byRole[role] || 0;
  return { ok: currentCountForRole < limit, limit };
}

function requireFeature(flagName) {
  return (req, res, next) => {
    if (hasFeature(flagName)) return next();
    res.status(403).json({ error: 'feature_not_licensed', feature: flagName });
  };
}

// Whether this install is currently allowed to run at all — a different, stricter question
// than hasFeature()/checkUsageCap() above, which only ever gate individual features/caps and
// default-allow when unconfigured. This is the "Stand Alone" product gate itself: opt-in per
// deploy (only once LICENSE_SERVER_URL is set — see the file header), so an install that's
// never touched this system is never affected, same as before this existed. Multi-tenant mode
// has nothing to enforce here (a tenant's own status/plan already governs access).
function isLicenseActive() {
  if (isMultiTenant) return true;
  if (!LICENSE_SERVER_URL) return true;
  const s = getLicenseStatus();
  return s.status === 'active' && !s.degraded;
}

// The actual gate — mounted once, early, in server/index.js's createSingleTenantApp(), ahead
// of every tenant-scoped route. Three prefixes stay reachable even while blocked: /api/meta
// (public, unauthenticated — never reaches here in practice since it's mounted even earlier,
// but harmless to exempt too), /api/auth (so there's still a way to log in and see this),
// and /api/license (so the one logged-in admin can actually enter/check a key to unblock
// everything else — requireAdmin inside that router is still what gates who can use it).
// Static files and the SPA shell are never touched (this only runs for /api/* requests) so the
// frontend can always render its own "license required" screen instead of a blank page.
function requireLicenseForApi(req, res, next) {
  if (!req.path.startsWith('/api/')) return next();
  if (req.path.startsWith('/api/meta') || req.path.startsWith('/api/auth') || req.path.startsWith('/api/license')) return next();
  if (isLicenseActive()) return next();
  res.status(403).json({ error: 'license_required', message: 'This installation needs a valid license key to continue — an admin can enter one in Settings → License.' });
}

// Runs once a day, same pattern as scheduleDailyBackups/scheduleDailyLowStockCheck — fires
// shortly after boot, then every 24h. Always scheduled regardless of whether a key is set;
// checkLicense() itself is the no-op when there's nothing to check.
function scheduleDailyLicenseCheck() {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const FIRST_RUN_DELAY_MS = 2 * 60 * 1000;
  setTimeout(function fire() {
    checkLicense().catch((err) => console.error('Scheduled license check error:', err));
    setInterval(() => checkLicense().catch((err) => console.error('Scheduled license check error:', err)), DAY_MS);
  }, FIRST_RUN_DELAY_MS);
}

module.exports = {
  getLicenseKey, setLicenseKey, clearLicense, getLicenseStatus, checkLicense,
  hasFeature, checkUsageCap, checkRoleSeatCap, requireFeature, scheduleDailyLicenseCheck,
  isLicenseActive, requireLicenseForApi,
};
