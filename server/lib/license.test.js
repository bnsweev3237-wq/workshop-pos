// Standalone test (same pattern as server/routes/singleTenant.regression.test.js — no test
// framework in this repo) for the Stand Alone license gate: server/lib/license.js's
// isLicenseActive()/requireLicenseForApi, mounted only in server/index.js's
// createSingleTenantApp(). The whole point of this gate is that it's opt-in per deploy — every
// install that's never configured LICENSE_SERVER_URL (every desktop/VPS deploy today) must stay
// completely unaffected, which server/routes/singleTenant.regression.test.js already proves by
// never setting that env var at all. This file is the other half: an operator who HAS
// configured it, with no valid key, actually gets blocked.
// Run with: node server/lib/license.test.js
const path = require('path');
const fs = require('fs');
const os = require('os');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-license-test-'));
process.env.WORKSHOP_DATA_DIR = dataDir;
delete process.env.CRAFTIUM_MODE; // single-tenant — this gate doesn't exist in multi-tenant mode at all
// Deliberately unreachable. None of the states this file needs to prove (no key, a key that's
// never been successfully checked) require a real round-trip to the vendor's licensing
// service — both resolve synchronously from server/lib/license.js's own cached settings.
process.env.LICENSE_SERVER_URL = 'http://127.0.0.1:1';

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

async function main() {
  const { startServer } = require('../index');
  const { server, port } = await startServer(0);
  const base = `http://localhost:${port}`;
  let cookie = '';
  async function call(method, p, body) {
    const res = await fetch(base + p, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, data };
  }

  // Before any admin exists at all, setup/login/meta/license must all still work — there'd be
  // no way to ever unlock the install otherwise.
  const metaBeforeSetup = await call('GET', '/api/meta/version');
  assert(metaBeforeSetup.status === 200, '/api/meta stays reachable even fully unlicensed, before any admin exists');
  const statusBeforeSetup = await call('GET', '/api/auth/status');
  assert(statusBeforeSetup.data.needsSetup === true && statusBeforeSetup.data.licenseRequired === true, 'a fresh install with LICENSE_SERVER_URL configured and no key reports licenseRequired even before setup');

  const setup = await call('POST', '/api/auth/setup', { name: 'Admin', username: 'admin', password: 'password123' });
  assert(setup.status === 200, 'setup itself is never blocked by the license gate — /api/auth is always exempt');

  const statusAfterSetup = await call('GET', '/api/auth/status');
  assert(statusAfterSetup.data.licenseRequired === true, 'still blocked right after setup — no key has been entered yet');

  // Every ordinary tenant-scoped route is blocked with no key at all.
  const materialsBlocked = await call('GET', '/api/materials');
  assert(materialsBlocked.status === 403 && materialsBlocked.data.error === 'license_required', 'a normal API route is blocked with no license key once LICENSE_SERVER_URL is configured');
  const updateBlocked = await call('GET', '/api/update/check');
  assert(updateBlocked.status === 403 && updateBlocked.data.error === 'license_required', 'self-update is blocked too, same as any other route');

  // The admin can still always reach /api/license to actually try to unlock it.
  const licenseGet = await call('GET', '/api/license');
  assert(licenseGet.status === 200 && licenseGet.data.status === 'unlicensed', '/api/license itself stays reachable while blocked, so there\u2019s a way out');

  // Entering a key that's never actually validated (the license server is unreachable here)
  // moves status from 'unlicensed' towards 'unchecked' — still not active, still blocked.
  const enterKey = await call('POST', '/api/license', { key: 'TEST-KEY-0000' });
  assert(enterKey.status === 200, 'entering a key succeeds even though the (unreachable) license server never confirms it');
  assert(['unchecked', 'unlicensed'].includes(enterKey.data.status), `an unreachable license server leaves status unresolved, not falsely active (got ${enterKey.data.status})`);
  const materialsStillBlocked = await call('GET', '/api/materials');
  assert(materialsStillBlocked.status === 403, 'a key that was never actually confirmed by the license server still leaves the install blocked');

  // A cashier (created via the always-exempt /api/auth/users, so account management keeps
  // working even while blocked) sees the same licenseRequired flag, but can't reach
  // /api/license at all — the exemption only whitelists the path, requireAdmin inside that
  // router still applies.
  const createCashier = await call('POST', '/api/auth/users', { name: 'Cash', username: 'cashier1', password: 'password123', role: 'cashier' });
  assert(createCashier.status === 200, 'account management (/api/auth/users) keeps working even while the install is blocked');
  await call('POST', '/api/auth/logout');
  const cashierLogin = await call('POST', '/api/auth/login', { username: 'cashier1', password: 'password123' });
  assert(cashierLogin.status === 200, 'logging in as the cashier still works — /api/auth/login is exempt');
  const cashierStatus = await call('GET', '/api/auth/status');
  assert(cashierStatus.data.licenseRequired === true, 'a non-admin also sees licenseRequired — every role is affected, not just admin');
  const cashierLicenseGet = await call('GET', '/api/license');
  assert(cashierLicenseGet.status === 403, 'a cashier still can\u2019t reach /api/license — the path exemption doesn\u2019t bypass requireAdmin');

  server.close();
}

main().then(() => {
  console.log(failures ? `\n${failures} assertion(s) failed.` : '\nAll assertions passed.');
  process.exit(failures ? 1 : 0);
}).catch((err) => {
  console.error('Test run crashed:', err);
  process.exit(1);
});
