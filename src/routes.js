'use strict';
// The JSON API, shared by the real server (src/server.js) and the browser demo
// (demo/demo-api.js). Each route is { method, pattern, auth, handler(ctx) }.
//   auth: 'none' | 'user' | 'admin'
//   ctx:  { params, query (URLSearchParams), user, token, ip,
//           json() -> request body, setSession(token, maxAgeSeconds), clearSession() }
// A handler returns the JSON response or throws store.AppError.

const store = require('./store');
const { AppError } = store;

// Failed-login limiter (per IP + username), kept in memory.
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

function apiRoutes({ db, auth, limiter = new LoginLimiter() }) {
  const routes = [];
  const route = (method, pattern, authLevel, handler) => routes.push({ method, pattern, auth: authLevel, handler });

  // --- setup & login (no login needed) ---
  route('GET', '/api/setup', 'none', () => ({ needs_setup: auth.userCount(db) === 0 }));

  route('POST', '/api/setup', 'none', async (ctx) => {
    const body = await ctx.json();
    const user = await auth.setupFirstAdmin(db, body);
    const session = await auth.login(db, user.username, body.password);
    ctx.setSession(session.token, session.maxAgeSeconds);
    return { user: session.user };
  });

  route('POST', '/api/login', 'none', async (ctx) => {
    const body = await ctx.json();
    if (limiter.blocked(ctx.ip, body.username)) {
      throw new AppError(429, 'Too many wrong attempts. Wait 15 minutes and try again.');
    }
    let session;
    try {
      session = await auth.login(db, body.username, body.password);
    } catch (err) {
      if (err.status === 401) limiter.fail(ctx.ip, body.username);
      throw err;
    }
    limiter.reset(ctx.ip, body.username);
    ctx.setSession(session.token, session.maxAgeSeconds);
    return { user: session.user };
  });

  route('POST', '/api/logout', 'none', async (ctx) => {
    await auth.logout(db, ctx.token);
    ctx.clearSession();
    return { ok: true };
  });

  route('GET', '/api/health', 'none', () => {
    const problems = store.checkStockIntegrity(db);
    return { ok: problems.length === 0, stock_mismatches: problems.length };
  });

  // --- the signed-in person ---
  route('GET', '/api/me', 'user', (ctx) => ({ user: ctx.user }));
  route('POST', '/api/me/password', 'user', async (ctx) => {
    await auth.changeOwnPassword(db, ctx.user, await ctx.json(), ctx.token);
    return { ok: true };
  });

  // --- categories ---
  route('GET', '/api/categories', 'user', () => ({ categories: store.listCategories(db) }));
  route('POST', '/api/categories', 'admin', async (ctx) => store.createCategory(db, await ctx.json()));
  route('PATCH', '/api/categories/:id', 'admin', async (ctx) => store.renameCategory(db, ctx.params.id, await ctx.json()));
  route('DELETE', '/api/categories/:id', 'admin', (ctx) => { store.deleteCategory(db, ctx.params.id); return { ok: true }; });

  // --- products ---
  route('GET', '/api/products', 'user', (ctx) => {
    const includeInactive = ctx.query.get('include_inactive') === '1' && ctx.user.role === 'admin';
    return { products: store.listProducts(db, { includeInactive }).map((p) => store.productForUser(p, ctx.user)) };
  });
  route('GET', '/api/products/:id', 'user', (ctx) => {
    const product = store.getProduct(db, ctx.params.id);
    if (!product.active && ctx.user.role !== 'admin') throw new AppError(404, 'Product not found');
    const history = store.priceHistory(db, product.id);
    return {
      product: store.productForUser(product, ctx.user),
      price_history: ctx.user.role === 'admin' ? history : history.filter((c) => c.field !== 'cost'),
    };
  });
  route('POST', '/api/products', 'admin', async (ctx) => ({ product: store.createProduct(db, await ctx.json(), ctx.user.id) }));
  route('PATCH', '/api/products/:id', 'admin', async (ctx) =>
    ({ product: store.updateProduct(db, ctx.params.id, await ctx.json(), ctx.user.id) }));

  // --- entries (stock in / sales / corrections) ---
  route('GET', '/api/entries', 'user', (ctx) => store.listEntries(db, Object.fromEntries(ctx.query), ctx.user));
  route('GET', '/api/entries/:id', 'user', (ctx) => ({ entry: store.getEntry(db, ctx.params.id, ctx.user) }));
  route('POST', '/api/entries', 'user', async (ctx) => ({ entry: store.createEntry(db, await ctx.json(), ctx.user) }));
  route('POST', '/api/entries/:id/reverse', 'user', async (ctx) =>
    ({ entry: store.reverseEntry(db, ctx.params.id, await ctx.json(), ctx.user) }));

  // --- reports (admin) ---
  route('GET', '/api/reports/stock', 'admin', () => store.stockSummary(db));
  route('GET', '/api/reports/sales', 'admin', (ctx) => store.salesReport(db, Object.fromEntries(ctx.query)));

  // --- users (admin) ---
  route('GET', '/api/users', 'admin', () => ({ users: auth.listUsers(db) }));
  route('POST', '/api/users', 'admin', async (ctx) => ({ user: await auth.createUser(db, await ctx.json()) }));
  route('PATCH', '/api/users/:id', 'admin', async (ctx) =>
    ({ user: await auth.updateUser(db, ctx.params.id, await ctx.json(), ctx.user) }));

  return routes;
}

// Turn route patterns into a matcher: match(method, path) ->
//   { route, params } | { error: 404 | 405 }
function compileRoutes(routes) {
  const compiled = routes.map((r) => {
    const keys = [];
    const re = new RegExp('^' + r.pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    return { ...r, re, keys };
  });
  return function match(method, pathname) {
    let pathMatched = false;
    for (const r of compiled) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      return { route: r, params };
    }
    return { error: pathMatched ? 405 : 404 };
  };
}

// Run one API request: find the route, check login and role, call it.
// Returns { status, body }. Unexpected errors are rethrown for the caller to log.
async function dispatch(match, auth, db, method, pathname, ctx) {
  try {
    const found = match(method, pathname);
    if (found.error) throw new AppError(found.error, found.error === 405 ? 'Method not allowed' : 'Not found');
    ctx.params = found.params;
    if (found.route.auth !== 'none') {
      ctx.user = await auth.userForToken(db, ctx.token);
      if (!ctx.user) throw new AppError(401, 'Please log in');
      if (found.route.auth === 'admin' && ctx.user.role !== 'admin') throw new AppError(403, 'Only an admin can do this');
    }
    const body = await found.route.handler(ctx);
    return { status: 200, body };
  } catch (err) {
    if (err instanceof AppError) return { status: err.status, body: { error: err.message } };
    throw err;
  }
}

module.exports = { apiRoutes, compileRoutes, dispatch, LoginLimiter };
