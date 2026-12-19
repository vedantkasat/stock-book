'use strict';
// Business rules for products, prices and stock. Every function here takes
// already-parsed input, validates it strictly and throws AppError with a
// message that can be shown to the person using the app.

const { transaction } = require('./schema');
const { MAX_PAISE } = require('../public/money');

class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const ENTRY_TYPES = ['purchase', 'sale_wholesale', 'sale_retail', 'adjustment'];
const TYPE_LABELS = {
  purchase: 'Stock in (purchase)',
  sale_wholesale: 'Wholesale sale',
  sale_retail: 'Retail sale',
  adjustment: 'Stock correction',
};
const MAX_BOXES = 1000000;
// Staff may cancel their own entries for this long after saving them.
const STAFF_REVERSE_WINDOW_MS = 30 * 60 * 1000;

// ---------- validation helpers ----------

function text(value, field, { max = 200, required = false } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw new AppError(400, `${field} must be text`);
  const v = value.trim().replace(/\s+/g, ' ');
  if (required && !v) throw new AppError(400, `${field} is required`);
  if (v.length > max) throw new AppError(400, `${field} is too long (max ${max} characters)`);
  return v;
}

function paise(value, field) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_PAISE) {
    throw new AppError(400, `${field} must be a valid amount`);
  }
  return value;
}

function boxes(value, field, { allowZero = false, allowNegative = false } = {}) {
  if (!Number.isSafeInteger(value)) throw new AppError(400, `${field} must be a whole number of boxes`);
  if (!allowNegative && value < 0) throw new AppError(400, `${field} cannot be negative`);
  if (!allowZero && value === 0) throw new AppError(400, `${field} must not be zero`);
  if (Math.abs(value) > MAX_BOXES) throw new AppError(400, `${field} is too large`);
  return value;
}

function id(value, field) {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n <= 0) throw new AppError(400, `${field} is not valid`);
  return n;
}

function bool(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new AppError(400, `${field} must be true or false`);
  return value;
}

function isoDate(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new AppError(400, `${field} is not a valid date`);
  }
  return new Date(value).toISOString();
}

function uniqueViolation(err) {
  return err && /UNIQUE constraint failed/.test(String(err.message));
}

// ---------- categories ----------

function listCategories(db) {
  return db.prepare(`
    SELECT c.id, c.name, COUNT(p.id) AS product_count
    FROM categories c LEFT JOIN products p ON p.category_id = c.id
    GROUP BY c.id ORDER BY c.name COLLATE NOCASE`).all();
}

function createCategory(db, input) {
  const name = text(input.name, 'Category name', { max: 60, required: true });
  try {
    const r = db.prepare('INSERT INTO categories (name) VALUES (?)').run(name);
    return { id: Number(r.lastInsertRowid), name };
  } catch (err) {
    if (uniqueViolation(err)) throw new AppError(409, `Category "${name}" already exists`);
    throw err;
  }
}

function renameCategory(db, categoryId, input) {
  const cid = id(categoryId, 'Category');
  const name = text(input.name, 'Category name', { max: 60, required: true });
  try {
    const r = db.prepare('UPDATE categories SET name = ? WHERE id = ?').run(name, cid);
    if (r.changes === 0) throw new AppError(404, 'Category not found');
  } catch (err) {
    if (uniqueViolation(err)) throw new AppError(409, `Category "${name}" already exists`);
    throw err;
  }
  return { id: cid, name };
}

function deleteCategory(db, categoryId) {
  const cid = id(categoryId, 'Category');
  const used = db.prepare('SELECT COUNT(*) AS n FROM products WHERE category_id = ?').get(cid).n;
  if (used > 0) throw new AppError(409, 'This category still has products. Move them to another category first.');
  const r = db.prepare('DELETE FROM categories WHERE id = ?').run(cid);
  if (r.changes === 0) throw new AppError(404, 'Category not found');
}

function checkCategory(db, value) {
  if (value === null || value === undefined || value === '') return null;
  const cid = id(value, 'Category');
  if (!db.prepare('SELECT 1 FROM categories WHERE id = ?').get(cid)) throw new AppError(400, 'Category not found');
  return cid;
}

// ---------- products ----------

const PRODUCT_COLUMNS = `
  p.id, p.name, p.category_id, c.name AS category, p.box_contents, p.code,
  p.cost_paise, p.retail_paise, p.wholesale_paise, p.stock_boxes,
  p.reorder_level, p.active, p.created_at, p.updated_at`;

function shapeProduct(row) {
  if (!row) return row;
  return { ...row, active: row.active === 1, low_stock: row.active === 1 && row.stock_boxes <= row.reorder_level };
}

function listProducts(db, { includeInactive = false } = {}) {
  return db.prepare(`
    SELECT ${PRODUCT_COLUMNS} FROM products p LEFT JOIN categories c ON c.id = p.category_id
    ${includeInactive ? '' : 'WHERE p.active = 1'}
    ORDER BY p.name COLLATE NOCASE`).all().map(shapeProduct);
}

function getProduct(db, productId) {
  const pid = id(productId, 'Product');
  const row = db.prepare(`SELECT ${PRODUCT_COLUMNS} FROM products p
    LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?`).get(pid);
  if (!row) throw new AppError(404, 'Product not found');
  return shapeProduct(row);
}

function createProduct(db, input, userId) {
  const name = text(input.name, 'Product name', { max: 120, required: true });
  const categoryId = checkCategory(db, input.category_id);
  const boxContents = text(input.box_contents, 'Box contents', { max: 120 });
  const code = text(input.code, 'Code', { max: 60 });
  const cost = paise(input.cost_paise, 'Cost price');
  const retail = paise(input.retail_paise, 'Retail price');
  const wholesale = paise(input.wholesale_paise, 'Wholesale price');
  const reorder = input.reorder_level === undefined ? 0 : boxes(input.reorder_level, 'Low-stock alert level', { allowZero: true });
  const opening = input.opening_stock === undefined ? 0 : boxes(input.opening_stock, 'Opening stock', { allowZero: true });

  return transaction(db, () => {
    let productId;
    try {
      productId = Number(db.prepare(`INSERT INTO products
        (name, category_id, box_contents, code, cost_paise, retail_paise, wholesale_paise, reorder_level)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(name, categoryId, boxContents, code, cost, retail, wholesale, reorder).lastInsertRowid);
    } catch (err) {
      if (uniqueViolation(err)) throw new AppError(409, `A product named "${name}" already exists`);
      throw err;
    }
    if (opening > 0) {
      insertEntry(db, {
        type: 'adjustment', party: '', note: 'Opening stock', userId,
        lines: [{ productId, qtyChange: opening, pricePaise: null }],
      });
    }
    return getProduct(db, productId);
  });
}

function updateProduct(db, productId, input, userId) {
  const pid = id(productId, 'Product');
  return transaction(db, () => {
    const current = getProduct(db, pid);
    const next = {
      name: input.name === undefined ? current.name : text(input.name, 'Product name', { max: 120, required: true }),
      category_id: input.category_id === undefined ? current.category_id : checkCategory(db, input.category_id),
      box_contents: input.box_contents === undefined ? current.box_contents : text(input.box_contents, 'Box contents', { max: 120 }),
      code: input.code === undefined ? current.code : text(input.code, 'Code', { max: 60 }),
      cost_paise: input.cost_paise === undefined ? current.cost_paise : paise(input.cost_paise, 'Cost price'),
      retail_paise: input.retail_paise === undefined ? current.retail_paise : paise(input.retail_paise, 'Retail price'),
      wholesale_paise: input.wholesale_paise === undefined ? current.wholesale_paise : paise(input.wholesale_paise, 'Wholesale price'),
      reorder_level: input.reorder_level === undefined ? current.reorder_level : boxes(input.reorder_level, 'Low-stock alert level', { allowZero: true }),
      active: input.active === undefined ? current.active : bool(input.active, 'Active'),
    };
    try {
      db.prepare(`UPDATE products SET name = ?, category_id = ?, box_contents = ?, code = ?,
          cost_paise = ?, retail_paise = ?, wholesale_paise = ?, reorder_level = ?, active = ?,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ?`).run(next.name, next.category_id, next.box_contents, next.code,
        next.cost_paise, next.retail_paise, next.wholesale_paise, next.reorder_level,
        next.active ? 1 : 0, pid);
    } catch (err) {
      if (uniqueViolation(err)) throw new AppError(409, `A product named "${next.name}" already exists`);
      throw err;
    }
    for (const field of ['cost', 'retail', 'wholesale']) {
      const key = `${field}_paise`;
      if (next[key] !== current[key]) recordPriceChange(db, pid, field, current[key], next[key], userId);
    }
    return getProduct(db, pid);
  });
}

function recordPriceChange(db, productId, field, oldPaise, newPaise, userId) {
  db.prepare(`INSERT INTO price_changes (product_id, field, old_paise, new_paise, user_id)
    VALUES (?, ?, ?, ?, ?)`).run(productId, field, oldPaise, newPaise, userId);
}

function priceHistory(db, productId) {
  const pid = id(productId, 'Product');
  getProduct(db, pid);
  return db.prepare(`SELECT pc.id, pc.field, pc.old_paise, pc.new_paise, pc.created_at,
      u.display_name AS user_name
    FROM price_changes pc JOIN users u ON u.id = pc.user_id
    WHERE pc.product_id = ? ORDER BY pc.id DESC LIMIT 200`).all(pid);
}

// ---------- entries (stock movements) ----------

// Low-level insert used inside an open transaction. Applies each line to the
// product's stock and refuses to let stock go below zero.
function insertEntry(db, { type, party, note, userId, lines, reversesEntryId = null }) {
  const entryId = Number(db.prepare(`INSERT INTO entries (type, party, note, reverses_entry_id, user_id)
    VALUES (?, ?, ?, ?, ?)`).run(type, party, note, reversesEntryId, userId).lastInsertRowid);
  const getStock = db.prepare('SELECT name, stock_boxes, cost_paise FROM products WHERE id = ?');
  const setStock = db.prepare(`UPDATE products SET stock_boxes = ?,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`);
  const addLine = db.prepare(`INSERT INTO movements
    (entry_id, product_id, qty_change, price_paise, cost_paise, stock_after) VALUES (?, ?, ?, ?, ?, ?)`);
  for (const line of lines) {
    const p = getStock.get(line.productId);
    if (!p) throw new AppError(400, 'Product not found');
    const after = p.stock_boxes + line.qtyChange;
    if (after < 0) {
      throw new AppError(409, `Not enough stock of "${p.name}": ${p.stock_boxes} box${p.stock_boxes === 1 ? '' : 'es'} available`);
    }
    setStock.run(after, line.productId);
    const cost = line.costPaise === undefined ? p.cost_paise : line.costPaise;
    addLine.run(entryId, line.productId, line.qtyChange, line.pricePaise, cost, after);
  }
  return entryId;
}

// Create an entry from user input.
//   input = { type, party, note, update_cost, items: [{ product_id, boxes, price_paise, counted, qty_change }] }
// purchase / sale_*: each item has boxes (> 0) and optionally price_paise
//                    (defaults to the product's cost / wholesale / retail price).
// adjustment:        each item has either qty_change (+/-) or counted (the
//                    number of boxes actually on the shelf).
function createEntry(db, input, user) {
  if (!ENTRY_TYPES.includes(input.type)) throw new AppError(400, 'Choose what kind of entry this is');
  const type = input.type;
  if (type === 'adjustment' && user.role !== 'admin') {
    throw new AppError(403, 'Only an admin can correct stock counts');
  }
  const party = text(input.party, type === 'purchase' ? 'Supplier' : 'Customer', { max: 120 });
  const note = text(input.note, 'Note', { max: 500 });
  const updateCost = bool(input.update_cost, 'Update cost price') || false;
  if (updateCost && user.role !== 'admin') throw new AppError(403, 'Only an admin can change cost prices');
  if (!Array.isArray(input.items) || input.items.length === 0) throw new AppError(400, 'Add at least one product');
  if (input.items.length > 200) throw new AppError(400, 'Too many products in one entry (max 200)');

  return transaction(db, () => {
    const seen = new Set();
    const lines = [];
    for (const item of input.items) {
      if (!item || typeof item !== 'object') throw new AppError(400, 'Invalid product line');
      const product = getProduct(db, item.product_id);
      if (seen.has(product.id)) throw new AppError(400, `"${product.name}" is listed twice. Put it on one line.`);
      seen.add(product.id);
      if (!product.active) throw new AppError(409, `"${product.name}" is archived. Restore it before using it.`);

      if (type === 'adjustment') {
        let qtyChange;
        if (item.counted !== undefined) {
          const counted = boxes(item.counted, `Counted boxes for "${product.name}"`, { allowZero: true });
          qtyChange = counted - product.stock_boxes;
          if (qtyChange === 0) continue; // count matches, nothing to correct
        } else {
          qtyChange = boxes(item.qty_change, `Change for "${product.name}"`, { allowNegative: true });
        }
        lines.push({ productId: product.id, qtyChange, pricePaise: null });
        continue;
      }

      const qty = boxes(item.boxes, `Boxes of "${product.name}"`);
      const defaultPrice = type === 'purchase' ? product.cost_paise
        : type === 'sale_wholesale' ? product.wholesale_paise : product.retail_paise;
      let price = defaultPrice;
      if (item.price_paise !== undefined && item.price_paise !== null) {
        price = paise(item.price_paise, `Price of "${product.name}"`);
        // Staff never see cost prices, so they cannot set the purchase price.
        if (type === 'purchase' && user.role !== 'admin' && price !== product.cost_paise) {
          throw new AppError(403, 'Only an admin can enter a different purchase price');
        }
      }
      lines.push({
        productId: product.id,
        qtyChange: type === 'purchase' ? qty : -qty,
        pricePaise: price,
        // A purchase at a new price: profit on these boxes uses what was paid.
        costPaise: type === 'purchase' ? price : undefined,
      });
      if (type === 'purchase' && updateCost && price !== product.cost_paise) {
        db.prepare(`UPDATE products SET cost_paise = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ?`).run(price, product.id);
        recordPriceChange(db, product.id, 'cost', product.cost_paise, price, user.id);
      }
    }
    if (lines.length === 0) throw new AppError(400, 'Nothing to save: the counts already match the stock');
    const entryId = insertEntry(db, { type, party, note, userId: user.id, lines });
    return getEntry(db, entryId, user);
  });
}

// Cancel an entry by adding a reversal entry that undoes every line.
function reverseEntry(db, entryId, input, user) {
  const eid = id(entryId, 'Entry');
  const reason = text(input && input.reason, 'Reason', { max: 300 });
  return transaction(db, () => {
    const entry = db.prepare('SELECT * FROM entries WHERE id = ?').get(eid);
    if (!entry) throw new AppError(404, 'Entry not found');
    if (entry.reverses_entry_id) throw new AppError(409, 'This entry is itself a cancellation and cannot be cancelled');
    if (db.prepare('SELECT 1 FROM entries WHERE reverses_entry_id = ?').get(eid)) {
      throw new AppError(409, 'This entry has already been cancelled');
    }
    if (user.role !== 'admin') {
      const age = Date.now() - Date.parse(entry.created_at);
      if (entry.user_id !== user.id || age > STAFF_REVERSE_WINDOW_MS) {
        throw new AppError(403, 'Staff can only cancel their own entries within 30 minutes. Ask an admin.');
      }
    }
    const original = db.prepare('SELECT * FROM movements WHERE entry_id = ? ORDER BY id').all(eid);
    const lines = original.map((m) => ({
      productId: m.product_id, qtyChange: -m.qty_change, pricePaise: m.price_paise, costPaise: m.cost_paise,
    }));
    const note = `Cancels entry #${eid}` + (reason ? ` — ${reason}` : '');
    const newId = insertEntry(db, {
      type: entry.type, party: entry.party, note, userId: user.id, lines, reversesEntryId: eid,
    });
    return getEntry(db, newId, user);
  });
}

function canSeeCost(user) {
  return user.role === 'admin';
}

function shapeEntries(db, entryRows, user) {
  if (entryRows.length === 0) return [];
  const ids = entryRows.map((e) => e.id);
  const lineRows = db.prepare(`SELECT m.entry_id, m.product_id, p.name AS product_name, m.qty_change,
      m.price_paise, m.cost_paise, m.stock_after
    FROM movements m JOIN products p ON p.id = m.product_id
    WHERE m.entry_id IN (${ids.map(() => '?').join(',')}) ORDER BY m.id`).all(...ids);
  const byEntry = new Map(ids.map((i) => [i, []]));
  const showCost = canSeeCost(user);
  for (const l of lineRows) {
    const line = {
      product_id: l.product_id, product_name: l.product_name, qty_change: l.qty_change, stock_after: l.stock_after,
    };
    // Purchase prices are cost prices, which staff do not see.
    const entryType = entryRows.find((e) => e.id === l.entry_id).type;
    if (entryType !== 'purchase' || showCost) line.price_paise = l.price_paise;
    if (showCost) line.cost_paise = l.cost_paise;
    byEntry.get(l.entry_id).push(line);
  }
  return entryRows.map((e) => {
    const lines = byEntry.get(e.id);
    const priced = lines.every((l) => l.price_paise !== undefined && l.price_paise !== null);
    return {
      id: e.id,
      type: e.type,
      type_label: TYPE_LABELS[e.type],
      party: e.party,
      note: e.note,
      reverses_entry_id: e.reverses_entry_id,
      reversed_by_entry_id: e.reversed_by_entry_id || null,
      user_id: e.user_id,
      user_name: e.user_name,
      created_at: e.created_at,
      lines,
      total_boxes: lines.reduce((s, l) => s + Math.abs(l.qty_change), 0),
      total_paise: priced && e.type !== 'adjustment'
        ? lines.reduce((s, l) => s + Math.abs(l.qty_change) * l.price_paise, 0) : null,
    };
  });
}

const ENTRY_SELECT = `SELECT e.*, u.display_name AS user_name,
    (SELECT r.id FROM entries r WHERE r.reverses_entry_id = e.id) AS reversed_by_entry_id
  FROM entries e JOIN users u ON u.id = e.user_id`;

function getEntry(db, entryId, user) {
  const eid = id(entryId, 'Entry');
  const row = db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(eid);
  if (!row) throw new AppError(404, 'Entry not found');
  return shapeEntries(db, [row], user)[0];
}

// List entries, newest first. Filters: type, product_id, from, to (ISO),
// party (substring), before_id (for "load more"), limit.
function listEntries(db, query, user) {
  const where = [];
  const params = [];
  if (query.type) {
    if (!ENTRY_TYPES.includes(query.type)) throw new AppError(400, 'Unknown entry type');
    where.push('e.type = ?'); params.push(query.type);
  }
  if (query.product_id) {
    where.push('e.id IN (SELECT entry_id FROM movements WHERE product_id = ?)');
    params.push(id(query.product_id, 'Product'));
  }
  const from = isoDate(query.from, 'From date');
  const to = isoDate(query.to, 'To date');
  if (from) { where.push('e.created_at >= ?'); params.push(from); }
  if (to) { where.push('e.created_at < ?'); params.push(to); }
  if (query.party) { where.push("e.party LIKE ? ESCAPE '\\'"); params.push('%' + String(query.party).replace(/[\\%_]/g, '\\$&') + '%'); }
  if (query.before_id) { where.push('e.id < ?'); params.push(id(query.before_id, 'before_id')); }
  let limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1) limit = 50;
  limit = Math.min(limit, 500);
  const rows = db.prepare(`${ENTRY_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY e.id DESC LIMIT ?`).all(...params, limit + 1);
  const hasMore = rows.length > limit;
  return { entries: shapeEntries(db, rows.slice(0, limit), user), has_more: hasMore };
}

// ---------- reports (admin) ----------

function stockSummary(db) {
  const totals = db.prepare(`SELECT
      COUNT(*) AS products,
      COALESCE(SUM(stock_boxes), 0) AS boxes,
      COALESCE(SUM(stock_boxes * cost_paise), 0) AS value_cost_paise,
      COALESCE(SUM(stock_boxes * wholesale_paise), 0) AS value_wholesale_paise,
      COALESCE(SUM(stock_boxes * retail_paise), 0) AS value_retail_paise,
      COALESCE(SUM(CASE WHEN stock_boxes <= reorder_level THEN 1 ELSE 0 END), 0) AS low_stock,
      COALESCE(SUM(CASE WHEN stock_boxes = 0 THEN 1 ELSE 0 END), 0) AS out_of_stock
    FROM products WHERE active = 1`).get();
  const byCategory = db.prepare(`SELECT COALESCE(c.name, 'No category') AS category,
      COUNT(*) AS products, SUM(p.stock_boxes) AS boxes,
      SUM(p.stock_boxes * p.cost_paise) AS value_cost_paise,
      SUM(p.stock_boxes * p.wholesale_paise) AS value_wholesale_paise,
      SUM(p.stock_boxes * p.retail_paise) AS value_retail_paise
    FROM products p LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.active = 1 GROUP BY c.id ORDER BY category COLLATE NOCASE`).all();
  return { ...totals, by_category: byCategory };
}

// Sales and purchases between two times. Cancellations net out automatically
// because their lines carry the opposite quantity.
function salesReport(db, query) {
  const from = isoDate(query.from, 'From date');
  const to = isoDate(query.to, 'To date');
  const where = ['1 = 1'];
  const params = [];
  if (from) { where.push('e.created_at >= ?'); params.push(from); }
  if (to) { where.push('e.created_at < ?'); params.push(to); }
  const rows = db.prepare(`SELECT p.id AS product_id, p.name AS product_name,
      COALESCE(c.name, 'No category') AS category,
      SUM(CASE WHEN e.type = 'sale_wholesale' THEN -m.qty_change ELSE 0 END) AS wholesale_boxes,
      SUM(CASE WHEN e.type = 'sale_wholesale' THEN -m.qty_change * m.price_paise ELSE 0 END) AS wholesale_paise,
      SUM(CASE WHEN e.type = 'sale_retail' THEN -m.qty_change ELSE 0 END) AS retail_boxes,
      SUM(CASE WHEN e.type = 'sale_retail' THEN -m.qty_change * m.price_paise ELSE 0 END) AS retail_paise,
      SUM(CASE WHEN e.type IN ('sale_wholesale','sale_retail') THEN -m.qty_change * m.cost_paise ELSE 0 END) AS cost_of_sales_paise,
      SUM(CASE WHEN e.type = 'purchase' THEN m.qty_change ELSE 0 END) AS purchased_boxes,
      SUM(CASE WHEN e.type = 'purchase' THEN m.qty_change * m.price_paise ELSE 0 END) AS purchased_paise
    FROM movements m
    JOIN entries e ON e.id = m.entry_id
    JOIN products p ON p.id = m.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE ${where.join(' AND ')} AND e.type <> 'adjustment'
    GROUP BY p.id ORDER BY p.name COLLATE NOCASE`).all(...params);
  const products = rows
    .map((r) => {
      const sales = r.wholesale_paise + r.retail_paise;
      return { ...r, sales_paise: sales, profit_paise: sales - r.cost_of_sales_paise };
    })
    .filter((r) => r.wholesale_boxes || r.retail_boxes || r.purchased_boxes);
  const sum = (k) => products.reduce((s, r) => s + r[k], 0);
  return {
    from, to, products,
    totals: {
      wholesale_boxes: sum('wholesale_boxes'), wholesale_paise: sum('wholesale_paise'),
      retail_boxes: sum('retail_boxes'), retail_paise: sum('retail_paise'),
      sales_paise: sum('sales_paise'), cost_of_sales_paise: sum('cost_of_sales_paise'),
      profit_paise: sum('profit_paise'),
      purchased_boxes: sum('purchased_boxes'), purchased_paise: sum('purchased_paise'),
    },
  };
}

// Confirms every product's stock equals the sum of its movements.
function checkStockIntegrity(db) {
  return db.prepare(`SELECT p.id, p.name, p.stock_boxes, COALESCE(SUM(m.qty_change), 0) AS from_movements
    FROM products p LEFT JOIN movements m ON m.product_id = p.id
    GROUP BY p.id HAVING p.stock_boxes <> COALESCE(SUM(m.qty_change), 0)`).all();
}

// Remove cost information from a product for staff.
function productForUser(product, user) {
  if (canSeeCost(user)) return product;
  const { cost_paise, ...rest } = product; // eslint-disable-line no-unused-vars
  return rest;
}

module.exports = {
  AppError, ENTRY_TYPES, TYPE_LABELS, STAFF_REVERSE_WINDOW_MS,
  text, id, bool,
  listCategories, createCategory, renameCategory, deleteCategory,
  listProducts, getProduct, createProduct, updateProduct, priceHistory, productForUser,
  createEntry, reverseEntry, getEntry, listEntries,
  stockSummary, salesReport, checkStockIntegrity,
};
