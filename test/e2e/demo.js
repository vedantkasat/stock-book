'use strict';
// Browser test of the GitHub Pages demo. Builds the demo, serves it under
// /stock-book/ like GitHub Pages does, and uses it on a laptop and a phone.
//   npm i --no-save sql.js@1.17.0 playwright && npx playwright install chromium   (once)
//   npm run test:demo

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { chromium, devices } = require('playwright');
const { build } = require('../../scripts/build-demo');

const SHOTS = process.env.SCREENSHOTS;
const BASE_PATH = '/stock-book/';
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain',
};

// A plain static file server, like GitHub Pages: no /api/ behind it.
function staticServer(root) {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith(BASE_PATH)) { res.writeHead(404); return res.end('Not found'); }
    let rel = decodeURIComponent(url.pathname.slice(BASE_PATH.length)) || 'index.html';
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
}

test('GitHub Pages demo works in the browser alone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-demo-'));
  const site = build(path.join(dir, 'site'));
  const server = staticServer(fs.realpathSync(site));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}${BASE_PATH}`;
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await new Promise((r) => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); });

  const problems = [];
  const apiRequests = [];
  const watch = (page, who) => {
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${who} ${m.type()}: ${m.text()}`); });
    page.on('pageerror', (e) => problems.push(`${who} page error: ${e.message}`));
    // Nothing may reach the network for /api/: the demo answers inside the page.
    page.on('request', (r) => { if (new URL(r.url()).pathname.startsWith('/api/')) apiRequests.push(r.url()); });
  };
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: true }); };

  const laptop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const admin = await laptop.newPage();
  watch(admin, 'laptop');

  await t.test('setup adds example products and a staff login', async () => {
    await admin.goto(url);
    await admin.getByTestId('demo-note').waitFor();
    await admin.getByLabel('Your name').fill('Vedant');
    await admin.getByLabel('Username').fill('vedant');
    await admin.getByLabel('Password', { exact: true }).fill('demo1234');
    await admin.getByLabel('Type the password again').fill('demo1234');
    await shot(admin, 'demo-01-setup');
    await admin.getByRole('button', { name: 'Create admin account' }).click();
    const list = admin.getByTestId('product-list');
    await list.waitFor();
    assert.equal(await list.locator('li').count(), 8);
    await admin.getByTestId('demo-banner').waitFor();
    // Sample entries were applied: 20 − 4 sold, 15 + 5 bought.
    assert.match(await admin.locator('[data-product="Gold Flake Kings"]').innerText(), /\n16\nboxes/);
    assert.match(await admin.locator('[data-product="Chaini Khaini"]').innerText(), /\n20\nboxes/);
    const stats = await admin.getByTestId('stock-stats').innerText();
    assert.match(stats, /Products\s+8/);
    assert.match(stats, /Low stock\s+3/); // Navy Cut, Baba 120, Center Fresh
    await shot(admin, 'demo-02-stock');
  });

  await t.test('a sale saves, and the data is still there after reloading', async () => {
    await admin.goto(url + '#/entry/sale_wholesale');
    await admin.getByLabel('Customer name').fill('Gupta Traders');
    await admin.getByTestId('add-line').click();
    await admin.locator('[data-pick="Classic Milds"]').click();
    await admin.getByLabel('Boxes of Classic Milds').fill('3');
    assert.equal(await admin.getByTestId('entry-total').textContent(), 'Total ₹12,150');
    await admin.getByTestId('save-entry').click();
    await admin.getByRole('dialog').getByTestId('entry-detail-total').waitFor();
    await admin.reload();
    await admin.getByTestId('demo-banner').waitFor(); // still logged in
    await admin.goto(url + '#/stock');
    assert.match(await admin.locator('[data-product="Classic Milds"]').innerText(), /\n9\nboxes/);
  });

  await t.test('the same stock rules as the real app', async () => {
    await admin.goto(url + '#/entry/sale_retail');
    await admin.getByTestId('add-line').click();
    // Out of stock cannot be picked.
    assert.equal(await admin.locator('[data-pick="Center Fresh"]').isDisabled(), true);
    await admin.locator('[data-pick="Baba 120"]').click();
    await admin.getByLabel('Boxes of Baba 120').fill('2');
    await admin.getByTestId('save-entry').click();
    await admin.getByRole('dialog').waitFor();
    const health = await admin.evaluate(async () => (await fetch('/api/health')).json());
    assert.deepEqual(health, { ok: true, stock_mismatches: 0 });
  });

  await t.test('reports work', async () => {
    await admin.goto(url + '#/reports');
    const text = await admin.getByTestId('sales-report').innerText();
    // Sample: wholesale 4×4400 + 2×1580 = 20,760; plus 3×4050 = 12,150 → 32,910
    assert.match(text, /Wholesale sales\s+₹32,910/);
    // Retail: Eclairs 1×430 + Baba 120 2×1300 = 3,030
    assert.match(text, /Retail sales\s+₹3,030/);
    await shot(admin, 'demo-03-reports');
  });

  await t.test('More page explains downloads are in the real app', async () => {
    await admin.goto(url + '#/settings');
    await admin.getByText('Spreadsheet downloads and full backups work in the real app').waitFor();
    assert.equal(await admin.getByRole('link', { name: 'Full backup' }).count(), 0);
  });

  await t.test('example staff login hides cost prices', async () => {
    await admin.getByRole('button', { name: 'Log out' }).click();
    await admin.getByText('Example staff login: staff / staff123').waitFor();
    await admin.getByLabel('Username').fill('staff');
    await admin.getByLabel('Password').fill('staff123');
    await admin.getByRole('button', { name: 'Log in' }).click();
    await admin.getByTestId('product-list').waitFor();
    assert.doesNotMatch(await admin.locator('body').innerText(), /Cost|Profit|Reports/);
    const staffApi = await admin.evaluate(async () => JSON.stringify(await (await fetch('/api/products')).json()));
    assert.doesNotMatch(staffApi, /cost_paise/, 'cost prices are not even sent to staff');
  });

  await t.test('a phone has its own separate demo data', async () => {
    const phoneCtx = await browser.newContext({ ...devices['Pixel 7'] });
    const phone = await phoneCtx.newPage();
    watch(phone, 'phone');
    await phone.goto(url);
    await phone.getByRole('button', { name: 'Create admin account' }).waitFor();
    await phone.getByLabel('Your name').fill('Phone');
    await phone.getByLabel('Username').fill('phone');
    await phone.getByLabel('Password', { exact: true }).fill('phone123');
    await phone.getByLabel('Type the password again').fill('phone123');
    await phone.getByRole('button', { name: 'Create admin account' }).click();
    await phone.getByTestId('product-list').waitFor();
    const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, 'page is wider than the phone by ' + overflow + 'px');
    await shot(phone, 'demo-04-phone');
    await phoneCtx.close();
  });

  await t.test('reset demo starts again', async () => {
    admin.once('dialog', (d) => d.accept());
    await admin.getByTestId('demo-banner').getByRole('button', { name: 'Reset demo' }).click();
    await admin.getByRole('button', { name: 'Create admin account' }).waitFor();
  });

  assert.deepEqual(apiRequests, [], 'no /api/ request left the browser');
  assert.deepEqual(problems, [], 'no browser errors, warnings or security-policy violations');
});
