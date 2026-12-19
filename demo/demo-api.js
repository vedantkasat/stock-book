'use strict';
// Browser-only demo. Answers the app's /api/ requests inside the page, using
// the same routes and rules as the real server (src/routes.js, store.js,
// auth.js) on a sql.js database. The data is saved in this browser
// (localStorage) only.

const { migrate } = require('../src/schema');
const { createAuth } = require('../src/auth');
const { apiRoutes, compileRoutes, dispatch } = require('../src/routes');
const { AppError } = require('../src/store');
const { BrowserDatabase } = require('./db-browser');
const cryptoBrowser = require('./crypto-browser');
const { seedSampleData, STAFF_LOGIN } = require('./sample-data');

const DB_KEY = 'stockbook-demo-db-v1';
const TOKEN_KEY = 'stockbook-demo-token';

let SQL, db, auth, match;

function loadSaved() {
  const b64 = localStorage.getItem(DB_KEY);
  if (!b64) return null;
  try { return cryptoBrowser.fromB64(b64); } catch { return null; }
}

function openFromStorage() {
  if (db) db.close();
  db = new BrowserDatabase(SQL, loadSaved());
  migrate(db);
  auth = createAuth(cryptoBrowser);
  match = compileRoutes(apiRoutes({ db, auth }));
}

let saveWarned = false;
function save() {
  try {
    localStorage.setItem(DB_KEY, cryptoBrowser.toB64(db.export()));
  } catch (err) {
    if (!saveWarned) {
      saveWarned = true;
      console.warn('Stock Book demo: could not save to this browser (storage full or blocked).', err);
    }
  }
}

const ready = (async () => {
  /* global initSqlJs */
  SQL = await initSqlJs({ locateFile: (file) => new URL('vendor/' + file, document.baseURI).href });
  openFromStorage();
})();

// Another tab of the demo saved: load its data so the tabs agree.
window.addEventListener('storage', (e) => {
  if (e.key === DB_KEY && SQL) openFromStorage();
});

function respond(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const realFetch = window.fetch.bind(window);
window.fetch = async function demoFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' ? input : input.url, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return realFetch(input, init);
  try {
    await ready;
  } catch (err) {
    console.error('Stock Book demo could not start its database', err);
    return respond(500, { error: 'The demo could not start in this browser. Try another browser (Chrome, Safari, Firefox).' });
  }
  const method = String(init.method || 'GET').toUpperCase();
  const ctx = {
    query: url.searchParams,
    token: localStorage.getItem(TOKEN_KEY),
    ip: 'demo',
    user: null,
    params: {},
    json: async () => {
      if (!init.body) return {};
      try {
        const v = JSON.parse(init.body);
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
      } catch { /* fall through */ }
      throw new AppError(400, 'Request body is not valid JSON');
    },
    setSession(token) { localStorage.setItem(TOKEN_KEY, token); },
    clearSession() { localStorage.removeItem(TOKEN_KEY); },
  };
  let result;
  try {
    result = await dispatch(match, auth, db, method, url.pathname, ctx);
    if (method === 'POST' && url.pathname === '/api/setup' && result.status === 200) {
      await seedSampleData(db, auth, result.body.user);
    }
  } catch (err) {
    console.error('Stock Book demo error', method, url.pathname, err);
    result = { status: 500, body: { error: 'Something went wrong in the demo. Nothing was saved.' } };
  }
  if (method !== 'GET' && result.status < 400) save();
  return respond(result.status, result.body);
};

// Used by the app's "Reset demo" button.
window.StockDemo = {
  staffLogin: STAFF_LOGIN,
  reset() {
    localStorage.removeItem(DB_KEY);
    localStorage.removeItem(TOKEN_KEY);
    location.reload();
  },
};
window.STOCK_DEMO = true;
