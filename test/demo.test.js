'use strict';
// The browser demo's own code, tested in Node: the bundle builds, and the
// shared API runs on sql.js with the browser crypto (Node has Web Crypto too).

const test = require('node:test');
const assert = require('node:assert/strict');
const { bundle } = require('../scripts/build-demo');

test('demo bundle builds and is valid JavaScript', () => {
  const code = bundle();
  assert.doesNotThrow(() => new Function(code)); // parse only, not run
  assert.doesNotMatch(code, /require\('node:/, 'no Node-only modules in the browser bundle');
});

let initSqlJs = null;
try { initSqlJs = require('sql.js'); } catch { /* optional: npm i --no-save sql.js@1.17.0 */ }

test('demo backend: same rules on sql.js, data survives save and reload', { skip: !initSqlJs && 'sql.js not installed' }, async () => {
  const SQL = await initSqlJs();
  const { BrowserDatabase } = require('../demo/db-browser');
  const cryptoBrowser = require('../demo/crypto-browser');
  const { seedSampleData, PRODUCTS, STAFF_LOGIN } = require('../demo/sample-data');
  const { migrate } = require('../src/schema');
  const { createAuth } = require('../src/auth');
  const { apiRoutes, compileRoutes, dispatch } = require('../src/routes');
  const store = require('../src/store');

  let db = new BrowserDatabase(SQL);
  migrate(db);
  const auth = createAuth(cryptoBrowser);
  const match = compileRoutes(apiRoutes({ db, auth }));
  let token = null;
  const call = (method, path, body) => {
    const url = new URL(path, 'http://demo');
    return dispatch(match, auth, db, method, url.pathname, {
      query: url.searchParams, token, ip: 'demo', user: null, params: {},
      json: async () => body || {}, setSession: (t) => { token = t; }, clearSession: () => { token = null; },
    });
  };

  let r = await call('POST', '/api/setup', { username: 'owner', display_name: 'Owner', password: 'secret123' });
  assert.equal(r.status, 200);
  await seedSampleData(db, auth, r.body.user);
  r = await call('GET', '/api/products');
  assert.equal(r.body.products.length, PRODUCTS.length);
  const gold = r.body.products.find((p) => p.name === 'Gold Flake Kings');
  assert.equal(gold.stock_boxes, 16);

  r = await call('POST', '/api/entries', { type: 'sale_retail', items: [{ product_id: gold.id, boxes: 99 }] });
  assert.equal(r.status, 409, 'cannot sell more than stock');
  r = await call('POST', '/api/products', { name: 'gold flake kings', cost_paise: 1, wholesale_paise: 1, retail_paise: 1 });
  assert.equal(r.status, 409, 'duplicate name refused (UNIQUE error message matches on sql.js)');

  // Save and reopen, as the browser does with localStorage.
  const bytes = db.export();
  r = await call('POST', '/api/entries', { type: 'sale_retail', items: [{ product_id: gold.id, boxes: 1 }] });
  assert.equal(r.status, 200, 'still works after export (pragmas restored)');
  db.close();
  db = new BrowserDatabase(SQL, bytes);
  migrate(db);
  const match2 = compileRoutes(apiRoutes({ db, auth }));
  const login = await dispatch(match2, auth, db, 'POST', '/api/login', {
    query: new URLSearchParams(), token: null, ip: 'x', user: null, params: {},
    json: async () => ({ username: STAFF_LOGIN.username, password: STAFF_LOGIN.password }),
    setSession: (t) => { token = t; }, clearSession: () => {},
  });
  assert.equal(login.status, 200, 'staff login from the sample data works after reload');
  assert.equal(login.body.user.role, 'staff');
  assert.deepEqual(store.checkStockIntegrity(db), []);
  // Foreign keys are on after reopening.
  assert.throws(() => db.prepare('INSERT INTO movements (entry_id, product_id, qty_change, cost_paise, stock_after) VALUES (999, 999, 1, 0, 1)').run());
});
