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
router.get('/version', (req, res) => {
  res.json({ version, releaseNotes, mode: MODE, commit });
});

module.exports = router;
