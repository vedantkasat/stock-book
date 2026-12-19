'use strict';
const { createApp } = require('../src/server');

// Start the app on a random port with an in-memory database.
async function startServer() {
  const { server, db } = createApp({ dbFile: ':memory:' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, db,
    close: () => new Promise((r) => server.close(r)),
    client: () => new Client(base),
  };
}

// A tiny API client that keeps its own login cookie, like one browser.
class Client {
  constructor(base) { this.base = base; this.cookie = ''; }
  async req(method, path, body, { raw = false, headers = {} } = {}) {
    const res = await fetch(this.base + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(this.cookie ? { Cookie: this.cookie } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    const set = res.headers.getSetCookie();
    for (const c of set) {
      const pair = c.split(';')[0];
      this.cookie = pair.endsWith('=') ? '' : pair;
    }
    if (raw) return res;
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }
  get(p, o) { return this.req('GET', p, undefined, o); }
  post(p, b = {}, o) { return this.req('POST', p, b, o); }
  patch(p, b = {}, o) { return this.req('PATCH', p, b, o); }
  del(p, o) { return this.req('DELETE', p, undefined, o); }
}

// Fresh server with an admin ("owner") and a staff member ("staff1") logged in.
async function setupShop() {
  const app = await startServer();
  const admin = app.client();
  let r = await admin.post('/api/setup', { username: 'owner', display_name: 'Owner', password: 'secret123' });
  if (r.status !== 200) throw new Error('setup failed: ' + JSON.stringify(r.data));
  r = await admin.post('/api/users', { username: 'staff1', display_name: 'Ramesh', password: 'staffpass', role: 'staff' });
  if (r.status !== 200) throw new Error('create staff failed: ' + JSON.stringify(r.data));
  const staff = app.client();
  r = await staff.post('/api/login', { username: 'staff1', password: 'staffpass' });
  if (r.status !== 200) throw new Error('staff login failed');
  const cats = (await admin.get('/api/categories')).data.categories;
  const cat = Object.fromEntries(cats.map((c) => [c.name, c.id]));
  return { ...app, admin, staff, cat };
}

async function addProduct(admin, overrides = {}) {
  const r = await admin.post('/api/products', {
    name: 'Gold Flake Kings', category_id: null, box_contents: '10 packs x 20',
    cost_paise: 300000, wholesale_paise: 315000, retail_paise: 330000, reorder_level: 2,
    ...overrides,
  });
  if (r.status !== 200) throw new Error('add product failed: ' + JSON.stringify(r.data));
  return r.data.product;
}

module.exports = { startServer, setupShop, addProduct, Client };
