const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const { requireAdmin, requireLogin, ROLES } = require('../middleware/auth');
const { createUserRow } = require('../lib/users');
const { isMultiTenant } = require('../mode');
const { checkRoleSeatCap, hasFeature, isLicenseActive } = require('../lib/license');
const { uid } = require('../lib/ids');
const { sendPlatformMail } = require('../lib/platformMail');
const { baseDomain } = require('../tenancy/resolveTenant');
const {
  getSupportSession, markSupportSessionConsumed, getActiveSupportSessionForTenant,
  endActiveSupportSessionForTenant, addAuditLog, setTenantEmailVerification, markTenantEmailVerified,
} = require('../control/db');

const EMAIL_VERIFY_TTL_MS = 48 * 60 * 60 * 1000;

// Tight — this sends real email to an address someone else typed in, not just gating a login
// attempt. Keyed by IP, same reasoning as loginLimiter below.
const resendVerificationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too_many_attempts', message: 'Too many resend attempts. Wait a while and try again.' },
});

// Hard safety cap on how long a consumed support session keeps showing the banner even if
// nobody explicitly ends it — see server/control/schema.sql's support_sessions table.
const SUPPORT_SESSION_MAX_AGE_MS = 2 * 60 * 60 * 1000;

const router = express.Router();

// Caps sign-in attempts per IP — without this, a password could be brute-forced with
// unlimited guesses now that this runs on the open internet. Keyed by IP (not username) so
// it also limits someone hammering many different usernames from one source.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too_many_attempts', message: 'Too many sign-in attempts. Wait a few minutes and try again.' },
});

const toPublic = (row) => ({ id: row.id, name: row.name, username: row.username, role: row.role, mustChangePassword: !!row.must_change_password, createdAt: row.created_at });

// Whether any account exists yet — a fresh install has none, so the very first account is
// created through a one-time "setup" flow instead of a normal login, and is always an admin
// (someone has to be able to add everyone else from Settings). In multi-tenant mode there is
// no first-run concept per tenant at all — signup (server/routes/platform.js) always creates
// the first admin as part of provisioning a tenant, so needsSetup is always false there and
// /setup below is disabled outright.
router.get('/status', (req, res) => {
  const needsSetup = isMultiTenant ? false : db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
  const loggedIn = !req.sessionTenantMismatch && !!(req.session && req.session.userId);
  let me = null;
  if (loggedIn) {
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
    if (row) me = toPublic(row);
    else req.session.userId = null; // stale session pointing at a deleted user
  }
  // supportSessionActive: shown to EVERY session on this tenant (the real admin's own login
  // included), not just the support agent's — visible disclosure while support is in the
  // account was the explicit design choice, not a silent backdoor. isSupportSession is true
  // only for the one session that actually consumed the impersonation link (adds an "end it
  // now" button on that side too, same as the real admin gets).
  let supportSessionActive = false;
  if (isMultiTenant && req.tenant) {
    supportSessionActive = !!getActiveSupportSessionForTenant(req.tenant.id, SUPPORT_SESSION_MAX_AGE_MS);
  }
  // plan: null in single-tenant mode (no plan concept there) — req.tenant is already the full
  // control-plane row resolveTenant() looked up, so this is free, no extra query.
  const plan = isMultiTenant && req.tenant ? req.tenant.plan : null;
  // hasConsignment/hasSell/hasCustomOrders: the same source of truth the API itself enforces
  // (requireFeature in consignment.js/sales.js/customOrders.js) — lets the UI show an upgrade
  // page instead of a tab that looks real but 403s on every call. Always true in single-tenant
  // mode (unconfigured licenses default-allow).
  // licenseRequired: single-tenant only, and only once an operator has actually configured
  // licensing (server/lib/license.js's requireLicenseForApi/isLicenseActive) — false for every
  // install that's never touched it. Surfaced here (unlike hasSell/hasConsignment) because this
  // route is one of the few left reachable while blocked, and every role needs to see it, not
  // just an admin who can reach Settings → License.
  const licenseRequired = !isMultiTenant && !isLicenseActive();
  res.json({
    needsSetup, loggedIn: !!me, me, supportSessionActive,
    isSupportSession: !!(req.session && req.session.isSupportSession), plan,
    hasConsignment: hasFeature('consignment'), hasSell: hasFeature('sell'), hasCustomOrders: hasFeature('customOrders'),
    licenseRequired,
  });
});

// Consumes a one-time link minted by a platform staff member (server/routes/platformAdmin.js's
// POST /tenants/:id/impersonate) — never reachable in single-tenant mode, since there's no
// platform host or staff concept there at all.
router.get('/impersonate/:token', (req, res) => {
  if (!isMultiTenant) return res.status(404).json({ error: 'not_found' });
  const row = getSupportSession(req.params.token);
  // The tenant check is the one that actually matters: a token minted for a different tenant
  // must never work here, even though it's a real, unexpired, platform-staff-minted token —
  // this is the one deliberate exception to tenant isolation in the whole system, so it's
  // scoped as tightly as the thing it's an exception to.
  if (!row || row.consumed_at || row.expires_at < Date.now() || row.tenant_id !== req.tenant.id) {
    return res.status(404).send('This support link is invalid or has expired.');
  }
  const admin = db.prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1").get();
  if (!admin) return res.status(404).send('This business has no admin account to assist.');
  markSupportSessionConsumed(row.id);
  loginAs(req, admin, (err) => {
    if (err) return res.status(500).send('Could not start the support session.');
    req.session.isSupportSession = true;
    addAuditLog(req.tenant.id, row.platform_user_id, 'support_impersonation', { targetUserId: admin.id });
    res.redirect('/');
  });
});

// Consumes the verification link sent to the owner's email at signup (server/tenancy/
// provision.js). Clicking it is treated as sufficient proof of owning the shop — same trust
// model as a password-reset email, and the same auto-login pattern /impersonate/:token above
// already uses, so there's no separate "now go type your password" step right after proving
// you control the inbox it was sent to.
router.get('/verify-email/:token', (req, res) => {
  if (!isMultiTenant) return res.status(404).json({ error: 'not_found' });
  const t = req.tenant;
  // Checked against req.tenant's own row directly — the token only ever lived on this one
  // tenant's record, so it's implicitly scoped to the host the link was for, the same
  // cross-tenant safety /impersonate/:token gets from its own explicit tenant_id check.
  if (!t.email_verify_token || t.email_verify_token !== req.params.token || !t.email_verify_expires_at || t.email_verify_expires_at < Date.now()) {
    return res.status(404).send('This verification link is invalid or has expired. Request a new one from the sign-in screen.');
  }
  const admin = db.prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1").get();
  if (!admin) return res.status(404).send('No admin account found to verify.');
  markTenantEmailVerified(t.id);
  loginAs(req, admin, async (err) => {
    if (err) return res.status(500).send('Could not verify your email.');
    addAuditLog(t.id, admin.username, 'email_verified', {});
    const shopUrl = `https://${t.slug}.${baseDomain()}`;
    sendPlatformMail({
      to: t.owner_email,
      subject: 'Welcome to Craftium — here\'s how to get started',
      text: `You're verified and all set! Here's a quick-start guide to get your shop going: ${shopUrl}/quickstart.html`,
      html: `<p>You're verified and all set!</p><p><a href="${shopUrl}/quickstart.html">Here's a quick-start guide</a> to get your shop going.</p>`,
    }).catch(() => {}); // fire-and-forget — the owner is already logged in regardless of whether this send succeeds
    res.redirect('/');
  });
});

// The customer's path back when a verification email never arrives (spam filter, a mistyped
// address that still happened to pass format validation, or they just lost it). No auth
// required — by definition they can't log in yet — so this is scoped to req.tenant alone and
// rate-limited (resendVerificationLimiter) rather than gated behind any credential.
router.post('/resend-verification', resendVerificationLimiter, (req, res) => {
  if (!isMultiTenant || !req.tenant) return res.status(404).json({ error: 'not_found' });
  const t = req.tenant;
  if (t.email_verified_at) return res.json({ ok: true, alreadyVerified: true });
  const token = uid();
  const expiresAt = Date.now() + EMAIL_VERIFY_TTL_MS;
  setTenantEmailVerification(t.id, token, expiresAt);
  const verifyUrl = `https://${t.slug}.${baseDomain()}/api/auth/verify-email/${token}`;
  sendPlatformMail({
    to: t.owner_email,
    subject: 'Verify your email to activate your Craftium shop',
    text: `Click the link below to verify your email and activate "${t.business_name}":\n\n${verifyUrl}\n\nThis link expires in 48 hours.`,
    html: `<p>Click the link below to verify your email and activate <b>${t.business_name}</b>:</p><p><a href="${verifyUrl}">${verifyUrl}</a></p><p>This link expires in 48 hours.</p>`,
  }).then((result) => {
    if (!result.ok) console.error(`Resend verification email failed for tenant ${t.slug}:`, result.error);
  });
  res.json({ ok: true });
});

// Either side can end an active support session — the agent who started it, or the tenant's
// own admin who'd rather it ended now. Neither needs to know the token; just being logged in
// to this tenant (any role) is enough.
router.post('/end-support-session', requireLogin, (req, res) => {
  if (!isMultiTenant || !req.tenant) return res.status(404).json({ error: 'not_found' });
  endActiveSupportSessionForTenant(req.tenant.id);
  res.json({ ok: true });
});

// A session cookie issued before/after an id's login must stop pointing at whatever session
// existed under the old id — regenerate() swaps the store's session id while keeping express-
// session's in-memory req.session object (and whatever's already been set on it) intact, which
// is what stops a session fixation attack (an attacker who got a victim to adopt a session id
// before they logged in could otherwise reuse that same id to ride along as them afterward).
function loginAs(req, userRow, cb) {
  req.session.regenerate((err) => {
    if (err) return cb(err);
    req.session.userId = userRow.id;
    if (req.tenant) req.session.tenantId = req.tenant.id;
    cb(null);
  });
}

router.post('/setup', (req, res) => {
  if (isMultiTenant) return res.status(404).json({ error: 'not_found' });
  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (count > 0) return res.status(409).json({ error: 'already_set_up' });
  const { name, username, password } = req.body || {};
  if (!name || !username || !password || password.length < 8) {
    return res.status(400).json({ error: 'invalid_input', message: 'Name, username, and a password of at least 8 characters are required.' });
  }
  const row = createUserRow(db, { name, username: username.trim(), password, role: 'admin' });
  loginAs(req, row, (err) => {
    if (err) return res.status(500).json({ error: 'session_error' });
    res.json({ ok: true, me: toPublic(row) });
  });
});

router.post('/login', loginLimiter, (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'invalid_input' });
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim());
  // Same response whether the username is wrong or the password is — don't leak which.
  if (!row || !bcrypt.compareSync(password, row.password_hash)) {
    return res.status(401).json({ error: 'invalid_credentials' });
  }
  // Checked only after the password has already matched — an unverified tenant's email
  // address isn't information to hand to someone who hasn't proven they know the password.
  if (isMultiTenant && req.tenant && !req.tenant.email_verified_at) {
    return res.status(403).json({ error: 'email_not_verified', message: 'Please verify your email before signing in — check your inbox for the activation link, or resend it below.' });
  }
  loginAs(req, row, (err) => {
    if (err) return res.status(500).json({ error: 'session_error' });
    res.json({ ok: true, me: toPublic(row) });
  });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

// Self-service password change — any logged-in user, for themselves only. This is what the
// forced "set a new password" screen calls after a fresh account or an admin reset, and
// clears must_change_password so it isn't asked again until the next reset.
router.post('/password', requireLogin, (req, res) => {
  const { newPassword } = req.body || {};
  if (!newPassword || newPassword.length < 8) return res.status(400).json({ error: 'invalid_input', message: 'Password must be at least 8 characters.' });
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(bcrypt.hashSync(newPassword, 12), req.user.id);
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ ok: true, me: toPublic(row) });
});

// ---- User management (Settings page) — admin-only; cashiers can't reach this at all ----

router.get('/users', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM users ORDER BY created_at ASC').all();
  res.json(rows.map(toPublic));
});

router.post('/users', requireAdmin, (req, res) => {
  const { name, username, password, role } = req.body || {};
  if (!name || !username || !password || password.length < 8) {
    return res.status(400).json({ error: 'invalid_input', message: 'Name, username, and an 8+ character password are required.' });
  }
  if (!ROLES.includes(role)) {
    return res.status(400).json({ error: 'invalid_input', message: `Role must be one of: ${ROLES.join(', ')}.` });
  }
  const existing = db.prepare('SELECT 1 FROM users WHERE username = ?').get(username.trim());
  if (existing) return res.status(409).json({ error: 'username_taken' });
  // Per-role, not a flat total — Pro/Cosigner each cap admin/manager/cashier seats
  // separately (server/lib/plans.js's staffAccountsByRole). Default-allow in single-tenant
  // mode (no license configured there), same as every other checkRoleSeatCap call site.
  const roleCount = db.prepare('SELECT COUNT(*) AS n FROM users WHERE role = ?').get(role).n;
  const cap = checkRoleSeatCap(role, roleCount);
  if (!cap.ok) {
    return res.status(403).json({ error: 'usage_cap_reached', cap: 'staffAccountsByRole', role, limit: cap.limit, message: cap.limit ? `Your plan allows up to ${cap.limit} ${role} account${cap.limit === 1 ? '' : 's'}. Upgrade to add more.` : `Your plan doesn’t include ${role} accounts. Upgrade to add one.` });
  }
  // must_change_password: the admin picked this password, not the account's owner, so
  // they're forced to set their own the moment they first sign in with it.
  const row = createUserRow(db, { name, username: username.trim(), password, role, mustChangePassword: true });
  res.json(toPublic(row));
});

// Any logged-in admin can reset another user's password — this IS the "forgot password"
// recovery path (a teammate with access resets it for you), since a standalone install has
// no mail server to send reset links through by default. Same as a brand-new account, the
// reset password is admin-chosen, so the user is forced to set their own on next sign-in.
router.post('/users/:id/password', requireAdmin, (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 8) return res.status(400).json({ error: 'invalid_input', message: 'Password must be at least 8 characters.' });
  const result = db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(bcrypt.hashSync(password, 12), req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});

// An admin can change anyone's role (e.g. promote a cashier), but never the last admin —
// that would leave nobody able to reach Settings at all.
router.post('/users/:id/role', requireAdmin, (req, res) => {
  const { role } = req.body || {};
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'invalid_input' });
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'not_found' });
  if (target.role === 'admin' && role !== 'admin') {
    const adminCount = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
    if (adminCount <= 1) return res.status(409).json({ error: 'last_admin', message: 'Can’t demote the last admin account.' });
  }
  if (role !== target.role) {
    const roleCount = db.prepare('SELECT COUNT(*) AS n FROM users WHERE role = ?').get(role).n;
    const cap = checkRoleSeatCap(role, roleCount);
    if (!cap.ok) {
      return res.status(403).json({ error: 'usage_cap_reached', cap: 'staffAccountsByRole', role, limit: cap.limit, message: cap.limit ? `Your plan allows up to ${cap.limit} ${role} account${cap.limit === 1 ? '' : 's'}. Upgrade to add more.` : `Your plan doesn’t include ${role} accounts. Upgrade to add one.` });
    }
  }
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, req.params.id);
  res.json({ ok: true });
});

router.delete('/users/:id', requireAdmin, (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'not_found' });
  if (target.role === 'admin') {
    const adminCount = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
    if (adminCount <= 1) return res.status(409).json({ error: 'last_admin', message: 'Can’t remove the last admin account.' });
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  // If someone deletes their own account, end their session too.
  if (req.session.userId === req.params.id) req.session.destroy(() => {});
  res.json({ ok: true });
});

module.exports = router;
