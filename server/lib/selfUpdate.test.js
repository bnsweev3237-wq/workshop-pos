// Standalone test (same pattern as server/lib/license.test.js — no test framework in this
// repo) for the pm2-sibling-restart addition to applyUpdate() (CRAFTIUM_PM2_SIBLINGS). The
// actual git pull / npm install / pm2 restart behavior isn't exercised here — this only proves
// restartSiblingProcesses() is genuinely best-effort: a sibling that can't actually be
// restarted (no real pm2 process by that name, pm2 itself maybe not even installed in this
// test environment) is swallowed, never thrown, so one bad/typo'd sibling name can never take
// down an otherwise-successful update.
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
}

main().then(() => {
  console.log(failures ? `\n${failures} assertion(s) failed.` : '\nAll assertions passed.');
  process.exit(failures ? 1 : 0);
}).catch((err) => {
  console.error('Test run crashed:', err);
  process.exit(1);
});
