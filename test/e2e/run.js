'use strict';
// End-to-end test in a real browser (Playwright + Chromium): an admin on a
// laptop and a staff member on a phone use the app together.
//   npm i --no-save playwright && npx playwright install chromium   (once)
//   npm run test:e2e
//   SCREENSHOTS=dir npm run test:e2e   also saves screenshots to dir

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium, devices } = require('playwright');
const { createApp } = require('../../src/server');

const SHOTS = process.env.SCREENSHOTS;

test('admin on laptop and staff on phone run the shop', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-e2e-'));
  const { server } = createApp({ dbFile: path.join(dir, 'stock.db') });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await new Promise((r) => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); });

  const problems = [];
  const watch = (page, who) => {
    page.on('console', (m) => {
      // Expected refusals (wrong password, not enough stock) show up as failed
      // requests; anything else, e.g. a security-policy violation, is a problem.
      if (m.type() === 'error' && !/^Failed to load resource: the server responded with a status of (401|409)/.test(m.text())) {
        problems.push(`${who} console: ${m.text()}`);
      }
    });
    page.on('pageerror', (e) => problems.push(`${who} page error: ${e.message}`));
  };
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: true }); };

  // ---------------- admin on a laptop ----------------
  const laptop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const admin = await laptop.newPage();
  watch(admin, 'admin');
  await admin.goto(base);

  await t.test('first-run setup', async () => {
    await admin.getByLabel('Your name').fill('Vedant');
    await admin.getByLabel('Username').fill('vedant');
    await admin.getByLabel('Password', { exact: true }).fill('shop1234');
    await admin.getByLabel('Type the password again').fill('shop1234');
    await shot(admin, '01-setup');
    await admin.getByRole('button', { name: 'Create admin account' }).click();
    await admin.getByRole('heading', { name: 'Stock', exact: true }).waitFor();
    await admin.getByText('No products yet.').waitFor();
  });

  async function addProduct({ name, category, box, cost, wholesale, retail, opening, alertAt }) {
    await admin.goto(base + '/#/product-new');
    await admin.getByLabel('Product name').fill(name);
    await admin.getByLabel('Category').selectOption({ label: category });
    await admin.getByLabel('What is in one box (optional)').fill(box);
    await admin.getByLabel('Cost price (bought at)').fill(cost);
    await admin.getByLabel('Wholesale selling price').fill(wholesale);
    await admin.getByLabel('Retail selling price').fill(retail);
    await admin.getByLabel('Low-stock alert at (boxes)').fill(alertAt);
    await admin.getByLabel('Opening stock (boxes)').fill(opening);
    await admin.getByRole('button', { name: 'Add product' }).click();
    await admin.getByRole('heading', { name, level: 1 }).waitFor();
  }

  await t.test('add products with three prices', async () => {
    // Validation: a bad price is caught before saving.
    await admin.goto(base + '/#/product-new');
    await admin.getByLabel('Product name').fill('Bad');
    await admin.getByLabel('Cost price (bought at)').fill('12.345');
    await admin.getByLabel('Wholesale selling price').fill('10');
    await admin.getByLabel('Retail selling price').fill('10');
    await admin.getByRole('button', { name: 'Add product' }).click();
    await admin.getByText('Cost price: enter an amount like 1250 or 1250.50').waitFor();

    await addProduct({ name: 'Gold Flake Kings', category: 'Cigarettes', box: '50 packs × 20', cost: '4,250', wholesale: '4400', retail: '4600', opening: '20', alertAt: '5' });
    await shot(admin, '02-product-detail-admin');
    assert.equal(await admin.getByTestId('stock-value').textContent(), '20 boxes');
    await admin.getByText('+₹150 (3.4%)').waitFor(); // wholesale margin
    await addProduct({ name: 'Dairy Milk Shots', category: 'Confectionery', box: '24 jars', cost: '1500.50', wholesale: '1580', retail: '1650', opening: '3', alertAt: '4' });
    await addProduct({ name: 'Chaini Khaini', category: 'Tobacco', box: '100 pouches', cost: '700', wholesale: '760', retail: '800', opening: '0', alertAt: '2' });

    await admin.goto(base + '/#/stock');
    const list = admin.getByTestId('product-list');
    await list.waitFor();
    assert.equal(await list.locator('li').count(), 3);
    const stats = await admin.getByTestId('stock-stats').innerText();
    assert.match(stats, /Boxes in stock\s+23/);
    assert.match(stats, /₹89,501\.50/); // 20×4250 + 3×1500.50
    assert.match(stats, /Low stock\s+2/);
    await shot(admin, '03-stock-list-admin');
  });

  await t.test('add a staff member', async () => {
    await admin.goto(base + '/#/settings');
    await admin.getByRole('button', { name: '+ Add person' }).click();
    await admin.getByLabel('Name', { exact: true }).fill('Ramesh');
    await admin.getByLabel('Username (for logging in)').fill('ramesh');
    await admin.getByLabel('Role').selectOption('staff');
    await admin.getByLabel('Password (at least 6 characters)').fill('ramesh123');
    await admin.getByRole('button', { name: 'Add person', exact: true }).click();
    await admin.getByTestId('user-list').getByText('Ramesh', { exact: true }).waitFor();
  });

  // ---------------- staff on a phone ----------------
  const phoneCtx = await browser.newContext({ ...devices['Pixel 7'] });
  const phone = await phoneCtx.newPage();
  watch(phone, 'staff');

  await t.test('staff logs in on a phone and cannot see cost prices', async () => {
    await phone.goto(base);
    await phone.getByLabel('Username').fill('ramesh');
    await phone.getByLabel('Password').fill('wrong-pass');
    await phone.getByRole('button', { name: 'Log in' }).click();
    await phone.getByText('Wrong username or password').waitFor();
    await phone.getByLabel('Password').fill('ramesh123');
    await phone.getByRole('button', { name: 'Log in' }).click();
    await phone.getByTestId('product-list').waitFor();
    const body = await phone.locator('body').innerText();
    assert.doesNotMatch(body, /Cost|4,250|Reports/);
    assert.match(body, /W ₹4,400 · R ₹4,600/);
    // The layout fits a phone screen: no sideways scrolling.
    const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, 'page is wider than the phone by ' + overflow + 'px');
    await shot(phone, '04-stock-list-phone-staff');
  });

  await t.test('staff records a wholesale sale of two products', async () => {
    await phone.getByRole('link', { name: 'New entry' }).click();
    await phone.getByRole('tab', { name: 'Sell wholesale' }).waitFor();
    assert.equal(await phone.getByRole('tab', { name: 'Correct count' }).count(), 0, 'staff cannot correct counts');
    await phone.getByLabel('Customer name').fill('Sharma General Store');
    await phone.getByTestId('add-line').click();
    await phone.getByLabel('Search product').fill('gold');
    await phone.locator('[data-pick="Gold Flake Kings"]').click();
    const gold = phone.locator('[data-line="Gold Flake Kings"]');
    await gold.getByLabel('Boxes of Gold Flake Kings').fill('3');
    await gold.getByRole('button', { name: 'One box more' }).click(); // 4
    assert.equal(await gold.getByLabel('Price per box of Gold Flake Kings').inputValue(), '4400');

    await phone.getByTestId('add-line').click();
    // Out-of-stock products cannot be picked for a sale.
    assert.equal(await phone.locator('[data-pick="Chaini Khaini"]').isDisabled(), true);
    await phone.locator('[data-pick="Dairy Milk Shots"]').click();
    const dm = phone.locator('[data-line="Dairy Milk Shots"]');
    await dm.getByLabel('Boxes of Dairy Milk Shots').fill('5');
    await dm.getByText('Only 3 boxes in stock').waitFor();
    await dm.getByLabel('Boxes of Dairy Milk Shots').fill('2');
    await dm.getByLabel('Price per box of Dairy Milk Shots').fill('1560'); // negotiated
    await dm.getByText('Usual price ₹1,580').waitFor({ state: 'attached' }).catch(() => {});
    assert.equal(await phone.getByTestId('entry-total').textContent(), 'Total ₹20,720'); // 4×4400 + 2×1560
    await shot(phone, '05-new-sale-phone');
    await phone.getByTestId('save-entry').click();
    await phone.getByRole('dialog').getByTestId('entry-detail-total').waitFor();
    assert.equal(await phone.getByRole('dialog').getByTestId('entry-detail-total').textContent(), '₹20,720');
    assert.doesNotMatch(await phone.getByRole('dialog').innerText(), /Profit/);
    await shot(phone, '06-saved-sale-phone');
    await phone.getByRole('button', { name: 'Close' }).click();
  });

  await t.test('staff makes a mistake and cancels it', async () => {
    await phone.goto(base + '/#/entry/sale_retail');
    await phone.getByTestId('add-line').click();
    await phone.locator('[data-pick="Gold Flake Kings"]').click();
    await phone.getByLabel('Boxes of Gold Flake Kings').fill('10');
    await phone.getByTestId('save-entry').click();
    const dialog = phone.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Cancel this entry…' }).click();
    await phone.getByLabel('Reason (optional)').fill('should be 1 box');
    await phone.getByRole('button', { name: 'Yes, cancel entry' }).click();
    await phone.getByText(/cancelled\. Stock restored\./).waitFor();
  });

  await t.test('stock reflects the sale on the laptop too', async () => {
    await admin.goto(base + '/#/stock');
    const gold = admin.locator('[data-product="Gold Flake Kings"]');
    await gold.waitFor();
    assert.match(await gold.innerText(), /\n16\nboxes/);
    const dm = admin.locator('[data-product="Dairy Milk Shots"]');
    assert.match(await dm.innerText(), /\n1\nbox/);
  });

  await t.test('two people selling the last boxes at the same time: second is refused', async () => {
    await phone.goto(base + '/#/entry/sale_retail');
    await phone.getByTestId('add-line').click();
    await phone.locator('[data-pick="Dairy Milk Shots"]').click();
    // Meanwhile the admin sells the last box from the laptop.
    await admin.goto(base + '/#/entry/sale_retail');
    await admin.getByTestId('add-line').click();
    await admin.locator('[data-pick="Dairy Milk Shots"]').click();
    await admin.getByTestId('save-entry').click();
    await admin.getByRole('dialog').waitFor();
    await phone.getByTestId('save-entry').click();
    await phone.getByText('Not enough stock of "Dairy Milk Shots": 0 boxes available').waitFor();
  });

  await t.test('admin receives stock at a new cost price', async () => {
    await admin.goto(base + '/#/entry/purchase');
    await admin.getByLabel('Supplier name').fill('ITC Distributor');
    await admin.getByTestId('add-line').click();
    await admin.locator('[data-pick="Chaini Khaini"]').click();
    await admin.getByLabel('Boxes of Chaini Khaini').fill('10');
    await admin.getByLabel('Price per box of Chaini Khaini').fill('720');
    await admin.getByLabel(/also update the product.s cost price/).check();
    assert.equal(await admin.getByTestId('entry-total').textContent(), 'Total ₹7,200');
    await admin.getByTestId('save-entry').click();
    await admin.getByRole('dialog').waitFor();
    await admin.goto(base + '/#/stock');
    await admin.locator('[data-product="Chaini Khaini"]').click();
    await admin.getByRole('heading', { name: 'Price changes' }).waitFor();
    assert.equal(await admin.getByTestId('stock-value').textContent(), '10 boxes');
    const table = await admin.locator('table').last().innerText();
    assert.match(table, /Cost\s+₹700\s+₹720\s+Vedant/);
  });

  await t.test('admin corrects a stock count', async () => {
    await admin.goto(base + '/#/entry/adjustment');
    await admin.getByLabel('Reason').fill('Monthly count');
    await admin.getByTestId('add-line').click();
    await admin.locator('[data-pick="Gold Flake Kings"]').click();
    await admin.getByLabel('Boxes of Gold Flake Kings').fill('15');
    await admin.locator('[data-line="Gold Flake Kings"]').getByText('−1 box').waitFor();
    await admin.getByTestId('save-entry').click();
    await admin.getByRole('dialog').waitFor();
    await admin.goto(base + '/#/stock');
    assert.match(await admin.locator('[data-product="Gold Flake Kings"]').innerText(), /\n15\nboxes/);
  });

  await t.test('reports show sales and profit', async () => {
    await admin.goto(base + '/#/reports');
    const report = admin.getByTestId('sales-report');
    await report.getByText('Total sales').waitFor();
    const text = await report.innerText();
    // Wholesale 4×4400 + 2×1560 = 20,720; retail 1×1650 (cancelled 10-box sale excluded).
    assert.match(text, /Wholesale sales\s+₹20,720/);
    assert.match(text, /Retail sales\s+₹1,650/);
    assert.match(text, /Total sales\s+₹22,370/);
    // Profit: 4×150 + 2×59.50 + 1×149.50 = 868.50
    assert.match(text, /Profit \(sales − cost\)\s+₹868\.50/);
    await shot(admin, '07-reports-admin');
  });

  await t.test('history shows cancelled entries and can be filtered', async () => {
    await admin.goto(base + '/#/history');
    const list = admin.getByTestId('entry-list');
    await list.waitFor();
    await list.getByText('Cancelled', { exact: true }).waitFor();
    await admin.getByLabel('Type').selectOption('purchase');
    await admin.getByTestId('entry-list').getByText('ITC Distributor').waitFor();
    assert.equal(await admin.getByTestId('entry-list').locator('li').count(), 1);
    await shot(admin, '08-history-admin');
  });

  await t.test('staff cannot open admin pages', async () => {
    await phone.goto(base + '/#/reports');
    await phone.getByText('Only an admin can see reports.').waitFor();
    await phone.goto(base + '/#/product-new');
    await phone.getByText('Only an admin can edit products.').waitFor();
  });

  await t.test('switching off a staff account logs them out', async () => {
    await admin.goto(base + '/#/settings');
    await admin.getByTestId('user-list').getByText('Ramesh', { exact: true }).click();
    await admin.getByLabel(/Can log in/).uncheck();
    await admin.getByRole('button', { name: 'Save' }).click();
    await admin.getByText('switched off').waitFor();
    await phone.goto(base + '/#/stock');
    await phone.getByRole('button', { name: 'Log in' }).waitFor();
  });

  assert.deepEqual(problems, [], 'no browser errors or security-policy violations');
});
