// Standalone adversarial verification for hosted multi-tenant mode (no test framework in this
// repo — same pattern as features.smoke.test.js, boot the real server in-process and hit real
// HTTP). This is the actual deliverable for "multi-tenancy built and verified working": the
// goal is to make a tenant-isolation bug loud, not to confirm the feature exists.
// Run with: node server/routes/multitenant.isolation.test.js
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { execFileSync } = require('child_process');

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-mt-'));
process.env.CRAFTIUM_MODE = 'multi-tenant';
process.env.CRAFTIUM_DATA_ROOT = dataRoot;
process.env.CRAFTIUM_BASE_DOMAIN = 'localhost';
process.env.CRAFTIUM_SESSION_SECRET = 'x'.repeat(40);
// Required to boot at all now (server/lib/platformMail.js#assertPlatformMailConfigured) —
// nothing in this test run actually needs mail to be deliverable, since every check below
// drives verification by reading the token straight out of control.db rather than an inbox;
// sendPlatformMail failing to connect to this bogus host is expected and handled gracefully.
process.env.CRAFTIUM_SMTP_HOST = 'localhost';
process.env.CRAFTIUM_SMTP_PORT = '2525';
process.env.CRAFTIUM_PLATFORM_FROM = 'Craftium <hello@example.com>';

const { startServer } = require('../index');
const pool = require('../tenancy/pool');
const controlDb = require('../control/db');
const { forEachActiveTenant, runBackupsForAllTenants, runLowStockForAllTenants } = require('../tenancy/scheduler');
const { provisionTenant } = require('../tenancy/provision');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

// ---------- low-level HTTP, with a controllable Host header (fetch() ignores one) ----------
function request(port, { method = 'GET', path: p, host, headers = {}, body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: {
        'Content-Type': 'application/json',
        Host: host,
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
        ...(data !== undefined ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { /* not JSON */ }
        const setCookie = res.headers['set-cookie'];
        resolve({ status: res.statusCode, data: json, raw, setCookie: setCookie ? setCookie[0].split(';')[0] : null });
      });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

class Client {
  constructor(port, host) { this.port = port; this.host = host; this.cookie = null; }
  async call(method, p, body) {
    const res = await request(this.port, { method, path: p, host: this.host, body, cookie: this.cookie });
    if (res.setCookie) this.cookie = res.setCookie;
    return res;
  }
  get(p) { return this.call('GET', p); }
  post(p, b) { return this.call('POST', p, b); }
  put(p, b) { return this.call('PUT', p, b); }
  del(p) { return this.call('DELETE', p); }
}

// Stands in for "the owner clicks the link in their email" — reads the token straight out of
// control.db (there's no real inbox in a test run) and consumes it the same way a real click
// would. Discards the auto-login cookie that comes back; callers that want a session still go
// through a normal POST /api/auth/login afterward, which is itself part of what's being tested.
async function verifyTenantEmail(port, slug) {
  const tenant = controlDb.getTenantBySlug(slug);
  return request(port, { path: `/api/auth/verify-email/${tenant.email_verify_token}`, host: `${slug}.localhost` });
}

// ---------- route-inventory guard: every mounted prefix must have a covering test ----------
function mountedPrefixes() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const fnMatch = src.match(/function mountTenantScopedRoutes\(app\) \{([\s\S]*?)\n\}/);
  if (!fnMatch) throw new Error('could not locate mountTenantScopedRoutes() in server/index.js to audit against');
  const prefixes = [];
  const re = /app\.use\('(\/api\/[^']+)'/g;
  let m;
  while ((m = re.exec(fnMatch[1]))) prefixes.push(m[1]);
  return prefixes;
}
const TESTED_PREFIXES = new Set();

async function main() {
  const { server, port } = await startServer(0);

  // ===================================================================================
  // Signup validation (platform host)
  // ===================================================================================
  const platform = new Client(port, 'localhost');
  const avail = await platform.get('/api/platform/slug-available?slug=alpha');
  assert(avail.status === 200 && avail.data.available === true, 'slug-available reports a fresh slug as available');

  const weakPw = await platform.post('/api/platform/signup', { businessName: 'Weak Co', slug: 'weakco', ownerName: 'W', email: 'w@example.com', username: 'w', password: 'short' });
  assert(weakPw.status === 400, 'signup rejects a password under 8 characters');

  const noEmail = await platform.post('/api/platform/signup', { businessName: 'No Email Co', slug: 'noemail', ownerName: 'W', username: 'w', password: 'longenough1' });
  assert(noEmail.status === 400 && noEmail.data.error === 'invalid_input', 'signup rejects a missing email');

  const badEmail = await platform.post('/api/platform/signup', { businessName: 'Bad Email Co', slug: 'bademail', ownerName: 'W', email: 'not-an-email', username: 'w', password: 'longenough1' });
  assert(badEmail.status === 400 && badEmail.data.error === 'invalid_input', 'signup rejects a malformed email');

  const reserved = await platform.post('/api/platform/signup', { businessName: 'WWW Co', slug: 'www', ownerName: 'W', email: 'w@example.com', username: 'w', password: 'longenough1' });
  assert(reserved.status === 400 && reserved.data.error === 'invalid_slug', 'signup rejects a reserved slug (www)');

  const malformed = await platform.post('/api/platform/signup', { businessName: 'Bad', slug: 'ab_cd', ownerName: 'W', email: 'w@example.com', username: 'w', password: 'longenough1' });
  assert(malformed.status === 400 && malformed.data.error === 'invalid_slug', 'signup rejects a malformed slug (underscore)');

  const alphaSignup = await platform.post('/api/platform/signup', { businessName: 'Alpha Crafts', slug: 'alpha', ownerName: 'Ann', email: 'ann@example.com', username: 'ann', password: 'alphapass123' });
  assert(alphaSignup.status === 200 && alphaSignup.data.ok, 'alpha tenant signed up');

  const dupSlug = await platform.post('/api/platform/signup', { businessName: 'Alpha Again', slug: 'alpha', ownerName: 'Ann2', email: 'ann2@example.com', username: 'ann2', password: 'alphapass123' });
  assert(dupSlug.status === 409 && dupSlug.data.error === 'slug_taken', 'signup rejects a duplicate slug (409)');

  const betaSignup = await platform.post('/api/platform/signup', { businessName: 'Beta Shop', slug: 'beta', ownerName: 'Bo', email: 'bo@example.com', username: 'bo', password: 'betapass123' });
  assert(betaSignup.status === 200 && betaSignup.data.ok, 'beta tenant signed up');

  const gammaSignup = await platform.post('/api/platform/signup', { businessName: 'Gamma Studio', slug: 'gamma', ownerName: 'Gia', email: 'gia@example.com', username: 'gia', password: 'gammapass123' });
  assert(gammaSignup.status === 200 && gammaSignup.data.ok, 'gamma tenant signed up (used for plan-cap enforcement + scheduler-isolation)');

  // ===================================================================================
  // Email verification — login is blocked until the owner clicks the link sent at signup
  // ===================================================================================
  const alphaTenantRow = controlDb.getTenantBySlug('alpha');
  const betaTenantRow = controlDb.getTenantBySlug('beta');
  assert(alphaTenantRow.owner_email === 'ann@example.com' && !alphaTenantRow.email_verified_at, 'alpha\'s owner_email is stored and email_verified_at is still null right after signup');

  const blockedLogin = await request(port, { method: 'POST', path: '/api/auth/login', host: 'alpha.localhost', body: { username: 'ann', password: 'alphapass123' } });
  assert(blockedLogin.status === 403 && blockedLogin.data.error === 'email_not_verified', 'login is blocked with email_not_verified before the owner verifies');

  const crossTenantVerify = await request(port, { path: `/api/auth/verify-email/${alphaTenantRow.email_verify_token}`, host: 'beta.localhost' });
  assert(crossTenantVerify.status === 404, 'a token minted for alpha is rejected on beta\'s host, even though it\'s real and unexpired');
  assert(!controlDb.getTenantBySlug('beta').email_verified_at, 'beta is completely unaffected by alpha\'s token being tried against it');

  const bogusVerify = await request(port, { path: '/api/auth/verify-email/not-a-real-token', host: 'alpha.localhost' });
  assert(bogusVerify.status === 404, 'an unknown verification token is rejected');

  // An expired (never-consumed) token.
  controlDb.getControlDb().prepare('UPDATE tenants SET email_verify_expires_at = ? WHERE slug = ?').run(Date.now() - 1000, 'alpha');
  const expiredVerify = await request(port, { path: `/api/auth/verify-email/${alphaTenantRow.email_verify_token}`, host: 'alpha.localhost' });
  assert(expiredVerify.status === 404, 'an expired (never-consumed) verification token is rejected');

  // Resend mints a fresh token — the expired one above is now moot either way, but this also
  // proves resend actually invalidates whatever token existed before.
  const resend = await request(port, { method: 'POST', path: '/api/auth/resend-verification', host: 'alpha.localhost' });
  assert(resend.status === 200 && resend.data.ok === true, 'resend-verification succeeds for an unverified tenant');
  const freshToken = controlDb.getTenantBySlug('alpha').email_verify_token;
  assert(freshToken !== alphaTenantRow.email_verify_token, 'resend minted a genuinely new token, invalidating the old one');

  const realVerify = await request(port, { path: `/api/auth/verify-email/${freshToken}`, host: 'alpha.localhost' });
  assert(realVerify.status === 302 && realVerify.setCookie, 'consuming the fresh token on alpha\'s own host auto-logs-in and redirects');
  assert(!!controlDb.getTenantBySlug('alpha').email_verified_at, 'alpha is now marked verified');

  const secondVerifyAttempt = await request(port, { path: `/api/auth/verify-email/${freshToken}`, host: 'alpha.localhost' });
  assert(secondVerifyAttempt.status === 404, 'the same verification token cannot be consumed a second time');

  const alreadyVerifiedResend = await request(port, { method: 'POST', path: '/api/auth/resend-verification', host: 'alpha.localhost' });
  assert(alreadyVerifiedResend.status === 200 && alreadyVerifiedResend.data.alreadyVerified === true, 'resend on an already-verified tenant no-ops rather than sending another email');

  const loginNowWorks = await request(port, { method: 'POST', path: '/api/auth/login', host: 'alpha.localhost', body: { username: 'ann', password: 'alphapass123' } });
  assert(loginNowWorks.status === 200, 'alpha can now log in normally after verifying');

  // beta and gamma still need verifying before their own logins below.
  await verifyTenantEmail(port, 'beta');
  await verifyTenantEmail(port, 'gamma');

  // ===================================================================================
  // Plan usage caps — gamma stays on its default 'trial' plan for this, so alpha/beta's
  // later upgrade to 'cosigner' (for the heavy seeding/concurrency sections below) doesn't mask it.
  // ===================================================================================
  const gamma = new Client(port, 'gamma.localhost');
  const gammaLogin = await gamma.post('/api/auth/login', { username: 'gia', password: 'gammapass123' });
  assert(gammaLogin.status === 200, 'gamma owner logs in');
  // trial's staffAccountsByRole has cashier capped at 0 — only the one admin account created
  // at signup is allowed on this plan at all (server/lib/plans.js).
  const secondStaff = await gamma.post('/api/auth/users', { name: 'Helper', username: 'gamma-helper', password: 'password123', role: 'cashier' });
  assert(secondStaff.status === 403 && secondStaff.data.error === 'usage_cap_reached' && secondStaff.data.cap === 'staffAccountsByRole' && secondStaff.data.role === 'cashier' && secondStaff.data.limit === 0, 'trial plan blocks creating a cashier account (not included on this plan at all)');
  // Tighten gamma's item cap via a per-tenant override (the same mechanism a one-off grant
  // would use) to exercise the cap without creating 100 real items.
  controlDb.getControlDb().prepare('UPDATE tenants SET usage_caps_override_json = ? WHERE slug = ?').run(JSON.stringify({ items: 1 }), 'gamma');
  const firstItem = await gamma.post('/api/items', { name: 'GAMMA-ITEM-one', price: 5, cost: 2, stock: 1 });
  assert(firstItem.status === 200, 'the first item is under the (overridden) cap of 1 and succeeds');
  const secondItem = await gamma.post('/api/items', { name: 'GAMMA-ITEM-two', price: 5, cost: 2, stock: 1 });
  assert(secondItem.status === 403 && secondItem.data.error === 'usage_cap_reached' && secondItem.data.cap === 'items', 'a second item is over the overridden cap of 1 and is rejected');
  const updateExisting = await gamma.post('/api/items', { id: firstItem.data.id, name: 'GAMMA-ITEM-one-renamed', price: 5, cost: 2, stock: 1 });
  assert(updateExisting.status === 200, 'editing the existing item (not creating a new one) is unaffected by the cap');
  controlDb.getControlDb().prepare('UPDATE tenants SET usage_caps_override_json = NULL WHERE slug = ?').run('gamma');

  // ===================================================================================
  // Tier content — server/lib/plans.js's trial/basic/pro/cosigner, exercised through gamma
  // (still the one tenant dedicated to plan-cap testing in this file).
  // ===================================================================================
  const gammaTenant = controlDb.getTenantBySlug('gamma');

  controlDb.updateTenantPlan(gammaTenant.id, 'basic');
  const basicSell = await gamma.post('/api/sales', { test: false, tender: 'cash', taxIncluded: false, lines: [{ name: 'X', price: 1, qty: 1, taxRate: 0 }] });
  assert(basicSell.status === 403 && basicSell.data.error === 'feature_not_licensed' && basicSell.data.feature === 'sell', 'basic plan blocks recording a sale — inventory tracker only');
  const basicOrders = await gamma.get('/api/custom-orders');
  assert(basicOrders.status === 403 && basicOrders.data.feature === 'customOrders', 'basic plan blocks custom orders');
  const basicConsignment = await gamma.get('/api/consignment/partners');
  assert(basicConsignment.status === 403 && basicConsignment.data.feature === 'consignment', 'basic plan blocks consignment');
  controlDb.getControlDb().prepare('UPDATE tenants SET usage_caps_override_json = ? WHERE slug = ?').run(JSON.stringify({ materials: 1 }), 'gamma');
  const firstMaterial = await gamma.post('/api/materials', { name: 'GAMMA-MAT-one', price: 1, yield: 1, stock: 10 });
  assert(firstMaterial.status === 200, 'the first material is under basic\'s (overridden) cap of 1 and succeeds');
  const secondMaterial = await gamma.post('/api/materials', { name: 'GAMMA-MAT-two', price: 1, yield: 1, stock: 10 });
  assert(secondMaterial.status === 403 && secondMaterial.data.error === 'usage_cap_reached' && secondMaterial.data.cap === 'materials', 'a second material is over the overridden cap and is rejected');
  controlDb.getControlDb().prepare('UPDATE tenants SET usage_caps_override_json = NULL WHERE slug = ?').run('gamma');
  const basicManager = await gamma.post('/api/auth/users', { name: 'M', username: 'gamma-mgr', password: 'password123', role: 'manager' });
  assert(basicManager.status === 403 && basicManager.data.role === 'manager' && basicManager.data.limit === 0, 'basic plan allows no manager accounts at all');

  controlDb.updateTenantPlan(gammaTenant.id, 'pro');
  const proSell = await gamma.post('/api/sales', { test: false, tender: 'cash', taxIncluded: false, lines: [{ name: 'X', price: 1, qty: 1, taxRate: 0 }] });
  assert(proSell.status === 200, 'pro plan allows recording a sale');
  const proConsignment = await gamma.get('/api/consignment/partners');
  assert(proConsignment.status === 403 && proConsignment.data.feature === 'consignment', 'pro plan is "everything except consignment" — still blocked here');
  const proManager = await gamma.post('/api/auth/users', { name: 'M', username: 'gamma-mgr', password: 'password123', role: 'manager' });
  assert(proManager.status === 200, 'pro plan allows its first manager account (cap: 1)');
  const proSecondManager = await gamma.post('/api/auth/users', { name: 'M2', username: 'gamma-mgr2', password: 'password123', role: 'manager' });
  assert(proSecondManager.status === 403 && proSecondManager.data.role === 'manager' && proSecondManager.data.limit === 1, 'pro plan blocks a second manager account — cap is 1, not a flat total');
  const proCashier1 = await gamma.post('/api/auth/users', { name: 'C1', username: 'gamma-csh1', password: 'password123', role: 'cashier' });
  const proCashier2 = await gamma.post('/api/auth/users', { name: 'C2', username: 'gamma-csh2', password: 'password123', role: 'cashier' });
  assert(proCashier1.status === 200 && proCashier2.status === 200, 'pro plan allows its full cashier cap of 2, independent of the manager cap already used above');
  const proCashier3 = await gamma.post('/api/auth/users', { name: 'C3', username: 'gamma-csh3', password: 'password123', role: 'cashier' });
  assert(proCashier3.status === 403 && proCashier3.data.role === 'cashier' && proCashier3.data.limit === 2, 'pro plan blocks a 3rd cashier account');
  const proLead = await gamma.post('/api/auth/users', { name: 'L', username: 'gamma-lead', password: 'password123', role: 'lead' });
  assert(proLead.status === 403 && proLead.data.role === 'lead' && proLead.data.limit === 0, 'pro plan allows no lead accounts — lead only exists on cosigner or above');
  // Clean up the extra accounts created above so the cosigner block below starts from a
  // known, simple count (just gia's own admin) instead of compounding across plan stages.
  await pool.withTenant(gammaTenant.id, () => {
    require('../db').prepare("DELETE FROM users WHERE role != 'admin'").run();
  });

  controlDb.updateTenantPlan(gammaTenant.id, 'cosigner');
  const cosignerConsignment = await gamma.get('/api/consignment/partners');
  assert(cosignerConsignment.status === 200, 'cosigner plan includes consignment');
  const cosignerLead1 = await gamma.post('/api/auth/users', { name: 'L1', username: 'gamma-lead1', password: 'password123', role: 'lead' });
  const cosignerLead2 = await gamma.post('/api/auth/users', { name: 'L2', username: 'gamma-lead2', password: 'password123', role: 'lead' });
  assert(cosignerLead1.status === 200 && cosignerLead2.status === 200, 'cosigner plan allows its lead cap of 2');
  const cosignerLead3 = await gamma.post('/api/auth/users', { name: 'L3', username: 'gamma-lead3', password: 'password123', role: 'lead' });
  assert(cosignerLead3.status === 403 && cosignerLead3.data.role === 'lead' && cosignerLead3.data.limit === 2, 'cosigner plan blocks a 3rd lead account');
  const cosignerManager = await gamma.post('/api/auth/users', { name: 'M', username: 'gamma-mgr-cs', password: 'password123', role: 'manager' });
  assert(cosignerManager.status === 200, 'cosigner plan allows a manager account (cap: 2, none used yet after cleanup)');
  // A per-tenant seat override (the "custom build plans" mechanism — see the admin console's
  // seat editor) layers on top of the plan default rather than replacing the whole map: raising
  // only the manager cap leaves cosigner's own lead cap (2, already fully used above) untouched.
  controlDb.getControlDb().prepare('UPDATE tenants SET usage_caps_override_json = ? WHERE slug = ?').run(JSON.stringify({ staffAccountsByRole: { manager: 3 } }), 'gamma');
  const overriddenSecondManager = await gamma.post('/api/auth/users', { name: 'M2', username: 'gamma-mgr-cs2', password: 'password123', role: 'manager' });
  assert(overriddenSecondManager.status === 200, 'a manager-only override (cap raised to 3) lets a second manager account through');
  const leadStillCappedUnderOverride = await gamma.post('/api/auth/users', { name: 'L4', username: 'gamma-lead4', password: 'password123', role: 'lead' });
  assert(leadStillCappedUnderOverride.status === 403 && leadStillCappedUnderOverride.data.limit === 2, 'the manager-only override leaves cosigner\'s own lead cap untouched');
  controlDb.getControlDb().prepare('UPDATE tenants SET usage_caps_override_json = NULL WHERE slug = ?').run('gamma');
  controlDb.updateTenantPlan(gammaTenant.id, 'trial'); // restore gamma to its original plan for anything later in this file

  // ===================================================================================
  // Trial lifecycle automation (server/tenancy/trialLifecycle.js) — fully automatic, no
  // admin review (unlike the Stripe-cancellation queue above): auto-disable at 30 days,
  // auto-delete at 45, and a 2-year email block on the deleted one. Backdating created_at
  // directly rather than waiting real days, same trick server/routes/billing.test.js uses
  // for canceled_at.
  // ===================================================================================
  const trialLifecycle = require('../tenancy/trialLifecycle');
  // Through provisionTenant() directly rather than the real /api/platform/signup HTTP route —
  // same function the route calls either way, but this file's signupLimiter (10/15min, shared
  // across the whole suite's many earlier signups above) only has room for one or two more real
  // HTTP calls; those are spent below on actually proving the route-level 403 wiring.
  await provisionTenant({ businessName: 'Epsilon Studio', slug: 'epsilon', ownerName: 'E', email: 'epsilon-owner@example.com', username: 'eve', password: 'epsilonpass123' });
  const epsilonTenant = controlDb.getTenantBySlug('epsilon');
  assert(!!epsilonTenant, 'epsilon tenant provisioned for the trial-lifecycle tests');

  const sweepTooEarly = await trialLifecycle.runTrialLifecycleSweep();
  const stillActive = controlDb.getTenantById(epsilonTenant.id);
  assert(stillActive.status === 'active', 'a brand-new trial is untouched by the sweep');

  controlDb.getControlDb().prepare('UPDATE tenants SET created_at = ? WHERE id = ?').run(Date.now() - 31 * 24 * 60 * 60 * 1000, epsilonTenant.id);
  await trialLifecycle.runTrialLifecycleSweep();
  const disabledAt31Days = controlDb.getTenantById(epsilonTenant.id);
  assert(disabledAt31Days.status === 'suspended', 'a 31-day-old unconverted trial is auto-disabled');
  const epsilonClient = new Client(port, 'epsilon.localhost');
  const disabledLogin = await epsilonClient.post('/api/auth/login', { username: 'eve', password: 'epsilonpass123' });
  assert(disabledLogin.status === 403, 'the disabled trial tenant is actually unreachable, not just flagged in the database');

  controlDb.updateTenantPlan(epsilonTenant.id, 'basic'); // simulate converting to a paid plan
  controlDb.updateTenantStatus(epsilonTenant.id, 'active'); // and an admin manually reactivating it
  await trialLifecycle.runTrialLifecycleSweep();
  const staysActiveOnceConverted = controlDb.getTenantById(epsilonTenant.id);
  assert(staysActiveOnceConverted.status === 'active', 'once converted off the trial plan, the sweep leaves it alone even though it\'s well past 30 days old');
  controlDb.updateTenantPlan(epsilonTenant.id, 'trial'); // revert — still unconverted, so the rest of this block can continue

  controlDb.getControlDb().prepare('UPDATE tenants SET created_at = ? WHERE id = ?').run(Date.now() - 46 * 24 * 60 * 60 * 1000, epsilonTenant.id);
  const dbPathBeforeTrialDelete = pool.dbPathFor(epsilonTenant.id);
  assert(fs.existsSync(dbPathBeforeTrialDelete), 'epsilon\'s database file exists on disk before the 45-day auto-delete');
  await trialLifecycle.runTrialLifecycleSweep();
  const deletedAt46Days = controlDb.getTenantById(epsilonTenant.id);
  assert(deletedAt46Days.status === 'deleted', 'a 46-day-old unconverted trial is auto-deleted, even though it was reactivated to \'active\' above (status alone never exempts it — only converting or canceled_at would)');
  assert(!fs.existsSync(path.dirname(dbPathBeforeTrialDelete)), 'epsilon\'s entire data directory is actually gone from disk');

  assert(trialLifecycle.emailBlockedFromNewTrial('epsilon-owner@example.com') === true, 'the same email is blocked from starting a new trial right after the auto-delete');
  assert(trialLifecycle.emailBlockedFromNewTrial('EPSILON-OWNER@EXAMPLE.COM') === true, 'the email block is case-insensitive');
  assert(trialLifecycle.emailBlockedFromNewTrial('someone-else@example.com') === false, 'an unrelated email is never blocked');
  // The one real HTTP call spent on this: proves the route (server/routes/platform.js) wires
  // ProvisionError('trial_blocked') to an actual 403, not just that the helper function works.
  const blockedResignup = await platform.post('/api/platform/signup', { businessName: 'Epsilon Again', slug: 'epsilon2', ownerName: 'E', email: 'epsilon-owner@example.com', username: 'eve2', password: 'epsilonpass123' });
  assert(blockedResignup.status === 403 && blockedResignup.data.error === 'trial_blocked', 'signing up again with the same email is refused at the real HTTP signup endpoint, not just the helper function');
  let unrelatedSignupThrew = false;
  try { await provisionTenant({ businessName: 'Zeta Co', slug: 'zeta', ownerName: 'Z', email: 'zeta-owner@example.com', username: 'zed', password: 'zetapass123' }); }
  catch { unrelatedSignupThrew = true; }
  assert(!unrelatedSignupThrew && !!controlDb.getTenantBySlug('zeta'), 'a signup with an unrelated email is completely unaffected by epsilon\'s block');
  const operatorCreateIsExempt = await provisionTenant({ businessName: 'Operator-Created Epsilon', slug: 'epsilon-op', ownerName: 'E', email: 'epsilon-owner@example.com', username: 'eve3', password: 'epsilonpass123', skipVerification: true });
  assert(operatorCreateIsExempt && operatorCreateIsExempt.slug === 'epsilon-op', 'an operator-created tenant (scripts/tenant-admin.js create) is exempt from the email block — already vetted out of band, same as it already skips email verification');

  // ===================================================================================
  // Login + basic session/mode guards
  // ===================================================================================
  const alpha = new Client(port, 'alpha.localhost');
  const beta = new Client(port, 'beta.localhost');

  const alphaLogin = await alpha.post('/api/auth/login', { username: 'ann', password: 'alphapass123' });
  assert(alphaLogin.status === 200, 'alpha owner logs in on alpha.localhost');
  const betaLogin = await beta.post('/api/auth/login', { username: 'bo', password: 'betapass123' });
  assert(betaLogin.status === 200, 'beta owner logs in on beta.localhost');

  // Everything below is about isolation and correctness under load, not plan-limit enforcement
  // (covered separately) — upgrade both to 'cosigner' (unlimited items/materials, every
  // feature flag on including consignment, which the per-tenant seeding loop below exercises)
  // so the heavy seeding and 400-request concurrency stress run aren't themselves throttled by
  // server/lib/plans.js's trial-plan item cap. Each client below only ever creates the one
  // cashier account cosigner's staffAccountsByRole (cashier: 5) comfortably allows.
  controlDb.updateTenantPlan(controlDb.getTenantBySlug('alpha').id, 'cosigner');
  controlDb.updateTenantPlan(controlDb.getTenantBySlug('beta').id, 'cosigner');

  const platformSetup = await platform.post('/api/auth/setup', { name: 'X', username: 'x', password: 'password123' });
  assert(platformSetup.status === 404, '/api/auth/setup 404s on the platform host (no per-tenant first-run in multi-tenant mode)');
  const tenantSetup = await alpha.post('/api/auth/setup', { name: 'X', username: 'x', password: 'password123' });
  assert(tenantSetup.status === 404, '/api/auth/setup also 404s on a real tenant host — signup is the only account-creation path');
  TESTED_PREFIXES.add('/api/auth');

  const licenseGet = await alpha.get('/api/license');
  assert(licenseGet.status === 200 && !('key' in licenseGet.data), 'GET /api/license returns platform-backed status with no key field');
  const licensePost = await alpha.post('/api/license', { key: 'whatever' });
  assert(licensePost.status === 403 && licensePost.data.error === 'managed_by_platform', 'POST /api/license refused — plan is platform-managed');
  const licenseCheck = await alpha.post('/api/license/check', {});
  assert(licenseCheck.status === 403, '/api/license/check refused in multi-tenant mode');
  const licenseDelete = await alpha.del('/api/license');
  assert(licenseDelete.status === 403, 'DELETE /api/license refused in multi-tenant mode');
  TESTED_PREFIXES.add('/api/license');

  // Billing — the isolation concern here is that one tenant's plan/subscription status is
  // never visible through another tenant's own status call. CRAFTIUM_STRIPE_* isn't set in
  // this test run (that's server/routes/billing.test.js's job); configured:false either way,
  // but the plan/subscriptionStatus fields still come straight from each request's own
  // req.tenant, so this is a real cross-tenant check, not a no-op against a stub.
  controlDb.updateTenantPlan(controlDb.getTenantBySlug('alpha').id, 'basic');
  const alphaBilling = await alpha.get('/api/billing/status');
  assert(alphaBilling.status === 200 && alphaBilling.data.plan === 'basic', 'alpha’s own billing status reflects alpha’s own plan');
  const betaBilling = await beta.get('/api/billing/status');
  assert(betaBilling.status === 200 && betaBilling.data.plan === 'cosigner', 'beta’s billing status is completely unaffected by alpha’s plan change — no cross-tenant leakage');
  controlDb.updateTenantPlan(controlDb.getTenantBySlug('alpha').id, 'cosigner'); // restore for the rest of this file
  TESTED_PREFIXES.add('/api/billing');

  const updateRoute = await alpha.get('/api/update/check');
  assert(updateRoute.status === 404, '/api/update is not mounted at all in multi-tenant mode');

  // ===================================================================================
  // Seed tagged data for alpha and beta across every real resource type
  // ===================================================================================
  async function seed(client, TAG) {
    const ids = {};

    const item = await client.post('/api/items', { name: `${TAG}-ITEM-widget`, price: 10, cost: 5, stock: 3 });
    assert(item.status === 200, `${TAG}: item created`);
    ids.itemId = item.data.id;
    TESTED_PREFIXES.add('/api/items');

    const material = await client.post('/api/materials', { name: `${TAG}-MATERIAL-bead`, price: 4, yield: 10, stock: 50 });
    assert(material.status === 200, `${TAG}: material created`);
    ids.materialId = material.data.id;
    TESTED_PREFIXES.add('/api/materials');

    const source = await client.post('/api/sources', { name: `${TAG}-SOURCE-supplier` });
    assert(source.status === 200, `${TAG}: source created`);
    ids.sourceId = source.data.id;
    TESTED_PREFIXES.add('/api/sources');

    const taxPreset = await client.post('/api/tax-presets', { state: `${TAG}-STATE`, salesTaxRate: 6 });
    assert(taxPreset.status === 200, `${TAG}: tax preset created`);
    ids.taxPresetId = taxPreset.data.id;
    TESTED_PREFIXES.add('/api/tax-presets');

    const processor = await client.post('/api/card-processors', { name: `${TAG}-PROCESSOR`, feePct: 2.5 });
    assert(processor.status === 200, `${TAG}: card processor created`);
    ids.processorId = processor.data.id;
    TESTED_PREFIXES.add('/api/card-processors');

    const creator = await client.post('/api/creators', { name: `${TAG}-CREATOR-maker` });
    assert(creator.status === 200, `${TAG}: creator created`);
    ids.creatorId = creator.data.id;
    TESTED_PREFIXES.add('/api/creators');

    const discountRule = await client.post('/api/discount-rules', { category: `${TAG}-CATEGORY`, discountType: 'pct', discountValue: 10 });
    assert(discountRule.status === 200, `${TAG}: discount rule created`);
    ids.discountRuleId = discountRule.data.id;
    TESTED_PREFIXES.add('/api/discount-rules');

    const event = await client.post('/api/events', { name: `${TAG}-EVENT-fair`, start: '2026-05-01', days: 1, cost: 50, status: 'ended', test: false });
    assert(event.status === 200, `${TAG}: event created`);
    ids.eventId = event.data.id;
    TESTED_PREFIXES.add('/api/events');

    const expense = await client.post('/api/event-expenses', { eventId: ids.eventId, label: `${TAG}-EXPENSE-travel`, amount: 25 });
    assert(expense.status === 200, `${TAG}: event expense created`);
    ids.expenseId = expense.data.id;
    TESTED_PREFIXES.add('/api/event-expenses');

    const charity = await client.post('/api/charity-rules', { eventId: ids.eventId, allSales: true, charityPct: 5 });
    assert(charity.status === 200, `${TAG}: charity rule created`);
    ids.charityRuleId = charity.data.id;
    TESTED_PREFIXES.add('/api/charity-rules');

    const order = await client.post('/api/custom-orders', { customerName: `${TAG}-CUSTOMER-jo` });
    assert(order.status === 200, `${TAG}: custom order created`);
    ids.orderId = order.data.id;
    TESTED_PREFIXES.add('/api/custom-orders');

    const sale = await client.post('/api/sales', {
      test: false, tender: 'cash', taxIncluded: false, customerEmail: `${TAG.toLowerCase()}@example.com`,
      lines: [{ name: `${TAG}-SALELINE-mug`, price: 20, qty: 1, taxRate: 0 }],
    });
    assert(sale.status === 200, `${TAG}: sale recorded`);
    ids.saleId = sale.data.id;
    TESTED_PREFIXES.add('/api/sales');

    const partner = await client.post('/api/consignment/partners', { name: `${TAG}-PARTNER-gallery`, commissionPct: 30 });
    assert(partner.status === 200, `${TAG}: consignment partner created`);
    ids.partnerId = partner.data.id;
    const citem = await client.post('/api/consignment/items', { partnerId: ids.partnerId, name: `${TAG}-CITEM-earrings`, qtySent: 10 });
    assert(citem.status === 200, `${TAG}: consignment item created`);
    ids.citemId = citem.data.id;
    TESTED_PREFIXES.add('/api/consignment');

    const branding = await client.post('/api/branding', { name: `${TAG}-BRAND-name` });
    assert(branding.status === 200, `${TAG}: branding set`);
    TESTED_PREFIXES.add('/api/branding');

    const mail = await client.post('/api/email-settings', { from: `${TAG.toLowerCase()}-from@example.com`, alertRecipient: `${TAG.toLowerCase()}-alert@example.com` });
    assert(mail.status === 200, `${TAG}: email alert settings saved`);
    TESTED_PREFIXES.add('/api/email-settings');

    const cashier = await client.post('/api/auth/users', { name: `${TAG}-Cashier`, username: `${TAG.toLowerCase()}-cashier`, password: 'password123', role: 'cashier' });
    assert(cashier.status === 200, `${TAG}: cashier account created`);

    const settingsPost = await client.post('/api/settings', { trackSaleAttribution: TAG === 'ALPHA' });
    assert(settingsPost.status === 200, `${TAG}: settings saved`);
    TESTED_PREFIXES.add('/api/settings');

    const backup = await client.post('/api/maintenance/backups', {});
    assert(backup.status === 200, `${TAG}: manual backup created`);
    TESTED_PREFIXES.add('/api/maintenance');

    const purge = await client.post('/api/test-data/purge', {});
    assert(purge.status === 200, `${TAG}: test-data purge runs (no-op here, no test rows)`);
    TESTED_PREFIXES.add('/api/test-data');

    return ids;
  }

  const aIds = await seed(alpha, 'ALPHA');
  const bIds = await seed(beta, 'BETA');

  // Confirm receipt-email subscriber opt-in flow per tenant, via pool.withTenant (the
  // background-job-style access pattern a scheduler/test uses — proves AsyncLocalStorage
  // context works outside an HTTP request too).
  await new Promise((r) => setTimeout(r, 200)); // emailReceipt() fire-and-forget
  async function confirmSubscriber(tenantSlug, client, email) {
    const tenant = controlDb.getTenantBySlug(tenantSlug);
    const row = await pool.withTenant(tenant.id, () => require('../db').prepare('SELECT * FROM subscribers WHERE email = ?').get(email));
    assert(!!row && row.status === 'pending', `${tenantSlug}: a pending subscriber row exists for its own sale`);
    const confirm = await client.get('/api/subscribers/confirm/' + row.confirm_token);
    assert(confirm.status === 200, `${tenantSlug}: subscriber confirm link works`);
  }
  await confirmSubscriber('alpha', alpha, 'alpha@example.com');
  await confirmSubscriber('beta', beta, 'beta@example.com');
  TESTED_PREFIXES.add('/api/subscribers');

  // ===================================================================================
  // Route-inventory guard
  // ===================================================================================
  const mounted = mountedPrefixes();
  assert(mounted.length > 0, 'route-inventory guard found mount points to audit');
  for (const prefix of mounted) {
    assert(TESTED_PREFIXES.has(prefix), `route-inventory: ${prefix} has an explicit isolation test case`);
  }

  // ===================================================================================
  // Read isolation — every list/read endpoint, scanned for the other tenant's marker
  // ===================================================================================
  async function assertNoLeak(client, ownTag, otherTag, p) {
    const res = await client.get(p);
    const blob = res.raw || '';
    assert(!blob.includes(otherTag), `${ownTag} reading ${p} contains no ${otherTag} marker`);
  }
  const readPaths = [
    '/api/items', '/api/materials', '/api/sources', '/api/tax-presets', '/api/card-processors',
    '/api/events', `/api/event-expenses?eventId=${aIds.eventId}`, `/api/charity-rules?eventId=${aIds.eventId}`,
    '/api/custom-orders', '/api/sales', '/api/subscribers', '/api/consignment/partners',
    '/api/branding', '/api/email-settings', '/api/auth/users', '/api/settings', '/api/maintenance/backups',
    '/api/creators', '/api/discount-rules',
  ];
  for (const p of readPaths) {
    await assertNoLeak(alpha, 'alpha', 'BETA', p.replace(aIds.eventId, aIds.eventId));
  }
  const betaReadPaths = readPaths.map((p) => p.replace(String(aIds.eventId), String(bIds.eventId)));
  for (const p of betaReadPaths) {
    await assertNoLeak(beta, 'beta', 'ALPHA', p);
  }

  // ===================================================================================
  // Write isolation — alpha operating on beta's ids must never touch beta's data
  // ===================================================================================
  const betaItemBefore = (await beta.get('/api/items')).data.find((i) => i.id === bIds.itemId);
  await alpha.post('/api/items', { id: bIds.itemId, name: 'HIJACKED-BY-ALPHA', price: 1, cost: 1, stock: 1 });
  const betaItemAfter = (await beta.get('/api/items')).data.find((i) => i.id === bIds.itemId);
  assert(betaItemAfter && betaItemAfter.name === betaItemBefore.name, 'alpha "upserting" beta\'s item id only creates alpha\'s own row — beta\'s item is untouched');
  const alphaOwnCopy = (await alpha.get('/api/items')).data.find((i) => i.id === bIds.itemId);
  assert(alphaOwnCopy && alphaOwnCopy.name === 'HIJACKED-BY-ALPHA', 'the colliding id landed as a harmless new row in alpha\'s own file');

  const delRes = await alpha.del(`/api/items/${bIds.itemId}`);
  assert(delRes.status === 200, 'delete-by-beta-id from alpha returns ok (a no-op against alpha\'s own file)');
  const betaItemStillThere = (await beta.get('/api/items')).data.find((i) => i.id === bIds.itemId);
  assert(!!betaItemStillThere, 'beta\'s real item survived alpha\'s delete-by-id attempt');

  const expDelRes = await alpha.del(`/api/event-expenses/${bIds.expenseId}`);
  assert(expDelRes.status === 200, 'alpha deleting beta\'s expense id is accepted but scoped to alpha\'s own (empty) table');
  const betaExpenses = await beta.get(`/api/event-expenses?eventId=${bIds.eventId}`);
  assert(betaExpenses.data.some((e) => e.id === bIds.expenseId), 'beta\'s expense survived');

  const creatorDelRes = await alpha.del(`/api/creators/${bIds.creatorId}`);
  assert(creatorDelRes.status === 200, 'alpha deleting beta\'s creator id is accepted but scoped to alpha\'s own (empty) table');
  const betaCreators = await beta.get('/api/creators');
  assert(betaCreators.data.some((c) => c.id === bIds.creatorId), 'beta\'s creator survived alpha\'s delete-by-id attempt');

  const discRuleDelRes = await alpha.del(`/api/discount-rules/${bIds.discountRuleId}`);
  assert(discRuleDelRes.status === 200, 'alpha deleting beta\'s discount-rule id is accepted but scoped to alpha\'s own (empty) table');
  const betaDiscountRules = await beta.get('/api/discount-rules');
  assert(betaDiscountRules.data.some((d) => d.id === bIds.discountRuleId), 'beta\'s discount rule survived alpha\'s delete-by-id attempt');

  // ===================================================================================
  // File-level backstop — open each tenant's raw .db file and grep for the other's marker
  // ===================================================================================
  const alphaTenant = controlDb.getTenantBySlug('alpha');
  const betaTenant = controlDb.getTenantBySlug('beta');
  // Force a WAL checkpoint so the markers are actually in the main file, not just the -wal
  // sidecar (manual exploratory testing earlier found this to matter after an abrupt stop).
  await pool.withTenant(alphaTenant.id, () => require('../db').pragma('wal_checkpoint(TRUNCATE)'));
  await pool.withTenant(betaTenant.id, () => require('../db').pragma('wal_checkpoint(TRUNCATE)'));
  const alphaFile = fs.readFileSync(pool.dbPathFor(alphaTenant.id)).toString('latin1');
  const betaFile = fs.readFileSync(pool.dbPathFor(betaTenant.id)).toString('latin1');
  assert(!alphaFile.includes('BETA-ITEM'), 'alpha\'s raw db file contains no BETA marker');
  assert(alphaFile.includes('ALPHA-ITEM'), 'alpha\'s raw db file does contain its own marker (sanity check)');
  assert(!betaFile.includes('ALPHA-ITEM'), 'beta\'s raw db file contains no ALPHA marker');
  assert(betaFile.includes('BETA-ITEM'), 'beta\'s raw db file does contain its own marker (sanity check)');

  // ===================================================================================
  // Adversarial requests
  // ===================================================================================
  const crossHost = await request(port, { path: '/api/auth/status', host: 'beta.localhost', cookie: alpha.cookie });
  assert(crossHost.data.loggedIn === false, 'alpha\'s cookie presented on beta\'s host is not logged in');
  const alphaStillWorks = await alpha.get('/api/auth/status');
  assert(alphaStillWorks.data.loggedIn === true, 'alpha\'s own session still works after being replayed at beta — it was never destroyed');

  const spoofedForwardedHost = await request(port, { path: '/api/auth/status', host: 'beta.localhost', headers: { 'X-Forwarded-Host': 'alpha.localhost' }, cookie: alpha.cookie });
  assert(spoofedForwardedHost.data.loggedIn === false, 'X-Forwarded-Host spoofing is ignored — real Host header still wins');

  const spoofedTenantHeader = await request(port, { path: '/api/auth/status', host: 'beta.localhost', headers: { 'X-Tenant': 'alpha', 'X-Tenant-Id': alphaTenant.id }, cookie: alpha.cookie });
  assert(spoofedTenantHeader.data.loggedIn === false, 'X-Tenant / X-Tenant-Id headers are ignored');

  const spoofedQueryParam = await request(port, { path: '/api/auth/status?tenant=alpha', host: 'beta.localhost', cookie: alpha.cookie });
  assert(spoofedQueryParam.data.loggedIn === false, '?tenant= query param is ignored');

  const trailingDot = await request(port, { path: '/api/auth/status', host: 'alpha.localhost.' });
  assert(trailingDot.status === 200, 'a single trailing dot on an otherwise-valid host still resolves (RFC-legal absolute hostname)');

  const subOfSub = await request(port, { path: '/api/auth/status', host: 'x.alpha.localhost' });
  assert(subOfSub.status === 404, 'a sub-subdomain (x.alpha.localhost) is rejected, not treated as alpha');

  const malformedUpper = await request(port, { path: '/api/auth/status', host: 'ALPHA.localhost' });
  assert(malformedUpper.status === 200, 'host matching is case-insensitive (lowercased before comparison)');

  // Hand-edited session row: flip the stored session's tenantId to point at the wrong tenant.
  const cdb = controlDb.getControlDb();
  const rawSid = alpha.cookie.split('=')[1].split('.')[0].replace(/^s%3A/, '');
  const sessRow = cdb.prepare('SELECT * FROM sessions WHERE sid = ?').get(rawSid);
  assert(!!sessRow, 'found alpha\'s session row in the control-plane sessions table');
  if (sessRow) {
    const sess = JSON.parse(sessRow.sess);
    const originalTenantId = sess.tenantId;
    sess.tenantId = betaTenant.id; // tamper: claim to belong to beta instead
    cdb.prepare('UPDATE sessions SET sess = ? WHERE sid = ?').run(JSON.stringify(sess), sessRow.sid);
    const tamperedOnAlphaHost = await alpha.get('/api/auth/status');
    assert(tamperedOnAlphaHost.data.loggedIn === false, 'a session hand-edited to claim a different tenantId is rejected on its original host');
    // restore, and re-log-in since the above call didn't touch the cookie itself
    sess.tenantId = originalTenantId;
    cdb.prepare('UPDATE sessions SET sess = ? WHERE sid = ?').run(JSON.stringify(sess), sessRow.sid);
    const restored = await alpha.get('/api/auth/status');
    assert(restored.data.loggedIn === true, 'restoring the session\'s real tenantId makes it work again');
  }

  // Unauthenticated branding GET returns only the requesting host's own tenant's branding.
  const alphaBrandingAnon = await request(port, { path: '/api/branding', host: 'alpha.localhost' });
  assert(alphaBrandingAnon.data.name === 'ALPHA-BRAND-name', 'unauthenticated branding GET on alpha\'s host returns only alpha\'s branding');
  const betaBrandingAnon = await request(port, { path: '/api/branding', host: 'beta.localhost' });
  assert(betaBrandingAnon.data.name === 'BETA-BRAND-name', 'unauthenticated branding GET on beta\'s host returns only beta\'s branding');

  // ===================================================================================
  // Suspend / reactivate
  // ===================================================================================
  controlDb.updateTenantStatus(alphaTenant.id, 'suspended');
  const suspended = await alpha.get('/api/auth/status');
  assert(suspended.status === 403, 'a suspended tenant 403s immediately, mid-session');
  controlDb.updateTenantStatus(alphaTenant.id, 'active');
  const reactivated = await alpha.get('/api/auth/status');
  assert(reactivated.status === 200 && reactivated.data.loggedIn === true, 'reactivating restores access with the same still-valid session');

  // ===================================================================================
  // Plan gating — flip a tenant's plan, confirm requireFeature reflects it immediately
  // ===================================================================================
  const consignmentAsCosigner = await alpha.get('/api/consignment/partners');
  assert(consignmentAsCosigner.status === 200, 'alpha (cosigner plan, upgraded above) can reach consignment');
  controlDb.updateTenantPlan(alphaTenant.id, 'pro');
  const consignmentAsPro = await alpha.get('/api/consignment/partners');
  assert(consignmentAsPro.status === 403, 'downgrading alpha to pro immediately 403s consignment (pro excludes it), same request cycle, no re-login');
  controlDb.updateTenantPlan(alphaTenant.id, 'cosigner');
  const consignmentAsCosignerAgain = await alpha.get('/api/consignment/partners');
  assert(consignmentAsCosignerAgain.status === 200, 'upgrading alpha back to cosigner immediately restores consignment access');

  // ===================================================================================
  // Fail-closed: db access outside any tenant context must throw, never fall back
  // ===================================================================================
  let threw = false;
  try { require('../db').prepare('SELECT 1'); } catch (err) { threw = err.code === 'no_tenant_context' || err.name === 'NoTenantContextError'; }
  assert(threw, 'accessing the db Proxy outside any tenant context throws NoTenantContextError (fails closed)');

  // ===================================================================================
  // Dangerous ops unreachable; disk usage shape
  // ===================================================================================
  const restoreRes = await alpha.post('/api/maintenance/backups/whatever.db/restore', {});
  assert(restoreRes.status === 404, 'restore is disabled outright in multi-tenant mode');
  const diskRes = await alpha.get('/api/maintenance/disk');
  assert(diskRes.status === 200 && !('total' in diskRes.data) && !('free' in diskRes.data), 'disk usage in multi-tenant mode omits host-wide free/total');

  // ===================================================================================
  // Scheduler isolation — one tenant's failure must not stop the others
  // ===================================================================================
  const injected = await forEachActiveTenant((tenant) => {
    if (tenant.slug === 'beta') throw new Error('simulated failure for beta');
    return 'done';
  }, { maxJitterMs: 0 });
  const alphaResult = injected.find((r) => r.slug === 'alpha');
  const betaResult = injected.find((r) => r.slug === 'beta');
  const gammaResult = injected.find((r) => r.slug === 'gamma');
  assert(alphaResult && alphaResult.ok === true, 'scheduler: alpha succeeded');
  assert(betaResult && betaResult.ok === false, 'scheduler: beta\'s injected failure was caught, not thrown');
  assert(gammaResult && gammaResult.ok === true, 'scheduler: gamma still ran despite beta\'s failure (one tenant down does not stop the rest)');

  const backupResults = await runBackupsForAllTenants({ maxJitterMs: 0 });
  assert(backupResults.every((r) => r.ok), 'runBackupsForAllTenants: every active tenant backed up successfully');
  const alphaBackups = await pool.withTenant(alphaTenant.id, () => require('../lib/backup').listBackups());
  const betaBackups = await pool.withTenant(betaTenant.id, () => require('../lib/backup').listBackups());
  assert(alphaBackups.length > 0 && betaBackups.length > 0, 'both tenants have their own backup files after the scheduled run, each read from its own tenant-scoped backupDir()');

  const lowStockResults = await runLowStockForAllTenants({ maxJitterMs: 0 });
  assert(lowStockResults.length >= 3, 'runLowStockForAllTenants ran for every active tenant');

  // ===================================================================================
  // Concurrency — interleaved alpha/beta requests, default pool (no eviction pressure)
  // ===================================================================================
  console.log('\n--- concurrency pass 1/2: default pool ---');
  await concurrencyStress(port, alpha, beta);
  server.close();

  // Pass 2: same scenario, but a fresh process with CRAFTIUM_POOL_MAX=1 so connections are
  // constantly evicted and reopened — proves correctness doesn't depend on a tenant's
  // connection staying pinned in the pool. A real server restart (and therefore a fresh
  // module-level POOL_MAX constant) is required for this, hence the child process.
  console.log('\n--- concurrency pass 2/2: CRAFTIUM_POOL_MAX=1 (forces constant evict/reopen) ---');
  let childOutput;
  try {
    childOutput = execFileSync(process.execPath, [path.join(__dirname, '_mtConcurrencyChild.js')], {
      env: { ...process.env, CRAFTIUM_POOL_MAX: '1' },
      encoding: 'utf8',
    });
  } catch (err) {
    childOutput = (err.stdout || '') + (err.stderr || '');
  }
  console.log(childOutput.trim());
  const childFailures = Number((/CHILD_FAILURES=(\d+)/.exec(childOutput) || [])[1]);
  assert(Number.isFinite(childFailures) && childFailures === 0, `concurrency pass with CRAFTIUM_POOL_MAX=1 reported ${childFailures} failure(s)`);

  fs.rmSync(dataRoot, { recursive: true, force: true });

  if (failures > 0) { console.error(`\n${failures} assertion(s) failed.`); process.exit(1); }
  console.log('\nAll assertions passed.');
  process.exit(0);
}

async function concurrencyStress(port, alpha, beta) {
  const N = 200; // 200 alpha + 200 beta, interleaved = 400 total
  const alphaCalls = Array.from({ length: N }, (_, i) =>
    request(port, { method: 'POST', path: '/api/items', host: 'alpha.localhost', cookie: alpha.cookie, body: { name: `ALPHA-STRESS-${i}`, price: 1, cost: 1, stock: 1 } }));
  const betaCalls = Array.from({ length: N }, (_, i) =>
    request(port, { method: 'POST', path: '/api/items', host: 'beta.localhost', cookie: beta.cookie, body: { name: `BETA-STRESS-${i}`, price: 1, cost: 1, stock: 1 } }));
  const interleaved = [];
  for (let i = 0; i < N; i++) { interleaved.push(alphaCalls[i]); interleaved.push(betaCalls[i]); }
  const results = await Promise.all(interleaved);
  assert(results.every((r) => r.status === 200), 'concurrency: every interleaved create succeeded');

  const alphaList = await alpha.get('/api/items');
  const betaList = await beta.get('/api/items');
  const alphaStressCount = alphaList.data.filter((i) => i.name.startsWith('ALPHA-STRESS-')).length;
  const betaStressCount = betaList.data.filter((i) => i.name.startsWith('BETA-STRESS-')).length;
  assert(alphaStressCount === N, `concurrency: alpha ended with exactly its own ${N} stress items (got ${alphaStressCount})`);
  assert(betaStressCount === N, `concurrency: beta ended with exactly its own ${N} stress items (got ${betaStressCount})`);
  assert(!alphaList.data.some((i) => i.name.startsWith('BETA-STRESS-')), 'concurrency: alpha has zero BETA-STRESS items');
  assert(!betaList.data.some((i) => i.name.startsWith('ALPHA-STRESS-')), 'concurrency: beta has zero ALPHA-STRESS items');
}

main().catch((err) => { console.error(err); process.exit(1); });
