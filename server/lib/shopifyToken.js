// Encrypts/decrypts a Shopify Admin API access token for storage in shopify_connection.
// access_token_encrypted — a bearer credential as sensitive as any other secret in this app, so
// it's never stored in plain text (unlike e.g. tenants.stripe_customer_id, which is just an
// identifier, not a secret). Keyed from the same per-install/platform secret already used for
// session cookies (server/lib/secret.js), so there's no separate key to generate, store, or
// rotate — rotating CRAFTIUM_SESSION_SECRET (multi-tenant mode) or deleting data/session.secret
// (self-hosted) would also invalidate every stored token, same as it already invalidates every
// session.
const crypto = require('crypto');
const { getSessionSecret } = require('./secret');

function keyFromSecret() {
  return crypto.createHash('sha256').update(getSessionSecret()).digest();
}

// AES-256-GCM: a random 12-byte IV per call (never reused — this isn't a deterministic cipher)
// plus the 16-byte auth tag, both prepended to the ciphertext and base64-encoded as one string
// so there's a single TEXT column to store, not three.
function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFromSecret(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

function decrypt(encoded) {
  const buf = Buffer.from(encoded, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFromSecret(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

module.exports = { encrypt, decrypt };
