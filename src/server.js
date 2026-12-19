'use strict';
// HTTP server: the JSON API (src/routes.js) + file downloads + the web app's
// static files. No framework needed.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { openDatabase } = require('./db');
const store = require('./store');
const { createAuth } = require('./auth');
const cryptoNode = require('./crypto-node');
const { apiRoutes, compileRoutes, dispatch, LoginLimiter } = require('./routes');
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
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* bad cookie */ }
    }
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
const today = () => new Date().toISOString().slice(0, 10);

// ---------- downloads (server only: the browser demo has no files) ----------

function downloadRoutes(db) {
  const routes = [];
  const route = (method, pattern, authLevel, handler) => routes.push({ method, pattern, auth: authLevel, handler });

  route('GET', '/api/export/products.csv', 'admin', (ctx) => {
    const rows = store.listProducts(db, { includeInactive: true }).map((p) => [
      p.name, p.category, p.box_contents, p.code, rupees(p.cost_paise), rupees(p.wholesale_paise),
      rupees(p.retail_paise), p.stock_boxes, p.reorder_level, p.active ? 'yes' : 'no (archived)',
    ]);
    ctx.raw(200, toCsv(['Product', 'Category', 'Box contents', 'Code', 'Cost price per box (Rs)',
      'Wholesale price per box (Rs)', 'Retail price per box (Rs)', 'Stock (boxes)', 'Low-stock alert at', 'Active'], rows),
    { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="products-${today()}.csv"` });
  });

  route('GET', '/api/export/entries.csv', 'admin', (ctx) => {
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

  route('GET', '/api/backup', 'admin', (ctx) => {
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
  return routes;
}

// ---------- the app ----------

function createApp({ dbFile, secureCookies = false } = {}) {
  const db = openDatabase(dbFile);
  const auth = createAuth(cryptoNode);
  const match = compileRoutes([...apiRoutes({ db, auth, limiter: new LoginLimiter() }), ...downloadRoutes(db)]);
  const cookieFlags = `HttpOnly; SameSite=Strict; Path=/${secureCookies ? '; Secure' : ''}`;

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

    const cookies = [];
    const ctx = {
      query: url.searchParams,
      token: parseCookies(req.headers.cookie)[COOKIE],
      ip: req.socket.remoteAddress,
      user: null,
      params: {},
      sent: false,
      json: () => readJson(req),
      setSession(token, maxAge) { cookies.push(`${COOKIE}=${token}; Max-Age=${maxAge}; ${cookieFlags}`); },
      clearSession() { cookies.push(`${COOKIE}=; Max-Age=0; ${cookieFlags}`); },
      raw(status, body, headers) {
        this.sent = true;
        res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
        res.end(body);
      },
    };

    try {
      const result = await dispatch(match, auth, db, req.method, url.pathname, ctx);
      if (ctx.sent) return;
      if (cookies.length) res.setHeader('Set-Cookie', cookies);
      send(res, result.status, result.body);
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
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
