'use strict';
// HTTP server: JSON API + the web app's static files. No framework needed.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { openDatabase } = require('./db');
const store = require('./store');
const auth = require('./auth');
const { AppError } = store;

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY = 256 * 1024;
const COOKIE = 'stock_sid';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// ---------- small helpers ----------

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers['content-type'] || '');
    // Requiring JSON also blocks cross-site form posts (CSRF).
    if (!type.startsWith('application/json')) {
      reject(new AppError(415, 'Requests must be sent as JSON'));
      req.resume();
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new AppError(413, 'Request is too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
        resolve(value);
      } catch {
        reject(new AppError(400, 'Request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Stop spreadsheet apps from treating a cell as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCsv(header, rows) {
  return '\uFEFF' + [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

const rupees = (p) => (p === null || p === undefined ? '' : (p / 100).toFixed(2));

// Simple in-memory limiter for failed logins (per IP + username).
class LoginLimiter {
  constructor(max = 10, windowMs = 15 * 60 * 1000) { this.max = max; this.windowMs = windowMs; this.hits = new Map(); }
  key(ip, username) { return ip + '|' + String(username || '').toLowerCase(); }
  blocked(ip, username) {
    const h = this.hits.get(this.key(ip, username));
    if (!h) return false;
    if (Date.now() - h.first > this.windowMs) { this.hits.delete(this.key(ip, username)); return false; }
    return h.count >= this.max;
  }
  fail(ip, username) {
    const k = this.key(ip, username);
    const h = this.hits.get(k);
    if (!h || Date.now() - h.first > this.windowMs) this.hits.set(k, { count: 1, first: Date.now() });
    else h.count += 1;
  }
  reset(ip, username) { this.hits.delete(this.key(ip, username)); }
}

// ---------- routing ----------

function createApp({ dbFile, secureCookies = false } = {}) {
  const db = openDatabase(dbFile);
  const limiter = new LoginLimiter();
  const routes = [];
  const route = (method, pattern, opts, handler) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, auth: opts.auth || 'user' });
  };

  const cookieFlags = `HttpOnly; SameSite=Strict; Path=/${secureCookies ? '; Secure' : ''}`;

  // --- setup & login (no login needed) ---
  route('GET', '/api/setup', { auth: 'none' }, () => ({ needs_setup: auth.userCount(db) === 0 }));

  route('POST', '/api/setup', { auth: 'none' }, async (ctx) => {
    const body = await readJson(ctx.req);
    const user = auth.setupFirstAdmin(db, body);
    const session = auth.login(db, user.username, body.password);
    ctx.setCookie(`${COOKIE}=${session.token}; Max-Age=${session.maxAgeSeconds}; ${cookieFlags}`);
    return { user: session.user };
  });

  route('POST', '/api/login', { auth: 'none' }, async (ctx) => {
    const body = await readJson(ctx.req);
    const ip = ctx.req.socket.remoteAddress;
    if (limiter.blocked(ip, body.username)) {
      throw new AppError(429, 'Too many wrong attempts. Wait 15 minutes and try again.');
    }
    let session;
    try {
      session = auth.login(db, body.username, body.password);
    } catch (err) {
      if (err.status === 401) limiter.fail(ip, body.username);
      throw err;
    }
    limiter.reset(ip, body.username);
    ctx.setCookie(`${COOKIE}=${session.token}; Max-Age=${session.maxAgeSeconds}; ${cookieFlags}`);
    return { user: session.user };
  });

  route('POST', '/api/logout', { auth: 'none' }, (ctx) => {
    auth.logout(db, ctx.token);
    ctx.setCookie(`${COOKIE}=; Max-Age=0; ${cookieFlags}`);
    return { ok: true };
  });

  route('GET', '/api/health', { auth: 'none' }, () => {
    const problems = store.checkStockIntegrity(db);
    return { ok: problems.length === 0, stock_mismatches: problems.length };
  });

  // --- the signed-in person ---
  route('GET', '/api/me', {}, (ctx) => ({ user: ctx.user }));
  route('POST', '/api/me/password', {}, async (ctx) => {
    auth.changeOwnPassword(db, ctx.user, await readJson(ctx.req), ctx.token);
    return { ok: true };
  });

  // --- categories ---
  route('GET', '/api/categories', {}, () => ({ categories: store.listCategories(db) }));
  route('POST', '/api/categories', { auth: 'admin' }, async (ctx) => store.createCategory(db, await readJson(ctx.req)));
  route('PATCH', '/api/categories/:id', { auth: 'admin' }, async (ctx) =>
    store.renameCategory(db, ctx.params.id, await readJson(ctx.req)));
  route('DELETE', '/api/categories/:id', { auth: 'admin' }, (ctx) => { store.deleteCategory(db, ctx.params.id); return { ok: true }; });

  // --- products ---
  route('GET', '/api/products', {}, (ctx) => {
    const includeInactive = ctx.query.get('include_inactive') === '1' && ctx.user.role === 'admin';
    return { products: store.listProducts(db, { includeInactive }).map((p) => store.productForUser(p, ctx.user)) };
  });
  route('GET', '/api/products/:id', {}, (ctx) => {
    const product = store.getProduct(db, ctx.params.id);
    if (!product.active && ctx.user.role !== 'admin') throw new AppError(404, 'Product not found');
    return {
      product: store.productForUser(product, ctx.user),
      price_history: ctx.user.role === 'admin'
        ? store.priceHistory(db, product.id)
        : store.priceHistory(db, product.id).filter((c) => c.field !== 'cost'),
    };
  });
  route('POST', '/api/products', { auth: 'admin' }, async (ctx) =>
    ({ product: store.createProduct(db, await readJson(ctx.req), ctx.user.id) }));
  route('PATCH', '/api/products/:id', { auth: 'admin' }, async (ctx) =>
    ({ product: store.updateProduct(db, ctx.params.id, await readJson(ctx.req), ctx.user.id) }));

  // --- entries (stock in / sales / corrections) ---
  route('GET', '/api/entries', {}, (ctx) => store.listEntries(db, Object.fromEntries(ctx.query), ctx.user));
  route('GET', '/api/entries/:id', {}, (ctx) => ({ entry: store.getEntry(db, ctx.params.id, ctx.user) }));
  route('POST', '/api/entries', {}, async (ctx) => ({ entry: store.createEntry(db, await readJson(ctx.req), ctx.user) }));
  route('POST', '/api/entries/:id/reverse', {}, async (ctx) =>
    ({ entry: store.reverseEntry(db, ctx.params.id, await readJson(ctx.req), ctx.user) }));

  // --- reports (admin) ---
  route('GET', '/api/reports/stock', { auth: 'admin' }, () => store.stockSummary(db));
  route('GET', '/api/reports/sales', { auth: 'admin' }, (ctx) => store.salesReport(db, Object.fromEntries(ctx.query)));

  // --- users (admin) ---
  route('GET', '/api/users', { auth: 'admin' }, () => ({ users: auth.listUsers(db) }));
  route('POST', '/api/users', { auth: 'admin' }, async (ctx) => ({ user: auth.createUser(db, await readJson(ctx.req)) }));
  route('PATCH', '/api/users/:id', { auth: 'admin' }, async (ctx) =>
    ({ user: auth.updateUser(db, ctx.params.id, await readJson(ctx.req), ctx.user) }));

  // --- exports & backup (admin) ---
  route('GET', '/api/export/products.csv', { auth: 'admin' }, (ctx) => {
    const rows = store.listProducts(db, { includeInactive: true }).map((p) => [
      p.name, p.category, p.box_contents, p.code, rupees(p.cost_paise), rupees(p.wholesale_paise),
      rupees(p.retail_paise), p.stock_boxes, p.reorder_level, p.active ? 'yes' : 'no (archived)',
    ]);
    ctx.raw(200, toCsv(['Product', 'Category', 'Box contents', 'Code', 'Cost price per box (Rs)',
      'Wholesale price per box (Rs)', 'Retail price per box (Rs)', 'Stock (boxes)', 'Low-stock alert at', 'Active'], rows),
    { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="products-${today()}.csv"` });
  });

  route('GET', '/api/export/entries.csv', { auth: 'admin' }, (ctx) => {
    const q = Object.fromEntries(ctx.query);
    const rows = [];
    let beforeId;
    for (;;) {
      const page = store.listEntries(db, { ...q, limit: 500, before_id: beforeId }, ctx.user);
      for (const e of page.entries) {
        for (const l of e.lines) {
          rows.push([e.id, e.created_at, e.type_label, l.product_name, l.qty_change,
            rupees(l.price_paise), l.price_paise == null ? '' : rupees(Math.abs(l.qty_change) * l.price_paise),
            rupees(l.cost_paise), l.stock_after, e.party, e.note, e.user_name,
            e.reversed_by_entry_id ? `cancelled by #${e.reversed_by_entry_id}` : '']);
        }
      }
      if (!page.has_more) break;
      beforeId = page.entries[page.entries.length - 1].id;
    }
    ctx.raw(200, toCsv(['Entry #', 'Date (UTC)', 'Type', 'Product', 'Boxes (+in / -out)', 'Price per box (Rs)',
      'Line total (Rs)', 'Cost per box (Rs)', 'Stock after', 'Supplier / customer', 'Note', 'Entered by', 'Status'], rows),
    { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="entries-${today()}.csv"` });
  });

  route('GET', '/api/backup', { auth: 'admin' }, (ctx) => {
    const tmp = path.join(os.tmpdir(), `stock-backup-${crypto.randomBytes(6).toString('hex')}.db`);
    try {
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const data = fs.readFileSync(tmp);
      ctx.raw(200, data, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="stock-backup-${today()}.db"`,
      });
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });

  function today() {
    return new Date().toISOString().slice(0, 10);
  }

  // ---------- static files ----------
  function serveStatic(req, res, pathname) {
    if (pathname === '/') pathname = '/index.html';
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { return send(res, 400, 'Bad request'); }
    const file = path.normalize(path.join(PUBLIC_DIR, decoded));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'Not found');
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        // Unknown paths load the app (it has its own screens).
        if (!path.extname(decoded)) return serveStatic(req, res, '/index.html');
        return send(res, 404, 'Not found');
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        // Always check for a newer version, so updates reach every phone.
        'Cache-Control': 'no-cache',
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }

  // ---------- request handler ----------
  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");

    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      return serveStatic(req, res, url.pathname);
    }

    const cookies = parseCookies(req.headers.cookie);
    const ctx = {
      req, res, query: url.searchParams, token: cookies[COOKIE], params: {}, user: null, cookies: [], sent: false,
      setCookie(c) { this.cookies.push(c); },
      raw(status, body, headers) {
        this.sent = true;
        if (this.cookies.length) res.setHeader('Set-Cookie', this.cookies);
        res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
        res.end(body);
      },
    };

    try {
      let match = null;
      let pathMatched = false;
      for (const r of routes) {
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        pathMatched = true;
        if (r.method !== req.method) continue;
        match = r;
        r.keys.forEach((k, i) => { ctx.params[k] = decodeURIComponent(m[i + 1]); });
        break;
      }
      if (!match) throw new AppError(pathMatched ? 405 : 404, pathMatched ? 'Method not allowed' : 'Not found');

      if (match.auth !== 'none') {
        ctx.user = auth.userForToken(db, ctx.token);
        if (!ctx.user) throw new AppError(401, 'Please log in');
        if (match.auth === 'admin' && ctx.user.role !== 'admin') throw new AppError(403, 'Only an admin can do this');
      }
      const result = await match.handler(ctx);
      if (ctx.sent) return;
      if (ctx.cookies.length) res.setHeader('Set-Cookie', ctx.cookies);
      send(res, 200, result);
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
      if (err instanceof AppError) {
        if (ctx.cookies.length) res.setHeader('Set-Cookie', ctx.cookies);
        return send(res, err.status, { error: err.message });
      }
      console.error(new Date().toISOString(), req.method, url.pathname, err);
      send(res, 500, { error: 'Something went wrong on the server. Nothing was saved.' });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) send(res, 500, { error: 'Server error' });
    });
  });
  server.on('close', () => db.close());
  return { server, db };
}

module.exports = { createApp, toCsv, csvCell, LoginLimiter };
