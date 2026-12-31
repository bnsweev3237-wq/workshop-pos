// Shopify Admin API client + OAuth/webhook plumbing for the Shopify Sync add-on. Deliberately
// inert with no CRAFTIUM_SHOPIFY_CLIENT_ID/CLIENT_SECRET set, same convention as
// server/lib/billing.js with no CRAFTIUM_STRIPE_SECRET_KEY — isShopifyAppConfigured() is false
// and nothing here is ever called from an unconfigured install.
//
// One Shopify app (one client id/secret pair, registered once in the Shopify Partner Dashboard)
// serves every tenant — each tenant authorizes it against their OWN store via standard OAuth,
// the same way one real Shopify public app works for any number of independent merchants. There
// is no per-tenant Shopify app registration.
const crypto = require('crypto');
const { getSessionSecret } = require('./secret');

const CLIENT_ID = process.env.CRAFTIUM_SHOPIFY_CLIENT_ID || '';
const CLIENT_SECRET = process.env.CRAFTIUM_SHOPIFY_CLIENT_SECRET || '';
const API_VERSION = '2024-10';

// Deliberately narrow — only what inventory sync actually needs. write_orders is NOT requested:
// this integration never creates/modifies a Shopify order, only reads them (read_orders) to
// learn what sold. read_locations is required separately from read_inventory — Shopify gates
// GET /locations.json on it specifically (getPrimaryLocationId below), caught live when a real
// connect attempt 403'd with "This action requires merchant approval for read_locations scope."
const SCOPES = 'read_products,write_products,read_inventory,write_inventory,read_orders,read_locations';

function isShopifyAppConfigured() {
  return !!CLIENT_ID && !!CLIENT_SECRET;
}

// A real Shopify store domain is always exactly "<name>.myshopify.com" — rejecting anything
// else here means every other function in this file can trust the value without re-validating
// it, and a typo'd/malicious shop param never reaches an outbound request.
const SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
function isValidShopDomain(shop) {
  return typeof shop === 'string' && SHOP_RE.test(shop);
}

// The OAuth "state" param round-trips through Shopify's own servers and back to our fixed,
// platform-wide callback URL (a Shopify app's redirect URIs are a small exact-match allowlist
// configured once in the Partner Dashboard — not something that can vary per tenant subdomain),
// so by the time the callback runs there's no tenant Host header, session cookie (a tenant
// subdomain's session cookie is never sent to the platform host), or other context to recover
// which tenant started this. Signing {tenantId, shop, nonce, iat} with the same per-install
// secret as session cookies makes the state value self-verifying and tamper-proof without
// needing any server-side storage for it between the redirect out and the callback back in.
const STATE_MAX_AGE_MS = 10 * 60 * 1000;
function signState(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, iat: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verifyState(state) {
  const [body, sig] = String(state || '').split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', getSessionSecret()).update(body).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!payload.iat || Date.now() - payload.iat > STATE_MAX_AGE_MS) return null;
  return payload;
}

function authorizeUrl({ shop, tenantId, redirectUri }) {
  const state = signState({ tenantId, shop });
  const params = new URLSearchParams({ client_id: CLIENT_ID, scope: SCOPES, redirect_uri: redirectUri, state });
  return `https://${shop}/admin/oauth/authorize?${params.toString()}`;
}

// Shopify signs the OAuth callback's own query string (separately from webhook signing below) —
// this must pass before the `code` is trusted enough to exchange for a real access token.
function verifyCallbackHmac(query) {
  const { hmac, ...rest } = query;
  if (!hmac) return false;
  const message = Object.keys(rest).sort().map((k) => `${k}=${rest[k]}`).join('&');
  const expected = crypto.createHmac('sha256', CLIENT_SECRET).update(message).digest('hex');
  return expected.length === hmac.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(hmac));
}

// expiring=1 is required — as of late 2026 Shopify's Admin API rejects the old non-expiring
// kind outright (403 "Non-expiring access tokens are no longer accepted"), so every new
// connection has to ask for an expiring one and be ready to refresh it (see refreshAccessToken
// below). Form-urlencoded, per Shopify's own docs for this field.
async function exchangeCodeForToken({ shop, code }) {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code, expiring: '1' }).toString(),
  });
  if (!res.ok) throw new Error(`Shopify token exchange failed: ${res.status} ${await res.text().catch(() => '')}`);
  return res.json(); // { access_token, refresh_token, scope, expires_in, refresh_token_expires_in }
}

// The access token this app gets is only valid for expires_in seconds (Shopify's current value
// is 1 hour) — this exchanges the refresh token for a fresh access token (and a fresh refresh
// token; Shopify rotates it on every use) before that happens. Same endpoint as the initial
// exchange, different grant_type.
async function refreshAccessToken({ shop, refreshToken }) {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      grant_type: 'refresh_token', refresh_token: refreshToken,
    }).toString(),
  });
  if (!res.ok) throw new Error(`Shopify token refresh failed: ${res.status} ${await res.text().catch(() => '')}`);
  return res.json(); // { access_token, refresh_token, scope, expires_in, refresh_token_expires_in }
}

// Verifies an inbound webhook's X-Shopify-Hmac-Sha256 header against the raw request body —
// must run against the untouched bytes, same reasoning as server/lib/billing.js's own Stripe
// signature check (see server/index.js for where this route gets the raw body).
function verifyWebhookHmac(rawBody, hmacHeader) {
  if (!hmacHeader) return false;
  const expected = crypto.createHmac('sha256', CLIENT_SECRET).update(rawBody).digest('base64');
  const a = Buffer.from(expected), b = Buffer.from(String(hmacHeader));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function apiRequest(shop, accessToken, method, path, body) {
  const res = await fetch(`https://${shop}/admin/api/${API_VERSION}${path}`, {
    method,
    headers: {
      'X-Shopify-Access-Token': accessToken,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
  if (!res.ok) throw new Error(`Shopify API ${method} ${path} failed: ${res.status} ${text}`);
  return json;
}

// Shopify sets inventory per-location; this app has no concept of multiple locations, so it
// always uses the shop's first/primary one. Fetched once right after connecting and stored on
// shopify_connection.location_id — see server/routes/shopify.js.
async function getPrimaryLocationId(shop, accessToken) {
  const { locations } = await apiRequest(shop, accessToken, 'GET', '/locations.json');
  return locations && locations[0] && locations[0].id ? String(locations[0].id) : null;
}

// callbackUrl is the platform-wide webhook receiver (server/routes/platformShopify.js), with the
// tenant id baked into the path — see that file's own comment for why (no tenant context exists
// on an inbound webhook the way a tenant subdomain request has one).
async function registerOrderWebhook(shop, accessToken, callbackUrl) {
  return apiRequest(shop, accessToken, 'POST', '/webhooks.json', {
    webhook: { topic: 'orders/create', address: callbackUrl, format: 'json' },
  });
}

module.exports = {
  isShopifyAppConfigured, isValidShopDomain, authorizeUrl, verifyState,
  verifyCallbackHmac, exchangeCodeForToken, refreshAccessToken, verifyWebhookHmac,
  apiRequest, getPrimaryLocationId, registerOrderWebhook,
};
