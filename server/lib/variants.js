// A variant's display label is never stored — it's always derived from its values array,
// e.g. ["Red","S"] -> "Red / S". Shared by every route that composes a variant into a
// customer-facing name (sales.js, customOrders.js, consignment.js, items.js's lookup route).
function variantLabel(values) {
  return (Array.isArray(values) ? values : []).map((v) => String(v)).filter(Boolean).join(' / ');
}

module.exports = { variantLabel };
