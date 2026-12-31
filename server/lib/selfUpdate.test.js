// Standalone test (same pattern as server/lib/license.test.js — no test framework in this
// repo) for the pm2-sibling-restart addition to applyUpdate() (CRAFTIUM_PM2_SIBLINGS), and for
// CRAFTIUM_UPDATE_BRANCH actually being the branch checkForUpdate() fetches against. The latter
// is exercised for real against this checkout's own real git remote (this file runs inside a
// real clone of the project either way) rather than mocked, since BRANCH itself isn't exported
// for a unit test to inspect directly — a nonexistent branch name failing, and the real default
// 'master' succeeding, is what actually proves the env var reaches the git command.
// Run with: node server/lib/selfUpdate.test.js

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

async function main() {
  // No CRAFTIUM_PM2_SIBLINGS at all — the default for every existing single-process deploy.
  delete process.env.CRAFTIUM_PM2_SIBLINGS;
  const { restartSiblingProcesses: restartNone } = require('./selfUpdate');
  await restartNone();
  assert(true, 'restartSiblingProcesses() resolves with nothing configured (no-op, nothing to restart)');

  // A sibling name that doesn't correspond to any real pm2 process (and pm2 itself may not
  // even be on PATH in this test environment) — must still resolve, not reject.
  delete require.cache[require.resolve('./selfUpdate')];
  process.env.CRAFTIUM_PM2_SIBLINGS = 'not-a-real-pm2-process, also-not-real ';
  const { restartSiblingProcesses: restartFake } = require('./selfUpdate');
  let threw = false;
  try { await restartFake(); } catch { threw = true; }
  assert(threw === false, 'a sibling that fails to restart (unknown name / no pm2 binary) is swallowed, not thrown — never fails the update');

  delete process.env.CRAFTIUM_PM2_SIBLINGS;

  // ---- CRAFTIUM_UPDATE_BRANCH ----
  delete process.env.CRAFTIUM_UPDATE_BRANCH;
  delete require.cache[require.resolve('./selfUpdate')];
  const { checkForUpdate: checkDefault } = require('./selfUpdate');
  const defaultResult = await checkDefault();
  assert(defaultResult.available !== undefined, 'with no CRAFTIUM_UPDATE_BRANCH set, checkForUpdate() still runs cleanly against the real default (master)');

  process.env.CRAFTIUM_UPDATE_BRANCH = 'this-branch-definitely-does-not-exist-anywhere';
  delete require.cache[require.resolve('./selfUpdate')];
  const { checkForUpdate: checkBogus } = require('./selfUpdate');
  let bogusThrew = false;
  try { await checkBogus(); } catch { bogusThrew = true; }
  assert(bogusThrew, 'CRAFTIUM_UPDATE_BRANCH actually reaches the git fetch — a nonexistent branch name fails instead of silently falling back to master');
  delete process.env.CRAFTIUM_UPDATE_BRANCH;
}

main().then(() => {
  console.log(failures ? `\n${failures} assertion(s) failed.` : '\nAll assertions passed.');
  process.exit(failures ? 1 : 0);
}).catch((err) => {
  console.error('Test run crashed:', err);
  process.exit(1);
});
