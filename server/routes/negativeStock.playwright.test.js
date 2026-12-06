// Standalone Playwright pass (same convention as variants.playwright.test.js) for the client
// side of "Allow stock to go negative" (server/routes/settings.js's allowNegativeStock): with
// it off, the Sell page has to refuse to add more of something than it has on hand *before* a
// sale is ever attempted — not let the ticket build up and only reject at checkout. The HTTP-
// level server enforcement itself (and the setting's own on/off plumbing) is already covered by
// negativeStock.smoke.test.js; this file is specifically the UI layer on top of it.
// Run with: node server/routes/negativeStock.playwright.test.js
const path = require('path');
const fs = require('fs');
const os = require('os');
const { chromium } = require('playwright');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-negstock-pw-'));
process.env.WORKSHOP_DATA_DIR = dataDir;

const { startServer } = require('../index');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
  else console.log(`ok: ${msg}`);
}

async function main() {
  const { server, port } = await startServer(0);
  const browser = await chromium.launch();

  try {
    const page = await browser.newPage();
    await page.goto(`http://localhost:${port}/`);
    await page.waitForSelector('#setupName', { timeout: 10000 });
    await page.fill('#setupName', 'Admin');
    await page.fill('#setupUsername', 'admin');
    await page.fill('#setupPassword', 'password123');
    await page.click('#loginSubmit');
    await page.waitForSelector('#tabs button[data-tab="pos"]', { state: 'visible', timeout: 10000 });

    await page.evaluate(async () => {
      await fetch('/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Widget', price: 10, cost: 1, stock: 1 }) });
      await fetch('/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Gadget', price: 5, cost: 1, stock: 0 }) });
      await fetch('/api/items', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Scrunchie', price: 6, cost: 1, stock: 0, variantGroups: [{ name: 'Color', values: ['Red'] }], variants: [{ values: ['Red'], stock: 1 }] }),
      });
      await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allowNegativeStock: false }) });
    });
    await page.reload();
    await page.waitForSelector('#tabs button[data-tab="pos"]', { state: 'visible', timeout: 10000 });
    await page.click('#tabs button[data-tab="pos"]');

    // --- A plain item already at 0 is disabled outright, not just styled ---
    await page.fill('#posSearch', 'Gadget');
    await page.waitForSelector('#posItems .pos-item', { timeout: 10000 });
    const gadgetDisabled = await page.evaluate(() => document.querySelector('#posItems .pos-item').disabled);
    assert(gadgetDisabled === true, 'a plain item already at 0 stock is a disabled tile, not just styled red');

    // --- A plain item with exactly 1 left: first add succeeds, a second is refused with a
    // toast, before any sale is attempted — never silently queued for checkout to reject ---
    await page.fill('#posSearch', 'Widget');
    await page.waitForSelector('#posItems .pos-item', { timeout: 10000 });
    const widgetDisabledAt1 = await page.evaluate(() => document.querySelector('#posItems .pos-item').disabled);
    assert(widgetDisabledAt1 === false, 'a plain item still at 1 in stock is not disabled');
    await page.click('#posItems .pos-item');
    await page.waitForSelector('.tline .qstep span', { timeout: 10000 });
    assert((await page.textContent('.tline .qstep span')).trim() === '1', 'the first Widget was added to the ticket');
    await page.click('#posItems .pos-item');
    await page.waitForTimeout(300);
    const toast1 = await page.textContent('.toast');
    assert(toast1.includes('Only 1') && toast1.includes('Widget'), `adding a second Widget is refused with a clear toast (got "${toast1.trim()}")`);
    assert((await page.textContent('.tline .qstep span')).trim() === '1', 'the ticket still shows only 1 Widget — the refused add never touched it');

    // --- The ticket's own "+" stepper is refused the same way, not just the initial add ---
    await page.click('.tline .plus');
    await page.waitForTimeout(300);
    const toast2 = await page.textContent('.toast');
    assert(toast2.includes('Only 1'), `the ticket's own "+" button is refused past what is on hand (got "${toast2.trim()}")`);
    assert((await page.textContent('.tline .qstep span')).trim() === '1', 'qty is still 1 after the refused "+"');
    await page.click('.tline .del'); // clear the ticket before the next check

    // --- A variant's own row in the picker is disabled the same way once it hits 0 ---
    await page.fill('#posSearch', 'Scrunchie');
    await page.waitForSelector('#posItems .pos-item', { timeout: 10000 });
    await page.click('#posItems .pos-item');
    await page.waitForSelector('#variantPickModal:not([hidden])', { timeout: 10000 });
    const redRowDisabled = await page.evaluate(() => document.querySelector('.variant-pick-row').disabled);
    assert(redRowDisabled === false, 'Red at 1 in stock is not disabled in the picker');
    await page.click('.variant-pick-row');
    await page.waitForSelector('#variantPickModal', { state: 'hidden', timeout: 10000 });
    // Re-open the picker and try to add a second one — refused the same way as the plain item,
    // even though the picker row itself still shows the catalog's stock (not yet reflecting
    // what's already sitting unsold in this ticket).
    await page.click('#posItems .pos-item');
    await page.waitForSelector('#variantPickModal:not([hidden])', { timeout: 10000 });
    await page.click('.variant-pick-row');
    await page.waitForTimeout(300);
    const toast3 = await page.textContent('.toast');
    assert(toast3.includes('Only 1') && toast3.includes('Red'), `adding a second Red is refused the same way (got "${toast3.trim()}")`);

    // --- Scanning an out-of-stock item's barcode is refused too, and never clears the search
    // box or claims it was added ---
    const gadgetItemNo = await page.evaluate(async () => {
      const items = await (await fetch('/api/items/full')).json();
      return items.find((i) => i.name === 'Gadget').itemNo;
    });
    await page.fill('#posSearch', gadgetItemNo);
    await page.press('#posSearch', 'Enter');
    await page.waitForTimeout(300);
    const toast4 = await page.textContent('.toast');
    assert(toast4.includes('Only 0') && toast4.includes('Gadget'), `scanning an out-of-stock item's own number is refused (got "${toast4.trim()}")`);
    assert(await page.inputValue('#posSearch') === gadgetItemNo, 'the scanned number is left in the search box, not cleared, since nothing was added');

    // --- Turning the setting back on restores the old "never blocked while adding" behavior ---
    await page.evaluate(async () => {
      await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allowNegativeStock: true }) });
    });
    await page.reload();
    await page.waitForSelector('#tabs button[data-tab="pos"]', { state: 'visible', timeout: 10000 });
    await page.click('#tabs button[data-tab="pos"]');
    await page.fill('#posSearch', 'Gadget');
    await page.waitForSelector('#posItems .pos-item', { timeout: 10000 });
    const gadgetDisabledAfter = await page.evaluate(() => document.querySelector('#posItems .pos-item').disabled);
    assert(gadgetDisabledAfter === false, 'with the setting back on, a 0-stock item is clickable again (just styled red)');
    await page.click('#posItems .pos-item');
    await page.waitForSelector('.tline .qstep span', { timeout: 10000 });
    assert((await page.textContent('.tline .qstep span')).trim() === '1', 'and actually adds it to the ticket');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  if (failures > 0) { console.error(`\n${failures} assertion(s) failed.`); process.exit(1); }
  console.log('\nAll assertions passed.');
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
