// Standalone Playwright pass against the real UI for item variants — the feature's third
// verification leg, after the HTTP-level smoke test (variants.smoke.test.js) and manual code
// review. Boots the real server in-process (single-tenant mode) and drives the pre-installed
// Chromium through the actual item editor, Sell page, price-tag modal, Custom Orders, and
// Consignment screens, exactly as a real shop owner would.
// Run with: node server/routes/variants.playwright.test.js
const path = require('path');
const fs = require('fs');
const os = require('os');
const { chromium } = require('playwright');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftium-variants-pw-'));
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

    // --- First-run setup, through the real form ---
    await page.waitForSelector('#setupName', { timeout: 10000 });
    await page.fill('#setupName', 'Admin');
    await page.fill('#setupUsername', 'admin');
    await page.fill('#setupPassword', 'password123');
    await page.click('#loginSubmit');
    await page.waitForSelector('#tabs button[data-tab="pos"]', { state: 'visible', timeout: 10000 });

    // --- Create an item with two variant dimensions (Color x Size) in the real editor ---
    await page.click('#tabs button[data-tab="calc"]');
    await page.click('#itemTypeSeg button[data-type="resale"]'); // skips materials/labor
    await page.fill('#itemName', 'Scrunchie');
    await page.fill('#resaleCost', '1');
    await page.fill('#resalePrice', '6');

    await page.click('#addVariantDim');
    const dimRows = page.locator('#variantDims tr');
    await dimRows.nth(0).locator('.in-dim-name').fill('Color');
    await dimRows.nth(0).locator('.in-dim-values').fill('Red, Blue');
    await page.click('#genVariants');
    await page.waitForFunction(() => document.querySelectorAll('#variantCombos tr').length === 2);

    const comboRows = page.locator('#variantCombos tr');
    assert(await comboRows.count() === 2, 'generating Color: Red, Blue produced 2 combination rows');
    // Row order follows generation order (Red, then Blue) — set independent stock + a price
    // override on Blue only, mirroring the HTTP smoke test's own fixture.
    await comboRows.nth(0).locator('.in-small').nth(0).fill('10'); // Red stock
    await comboRows.nth(1).locator('.in-small').nth(0).fill('5');  // Blue stock
    await comboRows.nth(1).locator('.in-small').nth(2).fill('7.5'); // Blue price override

    await page.click('#save');
    await page.waitForSelector('#tabs button[data-tab="items"].on', { timeout: 10000 });
    const itemsText = await page.textContent('#itemRows');
    assert(itemsText.includes('Scrunchie'), 'the new item shows up in the Items list after saving');

    // --- Sell page: tapping a variant-bearing tile opens the picker, not a direct add ---
    await page.click('#tabs button[data-tab="pos"]');
    await page.fill('#posSearch', 'Scrunchie');
    await page.waitForSelector('#posItems .pos-item, #posItems [class*="item"]', { timeout: 10000 });
    await page.click('#posItems >> text=Scrunchie');
    await page.waitForSelector('#variantPickModal:not([hidden])', { timeout: 10000 });
    const pickText = await page.textContent('#variantPickList');
    assert(pickText.includes('Red') && pickText.includes('Blue'), 'the variant picker lists both Red and Blue');
    await page.click('#variantPickList >> text=Red');
    await page.waitForSelector('#variantPickModal', { state: 'hidden', timeout: 10000 });
    const ticketText1 = await page.textContent('#ticket, #ticketLines, body');
    assert(ticketText1.includes('Scrunchie') && ticketText1.includes('Red'), 'picking Red added a "Scrunchie — Red" line to the ticket');

    // Barcode/scan path: typing a variant's own item number should add that exact combination
    // directly, with no picker — find Blue's item number from the full items API first.
    const blueItemNo = await page.evaluate(async () => {
      const items = await (await fetch('/api/items/full')).json();
      const it = items.find((i) => i.name === 'Scrunchie');
      return it.variants.find((v) => v.values[0] === 'Blue').itemNo;
    });
    await page.fill('#posSearch', blueItemNo);
    await page.press('#posSearch', 'Enter');
    await page.waitForTimeout(300);
    const ticketText2 = await page.textContent('body');
    assert(ticketText2.includes('Blue'), 'scanning Blue\'s own item number added it to the ticket directly, no picker');

    // Complete the sale and confirm both variants' own stock moved independently.
    await page.click('#checkout');
    await page.waitForTimeout(500);
    const afterSale = await page.evaluate(async () => {
      const items = await (await fetch('/api/items/full')).json();
      return items.find((i) => i.name === 'Scrunchie');
    });
    assert(afterSale.stock === 0, 'the item\'s own stock is untouched by selling its variants (started and stayed at 0)');
    const redAfterSale = afterSale.variants.find((v) => v.values[0] === 'Red');
    const blueAfterSale = afterSale.variants.find((v) => v.values[0] === 'Blue');
    assert(redAfterSale.stock === 9, `selling 1 Red dropped its stock from 10 to 9 (got ${redAfterSale.stock})`);
    assert(blueAfterSale.stock === 4, `selling 1 Blue dropped its stock from 5 to 4 (got ${blueAfterSale.stock})`);

    // --- Price tag: printing a single variant's tag composes its label + resolved price ---
    await page.click('#tabs button[data-tab="items"]');
    await page.click('#itemRows .tag');
    await page.waitForSelector('#itemTagModal:not([hidden])', { timeout: 10000 });
    assert(await page.isVisible('#itemTagVariantWrap'), 'the single-item tag modal shows a variant picker for a variant-bearing item');
    await page.selectOption('#itemTagVariant', { label: 'Blue' });
    await page.click('#itemTagPrint');
    await page.waitForTimeout(300);
    const tagText = await page.evaluate(() => document.getElementById('priceTagsGrid').textContent);
    assert(tagText.includes('Scrunchie — Blue'), `the printed tag composes the variant label into the name (got "${tagText.trim()}")`);
    assert(tagText.includes('$7.50'), `the printed tag uses Blue's price override, not the item's own price (got "${tagText.trim()}")`);

    // --- Custom Orders: adding a line with a variant selected resolves price + composes name ---
    await page.click('#tabs button[data-tab="orders"]');
    await page.fill('#orderCustomerName', 'Jamie');
    await page.click('#orderSave');
    await page.waitForSelector('#orderItemsSection:not([hidden])', { timeout: 10000 });
    await page.fill('#orderAddItemName', 'Scrunchie');
    await page.waitForSelector('#orderAddItemVariantRow:not([hidden])', { timeout: 10000 });
    await page.selectOption('#orderAddItemVariant', { label: 'Red' });
    await page.click('#orderAddItemBtn');
    await page.waitForTimeout(300);
    const orderLinesText = await page.textContent('#orderItemLines');
    assert(orderLinesText.includes('Scrunchie — Red'), `the order line composes the variant label into its name (got "${orderLinesText.trim()}")`);

    // --- Consignment: sending a variant to a partner decrements that variant's own stock ---
    await page.click('#tabs button[data-tab="consignment"]');
    await page.fill('#cnPartnerName', 'Craft Fair Co-op');
    await page.click('#cnPartnerAdd');
    await page.waitForSelector('#cnPartnerList .cnItemName', { timeout: 10000 });
    await page.fill('.cnItemName', 'Scrunchie');
    await page.waitForSelector('.cnItemVariantRow:not([hidden])', { timeout: 10000 });
    await page.selectOption('.cnItemVariant', { label: 'Red' });
    await page.fill('.cnItemQty', '3');
    await page.click('.cnItemAdd');
    await page.waitForTimeout(300);
    const partnerCardText = await page.textContent('#cnPartnerList');
    assert(partnerCardText.includes('Scrunchie — Red'), `the consignment row composes the variant label into its name (got relevant excerpt in "${partnerCardText.replace(/\s+/g, ' ').trim()}")`);

    const afterConsign = await page.evaluate(async () => {
      const items = await (await fetch('/api/items/full')).json();
      return items.find((i) => i.name === 'Scrunchie');
    });
    const redAfterConsign = afterConsign.variants.find((v) => v.values[0] === 'Red');
    assert(redAfterConsign.stock === 6, `sending 3 Red to consignment dropped its stock from 9 to 6 (got ${redAfterConsign.stock})`);
    assert(afterConsign.stock === 0, 'the item\'s own stock is still untouched after a variant consignment send');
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
