const express = require('express');
const db = require('../db');
const { requireAdmin, requireLogin } = require('../middleware/auth');
const { getBool, setBool, getSetting, setSetting } = require('../lib/settings');

const router = express.Router();

// Read-only for anyone logged in — Reports (open to admin/manager/lead) needs to know
// whether to show the "Sales by user" breakdown or explain why it's off, and the Sell page
// (every role) needs defaultCardProcessorId to preselect a processor when tendering by card.
// Only the Settings page itself (admin-only) can change either.
const publicSettings = () => ({
  trackSaleAttribution: getBool('trackSaleAttribution', true),
  defaultCardProcessorId: getSetting('defaultCardProcessorId', ''),
  // Default true — matches the behavior every one of these surfaces already had before this
  // setting existed (checkout, a manual Sell, and sending/adjusting consignment inventory all
  // went through for the full amount regardless of recorded stock). Turning it off is an
  // explicit, opt-in choice to block those instead once stock (an item's own, or a specific
  // variant's) would go below 0.
  allowNegativeStock: getBool('allowNegativeStock', true),
});

router.get('/', requireLogin, (req, res) => {
  res.json(publicSettings());
});

router.post('/', requireAdmin, (req, res) => {
  const { trackSaleAttribution, defaultCardProcessorId, allowNegativeStock } = req.body || {};
  if (typeof trackSaleAttribution === 'boolean') setBool('trackSaleAttribution', trackSaleAttribution);
  if (typeof allowNegativeStock === 'boolean') setBool('allowNegativeStock', allowNegativeStock);
  if (typeof defaultCardProcessorId === 'string') {
    // Normalize a stale/unknown id to "no default" instead of storing a dangling reference —
    // e.g. the processor it pointed at was deleted since the dropdown that sent this was built.
    const valid = defaultCardProcessorId === '' || db.prepare('SELECT 1 FROM card_processors WHERE id = ?').get(defaultCardProcessorId);
    setSetting('defaultCardProcessorId', valid ? defaultCardProcessorId : '');
  }
  res.json(publicSettings());
});

module.exports = router;
