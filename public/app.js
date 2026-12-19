/* Stock Book — the web app. Plain JavaScript, no build step.
 * All text from the server is put on the page with textContent (via h()),
 * never as HTML, so a product name can never break or hijack the page. */
(function () {
  'use strict';
  const { parseRupees, formatPaise, paiseToInput, marginPercent } = window.Money;

  // ---------------------------------------------------------------- helpers

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = !!v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    append(el, children);
    return el;
  }
  function append(el, children) {
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

  const money = (p) => formatPaise(p);
  const plural = (n, word) => `${n} ${word}${Math.abs(n) === 1 ? '' : 'es'}`; // box -> boxes
  const boxesText = (n) => plural(n, 'box');

  function fmtDateTime(iso) {
    const d = new Date(iso);
    return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function fmtDate(iso) {
    return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  }
  // yyyy-mm-dd for a local date
  function ymd(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  // Local midnight of a yyyy-mm-dd string, as ISO (UTC).
  function localDayStartIso(s) {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d).toISOString();
  }
  function localDayEndIso(s) {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d + 1).toISOString();
  }

  let toastTimer;
  function toast(msg, isError) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.className = 'show' + (isError ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = ''; }, isError ? 5000 : 2500);
  }

  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }

  async function api(method, path, body) {
    let res;
    try {
      res = await fetch(path, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
      });
    } catch {
      throw new ApiError(0, 'Cannot reach the server. Check the internet / Wi-Fi connection.');
    }
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) {
      if (res.status === 401 && state.me && path !== '/api/login' && path !== '/api/me/password') {
        state.me = null;
        render();
      }
      throw new ApiError(res.status, (data && data.error) || `Server error (${res.status})`);
    }
    return data;
  }

  // ---------------------------------------------------------------- state

  const state = {
    me: null,
    categories: [],
    products: [],
    productsLoaded: false,
    stockFilter: { q: '', category: 'all', low: false },
    drafts: {}, // entry type -> { party, note, lines: [{product_id, boxes, price}] , update_cost }
    historyFilter: { type: '', from: '', to: '', product_id: '', party: '' },
  };
  const isAdmin = () => state.me && state.me.role === 'admin';
  // Set by demo-backend.js in the browser-only demo (GitHub Pages).
  const IS_DEMO = window.STOCK_DEMO === true;

  function demoBanner() {
    if (!IS_DEMO) return null;
    return h('div', { class: 'demo-banner', role: 'note', 'data-testid': 'demo-banner' },
      h('span', { text: 'Demo version: data is saved only in this browser, on this device.' }),
      h('button', { class: 'btn small', type: 'button', text: 'Reset demo', onclick: () => {
        if (window.confirm('Delete all demo data in this browser and start again?')) window.StockDemo.reset();
      } }));
  }

  const TYPE_INFO = {
    sale_wholesale: { label: 'Wholesale sale', short: 'Wholesale', verb: 'Sell wholesale', party: 'Customer', priceLabel: 'Wholesale price / box', sign: -1 },
    sale_retail: { label: 'Retail sale', short: 'Retail', verb: 'Sell retail', party: 'Customer', priceLabel: 'Retail price / box', sign: -1 },
    purchase: { label: 'Stock in (purchase)', short: 'Stock in', verb: 'Stock in', party: 'Supplier', priceLabel: 'Cost price / box', sign: 1 },
    adjustment: { label: 'Stock correction', short: 'Correction', verb: 'Correct count', party: null, priceLabel: null, sign: 0 },
  };

  async function loadProducts(force) {
    if (state.productsLoaded && !force) return state.products;
    const data = await api('GET', '/api/products' + (isAdmin() ? '?include_inactive=1' : ''));
    state.products = data.products;
    state.productsLoaded = true;
    return state.products;
  }
  async function loadCategories() {
    state.categories = (await api('GET', '/api/categories')).categories;
    return state.categories;
  }
  const activeProducts = () => state.products.filter((p) => p.active);
  const productById = (id) => state.products.find((p) => p.id === Number(id));

  // ---------------------------------------------------------------- routing

  function route() {
    const hash = location.hash.replace(/^#\/?/, '');
    const [name, ...rest] = hash.split('/');
    return { name: name || 'stock', args: rest };
  }
  function go(path) { location.hash = '#/' + path; }
  window.addEventListener('hashchange', () => render());

  const app = document.getElementById('app');

  async function render() {
    closeSheet();
    if (!state.me) return renderAuth();
    const r = route();
    const views = {
      stock: viewStock, product: viewProduct, 'product-edit': viewProductForm, 'product-new': viewProductForm,
      entry: viewEntry, history: viewHistory, reports: viewReports, settings: viewSettings,
    };
    const view = views[r.name] || viewStock;
    const { main, title, back } = layout(r.name);
    title.textContent = 'Stock Book';
    try {
      await view(main, r.args, { title, back });
    } catch (err) {
      clear(main);
      main.appendChild(h('div', { class: 'banner error', text: err.message }));
      main.appendChild(h('button', { class: 'btn', onclick: () => render(), text: 'Try again' }));
    }
    window.scrollTo(0, 0);
  }

  function layout(active) {
    const navItems = [
      ['stock', '▦', 'Stock'],
      ['entry', '+', 'New entry', 'primary'],
      ['history', '☰', 'History'],
      ...(isAdmin() ? [['reports', '₹', 'Reports']] : []),
      ['settings', '⚙', 'More'],
    ];
    const activeKey = active === 'product' || active === 'product-edit' || active === 'product-new' ? 'stock' : active;
    const title = h('div', { class: 'title' });
    const back = h('button', { class: 'back hidden', 'aria-label': 'Back', onclick: () => history.back(), text: '‹' });
    const main = h('main');
    clear(app);
    append(app, [h('div', { class: 'shell' },
      h('header', { class: 'topbar' }, back, title,
        h('span', { class: 'who' }, state.me.display_name, isAdmin() ? ' · admin' : '')),
      demoBanner(),
      h('nav', { class: 'nav', 'aria-label': 'Main' }, navItems.map(([key, ico, label, cls]) =>
        h('a', { href: '#/' + key, class: [key === activeKey ? 'active' : '', cls || ''].join(' ').trim() || null, 'aria-current': key === activeKey ? 'page' : null },
          h('span', { class: 'ico', 'aria-hidden': 'true', text: ico }), h('span', { text: label })))),
      main)]);
    return { main, title, back };
  }

  // ---------------------------------------------------------------- auth

  async function renderAuth() {
    let needsSetup = false;
    try { needsSetup = (await api('GET', '/api/setup')).needs_setup; } catch (err) {
      clear(app).appendChild(h('div', { class: 'auth-wrap' }, h('div', { class: 'card auth-card' },
        h('div', { class: 'banner error', text: err.message }),
        h('button', { class: 'btn primary block', onclick: () => renderAuth(), text: 'Try again' }))));
      return;
    }
    const error = h('div', { class: 'banner error hidden', role: 'alert' });
    const user = h('input', { type: 'text', id: 'username', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true });
    const pass = h('input', { type: 'password', id: 'password', autocomplete: needsSetup ? 'new-password' : 'current-password', required: true });
    const name = h('input', { type: 'text', id: 'display_name', autocomplete: 'name', required: true });
    const pass2 = h('input', { type: 'password', id: 'password2', autocomplete: 'new-password', required: true });
    const submit = h('button', { class: 'btn primary block big', type: 'submit', text: needsSetup ? 'Create admin account' : 'Log in' });

    const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        error.classList.add('hidden');
        if (needsSetup && pass.value !== pass2.value) {
          error.textContent = 'The two passwords do not match.';
          error.classList.remove('hidden');
          return;
        }
        submit.disabled = true;
        try {
          const data = needsSetup
            ? await api('POST', '/api/setup', { username: user.value, display_name: name.value, password: pass.value })
            : await api('POST', '/api/login', { username: user.value, password: pass.value });
          state.me = data.user;
          state.productsLoaded = false;
          if (!location.hash) location.hash = '#/stock';
          render();
        } catch (err) {
          error.textContent = err.message;
          error.classList.remove('hidden');
          submit.disabled = false;
        }
      },
    },
    needsSetup ? [
      h('div', { class: 'banner info', text: 'Welcome! First, create the admin account. The admin can add family members and staff later.' }),
      h('div', { class: 'field' }, h('label', { for: 'display_name', text: 'Your name' }), name),
    ] : null,
    h('div', { class: 'field' }, h('label', { for: 'username', text: 'Username' }), user,
      needsSetup ? h('div', { class: 'hint', text: 'One word, no spaces. Used to log in.' }) : null),
    h('div', { class: 'field' }, h('label', { for: 'password', text: 'Password' }), pass,
      needsSetup ? h('div', { class: 'hint', text: 'At least 6 characters.' }) : null),
    needsSetup ? h('div', { class: 'field' }, h('label', { for: 'password2', text: 'Type the password again' }), pass2) : null,
    error, submit);

    clear(app).appendChild(h('div', { class: 'auth-wrap' }, h('div', { class: 'card auth-card' },
      h('img', { src: 'icon.svg', alt: '', class: 'logo' }),
      h('h1', { text: needsSetup ? 'Set up Stock Book' : 'Stock Book' }),
      h('p', { class: 'muted', text: needsSetup ? 'Stock and price tracker' : 'Log in to continue' }),
      IS_DEMO ? h('div', { class: 'banner warn', 'data-testid': 'demo-note' },
        h('strong', { text: 'Demo version. ' }),
        needsSetup
          ? 'Make up any name and password; it all stays in this browser. Example products and a staff login are added for you.'
          : `Data is saved only in this browser. Example staff login: ${window.StockDemo.staffLogin.username} / ${window.StockDemo.staffLogin.password}`) : null,
      form,
      IS_DEMO && !needsSetup ? h('p', { class: 'small' }, h('button', { class: 'btn small', type: 'button', text: 'Reset demo', onclick: () => {
        if (window.confirm('Delete all demo data in this browser and start again?')) window.StockDemo.reset();
      } })) : null)));
    (needsSetup ? name : user).focus();
  }

  async function logout() {
    try { await api('POST', '/api/logout'); } catch { /* ignore */ }
    state.me = null;
    state.products = [];
    state.productsLoaded = false;
    state.drafts = {};
    location.hash = '';
    render();
  }

  // ---------------------------------------------------------------- stock list

  async function viewStock(main) {
    await Promise.all([loadProducts(true), loadCategories()]);
    const f = state.stockFilter;
    const products = activeProducts();

    if (isAdmin()) {
      const valueCost = products.reduce((s, p) => s + p.stock_boxes * p.cost_paise, 0);
      const valueWholesale = products.reduce((s, p) => s + p.stock_boxes * p.wholesale_paise, 0);
      const lowCount = products.filter((p) => p.low_stock).length;
      main.appendChild(h('div', { class: 'grid four', 'data-testid': 'stock-stats' },
        stat('Products', String(products.length)),
        stat('Boxes in stock', String(products.reduce((s, p) => s + p.stock_boxes, 0))),
        stat('Stock value (at cost)', money(valueCost)),
        stat('Low stock', String(lowCount), lowCount > 0 ? 'warn' : '', () => { f.low = true; render(); }),
      ));
      main.appendChild(h('div', { class: 'muted small', text: `At wholesale prices this stock is worth ${money(valueWholesale)}.` }));
    }

    const search = h('input', {
      type: 'search', placeholder: 'Search product or code…', value: f.q, 'aria-label': 'Search products',
      oninput: () => { f.q = search.value; drawList(); },
    });
    main.appendChild(h('div', { class: 'section-title' }, h('h1', { text: 'Stock' }),
      isAdmin() ? h('a', { class: 'btn primary small', href: '#/product-new', text: '+ Add product' }) : null));
    main.appendChild(h('div', { class: 'toolbar' }, h('div', { class: 'grow' }, search)));

    const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter' });
    function drawChips() {
      clear(chips);
      const opts = [['all', 'All'], ...state.categories.filter((c) => c.product_count > 0).map((c) => [String(c.id), c.name])];
      for (const [key, label] of opts) {
        chips.appendChild(h('button', {
          class: 'chip' + (f.category === key ? ' active' : ''), 'aria-pressed': String(f.category === key), text: label,
          onclick: () => { f.category = key; drawChips(); drawList(); },
        }));
      }
      chips.appendChild(h('button', {
        class: 'chip' + (f.low ? ' active' : ''), 'aria-pressed': String(f.low), text: '⚠ Low stock',
        onclick: () => { f.low = !f.low; drawChips(); drawList(); },
      }));
    }
    drawChips();
    main.appendChild(chips);

    const listWrap = h('div');
    main.appendChild(listWrap);

    function drawList() {
      clear(listWrap);
      const q = f.q.trim().toLowerCase();
      const shown = products.filter((p) =>
        (f.category === 'all' || String(p.category_id) === f.category) &&
        (!f.low || p.low_stock) &&
        (!q || p.name.toLowerCase().includes(q) || (p.code || '').toLowerCase().includes(q) || (p.box_contents || '').toLowerCase().includes(q)));
      if (products.length === 0) {
        listWrap.appendChild(h('div', { class: 'card empty' },
          h('p', { text: 'No products yet.' }),
          isAdmin() ? h('a', { class: 'btn primary', href: '#/product-new', text: 'Add your first product' })
            : h('p', { text: 'Ask an admin to add products.' })));
        return;
      }
      if (shown.length === 0) {
        listWrap.appendChild(h('div', { class: 'card empty', text: 'No products match.' }));
        return;
      }
      listWrap.appendChild(h('ul', { class: 'list', 'data-testid': 'product-list' }, shown.map((p) =>
        h('li', null, h('button', { class: 'row', onclick: () => go('product/' + p.id), 'data-product': p.name },
          h('div', { class: 'main' },
            h('div', { class: 'name', text: p.name }),
            h('div', { class: 'sub' }, [p.category, p.box_contents].filter(Boolean).join(' · ') || ' '),
            h('div', { class: 'sub num' },
              `W ${money(p.wholesale_paise)} · R ${money(p.retail_paise)}`,
              isAdmin() ? ` · Cost ${money(p.cost_paise)}` : '')),
          h('div', { class: 'side' },
            h('div', { class: 'stock-badge' + (p.stock_boxes === 0 ? ' zero' : p.low_stock ? ' low' : '') },
              String(p.stock_boxes), h('small', { text: p.stock_boxes === 1 ? 'box' : 'boxes' }))))))));
      listWrap.appendChild(h('p', { class: 'muted small', text: `${shown.length} of ${products.length} products` }));
    }
    drawList();
  }

  function stat(label, value, cls, onclick) {
    return h(onclick ? 'button' : 'div', { class: ['stat', cls, onclick ? 'clickable' : ''].filter(Boolean).join(' '), onclick, type: onclick ? 'button' : null },
      h('div', { class: 'label', text: label }), h('div', { class: 'value', text: value }));
  }

  // ---------------------------------------------------------------- product detail

  async function viewProduct(main, args, { back, title }) {
    back.classList.remove('hidden');
    const data = await api('GET', '/api/products/' + Number(args[0]));
    const p = data.product;
    title.textContent = p.name;
    const entries = (await api('GET', `/api/entries?product_id=${p.id}&limit=20`)).entries;

    main.appendChild(h('div', { class: 'card' },
      h('div', { class: 'section-title' },
        h('div', null, h('h1', { text: p.name }),
          h('div', { class: 'muted' }, [p.category, p.box_contents, p.code ? 'Code ' + p.code : ''].filter(Boolean).join(' · '))),
        !p.active ? h('span', { class: 'pill grey', text: 'Archived' }) : null),
      h('div', { class: 'grid two' },
        h('div', { class: 'stat' + (p.low_stock ? ' warn' : '') },
          h('div', { class: 'label', text: 'In stock' }),
          h('div', { class: 'value', 'data-testid': 'stock-value', text: boxesText(p.stock_boxes) }),
          h('div', { class: 'small muted', text: `Low-stock alert at ${p.reorder_level} or fewer` })),
        h('div', { class: 'price-grid' + (isAdmin() ? '' : ' two') },
          isAdmin() ? priceBox('Cost', p.cost_paise) : null,
          priceBox('Wholesale', p.wholesale_paise, isAdmin() ? marginPercent(p.wholesale_paise, p.cost_paise) : null, isAdmin() ? p.wholesale_paise - p.cost_paise : null),
          priceBox('Retail', p.retail_paise, isAdmin() ? marginPercent(p.retail_paise, p.cost_paise) : null, isAdmin() ? p.retail_paise - p.cost_paise : null))),
      h('p', { class: 'small muted', text: 'All prices are per box.' }),
      p.active ? h('div', { class: 'btn-row' },
        h('button', { class: 'btn primary', text: 'Sell wholesale', onclick: () => startEntryWith('sale_wholesale', p) }),
        h('button', { class: 'btn primary', text: 'Sell retail', onclick: () => startEntryWith('sale_retail', p) }),
        h('button', { class: 'btn', text: 'Stock in', onclick: () => startEntryWith('purchase', p) }),
        isAdmin() ? h('a', { class: 'btn', href: '#/product-edit/' + p.id, text: 'Edit product & prices' }) : null)
        : isAdmin() ? h('div', { class: 'btn-row' }, h('a', { class: 'btn', href: '#/product-edit/' + p.id, text: 'Edit / restore' })) : null));

    main.appendChild(h('div', { class: 'section-title' }, h('h2', { text: 'Recent entries' }),
      h('a', { class: 'small', href: '#/history', onclick: () => { state.historyFilter = { type: '', from: '', to: '', party: '', product_id: String(p.id) }; }, text: 'See all' })));
    if (entries.length === 0) main.appendChild(h('div', { class: 'card empty', text: 'No entries yet.' }));
    else main.appendChild(entryList(entries, p.id));

    if (data.price_history.length) {
      main.appendChild(h('div', { class: 'section-title' }, h('h2', { text: 'Price changes' })));
      main.appendChild(h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, h('th', { text: 'Date' }), h('th', { text: 'Price' }), h('th', { class: 'n', text: 'Old' }), h('th', { class: 'n', text: 'New' }), h('th', { text: 'By' }))),
        h('tbody', null, data.price_history.map((c) => h('tr', null,
          h('td', { text: fmtDateTime(c.created_at) }),
          h('td', { text: { cost: 'Cost', retail: 'Retail', wholesale: 'Wholesale' }[c.field] }),
          h('td', { class: 'n', text: money(c.old_paise) }), h('td', { class: 'n', text: money(c.new_paise) }),
          h('td', { text: c.user_name })))))));
    }
  }

  function priceBox(label, paise, margin, profit) {
    return h('div', { class: 'p' }, h('div', { class: 'l', text: label }), h('div', { class: 'v', text: money(paise) }),
      margin !== null && margin !== undefined ? h('div', { class: 'm' + (profit < 0 ? ' qty-out' : ''), text: `${profit >= 0 ? '+' : ''}${money(profit)} (${margin}%)` }) : null);
  }

  function startEntryWith(type, product) {
    const d = getDraft(type);
    if (!d.lines.some((l) => l.product_id === product.id)) d.lines.push(newLine(type, product));
    go('entry/' + type);
  }

  // ---------------------------------------------------------------- product form

  async function viewProductForm(main, args, { back, title }) {
    back.classList.remove('hidden');
    if (!isAdmin()) { main.appendChild(h('div', { class: 'banner error', text: 'Only an admin can edit products.' })); return; }
    await loadCategories();
    const editing = args[0] ? (await api('GET', '/api/products/' + Number(args[0]))).product : null;
    title.textContent = editing ? 'Edit product' : 'Add product';

    const err = h('div', { class: 'banner error hidden', role: 'alert' });
    const f = {
      name: h('input', { type: 'text', id: 'pf-name', value: editing ? editing.name : '', required: true, maxlength: 120 }),
      category: h('select', { id: 'pf-category' },
        h('option', { value: '', text: '— No category —' }),
        state.categories.map((c) => h('option', { value: String(c.id), text: c.name, selected: editing && editing.category_id === c.id }))),
      box: h('input', { type: 'text', id: 'pf-box', value: editing ? editing.box_contents : '', placeholder: 'e.g. 10 packs × 20 sticks', maxlength: 120 }),
      code: h('input', { type: 'text', id: 'pf-code', value: editing ? editing.code : '', maxlength: 60 }),
      cost: h('input', { type: 'text', inputmode: 'decimal', id: 'pf-cost', value: editing ? paiseToInput(editing.cost_paise) : '', autocomplete: 'off' }),
      wholesale: h('input', { type: 'text', inputmode: 'decimal', id: 'pf-wholesale', value: editing ? paiseToInput(editing.wholesale_paise) : '', autocomplete: 'off' }),
      retail: h('input', { type: 'text', inputmode: 'decimal', id: 'pf-retail', value: editing ? paiseToInput(editing.retail_paise) : '', autocomplete: 'off' }),
      reorder: h('input', { type: 'text', inputmode: 'numeric', id: 'pf-reorder', value: editing ? String(editing.reorder_level) : '2', autocomplete: 'off' }),
      opening: h('input', { type: 'text', inputmode: 'numeric', id: 'pf-opening', value: '0', autocomplete: 'off' }),
      active: h('input', { type: 'checkbox', id: 'pf-active', checked: editing ? editing.active : true }),
    };
    const marginInfo = h('div', { class: 'hint', 'aria-live': 'polite' });
    function updateMargin() {
      const c = parseRupees(f.cost.value), w = parseRupees(f.wholesale.value), r = parseRupees(f.retail.value);
      const parts = [];
      if (c !== null && w !== null) parts.push(`Wholesale margin ${money(w - c)} per box (${marginPercent(w, c) ?? 0}%)`);
      if (c !== null && r !== null) parts.push(`Retail margin ${money(r - c)} per box (${marginPercent(r, c) ?? 0}%)`);
      const warn = (c !== null && ((w !== null && w < c) || (r !== null && r < c))) ? ' ⚠ A selling price is below cost.' : '';
      marginInfo.textContent = parts.join(' · ') + warn;
    }
    [f.cost, f.wholesale, f.retail].forEach((i) => i.addEventListener('input', updateMargin));
    updateMargin();

    const save = h('button', { class: 'btn primary big', type: 'submit', text: editing ? 'Save changes' : 'Add product' });
    const field = (id, label, input, hint) => h('div', { class: 'field' }, h('label', { for: id, text: label }), input, hint ? h('div', { class: 'hint', text: hint }) : null);

    const form = h('form', {
      novalidate: true,
      onsubmit: async (e) => {
        e.preventDefault();
        err.classList.add('hidden');
        for (const el of Object.values(f)) el.removeAttribute('aria-invalid');
        const problems = [];
        const money3 = {};
        for (const [key, label] of [['cost', 'Cost price'], ['wholesale', 'Wholesale price'], ['retail', 'Retail price']]) {
          const v = parseRupees(f[key].value);
          if (v === null) { problems.push(`${label}: enter an amount like 1250 or 1250.50`); f[key].setAttribute('aria-invalid', 'true'); }
          money3[key] = v;
        }
        const reorder = /^\d+$/.test(f.reorder.value.trim()) ? Number(f.reorder.value.trim()) : null;
        if (reorder === null) { problems.push('Low-stock alert: enter a whole number of boxes'); f.reorder.setAttribute('aria-invalid', 'true'); }
        const opening = /^\d+$/.test(f.opening.value.trim()) ? Number(f.opening.value.trim()) : null;
        if (!editing && opening === null) { problems.push('Opening stock: enter a whole number of boxes'); f.opening.setAttribute('aria-invalid', 'true'); }
        if (!f.name.value.trim()) { problems.push('Enter the product name'); f.name.setAttribute('aria-invalid', 'true'); }
        if (problems.length) {
          err.textContent = problems.join('. ') + '.';
          err.classList.remove('hidden');
          err.scrollIntoView({ block: 'center' });
          return;
        }
        const body = {
          name: f.name.value, category_id: f.category.value ? Number(f.category.value) : null,
          box_contents: f.box.value, code: f.code.value,
          cost_paise: money3.cost, wholesale_paise: money3.wholesale, retail_paise: money3.retail, reorder_level: reorder,
        };
        if (editing) body.active = f.active.checked; else body.opening_stock = opening;
        save.disabled = true;
        try {
          const res = editing ? await api('PATCH', '/api/products/' + editing.id, body) : await api('POST', '/api/products', body);
          state.productsLoaded = false;
          toast(editing ? 'Saved' : 'Product added');
          location.replace('#/product/' + res.product.id);
        } catch (ex) {
          err.textContent = ex.message;
          err.classList.remove('hidden');
          err.scrollIntoView({ block: 'center' });
          save.disabled = false;
        }
      },
    },
    h('h1', { text: editing ? 'Edit product' : 'Add product' }),
    err,
    h('div', { class: 'card' },
      field('pf-name', 'Product name', f.name),
      h('div', { class: 'grid two' },
        field('pf-category', 'Category', f.category),
        field('pf-code', 'Code (optional)', f.code, 'Your own short code or barcode number')),
      field('pf-box', 'What is in one box (optional)', f.box)),
    h('div', { class: 'card' },
      h('h2', { text: 'Prices per box (₹)' }),
      h('div', { class: 'grid three' },
        field('pf-cost', 'Cost price (bought at)', f.cost),
        field('pf-wholesale', 'Wholesale selling price', f.wholesale),
        field('pf-retail', 'Retail selling price', f.retail)),
      marginInfo,
      editing ? h('p', { class: 'hint', text: 'Price changes are saved in the price history.' }) : null),
    h('div', { class: 'card' },
      h('div', { class: 'grid two' },
        field('pf-reorder', 'Low-stock alert at (boxes)', f.reorder, 'Shows a warning when stock is at or below this'),
        editing ? h('div', { class: 'field' },
          h('label', { text: 'Stock' }), h('p', { text: boxesText(editing.stock_boxes) }),
          h('div', { class: 'hint', text: 'To change stock use New entry → Stock in, or Correct count.' }))
          : field('pf-opening', 'Opening stock (boxes)', f.opening, 'How many boxes you have right now')),
      editing ? h('label', { class: 'check' }, f.active, ' Active (untick to archive a product you no longer sell)') : null),
    h('div', { class: 'btn-row' }, save, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => history.back() })));
    main.appendChild(form);
    if (!editing) f.name.focus();
  }

  // ---------------------------------------------------------------- new entry

  function getDraft(type) {
    if (!state.drafts[type]) state.drafts[type] = { party: '', note: '', update_cost: false, lines: [] };
    return state.drafts[type];
  }
  function defaultPrice(type, p) {
    if (type === 'purchase') return p.cost_paise;
    if (type === 'sale_wholesale') return p.wholesale_paise;
    if (type === 'sale_retail') return p.retail_paise;
    return null;
  }
  function newLine(type, p) {
    const price = defaultPrice(type, p);
    return {
      product_id: p.id,
      boxes: type === 'adjustment' ? String(p.stock_boxes) : '1',
      price: price === null || price === undefined ? '' : paiseToInput(price),
    };
  }

  async function viewEntry(main, args) {
    await loadProducts(true);
    const types = ['sale_wholesale', 'sale_retail', 'purchase', ...(isAdmin() ? ['adjustment'] : [])];
    const type = types.includes(args[0]) ? args[0] : 'sale_wholesale';
    const info = TYPE_INFO[type];
    const draft = getDraft(type);
    // Forget lines for products that were archived or deleted meanwhile.
    draft.lines = draft.lines.filter((l) => { const p = productById(l.product_id); return p && p.active; });
    const showPrice = type !== 'adjustment' && (type !== 'purchase' || isAdmin());

    main.appendChild(h('h1', { text: 'New entry' }));
    main.appendChild(h('div', { class: 'seg', role: 'tablist', 'aria-label': 'Entry type' }, types.map((t) =>
      h('button', { role: 'tab', 'aria-selected': String(t === type), class: t === type ? 'active' : '', text: TYPE_INFO[t].verb,
        onclick: () => location.replace('#/entry/' + t) }))));

    if (type === 'adjustment') {
      main.appendChild(h('div', { class: 'banner info', text: 'Count the boxes on the shelf and type the real number. The app works out the difference and saves a correction.' }));
    }

    const err = h('div', { class: 'banner error hidden', role: 'alert' });
    main.appendChild(err);

    const partyInput = info.party ? h('input', { type: 'text', id: 'party', value: draft.party, maxlength: 120, placeholder: 'Optional', oninput: (e) => { draft.party = e.target.value; } }) : null;
    const noteInput = h('input', { type: 'text', id: 'note', value: draft.note, maxlength: 500, placeholder: type === 'adjustment' ? 'e.g. Monthly count, damaged, expired' : 'Optional', oninput: (e) => { draft.note = e.target.value; } });
    main.appendChild(h('div', { class: 'card' }, h('div', { class: 'grid two' },
      partyInput ? h('div', { class: 'field' }, h('label', { for: 'party', text: info.party + ' name' }), partyInput) : null,
      h('div', { class: 'field' }, h('label', { for: 'note', text: type === 'adjustment' ? 'Reason' : 'Note' }), noteInput))));

    const linesWrap = h('div', { 'data-testid': 'entry-lines' });
    main.appendChild(h('div', { class: 'section-title' }, h('h2', { text: 'Products' })));
    main.appendChild(linesWrap);
    main.appendChild(h('button', { class: 'btn block big', type: 'button', text: '+ Add product', 'data-testid': 'add-line', onclick: () => pickProduct(type, (p) => {
      const existing = draft.lines.find((l) => l.product_id === p.id);
      if (existing) { toast(`${p.name} is already in the list`); return; }
      draft.lines.push(newLine(type, p));
      drawLines();
      const inputs = linesWrap.querySelectorAll('input[data-role=boxes]');
      if (inputs.length) inputs[inputs.length - 1].focus();
    }) }));

    let updateCostBox = null;
    if (type === 'purchase' && isAdmin()) {
      updateCostBox = h('input', { type: 'checkbox', id: 'update-cost', checked: draft.update_cost, onchange: (e) => { draft.update_cost = e.target.checked; } });
      main.appendChild(h('label', { class: 'check' }, updateCostBox, ' If I changed a price above, also update the product\u2019s cost price'));
    }

    const totalEl = h('strong', { 'data-testid': 'entry-total' });
    const countEl = h('div', { class: 'small muted' });
    const saveBtn = h('button', { class: 'btn primary big', type: 'button', text: 'Save', 'data-testid': 'save-entry', onclick: () => save() });
    main.appendChild(h('div', { class: 'sticky-total' }, h('div', { class: 'sum' }, countEl, showPrice ? totalEl : null), saveBtn));

    function lineProblems(l, p) {
      const out = [];
      const b = l.boxes.trim();
      if (!/^\d+$/.test(b)) out.push('Enter a whole number of boxes');
      else {
        const n = Number(b);
        if (type !== 'adjustment' && n === 0) out.push('Boxes must be more than 0');
        if (type.startsWith('sale') && n > p.stock_boxes) out.push(`Only ${boxesText(p.stock_boxes)} in stock`);
      }
      if (showPrice && parseRupees(l.price) === null) out.push('Enter a valid price');
      return out;
    }

    function updateTotals() {
      let total = 0, boxes = 0, ok = true;
      for (const l of draft.lines) {
        const n = /^\d+$/.test(l.boxes.trim()) ? Number(l.boxes.trim()) : NaN;
        const pr = parseRupees(l.price);
        if (Number.isNaN(n)) { ok = false; continue; }
        if (type === 'adjustment') {
          const p = productById(l.product_id);
          boxes += Math.abs(n - p.stock_boxes);
        } else {
          boxes += n;
          if (showPrice) { if (pr === null) ok = false; else total += n * pr; }
        }
      }
      countEl.textContent = draft.lines.length === 0 ? 'No products added'
        : type === 'adjustment' ? `${draft.lines.length} product${draft.lines.length === 1 ? '' : 's'} · ${boxesText(boxes)} difference`
          : `${draft.lines.length} product${draft.lines.length === 1 ? '' : 's'} · ${boxesText(boxes)}`;
      totalEl.textContent = 'Total ' + (ok ? money(total) : '—');
      saveBtn.disabled = draft.lines.length === 0;
    }

    function drawLines() {
      clear(linesWrap);
      if (draft.lines.length === 0) {
        linesWrap.appendChild(h('div', { class: 'card empty', text: 'Tap “+ Add product” to start.' }));
      }
      draft.lines.forEach((l, idx) => {
        const p = productById(l.product_id);
        const problemsEl = h('div', { class: 'error-text' });
        const lineTotal = h('div', { class: 'total' });
        const boxesInput = h('input', { type: 'text', inputmode: 'numeric', value: l.boxes, 'data-role': 'boxes', 'aria-label': `Boxes of ${p.name}`, autocomplete: 'off' });
        const priceInput = showPrice ? h('input', { type: 'text', inputmode: 'decimal', value: l.price, 'data-role': 'price', 'aria-label': `Price per box of ${p.name}`, autocomplete: 'off' }) : null;
        const refresh = () => {
          const probs = lineProblems(l, p);
          problemsEl.textContent = probs.join('. ');
          boxesInput.setAttribute('aria-invalid', probs.some((x) => /box|stock/i.test(x)) ? 'true' : 'false');
          if (priceInput) priceInput.setAttribute('aria-invalid', probs.some((x) => /price/i.test(x)) ? 'true' : 'false');
          if (type === 'adjustment') {
            const n = /^\d+$/.test(l.boxes.trim()) ? Number(l.boxes.trim()) : null;
            const diff = n === null ? null : n - p.stock_boxes;
            lineTotal.textContent = diff === null ? '' : diff === 0 ? 'Matches — no change' : `${diff > 0 ? '+' : '−'}${boxesText(Math.abs(diff))}`;
            lineTotal.className = 'total ' + (diff > 0 ? 'qty-in' : diff < 0 ? 'qty-out' : 'muted');
          } else if (showPrice) {
            const n = /^\d+$/.test(l.boxes.trim()) ? Number(l.boxes.trim()) : null;
            const pr = parseRupees(l.price);
            lineTotal.textContent = n !== null && pr !== null ? `${boxesText(n)} × ${money(pr)} = ${money(n * pr)}` : '';
          }
          updateTotals();
        };
        boxesInput.addEventListener('input', () => { l.boxes = boxesInput.value; refresh(); });
        if (priceInput) priceInput.addEventListener('input', () => { l.price = priceInput.value; refresh(); });
        const step = (d) => {
          const n = /^\d+$/.test(l.boxes.trim()) ? Number(l.boxes.trim()) : 0;
          l.boxes = String(Math.max(0, n + d));
          boxesInput.value = l.boxes;
          refresh();
        };
        const std = defaultPrice(type, p);
        const priceNote = showPrice && parseRupees(l.price) !== null && parseRupees(l.price) !== std
          ? h('div', { class: 'hint', text: `Usual price ${money(std)}` }) : null;
        if (priceInput) priceInput.addEventListener('change', () => {
          if (priceNote) priceNote.textContent = parseRupees(l.price) !== std ? `Usual price ${money(std)}` : '';
        });

        linesWrap.appendChild(h('div', { class: 'line', 'data-line': p.name },
          h('div', { class: 'head' },
            h('div', null, h('div', { class: 'name', text: p.name }),
              h('div', { class: 'small muted', text: `In stock: ${boxesText(p.stock_boxes)}${p.box_contents ? ' · ' + p.box_contents : ''}` })),
            h('button', { class: 'remove', type: 'button', 'aria-label': `Remove ${p.name}`, text: 'Remove', onclick: () => { draft.lines.splice(idx, 1); drawLines(); } })),
          h('div', { class: 'controls' },
            h('div', null, h('label', { text: type === 'adjustment' ? 'Boxes counted' : 'Boxes' }),
              h('div', { class: 'stepper' },
                h('button', { type: 'button', 'aria-label': 'One box less', text: '−', onclick: () => step(-1) }),
                boxesInput,
                h('button', { type: 'button', 'aria-label': 'One box more', text: '+', onclick: () => step(1) }))),
            priceInput ? h('div', null, h('label', { text: info.priceLabel + ' (₹)' }), priceInput, priceNote) : h('div')),
          problemsEl, lineTotal));
        refresh();
      });
      updateTotals();
    }

    async function save() {
      err.classList.add('hidden');
      const items = [];
      const problems = [];
      for (const l of draft.lines) {
        const p = productById(l.product_id);
        const probs = lineProblems(l, p);
        if (probs.length) { problems.push(`${p.name}: ${probs.join(', ')}`); continue; }
        const n = Number(l.boxes.trim());
        if (type === 'adjustment') items.push({ product_id: p.id, counted: n });
        else {
          const item = { product_id: p.id, boxes: n };
          if (showPrice) item.price_paise = parseRupees(l.price);
          items.push(item);
        }
      }
      if (problems.length) {
        err.textContent = 'Please fix: ' + problems.join(' · ');
        err.classList.remove('hidden');
        err.scrollIntoView({ block: 'center' });
        return;
      }
      if (type === 'adjustment' && draft.lines.every((l) => Number(l.boxes.trim()) === productById(l.product_id).stock_boxes)) {
        err.textContent = 'All counts already match the stock. Nothing to save.';
        err.classList.remove('hidden');
        return;
      }
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      try {
        const body = { type, party: draft.party, note: draft.note, items };
        if (type === 'purchase' && isAdmin()) body.update_cost = draft.update_cost;
        const { entry } = await api('POST', '/api/entries', body);
        delete state.drafts[type];
        state.productsLoaded = false;
        toast(`Saved: ${TYPE_INFO[type].label}${entry.total_paise !== null && entry.total_paise !== undefined ? ' · ' + money(entry.total_paise) : ''}`);
        await render();
        showEntry(entry.id);
      } catch (ex) {
        err.textContent = ex.message;
        err.classList.remove('hidden');
        err.scrollIntoView({ block: 'center' });
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save';
        // Stock may have changed on another phone: refresh the numbers.
        if (ex.status === 409) { await loadProducts(true); drawLines(); }
      }
    }

    drawLines();
  }

  // Product chooser (bottom sheet with search).
  function pickProduct(type, onPick) {
    const search = h('input', { type: 'search', placeholder: 'Search product…', 'aria-label': 'Search product' });
    const list = h('ul', { class: 'list' });
    const draw = () => {
      clear(list);
      const q = search.value.trim().toLowerCase();
      const items = activeProducts().filter((p) => !q || p.name.toLowerCase().includes(q) || (p.code || '').toLowerCase().includes(q));
      if (!items.length) list.appendChild(h('li', { class: 'empty', text: activeProducts().length ? 'No products match.' : 'No products yet. An admin must add products first.' }));
      for (const p of items.slice(0, 100)) {
        const out = type.startsWith('sale') && p.stock_boxes === 0;
        list.appendChild(h('li', null, h('button', {
          class: 'row', type: 'button', disabled: out, 'data-pick': p.name,
          onclick: () => { closeSheet(); onPick(p); },
        },
        h('div', { class: 'main' }, h('div', { class: 'name', text: p.name }),
          h('div', { class: 'sub', text: [p.category, p.box_contents].filter(Boolean).join(' · ') })),
        h('div', { class: 'side' }, h('div', { class: 'stock-badge' + (p.stock_boxes === 0 ? ' zero' : p.low_stock ? ' low' : '') },
          String(p.stock_boxes), h('small', { text: out ? 'out of stock' : 'in stock' }))))));
      }
    };
    search.addEventListener('input', draw);
    draw();
    openSheet('Choose product', [h('div', { class: 'field' }, search), list]);
    search.focus();
  }

  // ---------------------------------------------------------------- sheet

  let sheetEl = null;
  let sheetKeyHandler = null;
  function openSheet(titleText, content) {
    closeSheet();
    const close = h('button', { class: 'close', 'aria-label': 'Close', text: '×', onclick: closeSheet });
    const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': titleText },
      h('div', { class: 'sheet-head' }, h('h2', { text: titleText }), close), content);
    sheetEl = h('div', { class: 'overlay', onclick: (e) => { if (e.target === sheetEl) closeSheet(); } }, sheet);
    document.body.appendChild(sheetEl);
    sheetKeyHandler = (e) => { if (e.key === 'Escape') closeSheet(); };
    document.addEventListener('keydown', sheetKeyHandler);
    return sheet;
  }
  function closeSheet() {
    if (sheetEl) { sheetEl.remove(); sheetEl = null; }
    if (sheetKeyHandler) { document.removeEventListener('keydown', sheetKeyHandler); sheetKeyHandler = null; }
  }

  // ---------------------------------------------------------------- history

  function entryList(entries, focusProductId) {
    return h('ul', { class: 'list', 'data-testid': 'entry-list' }, entries.map((e) => {
      const cancelled = !!e.reversed_by_entry_id;
      const sign = e.lines.reduce((s, l) => s + l.qty_change, 0);
      const focusLine = focusProductId ? e.lines.find((l) => l.product_id === focusProductId) : null;
      const qty = focusLine ? focusLine.qty_change : null;
      return h('li', null, h('button', { class: 'row', onclick: () => showEntry(e.id), 'data-entry': String(e.id) },
        h('div', { class: 'main' + (cancelled ? ' struck' : '') },
          h('div', { class: 'name' },
            h('span', { class: 'pill ' + pillClass(e), text: e.reverses_entry_id ? 'Cancellation' : TYPE_INFO[e.type].short }), ' ',
            e.party || (e.lines.length === 1 ? e.lines[0].product_name : `${e.lines.length} products`)),
          h('div', { class: 'sub', text: `#${e.id} · ${fmtDateTime(e.created_at)} · ${e.user_name}${e.note ? ' · ' + e.note : ''}` }),
          !focusLine && e.party ? h('div', { class: 'sub', text: e.lines.map((l) => `${l.product_name} ×${Math.abs(l.qty_change)}`).join(', ') }) : null),
        h('div', { class: 'side' },
          qty !== null ? h('div', { class: qty > 0 ? 'qty-in' : 'qty-out', text: (qty > 0 ? '+' : '−') + Math.abs(qty) })
            : h('div', { class: sign > 0 ? 'qty-in' : 'qty-out', text: boxesText(e.total_boxes) }),
          e.total_paise !== null && e.total_paise !== undefined ? h('div', { class: 'small num', text: money(e.total_paise) }) : null,
          cancelled ? h('span', { class: 'pill danger', text: 'Cancelled' }) : null)));
    }));
  }
  function pillClass(e) {
    if (e.reverses_entry_id) return 'grey';
    if (e.type === 'purchase') return 'in';
    if (e.type === 'adjustment') return 'warn';
    return 'out';
  }

  async function viewHistory(main) {
    await loadProducts();
    const f = state.historyFilter;
    main.appendChild(h('h1', { text: 'History' }));
    const typeSel = h('select', { 'aria-label': 'Type', id: 'hf-type' },
      h('option', { value: '', text: 'All types' }),
      Object.entries(TYPE_INFO).map(([k, v]) => h('option', { value: k, text: v.label, selected: f.type === k })));
    const prodSel = h('select', { 'aria-label': 'Product', id: 'hf-product' },
      h('option', { value: '', text: 'All products' }),
      state.products.map((p) => h('option', { value: String(p.id), text: p.name + (p.active ? '' : ' (archived)'), selected: f.product_id === String(p.id) })));
    const from = h('input', { type: 'date', value: f.from, 'aria-label': 'From date', id: 'hf-from' });
    const to = h('input', { type: 'date', value: f.to, 'aria-label': 'To date', id: 'hf-to' });
    const party = h('input', { type: 'search', value: f.party, placeholder: 'Customer / supplier', 'aria-label': 'Customer or supplier', id: 'hf-party' });
    const apply = () => {
      Object.assign(f, { type: typeSel.value, product_id: prodSel.value, from: from.value, to: to.value, party: party.value.trim() });
      load(true);
    };
    [typeSel, prodSel, from, to].forEach((el) => el.addEventListener('change', apply));
    let partyTimer;
    party.addEventListener('input', () => { clearTimeout(partyTimer); partyTimer = setTimeout(apply, 350); });

    main.appendChild(h('div', { class: 'card tight' },
      h('div', { class: 'grid two' },
        h('div', null, h('label', { for: 'hf-type', text: 'Type' }), typeSel),
        h('div', null, h('label', { for: 'hf-product', text: 'Product' }), prodSel),
        h('div', null, h('label', { for: 'hf-from', text: 'From' }), from),
        h('div', null, h('label', { for: 'hf-to', text: 'To' }), to)),
      h('div', { class: 'field' }, h('label', { for: 'hf-party', text: 'Customer / supplier' }), party),
      h('button', { class: 'btn small', type: 'button', text: 'Clear filters', onclick: () => {
        state.historyFilter = { type: '', from: '', to: '', product_id: '', party: '' };
        render();
      } })));

    const listWrap = h('div');
    const more = h('button', { class: 'btn block hidden', type: 'button', text: 'Load more' });
    main.appendChild(listWrap);
    main.appendChild(more);
    let entries = [];

    async function load(reset) {
      if (reset) entries = [];
      const q = new URLSearchParams();
      if (f.type) q.set('type', f.type);
      if (f.product_id) q.set('product_id', f.product_id);
      if (f.from) q.set('from', localDayStartIso(f.from));
      if (f.to) q.set('to', localDayEndIso(f.to));
      if (f.party) q.set('party', f.party);
      q.set('limit', '50');
      if (!reset && entries.length) q.set('before_id', String(entries[entries.length - 1].id));
      more.disabled = true;
      try {
        const data = await api('GET', '/api/entries?' + q.toString());
        entries = entries.concat(data.entries);
        clear(listWrap);
        listWrap.appendChild(entries.length ? entryList(entries, f.product_id ? Number(f.product_id) : null)
          : h('div', { class: 'card empty', text: 'No entries found.' }));
        more.classList.toggle('hidden', !data.has_more);
      } catch (ex) {
        toast(ex.message, true);
      } finally {
        more.disabled = false;
      }
    }
    more.addEventListener('click', () => load(false));
    await load(true);
  }

  async function showEntry(entryId) {
    let entry;
    try { entry = (await api('GET', '/api/entries/' + entryId)).entry; } catch (ex) { toast(ex.message, true); return; }
    const showPrices = entry.lines.some((l) => l.price_paise !== undefined && l.price_paise !== null);
    const showCost = isAdmin() && entry.type !== 'adjustment';
    const content = [
      h('dl', { class: 'kv' },
        h('dt', { text: 'Type' }), h('dd', { text: entry.reverses_entry_id ? `Cancellation of #${entry.reverses_entry_id} (${entry.type_label})` : entry.type_label }),
        h('dt', { text: 'Date' }), h('dd', { text: fmtDateTime(entry.created_at) }),
        h('dt', { text: 'Entered by' }), h('dd', { text: entry.user_name }),
        entry.party ? [h('dt', { text: TYPE_INFO[entry.type].party || 'Party' }), h('dd', { text: entry.party })] : null,
        entry.note ? [h('dt', { text: 'Note' }), h('dd', { text: entry.note })] : null),
      entry.reversed_by_entry_id ? h('div', { class: 'banner warn', text: `This entry was cancelled by entry #${entry.reversed_by_entry_id}. Its stock change has been undone.` }) : null,
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, h('th', { text: 'Product' }), h('th', { class: 'n', text: 'Boxes' }),
          showPrices ? h('th', { class: 'n', text: 'Price/box' }) : null, showPrices ? h('th', { class: 'n', text: 'Amount' }) : null,
          showCost && entry.type !== 'purchase' ? h('th', { class: 'n', text: 'Profit' }) : null,
          h('th', { class: 'n', text: 'Stock after' }))),
        h('tbody', null, entry.lines.map((l) => h('tr', null,
          h('td', { text: l.product_name }),
          h('td', { class: 'n ' + (l.qty_change > 0 ? 'qty-in' : 'qty-out'), text: (l.qty_change > 0 ? '+' : '−') + Math.abs(l.qty_change) }),
          showPrices ? h('td', { class: 'n', text: money(l.price_paise) }) : null,
          showPrices ? h('td', { class: 'n', text: money(Math.abs(l.qty_change) * l.price_paise) }) : null,
          showCost && entry.type !== 'purchase' ? h('td', { class: 'n', text: money(-l.qty_change * (l.price_paise - l.cost_paise)) }) : null,
          h('td', { class: 'n', text: String(l.stock_after) })))),
        showPrices && entry.total_paise !== null ? h('tfoot', null, h('tr', null,
          h('td', { text: 'Total' }), h('td', { class: 'n', text: String(entry.total_boxes) }), h('td'),
          h('td', { class: 'n', 'data-testid': 'entry-detail-total', text: money(entry.total_paise) }),
          showCost && entry.type !== 'purchase' ? h('td', { class: 'n', text: money(entry.lines.reduce((s, l) => s + -l.qty_change * (l.price_paise - l.cost_paise), 0)) }) : null,
          h('td'))) : null)),
    ];
    const canCancel = !entry.reverses_entry_id && !entry.reversed_by_entry_id &&
      (isAdmin() || (entry.user_id === state.me.id && Date.now() - Date.parse(entry.created_at) < 30 * 60 * 1000));
    const actions = h('div', { class: 'btn-row' });
    actions.appendChild(h('button', { class: 'btn', type: 'button', text: 'Print', onclick: () => window.print() }));
    if (canCancel) {
      actions.appendChild(h('button', { class: 'btn danger', type: 'button', text: 'Cancel this entry…', onclick: () => confirmCancel(entry) }));
    }
    content.push(h('p'), actions);
    openSheet(`Entry #${entry.id}`, content);
  }

  function confirmCancel(entry) {
    const reason = h('input', { type: 'text', id: 'cancel-reason', maxlength: 300, placeholder: 'e.g. typed wrong quantity' });
    const err = h('div', { class: 'banner error hidden', role: 'alert' });
    const yes = h('button', { class: 'btn danger', type: 'button', text: 'Yes, cancel entry' });
    yes.addEventListener('click', async () => {
      yes.disabled = true;
      try {
        await api('POST', `/api/entries/${entry.id}/reverse`, { reason: reason.value });
        state.productsLoaded = false;
        toast(`Entry #${entry.id} cancelled. Stock restored.`);
        closeSheet();
        render();
      } catch (ex) {
        err.textContent = ex.message;
        err.classList.remove('hidden');
        yes.disabled = false;
      }
    });
    openSheet(`Cancel entry #${entry.id}?`, [
      h('p', { text: 'This undoes the stock change of this entry. The entry stays in the history marked as cancelled.' }),
      h('div', { class: 'field' }, h('label', { for: 'cancel-reason', text: 'Reason (optional)' }), reason),
      err,
      h('div', { class: 'btn-row' }, yes, h('button', { class: 'btn', type: 'button', text: 'Keep it', onclick: () => showEntry(entry.id) })),
    ]);
    reason.focus();
  }

  // ---------------------------------------------------------------- reports

  async function viewReports(main) {
    if (!isAdmin()) { main.appendChild(h('div', { class: 'banner error', text: 'Only an admin can see reports.' })); return; }
    const stock = await api('GET', '/api/reports/stock');
    main.appendChild(h('h1', { text: 'Reports' }));
    main.appendChild(h('h2', { text: 'Stock value now' }));
    main.appendChild(h('div', { class: 'grid four' },
      stat('Boxes in stock', String(stock.boxes)),
      stat('At cost price', money(stock.value_cost_paise)),
      stat('At wholesale price', money(stock.value_wholesale_paise)),
      stat('At retail price', money(stock.value_retail_paise))));
    if (stock.by_category.length) {
      main.appendChild(h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, h('th', { text: 'Category' }), h('th', { class: 'n', text: 'Products' }), h('th', { class: 'n', text: 'Boxes' }),
          h('th', { class: 'n', text: 'Cost value' }), h('th', { class: 'n', text: 'Wholesale value' }), h('th', { class: 'n', text: 'Retail value' }))),
        h('tbody', null, stock.by_category.map((c) => h('tr', null, h('td', { text: c.category }), h('td', { class: 'n', text: String(c.products) }),
          h('td', { class: 'n', text: String(c.boxes) }), h('td', { class: 'n', text: money(c.value_cost_paise) }),
          h('td', { class: 'n', text: money(c.value_wholesale_paise) }), h('td', { class: 'n', text: money(c.value_retail_paise) })))))));
    }

    // Low stock
    await loadProducts(true);
    const low = activeProducts().filter((p) => p.low_stock).sort((a, b) => a.stock_boxes - b.stock_boxes);
    main.appendChild(h('div', { class: 'section-title' }, h('h2', { text: `Low stock (${low.length})` })));
    if (!low.length) main.appendChild(h('div', { class: 'card empty', text: 'Nothing is low. 👍' }));
    else main.appendChild(h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', { text: 'Product' }), h('th', { class: 'n', text: 'In stock' }), h('th', { class: 'n', text: 'Alert at' }))),
      h('tbody', null, low.map((p) => h('tr', null, h('td', null, h('a', { href: '#/product/' + p.id, text: p.name })),
        h('td', { class: 'n ' + (p.stock_boxes === 0 ? 'qty-out' : ''), text: String(p.stock_boxes) }), h('td', { class: 'n', text: String(p.reorder_level) })))))));

    // Sales for a period
    main.appendChild(h('div', { class: 'section-title' }, h('h2', { text: 'Sales & profit' })));
    const today = new Date();
    const periods = {
      today: ['Today', ymd(today), ymd(today)],
      yesterday: ['Yesterday', ymd(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)), ymd(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1))],
      week: ['Last 7 days', ymd(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6)), ymd(today)],
      month: ['This month', ymd(new Date(today.getFullYear(), today.getMonth(), 1)), ymd(today)],
      lastmonth: ['Last month', ymd(new Date(today.getFullYear(), today.getMonth() - 1, 1)), ymd(new Date(today.getFullYear(), today.getMonth(), 0))],
    };
    const from = h('input', { type: 'date', id: 'rp-from', value: periods.today[1] });
    const to = h('input', { type: 'date', id: 'rp-to', value: periods.today[2] });
    const chips = h('div', { class: 'chips' });
    let activePeriod = 'today';
    const drawChips = () => {
      clear(chips);
      for (const [k, [label, a, b]] of Object.entries(periods)) {
        chips.appendChild(h('button', { class: 'chip' + (activePeriod === k ? ' active' : ''), text: label,
          onclick: () => { activePeriod = k; from.value = a; to.value = b; drawChips(); loadSales(); } }));
      }
    };
    drawChips();
    [from, to].forEach((el) => el.addEventListener('change', () => { activePeriod = null; drawChips(); loadSales(); }));
    main.appendChild(chips);
    main.appendChild(h('div', { class: 'grid two' },
      h('div', { class: 'field' }, h('label', { for: 'rp-from', text: 'From' }), from),
      h('div', { class: 'field' }, h('label', { for: 'rp-to', text: 'To' }), to)));
    const out = h('div', { 'data-testid': 'sales-report' });
    main.appendChild(out);

    async function loadSales() {
      if (!from.value || !to.value) return;
      if (from.value > to.value) { clear(out).appendChild(h('div', { class: 'banner error', text: '“From” date is after “To” date.' })); return; }
      const q = new URLSearchParams({ from: localDayStartIso(from.value), to: localDayEndIso(to.value) });
      let r;
      try { r = await api('GET', '/api/reports/sales?' + q); } catch (ex) { clear(out).appendChild(h('div', { class: 'banner error', text: ex.message })); return; }
      const t = r.totals;
      clear(out);
      out.appendChild(h('div', { class: 'grid four' },
        stat('Wholesale sales', `${money(t.wholesale_paise)}`),
        stat('Retail sales', `${money(t.retail_paise)}`),
        stat('Total sales', money(t.sales_paise)),
        stat('Profit (sales − cost)', money(t.profit_paise))));
      out.appendChild(h('p', { class: 'small muted', text: `${boxesText(t.wholesale_boxes)} wholesale, ${boxesText(t.retail_boxes)} retail sold. Bought ${boxesText(t.purchased_boxes)} for ${money(t.purchased_paise)}. Cancelled entries are left out.` }));
      if (!r.products.length) { out.appendChild(h('div', { class: 'card empty', text: 'No sales or purchases in this period.' })); return; }
      out.appendChild(h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, h('th', { text: 'Product' }), h('th', { class: 'n', text: 'Wholesale boxes' }), h('th', { class: 'n', text: 'Wholesale ₹' }),
          h('th', { class: 'n', text: 'Retail boxes' }), h('th', { class: 'n', text: 'Retail ₹' }), h('th', { class: 'n', text: 'Profit' }),
          h('th', { class: 'n', text: 'Bought boxes' }), h('th', { class: 'n', text: 'Bought ₹' }))),
        h('tbody', null, r.products.map((p) => h('tr', null, h('td', { text: p.product_name }),
          h('td', { class: 'n', text: String(p.wholesale_boxes) }), h('td', { class: 'n', text: money(p.wholesale_paise) }),
          h('td', { class: 'n', text: String(p.retail_boxes) }), h('td', { class: 'n', text: money(p.retail_paise) }),
          h('td', { class: 'n', text: money(p.profit_paise) }),
          h('td', { class: 'n', text: String(p.purchased_boxes) }), h('td', { class: 'n', text: money(p.purchased_paise) })))),
        h('tfoot', null, h('tr', null, h('td', { text: 'Total' }),
          h('td', { class: 'n', text: String(t.wholesale_boxes) }), h('td', { class: 'n', text: money(t.wholesale_paise) }),
          h('td', { class: 'n', text: String(t.retail_boxes) }), h('td', { class: 'n', text: money(t.retail_paise) }),
          h('td', { class: 'n', text: money(t.profit_paise) }),
          h('td', { class: 'n', text: String(t.purchased_boxes) }), h('td', { class: 'n', text: money(t.purchased_paise) }))))));
    }
    await loadSales();
  }

  // ---------------------------------------------------------------- settings

  async function viewSettings(main) {
    main.appendChild(h('h1', { text: 'More' }));
    main.appendChild(h('div', { class: 'card' },
      h('p', null, 'Logged in as ', h('strong', { text: state.me.display_name }), ` (${state.me.username}, ${state.me.role})`),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn', type: 'button', text: 'Change my password', onclick: changePassword }),
        h('button', { class: 'btn danger', type: 'button', text: 'Log out', onclick: logout }))));

    if (!isAdmin()) return;

    // Users
    const users = (await api('GET', '/api/users')).users;
    main.appendChild(h('div', { class: 'section-title' }, h('h2', { text: 'People who can use the app' }),
      h('button', { class: 'btn primary small', type: 'button', text: '+ Add person', onclick: () => userForm(null) })));
    main.appendChild(h('p', { class: 'small muted', text: 'Admins can do everything. Staff can see stock and selling prices, record sales and stock in, and cancel their own entries within 30 minutes. Staff cannot see cost prices, profit or reports.' }));
    main.appendChild(h('ul', { class: 'list', 'data-testid': 'user-list' }, users.map((u) => h('li', null, h('button', { class: 'row', type: 'button', onclick: () => userForm(u) },
      h('div', { class: 'main' + (u.active ? '' : ' struck') }, h('div', { class: 'name', text: u.display_name }), h('div', { class: 'sub', text: u.username })),
      h('div', { class: 'side' }, h('span', { class: 'pill' + (u.role === 'admin' ? '' : ' grey'), text: u.role }),
        u.active ? null : h('div', null, h('span', { class: 'pill danger', text: 'switched off' }))))))));

    // Categories
    const cats = await loadCategories();
    main.appendChild(h('div', { class: 'section-title' }, h('h2', { text: 'Categories' }),
      h('button', { class: 'btn small', type: 'button', text: '+ Add category', onclick: () => categoryForm(null) })));
    main.appendChild(h('ul', { class: 'list' }, cats.map((c) => h('li', null, h('button', { class: 'row', type: 'button', onclick: () => categoryForm(c) },
      h('div', { class: 'main' }, h('div', { class: 'name', text: c.name })),
      h('div', { class: 'side small muted', text: `${c.product_count} product${c.product_count === 1 ? '' : 's'}` }))))));

    // Archived products
    await loadProducts(true);
    const archived = state.products.filter((p) => !p.active);
    if (archived.length) {
      main.appendChild(h('div', { class: 'section-title' }, h('h2', { text: 'Archived products' })));
      main.appendChild(h('ul', { class: 'list' }, archived.map((p) => h('li', null, h('a', { class: 'row', href: '#/product/' + p.id },
        h('div', { class: 'main' }, h('div', { class: 'name', text: p.name })), h('div', { class: 'side small muted', text: boxesText(p.stock_boxes) }))))));
    }

    // Data
    main.appendChild(h('div', { class: 'section-title' }, h('h2', { text: 'Your data' })));
    if (IS_DEMO) {
      main.appendChild(h('div', { class: 'card' },
        h('p', { class: 'small', text: 'Spreadsheet downloads and full backups work in the real app (on the shop computer). In this demo, data stays in this browser; use “Reset demo” at the top to start again.' })));
      return;
    }
    main.appendChild(h('div', { class: 'card' },
      h('p', { class: 'small', text: 'Download a spreadsheet (opens in Excel / Google Sheets), or a full backup of everything. Keep a backup somewhere safe every week (e-mail it to yourself or copy it to a pen drive).' }),
      h('div', { class: 'btn-row' },
        h('a', { class: 'btn', href: '/api/export/products.csv', download: '', text: 'Products & prices (CSV)' }),
        h('a', { class: 'btn', href: '/api/export/entries.csv', download: '', text: 'All entries (CSV)' }),
        h('a', { class: 'btn primary', href: '/api/backup', download: '', text: 'Full backup' }))));
  }

  function changePassword() {
    const cur = h('input', { type: 'password', id: 'cp-cur', autocomplete: 'current-password' });
    const n1 = h('input', { type: 'password', id: 'cp-new', autocomplete: 'new-password' });
    const n2 = h('input', { type: 'password', id: 'cp-new2', autocomplete: 'new-password' });
    const err = h('div', { class: 'banner error hidden', role: 'alert' });
    const btn = h('button', { class: 'btn primary', type: 'submit', text: 'Change password' });
    const form = h('form', { onsubmit: async (e) => {
      e.preventDefault();
      err.classList.add('hidden');
      if (n1.value !== n2.value) { err.textContent = 'The new passwords do not match.'; err.classList.remove('hidden'); return; }
      btn.disabled = true;
      try {
        await api('POST', '/api/me/password', { current_password: cur.value, new_password: n1.value });
        closeSheet();
        toast('Password changed. Other devices have been logged out.');
      } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); btn.disabled = false; }
    } },
    h('div', { class: 'field' }, h('label', { for: 'cp-cur', text: 'Current password' }), cur),
    h('div', { class: 'field' }, h('label', { for: 'cp-new', text: 'New password (at least 6 characters)' }), n1),
    h('div', { class: 'field' }, h('label', { for: 'cp-new2', text: 'New password again' }), n2),
    err, btn);
    openSheet('Change my password', form);
    cur.focus();
  }

  function userForm(u) {
    const name = h('input', { type: 'text', id: 'uf-name', value: u ? u.display_name : '', maxlength: 80 });
    const username = h('input', { type: 'text', id: 'uf-username', value: u ? u.username : '', autocapitalize: 'none', spellcheck: 'false', disabled: !!u, maxlength: 40 });
    const role = h('select', { id: 'uf-role' },
      h('option', { value: 'staff', text: 'Staff', selected: !u || u.role === 'staff' }),
      h('option', { value: 'admin', text: 'Admin (family / owner)', selected: u && u.role === 'admin' }));
    const pass = h('input', { type: 'password', id: 'uf-pass', autocomplete: 'new-password' });
    const active = h('input', { type: 'checkbox', id: 'uf-active', checked: u ? u.active : true });
    const err = h('div', { class: 'banner error hidden', role: 'alert' });
    const btn = h('button', { class: 'btn primary', type: 'submit', text: u ? 'Save' : 'Add person' });
    const form = h('form', { onsubmit: async (e) => {
      e.preventDefault();
      err.classList.add('hidden');
      btn.disabled = true;
      try {
        if (u) {
          const body = { display_name: name.value, role: role.value, active: active.checked };
          if (pass.value) body.password = pass.value;
          await api('PATCH', '/api/users/' + u.id, body);
        } else {
          await api('POST', '/api/users', { display_name: name.value, username: username.value, role: role.value, password: pass.value });
        }
        closeSheet();
        toast(u ? 'Saved' : 'Person added. Tell them their username and password.');
        render();
      } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); btn.disabled = false; }
    } },
    h('div', { class: 'field' }, h('label', { for: 'uf-name', text: 'Name' }), name),
    h('div', { class: 'field' }, h('label', { for: 'uf-username', text: 'Username (for logging in)' }), username,
      u ? h('div', { class: 'hint', text: 'Usernames cannot be changed.' }) : h('div', { class: 'hint', text: 'One word, no spaces, e.g. ramesh' })),
    h('div', { class: 'field' }, h('label', { for: 'uf-role', text: 'Role' }), role),
    h('div', { class: 'field' }, h('label', { for: 'uf-pass', text: u ? 'New password (leave empty to keep the current one)' : 'Password (at least 6 characters)' }), pass),
    u ? h('label', { class: 'check' }, active, ' Can log in (untick to switch off this person, e.g. staff who left)') : null,
    err, btn);
    openSheet(u ? 'Edit person' : 'Add person', form);
    name.focus();
  }

  function categoryForm(c) {
    const name = h('input', { type: 'text', id: 'cf-name', value: c ? c.name : '', maxlength: 60 });
    const err = h('div', { class: 'banner error hidden', role: 'alert' });
    const btn = h('button', { class: 'btn primary', type: 'submit', text: c ? 'Rename' : 'Add category' });
    const del = c ? h('button', { class: 'btn danger', type: 'button', text: 'Delete', onclick: async () => {
      try { await api('DELETE', '/api/categories/' + c.id); closeSheet(); toast('Category deleted'); render(); }
      catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
    } }) : null;
    const form = h('form', { onsubmit: async (e) => {
      e.preventDefault();
      btn.disabled = true;
      try {
        if (c) await api('PATCH', '/api/categories/' + c.id, { name: name.value });
        else await api('POST', '/api/categories', { name: name.value });
        closeSheet(); toast('Saved'); render();
      } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); btn.disabled = false; }
    } },
    h('div', { class: 'field' }, h('label', { for: 'cf-name', text: 'Category name' }), name), err,
    h('div', { class: 'btn-row' }, btn, del));
    openSheet(c ? 'Edit category' : 'Add category', form);
    name.focus();
  }

  // ---------------------------------------------------------------- start

  (async function start() {
    try {
      state.me = (await api('GET', '/api/me')).user;
    } catch {
      state.me = null;
    }
    render();
  })();
})();
