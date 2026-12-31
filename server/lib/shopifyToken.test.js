// Standalone test (no test framework in this repo — same pattern as server/lib/license.test.js
// and server/lib/selfUpdate.test.js). Run with: node server/lib/shopifyToken.test.js

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

function main() {
  process.env.CRAFTIUM_MODE = 'multi-tenant';
  process.env.CRAFTIUM_SESSION_SECRET = 'a'.repeat(48);
  const { encrypt, decrypt } = require('./shopifyToken');

  const token = 'shpat_' + 'f'.repeat(32);
  const encoded = encrypt(token);
  assert(encoded !== token, 'the encrypted form is never the plaintext token itself');
  assert(decrypt(encoded) === token, 'decrypting what was just encrypted returns the exact original token');

  const second = encrypt(token);
  assert(second !== encoded, 'encrypting the same token twice produces different output (random IV per call, not a deterministic cipher)');
  assert(decrypt(second) === token, 'the second encoding still decrypts back to the same original token');

  let threw = false;
  try { decrypt(encoded.slice(0, -4) + 'abcd'); } catch { threw = true; }
  assert(threw, 'a tampered/corrupted ciphertext fails to decrypt (auth tag mismatch) instead of silently returning garbage');

  if (failures > 0) { console.error(`\n${failures} assertion(s) failed.`); process.exit(1); }
  console.log('\nAll assertions passed.');
}

main();
