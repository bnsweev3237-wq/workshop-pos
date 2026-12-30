# Craftium — standalone edition

![Craftium](docs/logo.png)

A pricing calculator + point-of-sale app for a small workshop/craft business, built to be
installed standalone (desktop or a customer's own web host) rather than run as a hosted
multi-tenant service. Single business per install, no account signup, no cloud dependency.

Ported from an earlier prototype built as a Claude.ai artifact. The pricing math, POS flow,
and reporting logic are unchanged; the storage and auth layers are new — this version has a
real backend and a real database instead of relying on a third-party platform's capabilities.

## Status (first milestone)

Working end to end, tested:
- Calculator (materials, labor, overhead, markup/margin/multiplier pricing)
- Material library — each material can be tagged with where it's bought from (a user-managed
  list in Settings, prepopulated with common sites) and a saved product link, with a
  "Check price" button that tries to fetch the current price from that link for you to
  review (see "Checking material prices" below). An optional photo, automatically
  resized/compressed on upload same as an item's, shows as a thumbnail in the material row —
  click it (or an item's) to see it full-size.
- Items (make/sell stock tracking) — either priced from materials/labor/overhead ("made"),
  or entered directly as a cost and sale price ("resale", for things bought ready-made and
  resold as-is). An item can belong to more than one category (comma-separated), used to
  target charity rules (below) and to bulk-select items for an event. An optional photo,
  automatically resized/compressed on upload, shows as a thumbnail in the Items list.
- Sell / point of sale — requires signing in; every role can reach it, but the base cashier
  role is restricted there (see roles below)
- Four account roles — add/remove, reset passwords, change role, all from Settings
  (admin-only). See "Roles" below for exactly what each one can do.
- Reports — core stats, revenue-by-day chart, top items, payment-type breakdown, a
  collapsible cost/profit-by-item breakdown (tap an item to see its materials drill-down),
  an events ledger with "true profit" (event sales profit minus booth/space cost, for
  splitting proceeds among partners), and PDF export via the browser's native print-to-PDF
  (no bundled PDF library, so it keeps working with no internet connection)
- A version number and "What's new" release notes viewer in the footer
- Optional per-sale attribution ("who rang this up") — a Settings toggle, on by default,
  shown on receipts and in a Reports breakdown by user; off means nothing new gets recorded,
  not just hidden
- A sign-out button in the header
- Charity giving — set up one or more rules per event (from the event's setup form on the
  Sell page): a % of profit for a specific item category, and/or a checkbox to apply a % to
  every sale at the event. Reports calculates and shows what's owed, overall, per event, and
  broken out by category in each event's wrap-up.
- Events can be set up ahead of time as drafts and started later with one click ("Upcoming
  events" on the Sell page), with a per-event item selection — down to a "bringing X of
  these" quantity per item — that can also be bulk-set by category, and can be cloned into
  a new draft. Printable packing lists and barcoded price tags are generated from that same
  per-event item selection.
- Line discounts (% or $, admin/manager/lead only), tax rate presets by state, and an
  item-number lookup on the Sell page that doubles as a barcode-scanner input.
- Card processors (Settings, admin-only) — an editable list of who you take card payments
  through and each one's transaction fee, prepopulated with common processors. The Sell page
  asks which one took a card sale; Reports subtracts the fee from an event's "true profit"
  and breaks sales out by processor. See "Card processors" below.
- A Custom Orders tab for tracking made-to-order/custom pieces from request to pickup, with
  its own catalog-linked items, totals/payment tracking, and printable packing list and
  purchase order.
- A free-text notes field on items, for your own reference — never shown on the Sell page.
- Custom branding (Settings, admin-only) — a business name and logo that show up in the app
  header, the sign-in screen, and at the top of printed packing lists/purchase orders, plus
  an accent color that re-skins the app. See "Branding" below.
- Test mode — a full, independent sandbox (items, materials, events, sales, and custom
  orders each have their own test-side copy) for practicing or training without touching
  real data.
- Database maintenance (Settings, admin-only) — copy real data into the test sandbox, or
  purge everything.
- A Duplicates review panel (Settings) grouping same-named items/materials for cleanup.
- Every section of the Settings page can be collapsed by clicking its heading, remembered
  per browser.
- Returns — process a return against a past sale from its receipt, netted out of every Reports
  figure automatically. See "Returns" below.
- An "Export accounting CSV" button in Reports, and Export/Import CSV buttons on the Items and
  Materials tabs for bulk spreadsheet edits. See "CSV import/export" below.
- Email alerts (Settings, admin-only) — an SMTP config reused for any email this app sends,
  starting with an optional daily low-stock digest. See "Email alerts" below.
- Licensing (Settings → License, admin-only) — the "Stand Alone" product: an instance can be
  given a key and checks in with a central license server. Opt-in per deploy (set
  `LICENSE_SERVER_URL`) — unconfigured, which is every install's default today, the app runs
  exactly as it always has. Once configured, a missing/invalid/expired license actually blocks
  the app. See "Licensing — single-tenant mode only" below.
- Item variants — user-defined dimensions (e.g. Color, Size) combined into every combination,
  each with its own stock and an optional price override. See "Item variants" below.
- Settings → Inventory, admin-only — an "Allow stock to go negative" toggle (on by default) that
  can instead block a sale, manual Sell, or consignment send once it would take an item or
  variant's stock below 0. See "Inventory" below.
- Settings → Sales tracking → Creators — a managed list a Calculator-tab item can be credited to
  (e.g. each maker in a shared booth), with a Reports → By creator breakdown of material cost
  owed back to them from whatever of theirs sold, by show. See "Reports" below.
- Items tab: checkboxes and a bulk-action toolbar (assign a creator, change price by a percent,
  add/remove a category, mark inactive/active, turn "hide when out of stock" on/off, or delete
  selected items), and an "Inactive"
  flag for an item no longer made/carried — hidden from the Sell page, Custom Orders, and
  Consignment everywhere (not just at events, like "not for shows"), while staying in the
  catalog, Items tab, and past sales, reversible anytime.
- A per-item "Hide from the Sell page when out of stock" option, for an item still actively
  made/carried but temporarily at zero (seasonal, made-to-order, between restocks) — drops it
  off the Sell grid entirely at zero stock instead of showing a disabled tile, and brings it
  back on its own the moment it's restocked. Custom Orders, Consignment, and barcode/QR lookups
  find it either way, unlike Inactive above.

Also working: an Electron desktop package — the same server and UI, running inside a native
window with its own per-install database in the OS's standard app-data folder — and a GitHub
Actions workflow that builds Windows/Mac/Linux installers automatically.

Not yet built:
- Docker packaging
- A subscription/billing system for issuing and renewing Stand Alone license keys — today
  that's CLI-only (`licensing/README.md`, `scripts/manage-license.js`); enforcement of a key
  once issued is built (see "Licensing — single-tenant mode only" below)

## Why SQLite, not Postgres

Each install is one business's own isolated instance — there's no multi-tenant scoping to
design for, so a single-file database is the right fit: no separate database server to
install or manage, and it backs up by copying a file. This also means stock updates during
checkout are protected by a real SQL transaction, not the lease-based workaround the artifact
version needed (that platform's database had no transactions at all).

## Running it

```
npm install
npm start
```

Visit http://localhost:4100. First visit prompts you to create the first admin account
(no login required to reach the Sell page itself). The SQLite database lives in `data/workshop.db`,
created automatically on first run — back it up by copying that file.

## Desktop app (Electron)

The same app, packaged as a native desktop window instead of something you open in a browser.
It runs the identical Express server internally (on `localhost`, picking a free port
automatically if 4100 is taken) and stores its database in the OS's standard per-user
app-data folder instead of a `data/` folder next to the code, so it survives reinstalls/updates
that replace the app bundle:

- macOS: `~/Library/Application Support/Craftium/data/`
- Windows: `%APPDATA%\Craftium\data\`
- Linux: `~/.config/Craftium/data/`

**Renamed from "Workshop POS":** the app-data folder name comes from the product name, so an
install made before the rename stored its database under a `Workshop POS` folder instead of
`Craftium`. A fresh install of the renamed build won't see that old data automatically — copy
`Workshop POS/data/workshop.db` into the new `Craftium/data/` folder (same filename) to carry
an existing database forward, or just start fresh if there's nothing worth keeping yet.

**Try it without building an installer:**

```
npm run electron
```

**Build installers** (`.dmg` / `.exe` / `.AppImage`) with `electron-builder`:

```
npm run dist         # current platform
npm run dist:mac
npm run dist:win
npm run dist:linux
```

Output lands in `dist/`.

`better-sqlite3` is pinned to v13+, which ships prebuilt N-API binaries for every platform
bundled directly in the npm package — no compiler, no Visual Studio/Xcode command line tools,
no separate rebuild step for Electron vs. plain Node, and no network access needed beyond the
initial `npm install`. (It does require Node.js ≥ 22, which is why Electron is pinned to a
version recent enough to bundle Node ≥ 22 internally — an older Electron with an older bundled
Node will crash on startup when it tries to load the database.)

App icon: `build/icon.png` (Linux), `build/icon.icns` (macOS), `build/icon.ico` (Windows) —
electron-builder picks these up automatically by convention, no config needed. The web app's
favicon/touch icon live in `public/favicon.png` and `public/icons/icon-192.png`. All of them
are generated from one master design — see `build/icon-source.svg` for the vector original if
it ever needs to be regenerated at a different size or color.

Code protection (obfuscation, license keys, machine-locking) hasn't been added yet — `asar`
packaging is on by default, which deters casual browsing of the source but is not real DRM.
That's planned as a later phase; for now, treat this build as "not trivially editable by a
curious user," not "can't be reverse engineered by someone determined to."

## Roles

Four account roles, each strictly a subset of the one above it, except that only admins and
managers can edit pricing/materials:

| | Sell | Reports | Custom Orders | Calculator / Materials / Items | Settings |
|---|---|---|---|---|---|
| **Admin** | ✓ full | ✓ | ✓ | ✓ | ✓ |
| **Manager** | ✓ full | ✓ | ✓ | ✓ | — |
| **Lead** | ✓ full | ✓ | ✓ | — | — |
| **Cashier** | restricted | — | — | — | — |

A **cashier**'s Sell access is deliberately narrower than every other role's: no custom
(off-catalog) ticket items, no creating/editing/ending an event, no overriding a ticket
line's tax rate (it always uses whatever the open event actually specifies), and no line
discounts. All of these are enforced server-side (see `server/routes/sales.js` and
`server/routes/events.js`), not just hidden in the UI — a cashier's session gets a 403 (or
has the submitted value silently corrected or stripped) even on a direct API request, not
just a missing button.

## Event price adjustment

An event can carry its own price adjustment (Sell page → the event's gear icon → "Price
adjustment for this event"): a single percentage, positive to mark every item's price up or
negative to discount it. It only takes effect while that event is open — the catalog price
itself is never touched, so it reverts automatically once the event ends. It affects two
things: what's shown and charged at the Sell page (the item grid, search results, barcode
scans, and the resulting ticket line all use the adjusted price), and what prints on that
event's own labels (see Packing lists and price tags, below) — the label picker's prices
update live as you type the percentage, so what you see there always matches what will print.
It does not apply to custom (off-catalog) ticket items, custom orders, or anything printed
from the Items tab's own label tools, which always use the plain catalog price.

## Charity giving

Charity rules live on the **event**, not the item (Sell page → the event's gear icon →
Charity giving for this event). Each rule is either:
- a % of profit from sales of items tagged with a specific **category**, or
- a % of profit from **every** sale at the event (the "apply to all sales" checkbox).

An event can have several rules — e.g. 5% for the "Military" category and 2% for
"Education" — added one at a time with the "+ Add rule" button. Since an item can now belong
to more than one category, if more than one of an item's categories has a rule, the first
match alphabetically wins; otherwise the event's "all sales" rule (if any) applies instead.
Custom (off-catalog) ticket items never generate a charity figure, since there's no known
cost for them to take a percentage of profit from.

Each sale snapshots the matched rule, percentage, and dollar amount *at the time*, per line,
so a later change to an item's category or an event's rules never rewrites history. Reports
shows the total owed for the selected date range, a per-event figure (in the Events ledger,
alongside true profit), and — inside each event's expandable panel — a "Charity wrap-up"
broken out by category (or "All sales"). This is informational reporting only — there's no
"mark as donated" ledger/payment-tracking workflow (yet).

The dollar amounts a rule produces are profit-derived, so they're stripped from every public
(cashier-visible) response the same way profit is — both the per-sale total and the per-line
figures only appear in the admin/manager/lead Reports endpoints.

## Automatic discounts

A discount rule takes a percentage or flat dollar amount off a line's price *at checkout*, with
no cashier action — unlike the manual per-line discount (a cashier/manager picks it per
ticket line) and unlike the event price adjustment above (one blanket % for every item at an
event, trusted from the client). A rule is either standalone or event-scoped:

- **Standalone** (Settings → Discounts): always active, on any sale, any time — for a
  permanent sale on a category, or store-wide.
- **Event-scoped** (Sell page → the event's gear icon → "Automatic discounts for this
  event"): only while that event is the one on the sale — for a weekend-fair sale that
  shouldn't outlast the event.

Each rule targets either a specific item **category** or **every item in scope** (the "all
items"/"all sales" checkbox — the event-wide equivalent of the catch-all charity rule). When
more than one rule could match the same line, the most specific one wins: the event's own
category rule beats the event's all-items catch-all, which beats the standalone category rule,
which beats the standalone all-items catch-all. Only one discount rule ever applies per line —
never stacked with another rule — but it always stacks with a line's own manual discount,
taken off first, with the manual discount then applied to what's left. A custom (off-catalog)
ticket item has no category, so only an all-items catch-all rule can ever discount it.

Matching is entirely server-side, from the item's actual categories and whatever rules are
configured at the moment of checkout — never trusted from the client, so a tampered request
can't skip or invent a discount. The Sell page ticket shows a live preview (labeled with which
rule matched, since — unlike the manual discount — the cashier didn't choose it) before
checkout confirms it. Each sale line snapshots the matched rule and dollar amount at the time,
so a later change to a rule or an item's category never rewrites a past sale's receipt, and a
partial return prorates the original amount rather than re-matching against today's rules.

## Items available at an event

By default every item in the catalog can be sold at any event — the same as before this
existed. An event can instead be scoped to just a chosen few (Sell page → the event's gear
icon → Items available at this event → "Selected items", then check off which ones): useful
for a smaller pop-up or a themed table where you're only bringing part of your catalog. A
whole category can be checked off at once instead of one item at a time — a one-time
convenience that checks whatever currently matches, not a live rule, so items added to that
category later aren't automatically included. While a selection is set, the Sell page's item
grid only offers the chosen items; everything else stays in the catalog untouched, just not
sellable at that particular event. Switching back to "All items" reverts immediately.
Materials and Items are also now searchable from their own tabs, and the item picker here has
its own search too. Both tabs also have a sort dropdown next to the search box — name (A–Z or
Z–A) or date added (newest or oldest first) — remembered per browser.

Each selected item can also have a quantity set — how many you're bringing to this
particular event, separate from (and never changing) its overall stock. The Sell page then
shows that as "remaining" for the item at this event, counting down as it sells; selling one
there reduces both that count and the item's overall stock. There's no hard stop at zero —
same as running low on overall stock, it's shown but doesn't block the sale. The remaining
count is never stored on its own; it's always the quantity you set minus however much has
sold there so far, so voiding a sale corrects it automatically with nothing extra to fix.
Leaving the quantity blank for an item means no limit — it's available up to whatever the
overall stock allows, same as before this existed.

An item can also be marked "Custom — don't bring to shows" on the Calculator (a checkbox
under its stock fields). That's a stronger, item-level version of the above: a marked item is
left off the Sell page's item grid at *any* event, regardless of that event's own item
selection — including one scoped to "All items" — so a one-off or made-to-order item never
needs to be remembered and excluded per event. It's still fully usable everywhere else: normal
pricing/stock tracking on the Calculator and Items tab, and sellable as usual on the Sell page
whenever no event is open.

## Draft (upcoming) events

An event doesn't have to be set up the moment it starts. Saving one as a draft instead of
starting it right away (the "When" choice on the event form) puts it in an "Upcoming events"
list on the Sell page, where it just sits — ready to go, including whatever items/quantities
and charity rules you've already set on it — until you hit "Start event". As many drafts can
exist at once as you want; only one event can be *open* (the live, active one) at a time per
test/real side, so starting a draft while another is already open is refused until that one
is ended first. An existing event (draft, open, or past) can also be cloned — its items/
quantities, charity rules, tax rate, and state carry over into a new draft, so a recurring
market doesn't have to be rebuilt from scratch each time. The clone always lands as a draft
regardless of the source event's own status.

Space/booth cost can be left at $0 — some events (an online sale, a friend's shop letting you
set up for free) genuinely have none, and that's not treated as a missing value. Expenses
beyond the space cost (travel, supplies, a booth fee paid separately) can be added from the same
gear-icon edit panel at any point: while it's still a draft, while it's the live open event (the
gear next to the break-even bar), or afterward from its row in the past-events history — nothing
about adding one depends on the event's current status.

## Packing lists and price tags

From an event's item picker: "Print packing list" gives a plain list of exactly what to bring
and how many of each (the per-item quantities if the event is scoped to "Selected items", or
every sellable item's current stock if it's open to the whole catalog — a "not for shows" item
never appears either way). Below it, "Print labels for this event" prints to actual price tags:
type how many labels you want for any item — leave it blank to skip that item — with name,
price, and, per the "Code on tag" select, either a scannable Code128 barcode or a QR code
encoding the item's own item number (or neither). Both use the browser's print dialog (no
bundled PDF library, same as Reports' PDF export). A USB barcode scanner, which types out a
barcode's digits like a keyboard, reads a barcode tag straight into the Sell page's search box:
scan one there and it's added to the ticket directly, instead of just filtering the grid the
way typing normally does. A QR code instead points a phone's camera at a public, no-login page
(`/i/<item number>`) showing just that item's name and price — nothing private (stock, cost,
notes) — handy for a customer to scan right off the tag; it isn't meant for restocking from the
Sell page the way a barcode is.

Price tags can print two ways: "Plain paper (cut out)" lays out as many tags as fit per page
with a dashed cut line around each one — any printer, any paper. Or pick a real Avery label
sheet size — 5160/8160 (30/sheet), 5162/8162 (14/sheet), 5163/8163 (10/sheet), the 2" round
22806 (20/sheet), or the address-label-sized 5167/8167 (80/sheet) and 5195/8195 (60/sheet) — and
the tags are positioned to land inside each sticker's own edges, filling one sheet before
starting the next. (In the print dialog, set Margins to "None" for the best alignment on real
label stock.) 5167 and 5195 are only half an inch to two-thirds of an inch tall, too short to
fit a legible barcode or QR code, so those two always print the item number as plain text
regardless of the "Code on tag" selection — pick any of the other sizes if you need a scannable
tag. An optional booth number, set on the event itself right next to the label picker, prints on
every tag either way — handy for a consignment shop or a multi-vendor show where more than one
seller's tags end up in the same display. "Include your logo" adds your uploaded logo (see
Branding, below) to each tag, scaled down to fit even the smallest label sizes; it's disabled
until a logo is actually uploaded.

A single item doesn't need a whole event for a tag reprint — click "Print labels" next to any
item on the Items tab for the same label sheet, code, and booth number options in a small
window, plus how many copies to print (handy for restocking a shelf with several of the same
tag). It remembers your last-used label sheet and barcode/QR choice between entry points, and
pre-fills the booth number from the currently open event if one has it set.

For more than one item at a time, there's also a "Print labels" section at the bottom of the
Items tab: same idea — type how many of each item to print, blank skips it — with its own
label sheet/code/booth options, filling sheets across the whole selection rather than one item
at a time. It always uses catalog price, not any event's adjustment (see below); print from the
event itself for event-adjusted pricing.

Every printed document — packing lists, price tags, purchase orders, and Reports' PDF export —
carries a small "Powered by Craftium" line at the bottom, independent of whatever business
branding the document's own letterhead shows above it. Price tags printed to an Avery sheet
skip this, since there's no room on a 1-inch sticker and it would otherwise waste a whole extra
sheet printing on its own page.

## Branding

Settings → Branding (admin-only) holds your business name, a logo, and an accent color:
- **Business name** replaces "Craftium" in the app header and on the sign-in screen, and
  heads up printed packing lists and purchase orders alongside the logo.
- **Logo** is uploaded as an image file (PNG/JPEG/WebP/SVG, under 1.5MB) and stored as a data
  URL in the database itself — no separate upload folder to back up, it travels with the
  rest of your data in the same SQLite file/backups. With none uploaded, the app header
  shows the Craftium mark in that spot instead of going logo-less — upload your own and it
  replaces it there. Printed packing lists/purchase orders don't get this fallback — with no
  logo set, those just show your business name, no image.
- **Accent color** re-skins the app's buttons, highlights, and links — pick one of the warm
  presets or any custom color. It's the one thing a shop can make its own; everything else
  in the palette (background, text, borders) stays fixed to keep contrast and readability
  consistent regardless of what color is picked.

"Reset all branding to default" clears all three in one step — back to plain Craftium
branding everywhere, no name, no logo, default accent — for undoing a shop's customization
entirely rather than reverting one field at a time.

All three are public, even logged out, since the sign-in screen itself shows them — none of
it is sensitive information (the same name/logo a customer already sees on a receipt).

A large Craftium banner at the top of the sign-in screen, and a small footer mark (every
tab), are independent of all of the above — they always show, regardless of what a
business's own branding is set to, so it's never unclear what the app underneath a
rebranded install is.
Changing it only takes effect after "Save branding"; nothing is applied live as you type.

## Inventory

Stock going negative — checkout, the Items tab's manual Sell action, and sending or adjusting
consignment inventory all going through for the full amount requested rather than stopping
short or erroring when the count on record runs out — is the default and has been since 0.14.0
("stock can go negative everywhere"). Settings → Inventory → "Allow stock to go negative" makes
it optional: turn it off and each of those three is blocked instead, with a clear message,
whenever it would take an item's own stock, or a specific variant's, below 0. A blocked attempt
makes no change at all — nothing partially happens. On by default on every existing and new
install, so nothing changes until an admin opts into the stricter behavior.

Turning it off also changes the Sell page itself, not just checkout: an item or variant already
at 0 can't be added to the ticket in the first place (a disabled tile, or a disabled row in the
variant picker), the ticket's own "+" refuses to add one more than is on hand, and scanning an
out-of-stock item's own barcode is refused and leaves the scanned number in the search box
rather than clearing it. Each of these is a client-side convenience on top of the same server-
side check — a tampered request still gets the same 409 rejection either way.

## Discounts

Each line on a ticket can get a discount — a % or a flat $ off that line's total, applied
before tax so tax is only ever charged on what was actually paid. Admin, manager, and lead
accounts can add one from the Sell page ticket; the cashier role can't — the control isn't
shown to it, and the server rejects a discount on a cashier's ticket even if sent directly,
so this isn't just a UI restriction.

## Promotions ("buy X get Y free")

An item in the Calculator tab's Pricing card can carry one "buy X get Y free" promo —
buy 2 get 1 free of itself, or buy 1 get 1 free of a different item entirely (like a free
cookie with a coffee). It is never added to the Sell page ticket automatically — the cashier
adds the reward item themselves, the same way they'd add anything else (tap its tile, scan its
barcode, search by name). Once enough of the trigger item is already in the ticket to cover it
(every multiple of the buy quantity earns another batch of free units — buy 4 at "buy 2 get 1
free" earns 2, not 1), adding the reward item prices that addition at $0 instead of its usual
price.

That $0 price is only ever a preview. What's actually earned is recomputed server-side at
checkout, from the real items and quantities in the ticket — never trusted from the client —
so it works the same for every role, including a cashier (who can't apply a discount at all
otherwise), and can't be inflated by tampering with the request: claiming more free than is
earned reprices that whole line back to full, rather than honoring any part of it. A quantity
that's already free (whether from this same promo or a manual discount) doesn't itself count
toward earning more, so a discount can't be stacked into an ever-larger free amount. A $0 line
for an item that isn't currently configured as anyone's promo reward is never touched — the
same manual-discount authority admin/manager always had, regardless of this feature. Deleting
an item that's set as another item's reward disables that promo entirely rather than silently
falling back to giving away the trigger item itself.

## Item variants

An item in the Calculator tab can carry its own variant dimensions — not picked from a preset
list, but typed in: a dimension name (e.g. "Color") and its comma-separated values (e.g. "Red,
Blue, Green"). "Generate combinations" then builds every combination across however many
dimensions are defined (Color × Size, etc.) as its own row, each with an independently tracked
stock count and, optionally, its own price override (defaults to the item's own price if left
blank). Regenerating after adding a value only adds new rows — it never removes an existing
one, so tweaking a dimension can't silently wipe out a combination's recorded stock.

Once an item has variants, it's always sold, tagged, ordered, and consigned by the specific
combination, never the item as a whole — the item's own stock stays at whatever it was (usually
0) and is never touched by a variant sale, consignment send, or custom order. Everywhere an
item shows up gets a variant picker instead of adding the item directly:
- **Sell page**: tapping a variant-bearing tile opens a small picker (name, stock, price) instead
  of adding it straight to the ticket; scanning or typing a variant's own item number (same
  item-number lookup used for a plain item) adds that exact combination directly, no picker
  needed.
- **Price tags**: printing a tag for a variant-bearing item (single-item, per-event, or the Items
  tab's bulk batch) picks which combination(s) and composes the item's name with the variant's
  label (e.g. "Scrunchie — Red"), using that combination's own resolved price and item number.
- **Custom Orders / Consignment**: adding an item that has variants shows a variant picker before
  the line is added; the order line or consignment entry's name and price are the specific
  combination's, and its own stock (not the item's) is what moves.

Not modeled: no per-variant cost or photo (cost basis and photo stay item-level), no CSV
import/export of variants, and Reports still aggregates by item — a sale of "Red" and "Blue" of
the same item rolls up together, not broken out per variant.

## Returns

A customer bringing something back — distinct from voiding a sale (the Sell page's existing
"Void sale," same-session "this never happened," which deletes the sale outright). A return is
a separate, later transaction against a past sale: the original sale stays exactly as recorded,
the way real accounting treats a return (in the period it happens, not a rewrite of the period
it was sold in).

From a sale's receipt — wherever one shows up: the Sell page's recent sales, or an event's own
sales list — "Return…" opens a line-by-line picker, capped by whatever's already been returned
against that sale so far. Pick how many of each line came back, how the refund went out (cash
or card/other), an optional reason, and it's processed: stock comes back, and the refund (with
its own share of tax, and a prorated share of any discount the line had) is recorded.

Every other figure in Reports — revenue, profit, by item, by salesperson, by event — nets a
return out automatically, the same arithmetic as a line with a negative quantity on it. Reports
also has its own "Returns" tab, just the record of each one (already netted out everywhere
else). Not modeled: a return doesn't claw back a charity pledge from the original sale, and no
card-processor fee is applied to the refund (real policies on that vary too much to generalize).

## Card processors

Settings → Card processors (admin-only) holds a list of who you take card payments through —
prepopulated with Square, Venmo, PayPal, Cash App, Stripe, and Clover at common approximate
rates, but these are starting points, not quotes: check the % and fixed fee against your own
processor agreement and adjust as needed, or delete what you don't use and add your own.

Each processor has an **Available** checkbox — uncheck it to keep its history and fee rate
without offering it on the Sell page for new sales (it isn't deleted, just not offered). You
can also pick a **default processor**, preselected on the Sell page's picker instead of
"Other / unlisted" — handy if you mostly take one. A disabled processor is never used as the
default even if it's still set as one; the picker just falls back to "Other / unlisted."

On the Sell page, tendering a sale by card (instead of cash) shows a "Card processor" picker —
any available (checked) processor, or "Other / unlisted" for a card payment through something
not in the list (no fee tracked). The fee itself (`total × fee % + fixed fee`) is computed and
stored server-side at checkout, as a snapshot of that processor's rate at the time — editing,
disabling, or deleting a processor later never rewrites a past sale's recorded fee, the same
reasoning as tax presets. If no processors are available at all, card sales work exactly as
before this feature existed: a plain "Card / Other" tender with nothing to pick and no fee
recorded.

Reports subtracts total card fees from an event's "true profit" (alongside booth/space cost),
shows a "Card processing fees" figure in the overview stats when there are any, and breaks
sales out by processor — volume, sale count, and fees — in its own card next to "Payment type".

## Tax rate presets

Settings can hold a list of your own named tax rate presets by state (sales tax % and, if it
differs, cash tax %) — add them once, then on any event's form, type the state and click "Fill
tax rate from preset" to fill both rate fields instead of retyping them. It's a one-time fill,
not a live link: editing a preset later never changes an event that already used it. There's
no built-in nationwide rate table — real local rates vary by city and county well beyond what
a single per-state number could cover, so this is only ever what you've entered yourself.

## Custom Orders

A separate tab (admin/manager/lead) for tracking made-to-order or custom pieces from request
to pickup — customer name and contact, due date, status, notes, and the items actually in the
order. It's deliberately separate from the regular Sell-page flow: an order is set up and
tracked here, the way you'd work through it in the shop, and ringing up the actual sale when
it's picked up still happens as its own step on the Sell page as usual.

An order's items are picked from your catalog — picking one fills in its current price, which
you can still override just for that order (a custom order doesn't always charge catalog
price). Each line is a snapshot: a later price change, or even deleting the catalog item,
never rewrites or orphans a line that already references it. Like an event's item picker, the
items section only becomes usable once the order has been saved once (fill in at least a
customer name first); saving keeps the form open afterward so you're not stuck re-opening it.
The order totals its lines, adds shipping if it's a shipping order, and shows amount paid and
balance due. "Amount paid" can be typed in by hand (e.g. a deposit taken by some other means)
and/or built up from one or more real sales rung up via "Check out" — see below; whichever way
it got there, it's a running total, never overwritten by the other.

An order with items gets a "Check out" button in the list — it loads the order's full items
(and shipping, if any) onto the Sell page ticket, ready to tender and complete exactly like
any other sale: pick cash or card (with a processor and fee, if you use those), and finish it
on the Sell page as usual. It's a real sale — counted in Reports, decrementing stock, the works
— and completing it links back to the order and adds the sale's total to amount paid
automatically. If the order already has something recorded as paid, checking out asks first,
since it loads the order's *full* items regardless — remove or adjust ticket lines before
completing if a sale is only meant to collect the remaining balance. Voiding a sale that paid
for an order reverses that credit and unlinks it, the same as voiding reverses anything else.

From an order with items, "Print packing list" gives a plain qty list of what's in it (reusing
the same printable format as an event's packing list), and "Print purchase order" gives an
itemized, customer-facing summary — item, quantity, price, line total, shipping, and the
running total/paid/balance — to hand over or send with the order.

An order defaults to in-person pickup, with a status of New → In progress → Ready for pickup
→ Picked up (changeable inline from the list). Checking "This order ships" instead brings up
a shipping address field, a shipping & handling charge, and a tracking number (filled in once
it's gone out) — the same statuses relabel themselves to Ready to ship / Shipped for a shipped
order, so the queue reads correctly either way. A shipping order with a charge set gets an
"Add shipping to ticket" button in the list, which switches to the Sell page and drops that
charge onto the current ticket as its own custom line, instead of retyping the amount there
by hand.

An order marked "Picked up" (or "Shipped") — the status track's last step either way — is
tucked out of the main list automatically, so finished orders don't pile up next to the ones
still in progress. Nothing is deleted or hidden for good: check the "Show completed" box above
the list, or filter by that status, to review them again; the explicit status filter always
wins over the checkbox, so filtering by "Picked up" shows exactly those regardless of it.

An order with items also gets a "→ Consignment" button (if Consignment is on your plan and at
least one partner's been added) for when it makes more sense to put the finished pieces in a
partner's shop than hand them straight to the original customer. Pick a partner and confirm —
every line in the order goes out to that partner's shelf in one go, through the exact same
`POST /api/consignment/items` each line on the Consignment tab's own "send inventory" form
already goes through, so stock comes out and the cost/price snapshot work identically either
way. The order itself is marked "Picked up" with a note recording where it went, rather than
deleted — its own line items stay as a record of what was ordered. If stock runs out partway
through (only possible with "Allow stock to go negative" off), whichever lines already went
out stay sent; there's no rollback, and the error says so.

## Reports

Reports is organized into sub-tabs (admin/manager/lead), sharing one date-range selector
across the ones that use it. Next to it, an "All events" dropdown lets you pick one specific
event instead — every sub-tab that reads from the date range (everything but Inventory, which
is always a point-in-time snapshot) then scopes to just that event's own sales, ignoring the
date range entirely for as long as an event stays picked; clicking a date-range button switches
back to range-based browsing. Both "Print this section" and "Print full report" (see below)
carry the same scoping over into the printed document, showing the event's name instead of a
date range wherever that'd otherwise appear.

- **Overview**: revenue/profit/tax stat tiles, revenue by day, top items, payment type split.
- **By salesperson**: revenue, true profit, and sale count per person who rang up a sale
  (requires the "sold by" setting to be on). Needs Settings → Sales tracking turned on.
- **By item**: cost and profit per item, with a per-material drill-down.
- **By creator**: for items credited to someone (Calculator tab → "Creator", managed in
  Settings → Sales tracking → Creators), the material cost you owe them back for whatever of
  theirs actually sold in the date range — tap a creator to break it out by show (or "No event"
  for a sale rung up with none open). A return nets its share back out automatically, the same
  arithmetic as everywhere else in Reports. Material cost and who's credited are both
  snapshotted onto the sale line at checkout, from the item's cost and credit at that exact
  moment — reassigning the item or renaming/deleting the creator later never rewrites a past
  sale's own figures.
- **Events**: every event with true profit after booth/space cost. Not date-range limited.
- **Inventory**: a point-in-time snapshot, not date-range limited — items on hand and what
  they're worth at full price ("potential revenue") and at cost ("stock value"), materials on
  hand and what they cost you, and a reorder list of anything at or below its low-stock
  threshold (the same threshold already used for the red low-stock badges elsewhere). Reading
  material cost/stock here is open to the same roles as the rest of Reports (admin/manager/
  lead) — previously materials data required admin/manager, which would have left a lead role
  unable to see this report; editing/deleting a material is still admin/manager only. The
  "Needs ordering" stat tile is a drill-down, not just a count — click it to reveal the actual
  list of low items/materials underneath, collapsed again on a second click.
- **Tax**: tax collected for the range, a day-by-day chart, and a breakdown by the actual rate
  charged — useful if cash and card ever use different rates.
- **Voids**: every voided sale in the range, with who rang it up and who voided it. Voiding a
  sale has always deleted it outright (stock gets restored); this is a permanent record of
  that happening, kept in a separate table so a void stays visible here even though the
  original sale is gone.
- **Returns**: every return in the range — see "Returns" above for what a return actually is
  and how it's netted into every other sub-tab here. This one is just its own record of each.

**Printable reports**: "Print this section" turns whichever sub-tab is open into its own
clean, letterhead-topped document — proper headings and tables, not a printed screenshot of
the interactive dashboard (its clickable drill-down rows, stat tiles, and search boxes don't
belong on paper). "Print full report" does the same for every sub-tab at once, combined into
one document with each section starting on its own printed page. Both reuse the browser's own
print-to-PDF (pick "Save as PDF" in the print dialog) — the same mechanism packing lists and
purchase orders already use, so there's no bundled PDF library and it keeps working fully
offline on a standalone install. Every section recomputes from whatever Reports already has
loaded for the current date range/test mode, so what prints always matches what's on screen
at that moment; the three bar charts (revenue by day, event trend, tax by day) are carried
over as-is from the live tab rather than redrawn, since they're already just plain, non-
interactive markup. Every printed page gets a "Page X of Y" number and a repeating "Powered
by Craftium" credit in its footer — not just once at the end — so the pages stay identifiable
once they're off the printer.

**Export accounting CSV**, next to the print buttons, downloads the currently-filtered date
range's sales and returns as a ledger-style CSV — one row per transaction (date, type, event,
tender, card processor, subtotal/tax/fee/total/profit, sold by), returns as negative amounts —
for handing to an accountant or importing into bookkeeping software. Separate from (and
simpler than) the Items/Materials CSV export under "CSV import/export" below, which is for
inventory, not transactions.

## Test mode

Test mode (the Sell page → "Enter test / training mode") is a full, independent sandbox:
items, materials, events, and sales each have their own separate test-side copy, alongside
the real ones. Switching test mode on or off switches every tab — Calculator, Materials,
Items, Reports, and Sell — over to that side, so practicing (including making items,
adjusting stock, and running sales) never touches real data or real stock. Reports shows
test data while test mode is on and real data while it's off, the same split as everywhere
else — it never mixes the two.

A banner reading "Test mode is on" shows above every tab, not just Sell, so it's never
ambiguous which side you're looking at. From that banner:
- **Exit test mode (keep test data)** — leaves test mode without deleting anything, so a
  half-finished practice run (an open test event, items you were trying out) is still there
  next time you turn test mode back on.
- **Clear test data now** — wipes the test side without leaving test mode.
- **Exit & purge test data** — leaves test mode and wipes the test side in one step.

All three only ever touch the test side (items, materials, events, sales, and any charity
rules on those test events) — the real side is never affected.

## Duplicates

Settings → Duplicates (admin only) groups items and materials that share a name — ignoring
case and extra/trailing whitespace, so "Wooden Keychain" and "wooden keychain " show up as the
same group even though they're not byte-for-byte identical. Most often this is a double-
submitted save or a CSV-imported row whose name didn't quite match an existing one closely
enough for the importer's own matching to catch (see "CSV import/export" above).

Only name groups with more than one entry are shown, each with enough to tell them apart —
item number or source, price, cost, stock, and when it was added — plus its own exact name in
quotes, so a case difference between two otherwise-identical-looking rows is visible. Deleting
one from here is the exact same action as deleting it from the Items or Materials tab (the
same confirmation, the same cleanup of anything that referenced it), just found by scanning
for duplicates instead of searching for it directly. The list is purely a read of what's
already there — nothing is merged or auto-deleted on its own.

## Database maintenance

Settings → Database maintenance (admin only):
- **Copy main → test** replaces whatever test data exists with a fresh, fully independent
  copy of the real items, materials, events, and sales — new ids throughout, with every
  cross-reference (an item's linked materials, a sale's event and line items) remapped to
  the new test-side copies — so test mode has realistic data to try things on without any
  risk of it ever touching the real catalog or figures.
- **Purge everything** permanently deletes every item, material, sale, and event, on both
  the real and test sides. Accounts, roles, and settings are kept. The admin has to type
  `DELETE` to enable the button, and the server checks that confirmation again independently
  rather than trusting the client. This can't be undone.

## Automatic backups

Once a day, the server takes a full backup of the live database (using SQLite's own online
backup API, so it's safe to run while the app is in use) and keeps it in `data/backups/` —
the 5 most recent are kept, older ones are removed automatically. A run is skipped (not
failed) if the server is low on disk space; it just tries again on the next scheduled run.
Settings → Automatic backups (admin only) lists current backups with download links, and has
a "Back up now" button for an on-demand one outside the daily schedule.

Each backup also has a **Restore** button, which replaces every bit of live data — items,
materials, sales, settings, everything — with that backup's, then restarts the server the
same way Software updates does (see below): a fresh backup of whatever was live is taken
automatically first, so restoring the wrong one by mistake is itself recoverable.

This is separate from the manual **Export backup** button in the header, which downloads a
portable JSON file of items/materials/sales/events you can re-import — the daily backups are
raw database snapshots meant for disaster recovery on this same install, not for moving data
between installs.

Settings → Disk space (admin only) shows a gauge of the filesystem the data directory lives
on — used/free/total, color-shifting from green to yellow at 70% used and red at 90% — plus a
breakdown of how much Craftium's own database and backups are using, including how much of
the database is item/material photos specifically (they're stored inline in the database
itself, not as separate files, so this is pulled from the actual column sizes rather than
anything `du` could find). A "Clear old backups" button deletes everything except the single
most recent backup, for freeing space immediately rather than waiting for the daily keep-5
pruning to age old ones out on its own. A "Purge all photos" button removes every photo from
every item and material (real and test side both) in one step and tries to reclaim the freed
space on disk immediately (a SQLite `VACUUM`, which itself needs roughly another copy of the
database's worth of free space to run — if that's not available the photos are still gone,
the file just doesn't shrink until a future vacuum has room to work with). Both are
destructive and can't be undone.

## Software updates

If the server is running from a git checkout (the documented VPS deploy, not the desktop
Electron build), Settings → Software updates (admin only) can check whether `origin/master`
has commits the running server doesn't, and apply them itself: `git pull --ff-only` followed
by `npm install`. After a successful update the server exits on purpose — a process manager
(the deploy guide sets this up with `pm2`) restarts it running the new code. Without one,
the server just stops and needs to be started by hand. On the desktop app, or any install
that isn't a git checkout, this section explains that and doesn't offer the button.

**Running more than one pm2 process off the same checkout** (e.g. a single-tenant instance and
a separate multi-tenant one, both deployed from one shared git clone — the exact setup the
original VPS deploy guide walks through) — set `CRAFTIUM_PM2_SIBLINGS` to a comma-separated list
of the *other* pm2 process names to restart whenever an update is applied from either one, e.g.
`CRAFTIUM_PM2_SIBLINGS=craftium-mt` on the single-tenant process's own env, and
`CRAFTIUM_PM2_SIBLINGS=craftium` on the multi-tenant one's. Both share the same checkout and
`node_modules`, so one `git pull`/`npm install` already updates the code both run from — this
only adds the restart, so updating *either* one actually brings both up to date, instead of
the other silently running stale code in memory until it happens to be restarted some other
way. Unset by default; a single-process deploy needs nothing here and nothing changes for it.
A sibling that fails to restart (a typo'd name, pm2 itself down) is logged but never fails the
update itself — the code is already pulled and installed regardless.

## Licensing — single-tenant mode only ("Stand Alone")

Settings → License (admin only) lets an instance be given a key and checks in once a day
against a central license server the vendor runs — see `licensing/README.md` for that side.

**Opt-in per deploy, via one environment variable.** With no `LICENSE_SERVER_URL` configured
(the default for every install today, including the desktop app and this one), the app runs
exactly as it always has, fully unrestricted — nothing here ever activates on its own. Once an
operator sets `LICENSE_SERVER_URL` (necessary to phone home at all), that install becomes a real
"Stand Alone" product: `server/lib/license.js`'s `requireLicenseForApi` middleware (mounted in
`server/index.js`'s `createSingleTenantApp()`) blocks every `/api/*` route — including
self-update — unless the install has a currently valid, checked-in license (`isLicenseActive()`:
status `active` and not past the 30-day offline grace period). Three prefixes stay reachable even
while blocked, so there's always a way out: `/api/auth` (so an admin can still be created and can
still sign in), `/api/license` (admin-only, so they can actually enter/check a key), and
`/api/meta`. Static files and the app shell are never touched — the frontend shows its own
"License required" screen (with a key-entry form for an admin) instead of a blank page, driven by
a new `licenseRequired` flag on `GET /api/auth/status`.

Tested in `server/lib/license.test.js`, which boots a real server with `LICENSE_SERVER_URL` set
to an unreachable address — proving the gate itself (blocked with no/unconfirmed key, every
exempt prefix still working, every role sees the block) without needing a real licensing
service. `server/routes/singleTenant.regression.test.js` is the other half: it never sets that
env var, proving every existing deploy stays completely unaffected.

`hasFeature()`/`checkUsageCap()`/`checkRoleSeatCap()` are a separate, lower-stakes concern — individual
feature flags/usage caps a license can carry, default-allow when unconfigured either way. No
tiers have been decided for the desktop/VPS product itself yet. **Hosted multi-tenant mode is
different: plans and real usage caps are already live there** — see "Hosted multi-tenant mode"
below, which is what repurposes this same `hasFeature()`/`checkUsageCap()` plumbing.

## Hosted multi-tenant mode

Alongside the desktop app and the single-tenant VPS deploy above, Craftium can also run as a
shared, multi-tenant platform — one process serves many independent businesses ("tenants"),
each signed up at their own subdomain, each with their own fully isolated database. This is a
third mode, not a replacement: a single-tenant install with no `CRAFTIUM_MODE` set behaves
exactly as everything above describes, completely unaffected by any of this.

**Turning it on** — set these environment variables before starting the server:

- `CRAFTIUM_MODE=multi-tenant`
- `CRAFTIUM_SESSION_SECRET` — a random string, 32+ characters; the server refuses to boot
  without one. (Single-tenant mode doesn't need this — it still generates and persists its own
  per-install secret automatically, as always.)
- `CRAFTIUM_BASE_DOMAIN` — the domain tenants sign up under, e.g. `app.example.com`, with DNS
  for both that domain and `*.app.example.com` pointed at the server
- `CRAFTIUM_DATA_ROOT` — where the control-plane database and every tenant's own data directory
  live (optional, defaults to a local `data/` directory)
- `CRAFTIUM_POOL_MAX` / `CRAFTIUM_POOL_IDLE_MS` — tune the per-tenant connection pool (optional,
  sensible defaults)
- `CRAFTIUM_SMTP_HOST` / `_PORT` / `_SECURE` / `_USER` / `_PASS` and `CRAFTIUM_PLATFORM_FROM` —
  the platform's own outgoing mail server and "from" address. Used for tenant receipt emails and
  low-stock alerts (a tenant only ever controls their own "from" name and alert recipient, never
  the SMTP host itself — letting a tenant point a shared process at an arbitrary host would be a
  real SSRF risk once many tenants share one process), and also for the platform's own account
  emails: the signup verification link and the welcome email (see "Signup and email
  verification" below). These env vars are now just the initial/fallback config — the same
  settings can be viewed, changed, and test-sent from the admin console's "Platform email
  settings" card with no redeploy or restart, which is the easier way to change providers later.
  Nothing here is required to boot; with none of it set, the server starts normally and logs a
  warning that account verification emails won't send until it's configured one way or the other.
- `CRAFTIUM_STRIPE_SECRET_KEY` / `CRAFTIUM_STRIPE_WEBHOOK_SECRET` and one
  `CRAFTIUM_STRIPE_PRICE_<PLAN>` per paid plan (`CRAFTIUM_STRIPE_PRICE_BASIC` /
  `_PRO` / `_COSIGNER` — trial has no price, it's free) — self-serve subscription billing
  (upgrading/managing a plan from a tenant's own Settings tab, via Stripe Checkout and the
  Stripe customer portal — see "Billing" below). All optional and unrelated to boot either way:
  with none of it set, the server starts normally and the Billing card simply doesn't appear in
  Settings — nothing in the app is gated by this. (This is a different opt-in from
  `LICENSE_SERVER_URL` above: that one actually blocks the self-hosted product once set, this
  one never gates anything, a tenant on an unpurchasable plan just can't check out into it yet.)

**Isolation** — one SQLite file per tenant, not shared tables with a `tenant_id` column. A
tenant is resolved from the subdomain in the request's `Host` header before anything else runs
(never from a client-controlled header like `X-Forwarded-Host`), and every database access for
the rest of that request is transparently routed to that tenant's own file — an
`AsyncLocalStorage`-backed proxy, see `server/db/index.js` and `server/tenancy/`. There is no
fallback: code that somehow runs with no resolved tenant throws rather than silently touching
any default/shared connection. Self-update and database restore (both of which end the whole
process in single-tenant mode) are platform-operator actions only here, never a tenant's.

**Plans** — `trial`, `basic`, `pro`, and `cosigner` (defined in `server/lib/plans.js`) gate both
features (Sell, Custom Orders, Consignment) and usage caps (items, materials, and staff seats
*per role*, not a flat total) — a tenant over a cap gets a clear "upgrade to add more" message,
never a silent failure:

| Plan | Features | Items / Materials | Admin / Manager / Lead / Cashier seats |
|---|---|---|---|
| `trial` | everything | unlimited | 1 / 0 / 0 / 0 |
| `basic` | Materials + Items only (manual inventory, no Sell/Orders/Consignment) | 150 / 400 | 1 / 0 / 0 / 0 |
| `pro` | everything except Consignment | unlimited | 1 / 1 / 0 / 2 |
| `cosigner` | everything | unlimited | 2 / 2 / 2 / 5 |

The `lead` role only exists on `cosigner` or above — trial/basic/pro can't create one at all
(seat cap of 0). A tenant's `usage_caps_override_json`/`feature_flags_override_json` columns
(set directly, or through the admin console's per-tenant seat editor on a `cosigner` tenant —
see "Admin console" below) layer on top of a plan's defaults for a one-off grant, e.g. a
Cosigner customer who's bought extra seats; `staffAccountsByRole` is merged key-by-key so an
override of just `{ cashier: 7 }` doesn't wipe out the plan's own manager/lead numbers. An
operator can always assign a tenant's plan manually (the CLI below, or the admin console's
per-tenant plan dropdown); once billing (below) is configured and a tenant has a real
subscription, Stripe webhooks keep this same column in sync automatically — a manual override
still works but can be overwritten by the next subscription event.

**Billing** — self-serve subscription payment via Stripe (`server/lib/billing.js`), groundwork
that's completely inert with no `CRAFTIUM_STRIPE_SECRET_KEY` set: nothing in the app changes,
and the "Billing" card simply doesn't appear in a tenant's Settings tab. Once configured
(the env vars above — a secret key, a webhook signing secret, and a Stripe Price id for each
purchasable plan), a tenant's own admin can start a
subscription (Stripe Checkout — this server never sees card details) or manage an existing one
(cancel, update a card, switch plans — the Stripe customer billing portal) straight from
Settings. `POST /api/platform/stripe-webhook` is the one fixed, platform-wide endpoint a Stripe
account is configured to send subscription events to; it verifies Stripe's signature on the
request before touching anything, and keeps a tenant's `plan` column in sync automatically:
active/trialing adopts whichever plan the subscribed price maps to, and canceled/unpaid falls
back to the free `trial` plan (data and the account itself are untouched — this is not the same
as suspension). A past-due payment just updates the status shown in Settings while Stripe's own
retry schedule runs; nothing is cut off mid-grace-period. Going canceled-like also starts the
30-day deletion clock described below (`tenants.canceled_at`); resubscribing clears it.

**Signup and email verification** — the sign-up form (`/signup.html`) links to `/terms.html` and
`/privacy.html` above its submit button; both are static pages, not lawyer-reviewed, with a few
business-specific values (entity name, data retention, governing law) left as placeholders —
update them before relying on this for real subscribers. Signup collects an owner email address
and sends a clickable verification link to it (same platform mail config as above); login is
blocked with a clear "check your email" message (and a resend option) until that link is clicked. Clicking it
also logs the owner straight into their new shop — same trust model as a password-reset email —
and triggers a welcome email with a link to the in-app quick-start guide (`/quickstart.html`,
also linked from the signup success screen). Tenants created via the operator CLI skip this
(`node scripts/tenant-admin.js create <slug> <businessName> <username> <password> <email>
[ownerName]` — an operator creating one by hand has already vetted the address out of band).

**Admin console** — platform staff sign in separately, at `/admin` on the base domain (e.g.
`https://app.example.com/admin`) — a completely separate login from any tenant's own, never
reachable on a tenant's subdomain. Two roles: `support` can view every tenant and its disk
usage, use "Open" to start a support session inside a tenant's account, and reset a tenant
user's password; `admin` can do everything `support` can, plus change a tenant's plan, suspend/
reactivate a tenant, create a tenant by hand, trigger a platform-wide update, manage other staff
accounts, change the platform's outgoing email settings (the "Platform email settings" card —
same config the env vars above seed, editable live, with a test-send button), and permanently
delete a tenant once it's eligible (see below). Day-to-day tenant operations are meant to live
here, not over SSH — the operator CLI below still exists for scripting and the rare case the
console itself is unreachable (e.g. no staff accounts at all), but a password reset, a suspend,
or creating a one-off tenant no longer needs shell access.

**Automated deletion review queue** (`server/tenancy/deletion.js`) — the enforcement side of the
Terms/Privacy pages' promise that a closed shop's data is kept for 30 days, then deleted. Nothing
deletes on its own: the "Canceled" column in the admin console's tenant list shows how long ago
each tenant's Stripe subscription went canceled-like (`tenants.canceled_at`, set and cleared
automatically by the billing webhook above), and once that's 30+ days, a `Delete` button appears
for `admin` staff only (`support` can see the countdown but not act on it). Deleting requires
typing the tenant's own subdomain back to confirm, then permanently removes its entire data
directory from disk — there is no undo, and no second backup copy kept elsewhere once it's gone.
The control-plane row itself survives with `status: 'deleted'` (an audit-log entry records who
did it and when) so there's a record the account existed at all, even though its data isn't
recoverable. The actual 30-day eligibility check happens server-side regardless of what the
console shows, so a stale page or a direct API request can't delete a tenant early. There's
deliberately no fully-automatic path here — a platform admin always has to look at the queue and
click Delete themselves; if that's ever not wanted, `server/tenancy/deletion.js`'s
`listPendingDeletions()`/`deleteTenantPermanently()` are the two functions a cron-style job would
call instead.

**Trial lifecycle** (`server/tenancy/trialLifecycle.js`) — the opposite of the deletion queue
above: fully automatic, no admin review, because a trial that never converts is low-stakes and
high-volume (every signup is a `trial`, by far the most common thing to clean up). A daily sweep
auto-suspends a still-unconverted `trial` tenant (`plan` still `'trial'`, `canceled_at` still
null — the latter is what keeps this from double-counting a tenant that actually had a paid
subscription and canceled, which is the deletion queue's job instead) 30 days after signup, then
permanently deletes it the same way the queue above does 45 days after signup. The owner's email
is then blocked from starting another trial for 2 years — enforced in
`server/tenancy/provision.js` at signup, checked against the audit-log entry the sweep itself
leaves behind (`tenant_deleted_trial_expired`), so it survives the tenant's own row having
nothing else left to check against. Converting to a paid plan at any point clears the tenant out
of this sweep entirely; an operator-created tenant (`scripts/tenant-admin.js create`) is exempt
from the email block, same as it's already exempt from email verification.

The "Open" button is the one deliberate exception to tenant isolation anywhere in this system:
it mints a one-time, 5-minute, single-tenant-scoped link rather than ever touching a tenant's
password. Consuming it on the wrong tenant's host is rejected outright, even though the token
itself is real and unexpired. While a support session is open, *every* session on that tenant —
including the real account holder's own, already-open one — sees a banner saying so, and either
side can end it. Visible disclosure, not a silent backdoor, was a deliberate choice here.

**Operator CLI** (`scripts/tenant-admin.js`) — run with `CRAFTIUM_DATA_ROOT` set to match the
running server:

```
node scripts/tenant-admin.js create <slug> <businessName> <username> <password> <email> [ownerName]
node scripts/tenant-admin.js list [status]
node scripts/tenant-admin.js suspend <slug>
node scripts/tenant-admin.js activate <slug>
node scripts/tenant-admin.js set-plan <slug> <trial|basic|pro|cosigner>
node scripts/tenant-admin.js reset-password <slug> <username> <newPassword>
node scripts/tenant-admin.js migrate-all
node scripts/tenant-admin.js create-staff <username> <password> <admin|support>
node scripts/tenant-admin.js list-staff
node scripts/tenant-admin.js remove-staff <username>
```

**Verification** — standalone adversarial test scripts cover this mode specifically:
`server/routes/multitenant.isolation.test.js` (tenant data isolation under adversarial
conditions — spoofed headers, cross-tenant cookie replay, a hand-tampered session row, 400
concurrent requests with the connection pool forced to evict constantly; also every plan tier's
features and per-role seat caps including override-merging, and the trial lifecycle sweep —
auto-disable, auto-delete, and the 2-year email block, including that converting to a paid plan
exempts a tenant and that an operator-created one is exempt from the email block),
`server/routes/
platformAdmin.test.js` (the admin console, the impersonation mechanism — including that a token
minted for one tenant is rejected outright on another tenant's host — and the deletion review
queue, including that a tenant can't be deleted before its 30-day clock runs out even via a
direct request), `server/routes/billing.test.js` (billing's "inert with no key configured"
behavior, the webhook route's real HMAC signature verification against its raw request body, the
plan-sync policy for every subscription status, and that canceled_at starts/clears correctly),
and `server/routes/singleTenant.regression.test.js` (proves none of this changed single-tenant
behavior).

## Sell page on a phone

Below the same ~860px width where the rest of the app switches to a single column, the Sell
page's ticket moves out of the normal page flow into a bottom sheet: a persistent bar shows
the live item count and total, and tapping it slides the full ticket (lines, tax, tender,
checkout) up from the bottom instead of it sitting buried below the entire item grid and sales
history. Desktop and tablet keep the original side-by-side layout untouched.

## Offline mode (Sell page only)

Craftium is installable as a PWA (add it to a tablet's home screen — a service worker caches
the app shell so it opens even with no connection) and the **Sell page specifically** keeps
working when the connection drops mid-session: ringing up items, checking out, and voiding a
sale you haven't synced yet all still work, using the last-known item list and stock cached on
the device. Completed sales are queued locally (in IndexedDB) and synced to the server
automatically the moment the connection comes back — each carries a client-generated id so a
retried sync after a dropped connection can't record the same sale twice. An orange banner
shows while offline and while sales are still waiting to sync, with a manual "Sync now" option.

This is deliberately scoped to just the Sell page. Calculator, Materials, Items, Reports, and
Settings all still require a live connection — you wouldn't normally edit pricing or materials
mid-sale at a booth anyway, and giving every screen the same offline/sync treatment would be a
much bigger undertaking for little real benefit.

A couple of limitations worth knowing: stock shown while offline is whatever was last synced,
so two devices offline at once could both "sell" the last unit of something — the same risk
any offline point of sale has, there's no way around it without a connection. And opening the
app for the very first time with no connection at all won't work — it needs to have loaded
successfully at least once (e.g. at the start of the day) before it can fall back to cached
data; what it supports is losing the connection *during* a session, not never having had one.

## Material sources & checking prices

Settings → Material sources (admin only) is a plain editable list of where materials get
bought from — prepopulated on first run with common ones (Amazon, Temu, Walmart, Home Depot,
Lowe's, Michaels, Hobby Lobby, Etsy, AliExpress, eBay), but otherwise just ordinary data: add,
rename, or remove any of them. Nothing about any specific site is hardcoded — the seeded list
is only a starting point. Removing a source un-tags any material that had it, rather than
leaving it pointing at something that no longer exists.

A material in the library can be tagged with one of these sources and a saved link to its
exact product listing (admin/manager, same as the rest of the Materials tab). Click the 🔗
button on a material's row to open that link field and a **Check price** button.

"Check price" fetches that page and tries to read off a current price, then shows it next
to the material's existing price for you to accept or ignore — it never updates the price on
its own. None of these sites offer a price-lookup API for personal/small-business use, so
this works by reading whatever structured price data a page happens to include for search
engines (the same kind of data behind rich search results) — which means it can fail
outright: the site may block the request, or may only render its price with JavaScript that
a plain page fetch never runs. A failed check always says so rather than guessing, and a
successful one is always one click away from being applied, never automatic.

## CSV import/export

The Items and Materials tabs each have **Export CSV** / **Import CSV** buttons (admin/manager)
— a spreadsheet-friendly way to bulk-edit stock, prices, and the like in Excel/Google Sheets
and bring the changes back in, separate from the full-fidelity JSON "Export/Import backup" in
the header (which is for whole-catalog restore/migration, matched by internal id).

Items export covers the inventory-relevant fields only — name, item number, type, category,
price, cost, stock, low-stock threshold, "not for shows," and notes — not a "made" item's
materials recipe, labor time, or overhead %, which doesn't fit a flat CSV row. Materials
export covers name, source, product link, price, yield, stock, and low-stock threshold.

Importing **matches each row to an existing item or material and updates it, or creates a new
one if nothing matches** — items first by item number (if the column's filled in and it's a
real one), then by name; materials by name only. A row that matches the same item/material
another row in the same file already claimed is treated as a new entry instead of overwriting
that first row's update. **A blank cell leaves that field unchanged** on an existing row (so a
sheet that's just a stock recount doesn't need every other column filled in too), but becomes
a zero/empty default when creating something new. For materials, a Source name that doesn't
already exist in Settings is created automatically rather than rejected.

## Email alerts

Settings → Email alerts (admin only) holds one outgoing mail server (SMTP) config, reused for
any email alert this app sends — host, port, SSL/TLS on or off, username/password, a "from"
address, and where alerts go. Nothing is sent until a host, "from" address, and recipient are
all set. The password is never echoed back once saved — the field just shows "leave blank to
keep unchanged" — and "Send test email" sends one to the configured recipient right away, to
confirm the setup actually works before relying on it for something nobody's watching happen.

The first (and so far only) thing that uses it is a **daily low-stock digest**: turn on "Email
me when stock is low" and, once a day, if anything in the real catalog (never test-mode stock)
is at or below its low-stock alert level, you get a summary email listing what and how much is
left. Nothing is sent on a day nothing's low. A "Check now" button runs the same check
immediately, for trying it out without waiting for the next scheduled run.

Not modeled (yet, but the SMTP setup above is reusable for it): per-order or per-event alerts,
a digest frequency other than daily, or more than one recipient.

## Security model

This section describes single-tenant mode (the desktop app and the VPS deploy above). Hosted
multi-tenant mode has its own, separate isolation model — one SQLite file per tenant, a
subdomain resolved only from the raw `Host` header, and a deliberately narrow, visibly-disclosed
exception for platform support access — covered in "Hosted multi-tenant mode" above, not here.

- Every page requires a login — there's no anonymous access anymore. The only unauthenticated
  route is `/api/meta/version` (just a version number and changelog).
- **Sell page**: reachable by any role — ticket, checkout, event setup, void sale, test mode —
  except that cashiers get the restricted version described above.
- **Calculator / Materials / Items**: admin and manager only.
- **Reports**: admin, manager, and lead. The server never sends per-sale profit data to a role
  below that (a dedicated `/api/sales/full` endpoint is the only place profit figures are
  served from).
- **Settings**: admin only, full stop — adding/removing accounts, changing roles, resetting
  passwords, the sales-attribution toggle, managing the material sources list, database
  maintenance (copy-to-test, purge), backups, and software updates. The update feature never
  takes a repo/branch from the request — it's hardcoded to this install's own checkout and
  `origin/master`, so there's no way to point it anywhere else.
- **Item cost/materials**: the item list used by the Sell page never includes cost or materials
  data — only name, price, stock, and item number. Full item data requires Reports-level
  access or higher.
- Every one of the above is checked server-side on every request, independent of the UI — a
  role's server session is rejected with 403 on a route it can't use even if it guesses the
  URL or calls the API directly.
- Passwords are bcrypt-hashed; sessions are server-side, cookie-based, httpOnly, and marked
  `Secure` (HTTPS-only) automatically when the app detects it's being served over HTTPS —
  e.g. the documented nginx + Let's Encrypt VPS deploy — without breaking a plain-HTTP LAN
  install (a booth with no domain/cert).
- Sign-in is rate-limited (10 attempts per IP per 15 minutes) — a deployed, internet-reachable
  install isn't exposed to unlimited password guessing.
- The "Check price" feature's server-side fetch resolves the saved product link's hostname
  and refuses to request anything that resolves to a private, loopback, or link-local address
  (including a cloud provider's instance metadata address) — checked on every redirect hop,
  not just the original link, so a malicious or compromised account can't use it to probe this
  server's own internal network.
- Baseline hardening headers are set on every response (via `helmet`), including a
  Content-Security-Policy scoped to exactly what the app actually loads (its own script, its
  own stylesheet plus inline styles, and Google Fonts — nothing else), clickjacking protection
  (`X-Frame-Options: SAMEORIGIN` / `frame-ancestors 'none'`), and HSTS (which browsers ignore
  entirely over plain HTTP, so it doesn't affect a no-TLS LAN install).
- "Forgot password" recovery: any admin can reset anyone's password from Settings. There's no
  outbound email in this version, so if you're the *only* admin and get locked out, recovery
  requires direct access to the server (see below).
- A password set by someone other than the account's own owner — a brand-new account's
  initial password, or an admin's reset — must be replaced the moment that account next signs
  in. There's no way to reach the app with an admin-chosen password still in place.

### Manually resetting a password (last-admin lockout)

```
node -e "
const bcrypt = require('bcryptjs');
const db = require('./server/db');
db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE username = ?')
  .run(bcrypt.hashSync('newpassword', 12), 'theusername');
console.log('done');
"
```
