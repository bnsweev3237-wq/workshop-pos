const express = require('express');
const { execFileSync } = require('child_process');
const path = require('path');
const { version } = require('../../package.json');
const releaseNotes = require('../release-notes');
const { MODE } = require('../mode');

const router = express.Router();

// Read once at startup rather than per-request — git shells out and the commit
// can't change without a restart anyway. Missing/non-git checkouts just get null,
// never a crash.
let commit = null;
try {
  commit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: path.join(__dirname, '..', '..'),
    encoding: 'utf8',
  }).trim();
} catch {
  commit = null;
}

// Deliberately the one unauthenticated route in the whole API — a version number and
// changelog aren't sensitive, and showing them even on the login screen is useful. `mode`
// lets the client hide multi-tenant-irrelevant UI (self-update, license key entry, host disk
// usage) without a separate authenticated call just to find that out. `commit` lets a staging
// environment find out exactly which build production is running (see scripts/staging-reset-*.sh).
//
// `envBanner` is deliberately read live, not cached at startup like `commit` — it's just an
// env var lookup, so there's no cost to always reflecting the current value. Unset on
// production; staging's ecosystem.config.js sets CRAFTIUM_ENV_BANNER so the UI can show an
// unmissable "this is staging" banner using code that's otherwise byte-for-byte identical to
// production's (staging's code is reset to match production's exact commit — see
// scripts/staging-reset-*.sh — so this can't be a hardcoded difference between the two).
router.get('/version', (req, res) => {
  res.json({ version, releaseNotes, mode: MODE, commit, envBanner: process.env.CRAFTIUM_ENV_BANNER || null });
});

module.exports = router;
