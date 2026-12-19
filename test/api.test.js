'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, setupShop, addProduct } = require('./helpers');
const store = require('../src/store');

// ---------------- setup & login ----------------

test('first run: setup creates the first admin, and only once', async (t) => {
  const app = await startServer();
  t.after(app.close);
  const c = app.client();
  assert.deepEqual((await c.get('/api/setup')).data, { needs_setup: true });
  assert.equal((await c.get('/api/me')).status, 401);

  let r = await c.post('/api/setup', { username: 'Owner', display_name: 'Owner', password: '123' });
  assert.equal(r.status, 400, 'short password rejected');
  r = await c.post('/api/setup', { username: 'has space', display_name: 'Owner', password: 'secret123' });
  assert.equal(r.status, 400, 'username with space rejected');

  r = await c.post('/api/setup', { username: 'Owner', display_name: 'Owner', password: 'secret123' });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.role, 'admin');
  assert.equal(r.data.user.username, 'owner', 'usernames are lower-cased');
  assert.equal((await c.get('/api/me')).data.user.username, 'owner', 'logged in after setup');

  const other = app.client();
  r = await other.post('/api/setup', { username: 'hacker', display_name: 'X', password: 'secret123' });
  assert.equal(r.status, 409);
  assert.deepEqual((await other.get('/api/setup')).data, { needs_setup: false });
});

test('login, wrong password, logout, and login rate limit', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const c = shop.client();
  assert.equal((await c.post('/api/login', { username: 'owner', password: 'nope' })).status, 401);
  assert.equal((await c.post('/api/login', { username: 'nobody', password: 'nope' })).status, 401);
  let r = await c.post('/api/login', { username: 'OWNER', password: 'secret123' });
  assert.equal(r.status, 200, 'username is case-insensitive');
  const cookie = r.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.equal((await c.get('/api/me')).status, 200);
  await c.post('/api/logout');
  assert.equal((await c.get('/api/me')).status, 401);

  const attacker = shop.client();
  for (let i = 0; i < 10; i++) await attacker.post('/api/login', { username: 'staff1', password: 'wrong' + i });
  r = await attacker.post('/api/login', { username: 'staff1', password: 'staffpass' });
  assert.equal(r.status, 429, 'locked after 10 wrong attempts, even with the right password');
});

test('API requires JSON for writes (blocks cross-site form posts)', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const r = await shop.admin.req('POST', '/api/categories', 'name=Paan', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(r.status, 415);
  const bad = await shop.admin.req('POST', '/api/categories', '{not json');
  assert.equal(bad.status, 400);
});

// ---------------- products & prices ----------------

test('admin adds a product with cost, wholesale and retail price and opening stock', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const p = await addProduct(shop.admin, { category_id: shop.cat.Cigarettes, opening_stock: 12 });
  assert.equal(p.cost_paise, 300000);
  assert.equal(p.wholesale_paise, 315000);
  assert.equal(p.retail_paise, 330000);
  assert.equal(p.stock_boxes, 12);
  assert.equal(p.category, 'Cigarettes');

  const entries = (await shop.admin.get('/api/entries')).data.entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, 'adjustment');
  assert.equal(entries[0].note, 'Opening stock');
  assert.equal(entries[0].lines[0].qty_change, 12);
});

test('product validation', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const base = { name: 'X', cost_paise: 100, wholesale_paise: 100, retail_paise: 100 };
  const cases = [
    [{ ...base, name: '  ' }, 400],
    [{ ...base, cost_paise: -1 }, 400],
    [{ ...base, cost_paise: 10.5 }, 400],
    [{ ...base, cost_paise: '100' }, 400],
    [{ ...base, retail_paise: undefined }, 400],
    [{ ...base, opening_stock: 1.5 }, 400],
    [{ ...base, opening_stock: -3 }, 400],
    [{ ...base, category_id: 9999 }, 400],
    [{ ...base, reorder_level: -1 }, 400],
  ];
  for (const [body, status] of cases) {
    const r = await shop.admin.post('/api/products', body);
    assert.equal(r.status, status, JSON.stringify(body) + ' -> ' + JSON.stringify(r.data));
  }
  await addProduct(shop.admin, { name: 'Classic Milds' });
  const dup = await shop.admin.post('/api/products', { ...base, name: 'classic   milds' });
  assert.equal(dup.status, 409, 'duplicate names (ignoring case and extra spaces) rejected');
  assert.equal((await shop.admin.get('/api/products')).data.products.length, 1, 'nothing half-saved');
});

test('price changes are recorded in the price history', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const p = await addProduct(shop.admin);
  let r = await shop.admin.patch(`/api/products/${p.id}`, { cost_paise: 310000, retail_paise: 340000 });
  assert.equal(r.status, 200);
  assert.equal(r.data.product.cost_paise, 310000);
  assert.equal(r.data.product.wholesale_paise, 315000, 'unchanged field kept');
  r = await shop.admin.get(`/api/products/${p.id}`);
  const hist = r.data.price_history;
  assert.equal(hist.length, 2);
  assert.deepEqual(hist.map((h) => h.field).sort(), ['cost', 'retail']);
  const cost = hist.find((h) => h.field === 'cost');
  assert.equal(cost.old_paise, 300000);
  assert.equal(cost.new_paise, 310000);
  assert.equal(cost.user_name, 'Owner');

  // Saving the same prices again adds nothing.
  await shop.admin.patch(`/api/products/${p.id}`, { cost_paise: 310000 });
  assert.equal((await shop.admin.get(`/api/products/${p.id}`)).data.price_history.length, 2);
});

test('staff never see cost prices', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const p = await addProduct(shop.admin, { opening_stock: 5 });
  await shop.admin.patch(`/api/products/${p.id}`, { cost_paise: 305000, retail_paise: 335000 });
  await shop.admin.post('/api/entries', { type: 'purchase', items: [{ product_id: p.id, boxes: 2 }] });

  const list = (await shop.staff.get('/api/products')).data.products;
  assert.equal(list[0].cost_paise, undefined);
  assert.equal(list[0].wholesale_paise, 315000);
  const one = (await shop.staff.get(`/api/products/${p.id}`)).data;
  assert.equal(one.product.cost_paise, undefined);
  assert.deepEqual(one.price_history.map((h) => h.field), ['retail'], 'cost price changes hidden');
  const entries = (await shop.staff.get('/api/entries')).data.entries;
  const purchase = entries.find((e) => e.type === 'purchase');
  assert.equal(purchase.lines[0].price_paise, undefined, 'purchase price hidden');
  assert.equal(purchase.total_paise, null);
  assert.ok(entries.every((e) => e.lines.every((l) => l.cost_paise === undefined)));
  assert.doesNotMatch(JSON.stringify(entries) + JSON.stringify(list) + JSON.stringify(one), /cost_paise|305000/);
});

test('staff cannot change products, prices, users or see reports', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const p = await addProduct(shop.admin);
  const s = shop.staff;
  assert.equal((await s.post('/api/products', { name: 'Y', cost_paise: 1, wholesale_paise: 1, retail_paise: 1 })).status, 403);
  assert.equal((await s.patch(`/api/products/${p.id}`, { retail_paise: 1 })).status, 403);
  assert.equal((await s.post('/api/categories', { name: 'Paan' })).status, 403);
  assert.equal((await s.get('/api/users')).status, 403);
  assert.equal((await s.post('/api/users', { username: 'x', display_name: 'x', password: 'xxxxxx', role: 'admin' })).status, 403);
  assert.equal((await s.get('/api/reports/stock')).status, 403);
  assert.equal((await s.get('/api/reports/sales')).status, 403);
  assert.equal((await s.get('/api/export/products.csv')).status, 403);
  assert.equal((await s.get('/api/backup')).status, 403);
  assert.equal((await s.get('/api/products?include_inactive=1')).data.products.length, 1);
});

test('archived products are hidden and cannot be used in entries', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const p = await addProduct(shop.admin, { opening_stock: 3 });
  await shop.admin.patch(`/api/products/${p.id}`, { active: false });
  assert.equal((await shop.admin.get('/api/products')).data.products.length, 0);
  assert.equal((await shop.admin.get('/api/products?include_inactive=1')).data.products.length, 1);
  assert.equal((await shop.staff.get(`/api/products/${p.id}`)).status, 404);
  const r = await shop.admin.post('/api/entries', { type: 'sale_retail', items: [{ product_id: p.id, boxes: 1 }] });
  assert.equal(r.status, 409);
  await shop.admin.patch(`/api/products/${p.id}`, { active: true });
  assert.equal((await shop.admin.get('/api/products')).data.products.length, 1);
});

// ---------------- stock entries ----------------

test('purchase, wholesale sale and retail sale move stock in whole boxes at the right prices', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin, { name: 'Gold Flake Kings' });
  const b = await addProduct(shop.admin, { name: 'Dairy Milk 24s', cost_paise: 45000, wholesale_paise: 48000, retail_paise: 50000 });

  let r = await shop.staff.post('/api/entries', {
    type: 'purchase', party: 'ITC Distributor', items: [{ product_id: a.id, boxes: 10 }, { product_id: b.id, boxes: 20 }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.entry.total_boxes, 30);

  r = await shop.staff.post('/api/entries', {
    type: 'sale_wholesale', party: 'Sharma Stores', items: [{ product_id: a.id, boxes: 4 }, { product_id: b.id, boxes: 5 }],
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.entry.lines[0].price_paise, 315000, 'defaults to wholesale price');
  assert.equal(r.data.entry.total_paise, 4 * 315000 + 5 * 48000);

  r = await shop.staff.post('/api/entries', { type: 'sale_retail', items: [{ product_id: a.id, boxes: 1 }] });
  assert.equal(r.data.entry.lines[0].price_paise, 330000, 'defaults to retail price');
  assert.equal(r.data.entry.lines[0].stock_after, 5);

  const products = (await shop.admin.get('/api/products')).data.products;
  assert.equal(products.find((p) => p.id === a.id).stock_boxes, 5);
  assert.equal(products.find((p) => p.id === b.id).stock_boxes, 15);
});

test('a sale cannot take stock below zero, and a failed entry saves nothing', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin, { name: 'A', opening_stock: 10 });
  const b = await addProduct(shop.admin, { name: 'B', opening_stock: 2 });
  const r = await shop.staff.post('/api/entries', {
    type: 'sale_wholesale', items: [{ product_id: a.id, boxes: 5 }, { product_id: b.id, boxes: 3 }],
  });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /Not enough stock of "B": 2 boxes available/);
  const products = (await shop.admin.get('/api/products')).data.products;
  assert.equal(products.find((p) => p.id === a.id).stock_boxes, 10, 'first line rolled back');
  assert.equal(products.find((p) => p.id === b.id).stock_boxes, 2);
  assert.equal((await shop.admin.get('/api/entries')).data.entries.length, 2, 'only the opening stock entries');
});

test('entry validation: whole boxes only, no duplicates, known type', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin, { opening_stock: 10 });
  const bad = [
    { type: 'sale_retail', items: [{ product_id: a.id, boxes: 1.5 }] },
    { type: 'sale_retail', items: [{ product_id: a.id, boxes: 0 }] },
    { type: 'sale_retail', items: [{ product_id: a.id, boxes: -2 }] },
    { type: 'sale_retail', items: [{ product_id: a.id, boxes: '2' }] },
    { type: 'sale_retail', items: [] },
    { type: 'sale_retail' },
    { type: 'gift', items: [{ product_id: a.id, boxes: 1 }] },
    { type: 'sale_retail', items: [{ product_id: 999, boxes: 1 }] },
    { type: 'sale_retail', items: [{ product_id: a.id, boxes: 1 }, { product_id: a.id, boxes: 1 }] },
    { type: 'sale_retail', items: [{ product_id: a.id, boxes: 1, price_paise: -5 }] },
    { type: 'sale_retail', items: ['x'] },
  ];
  for (const body of bad) {
    const r = await shop.admin.post('/api/entries', body);
    assert.ok(r.status >= 400 && r.status < 500, JSON.stringify(body) + ' -> ' + r.status);
  }
  assert.equal((await shop.admin.get('/api/products')).data.products[0].stock_boxes, 10);
});

test('sale at a negotiated price is recorded at that price', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin, { opening_stock: 10 });
  const r = await shop.staff.post('/api/entries', {
    type: 'sale_wholesale', items: [{ product_id: a.id, boxes: 2, price_paise: 312000 }],
  });
  assert.equal(r.data.entry.lines[0].price_paise, 312000);
  assert.equal(r.data.entry.total_paise, 624000);
});

test('purchase at a new cost price: admin can update the product cost, staff cannot', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin);
  let r = await shop.staff.post('/api/entries', { type: 'purchase', items: [{ product_id: a.id, boxes: 1, price_paise: 1 }] });
  assert.equal(r.status, 403);
  r = await shop.staff.post('/api/entries', { type: 'purchase', update_cost: true, items: [{ product_id: a.id, boxes: 1 }] });
  assert.equal(r.status, 403);

  r = await shop.admin.post('/api/entries', {
    type: 'purchase', update_cost: false, items: [{ product_id: a.id, boxes: 2, price_paise: 305000 }],
  });
  assert.equal(r.status, 200);
  assert.equal((await shop.admin.get(`/api/products/${a.id}`)).data.product.cost_paise, 300000, 'not updated');

  r = await shop.admin.post('/api/entries', {
    type: 'purchase', update_cost: true, items: [{ product_id: a.id, boxes: 2, price_paise: 307500 }],
  });
  const got = (await shop.admin.get(`/api/products/${a.id}`)).data;
  assert.equal(got.product.cost_paise, 307500, 'updated');
  assert.equal(got.price_history[0].field, 'cost');
  assert.equal(got.price_history[0].new_paise, 307500);
});

test('stock correction (admin): by count and by change', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin, { name: 'A', opening_stock: 10 });
  const b = await addProduct(shop.admin, { name: 'B', opening_stock: 4 });
  assert.equal((await shop.staff.post('/api/entries', { type: 'adjustment', items: [{ product_id: a.id, counted: 9 }] })).status, 403);

  let r = await shop.admin.post('/api/entries', {
    type: 'adjustment', note: 'Monthly count',
    items: [{ product_id: a.id, counted: 8 }, { product_id: b.id, counted: 4 }],
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.entry.lines.length, 1, 'matching count is skipped');
  assert.equal(r.data.entry.lines[0].qty_change, -2);
  assert.equal(r.data.entry.total_paise, null);

  r = await shop.admin.post('/api/entries', { type: 'adjustment', items: [{ product_id: b.id, counted: 4 }] });
  assert.equal(r.status, 400, 'nothing to correct');

  r = await shop.admin.post('/api/entries', { type: 'adjustment', note: 'Damaged', items: [{ product_id: b.id, qty_change: -1 }] });
  assert.equal(r.data.entry.lines[0].stock_after, 3);
  r = await shop.admin.post('/api/entries', { type: 'adjustment', items: [{ product_id: b.id, qty_change: -4 }] });
  assert.equal(r.status, 409, 'cannot go below zero');
  r = await shop.admin.post('/api/entries', { type: 'adjustment', items: [{ product_id: b.id, counted: -1 }] });
  assert.equal(r.status, 400);
});

test('cancelling an entry restores stock and keeps history', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin, { opening_stock: 10 });
  const sale = (await shop.staff.post('/api/entries', { type: 'sale_wholesale', items: [{ product_id: a.id, boxes: 3 }] })).data.entry;

  let r = await shop.staff.post(`/api/entries/${sale.id}/reverse`, { reason: 'Typed wrong qty' });
  assert.equal(r.status, 200, 'staff can cancel own recent entry');
  assert.equal(r.data.entry.reverses_entry_id, sale.id);
  assert.match(r.data.entry.note, /Cancels entry #\d+ — Typed wrong qty/);
  assert.equal((await shop.admin.get(`/api/products/${a.id}`)).data.product.stock_boxes, 10);

  const orig = (await shop.admin.get(`/api/entries/${sale.id}`)).data.entry;
  assert.equal(orig.reversed_by_entry_id, r.data.entry.id);
  assert.equal((await shop.admin.post(`/api/entries/${sale.id}/reverse`)).status, 409, 'cannot cancel twice');
  assert.equal((await shop.admin.post(`/api/entries/${r.data.entry.id}/reverse`)).status, 409, 'cannot cancel a cancellation');
});

test('cancelling a purchase whose boxes were already sold is refused', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin);
  const buy = (await shop.admin.post('/api/entries', { type: 'purchase', items: [{ product_id: a.id, boxes: 5 }] })).data.entry;
  await shop.admin.post('/api/entries', { type: 'sale_retail', items: [{ product_id: a.id, boxes: 4 }] });
  const r = await shop.admin.post(`/api/entries/${buy.id}/reverse`);
  assert.equal(r.status, 409);
  assert.equal((await shop.admin.get(`/api/products/${a.id}`)).data.product.stock_boxes, 1);
});

test('staff can only cancel their own entries, within 30 minutes', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin, { opening_stock: 10 });
  const adminSale = (await shop.admin.post('/api/entries', { type: 'sale_retail', items: [{ product_id: a.id, boxes: 1 }] })).data.entry;
  assert.equal((await shop.staff.post(`/api/entries/${adminSale.id}/reverse`)).status, 403);

  const staffSale = (await shop.staff.post('/api/entries', { type: 'sale_retail', items: [{ product_id: a.id, boxes: 1 }] })).data.entry;
  // Make the staff entry 31 minutes old.
  const old = new Date(Date.now() - 31 * 60 * 1000).toISOString();
  shop.db.prepare('UPDATE entries SET created_at = ? WHERE id = ?').run(old, staffSale.id);
  assert.equal((await shop.staff.post(`/api/entries/${staffSale.id}/reverse`)).status, 403);
  assert.equal((await shop.admin.post(`/api/entries/${staffSale.id}/reverse`)).status, 200, 'admin can still cancel');
});

test('entry list filters and paging', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin, { name: 'A', opening_stock: 100 });
  const b = await addProduct(shop.admin, { name: 'B', opening_stock: 100 });
  for (let i = 0; i < 7; i++) {
    await shop.staff.post('/api/entries', { type: 'sale_retail', party: i % 2 ? 'Sharma 50%_off' : 'Gupta', items: [{ product_id: a.id, boxes: 1 }] });
  }
  await shop.staff.post('/api/entries', { type: 'sale_wholesale', items: [{ product_id: b.id, boxes: 1 }] });

  let r = (await shop.admin.get('/api/entries?type=sale_retail&limit=5')).data;
  assert.equal(r.entries.length, 5);
  assert.equal(r.has_more, true);
  const next = (await shop.admin.get(`/api/entries?type=sale_retail&limit=5&before_id=${r.entries[4].id}`)).data;
  assert.equal(next.entries.length, 2);
  assert.equal(next.has_more, false);

  r = (await shop.admin.get(`/api/entries?product_id=${b.id}`)).data;
  assert.equal(r.entries.length, 2, 'opening + 1 wholesale sale');
  r = (await shop.admin.get('/api/entries?party=50%25_')).data;
  assert.equal(r.entries.length, 3, '% and _ are matched literally');
  r = (await shop.admin.get('/api/entries?from=2000-01-01T00:00:00Z&to=2000-01-02T00:00:00Z')).data;
  assert.equal(r.entries.length, 0);
  assert.equal((await shop.admin.get('/api/entries?type=bogus')).status, 400);
  assert.equal((await shop.admin.get('/api/entries?from=notadate')).status, 400);
});

// ---------------- reports ----------------

test('stock value report at cost, wholesale and retail', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  await addProduct(shop.admin, { name: 'A', category_id: shop.cat.Cigarettes, opening_stock: 10, reorder_level: 2 });
  await addProduct(shop.admin, { name: 'B', category_id: shop.cat.Confectionery, cost_paise: 45000, wholesale_paise: 48000, retail_paise: 50000, opening_stock: 1, reorder_level: 2 });
  await addProduct(shop.admin, { name: 'C', opening_stock: 0 });
  const r = (await shop.admin.get('/api/reports/stock')).data;
  assert.equal(r.products, 3);
  assert.equal(r.boxes, 11);
  assert.equal(r.value_cost_paise, 10 * 300000 + 45000);
  assert.equal(r.value_wholesale_paise, 10 * 315000 + 48000);
  assert.equal(r.value_retail_paise, 10 * 330000 + 50000);
  assert.equal(r.low_stock, 2, 'B (1 <= 2) and C (0 <= 2)');
  assert.equal(r.out_of_stock, 1);
  assert.deepEqual(r.by_category.map((c) => c.category), ['Cigarettes', 'Confectionery', 'No category']);
});

test('sales report: revenue, cost of sales and profit, with cancellations netted out', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin, { name: 'A' }); // cost 3000, wholesale 3150, retail 3300
  await shop.admin.post('/api/entries', { type: 'purchase', items: [{ product_id: a.id, boxes: 10 }] });
  await shop.staff.post('/api/entries', { type: 'sale_wholesale', items: [{ product_id: a.id, boxes: 4 }] });
  await shop.staff.post('/api/entries', { type: 'sale_retail', items: [{ product_id: a.id, boxes: 2 }] });
  const wrong = (await shop.staff.post('/api/entries', { type: 'sale_retail', items: [{ product_id: a.id, boxes: 3 }] })).data.entry;
  await shop.staff.post(`/api/entries/${wrong.id}/reverse`);
  // Cost goes up later; earlier sales keep their original cost for profit.
  await shop.admin.patch(`/api/products/${a.id}`, { cost_paise: 320000 });

  const r = (await shop.admin.get('/api/reports/sales')).data;
  const row = r.products[0];
  assert.equal(row.wholesale_boxes, 4);
  assert.equal(row.wholesale_paise, 4 * 315000);
  assert.equal(row.retail_boxes, 2);
  assert.equal(row.retail_paise, 2 * 330000);
  assert.equal(row.cost_of_sales_paise, 6 * 300000);
  assert.equal(row.profit_paise, 4 * 15000 + 2 * 30000);
  assert.equal(row.purchased_boxes, 10);
  assert.equal(row.purchased_paise, 10 * 300000);
  assert.equal(r.totals.profit_paise, 120000);
});

test('purchase at a different price without updating cost: report uses the product cost for sales', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin);
  // Bought at 3100 but the product cost stays 3000 (not updated) — the sale's
  // cost of goods still uses the product's cost price at the time of sale.
  await shop.admin.post('/api/entries', { type: 'purchase', items: [{ product_id: a.id, boxes: 2, price_paise: 310000 }] });
  const r1 = (await shop.admin.get('/api/reports/sales')).data;
  assert.equal(r1.totals.purchased_paise, 620000);
  await shop.admin.post('/api/entries', { type: 'sale_retail', items: [{ product_id: a.id, boxes: 1 }] });
  const r2 = (await shop.admin.get('/api/reports/sales')).data;
  assert.equal(r2.totals.cost_of_sales_paise, 300000);
});

// ---------------- users ----------------

test('user management: roles, switching off, last admin protection', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const users = (await shop.admin.get('/api/users')).data.users;
  const owner = users.find((u) => u.username === 'owner');
  const staff = users.find((u) => u.username === 'staff1');
  assert.equal(users.some((u) => 'password_hash' in u), false, 'no password hashes leak');

  assert.equal((await shop.admin.post('/api/users', { username: 'staff1', display_name: 'X', password: 'xxxxxx', role: 'staff' })).status, 409);
  assert.equal((await shop.admin.post('/api/users', { username: 'x', display_name: 'X', password: 'xxxxxx', role: 'boss' })).status, 400);
  assert.equal((await shop.admin.patch(`/api/users/${owner.id}`, { role: 'staff' })).status, 400, 'cannot demote yourself');
  assert.equal((await shop.admin.patch(`/api/users/${owner.id}`, { active: false })).status, 400);

  // Switching a person off logs them out immediately.
  assert.equal((await shop.staff.get('/api/me')).status, 200);
  assert.equal((await shop.admin.patch(`/api/users/${staff.id}`, { active: false })).status, 200);
  assert.equal((await shop.staff.get('/api/me')).status, 401);
  const r = await shop.staff.post('/api/login', { username: 'staff1', password: 'staffpass' });
  assert.equal(r.status, 403);

  // Admin resets a password.
  await shop.admin.patch(`/api/users/${staff.id}`, { active: true, password: 'newpass1' });
  assert.equal((await shop.staff.post('/api/login', { username: 'staff1', password: 'staffpass' })).status, 401);
  assert.equal((await shop.staff.post('/api/login', { username: 'staff1', password: 'newpass1' })).status, 200);

  // Promote to admin; then the original owner can be demoted, but not the last admin.
  await shop.admin.patch(`/api/users/${staff.id}`, { role: 'admin' });
  await shop.staff.post('/api/login', { username: 'staff1', password: 'newpass1' });
  assert.equal((await shop.staff.patch(`/api/users/${owner.id}`, { role: 'staff' })).status, 200);
  assert.equal((await shop.staff.patch(`/api/users/${owner.id}`, { role: 'admin' })).status, 200);
});

test('change own password signs out other devices', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const phone = shop.client();
  await phone.post('/api/login', { username: 'staff1', password: 'staffpass' });
  let r = await shop.staff.post('/api/me/password', { current_password: 'bad', new_password: 'another1' });
  assert.equal(r.status, 400);
  r = await shop.staff.post('/api/me/password', { current_password: 'staffpass', new_password: 'another1' });
  assert.equal(r.status, 200);
  assert.equal((await shop.staff.get('/api/me')).status, 200, 'this device stays logged in');
  assert.equal((await phone.get('/api/me')).status, 401, 'other device logged out');
});

// ---------------- categories ----------------

test('categories: defaults, add, rename, delete only when empty', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const names = (await shop.admin.get('/api/categories')).data.categories.map((c) => c.name);
  assert.deepEqual(names, ['Cigarettes', 'Confectionery', 'Tobacco']);
  let r = await shop.admin.post('/api/categories', { name: 'Paan Masala' });
  assert.equal(r.status, 200);
  assert.equal((await shop.admin.post('/api/categories', { name: 'paan masala' })).status, 409);
  const pid = r.data.id;
  await addProduct(shop.admin, { category_id: pid });
  assert.equal((await shop.admin.del(`/api/categories/${pid}`)).status, 409);
  assert.equal((await shop.admin.patch(`/api/categories/${pid}`, { name: 'Pan Masala' })).status, 200);
  assert.equal((await shop.admin.del(`/api/categories/${shop.cat.Tobacco}`)).status, 200);
});

// ---------------- export, backup, health, misc ----------------

test('CSV exports are spreadsheet-safe', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const a = await addProduct(shop.admin, { name: '=HYPERLINK("x")', box_contents: 'a, "b"', opening_stock: 3 });
  await shop.admin.post('/api/entries', { type: 'sale_retail', party: '+Sharma', items: [{ product_id: a.id, boxes: 1 }] });
  let r = await shop.admin.get('/api/export/products.csv', { raw: true });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  let csv = await r.text();
  assert.match(csv, /"'=HYPERLINK\(""x""\)"/);
  assert.match(csv, /"a, ""b"""/);
  assert.match(csv, /3000\.00,3150\.00,3300\.00,2,2,yes/);
  r = await shop.admin.get('/api/export/entries.csv', { raw: true });
  csv = await r.text();
  assert.match(csv, /Retail sale/);
  assert.match(csv, /'\+Sharma/);
  assert.equal(csv.trim().split('\r\n').length, 3, 'header + 2 lines');
});

test('backup downloads a working SQLite database', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  await addProduct(shop.admin, { opening_stock: 4 });
  const r = await shop.admin.get('/api/backup', { raw: true });
  assert.equal(r.status, 200);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.subarray(0, 15).toString(), 'SQLite format 3');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bk-')), 'b.db');
  fs.writeFileSync(file, buf);
  const { DatabaseSync } = require('node:sqlite');
  const copy = new DatabaseSync(file);
  assert.equal(copy.prepare('SELECT stock_boxes FROM products').get().stock_boxes, 4);
  copy.close();
});

test('health check confirms stock matches the history', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  await addProduct(shop.admin, { opening_stock: 4 });
  assert.deepEqual((await shop.admin.get('/api/health')).data, { ok: true, stock_mismatches: 0 });
  shop.db.prepare('UPDATE products SET stock_boxes = 99').run();
  assert.deepEqual((await shop.admin.get('/api/health')).data, { ok: false, stock_mismatches: 1 });
});

test('unknown routes, wrong methods and static files', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  assert.equal((await shop.admin.get('/api/nope')).status, 404);
  assert.equal((await shop.admin.req('PUT', '/api/products', {})).status, 405);
  let r = await shop.admin.get('/', { raw: true });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await r.text(), /<!DOCTYPE html>/i);
  r = await shop.admin.get('/../src/db.js', { raw: true });
  assert.notEqual(r.status, 200);
  r = await shop.admin.get('/%2e%2e/src/db.js', { raw: true });
  assert.notEqual(await r.text(), require('node:fs').readFileSync(__dirname + '/../src/db.js', 'utf8'));
  r = await shop.admin.get('/money.js', { raw: true });
  assert.match(r.headers.get('content-type'), /javascript/);
});

// ---------------- randomised consistency check ----------------

test('random sequence of entries keeps stock equal to history and never negative', async (t) => {
  const shop = await setupShop();
  t.after(shop.close);
  const products = [];
  for (let i = 0; i < 5; i++) products.push(await addProduct(shop.admin, { name: 'P' + i, opening_stock: 5 }));
  const expected = new Map(products.map((p) => [p.id, 5]));
  let seed = 42;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const types = ['purchase', 'sale_wholesale', 'sale_retail', 'adjustment'];
  const saved = [];
  for (let i = 0; i < 150; i++) {
    const type = types[rand(4)];
    const p = products[rand(5)];
    const qty = 1 + rand(6);
    const item = type === 'adjustment' ? { product_id: p.id, qty_change: rand(2) ? qty : -qty } : { product_id: p.id, boxes: qty };
    const delta = type === 'purchase' ? qty : type === 'adjustment' ? item.qty_change : -qty;
    const r = await shop.admin.post('/api/entries', { type, items: [item] });
    const ok = expected.get(p.id) + delta >= 0;
    assert.equal(r.status, ok ? 200 : 409);
    if (ok) { expected.set(p.id, expected.get(p.id) + delta); saved.push({ id: r.data.entry.id, pid: p.id, delta }); }
    if (saved.length && rand(5) === 0) {
      const e = saved.splice(rand(saved.length), 1)[0];
      const rr = await shop.admin.post(`/api/entries/${e.id}/reverse`);
      const canUndo = expected.get(e.pid) - e.delta >= 0;
      assert.equal(rr.status, canUndo ? 200 : 409);
      if (canUndo) expected.set(e.pid, expected.get(e.pid) - e.delta);
    }
  }
  const list = (await shop.admin.get('/api/products')).data.products;
  for (const p of list) assert.equal(p.stock_boxes, expected.get(p.id), p.name);
  assert.deepEqual(store.checkStockIntegrity(shop.db), []);
});
