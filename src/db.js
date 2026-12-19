'use strict';
// Database layer. Uses Node's built-in SQLite (node:sqlite), so there are no
// native modules to compile on install.
//
// Money is stored as whole paise (integers) so rupee amounts never suffer
// floating-point rounding. Stock is stored as whole boxes (no loose pieces).

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','staff')),
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  id   INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE
);

CREATE TABLE IF NOT EXISTS products (
  id              INTEGER PRIMARY KEY,
  name            TEXT NOT NULL,
  category_id     INTEGER REFERENCES categories(id),
  box_contents    TEXT NOT NULL DEFAULT '',
  code            TEXT NOT NULL DEFAULT '',
  cost_paise      INTEGER NOT NULL CHECK (cost_paise >= 0),
  retail_paise    INTEGER NOT NULL CHECK (retail_paise >= 0),
  wholesale_paise INTEGER NOT NULL CHECK (wholesale_paise >= 0),
  stock_boxes     INTEGER NOT NULL DEFAULT 0 CHECK (stock_boxes >= 0),
  reorder_level   INTEGER NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  active          INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS products_name_uq ON products(name COLLATE NOCASE);

-- An entry is one event: a supplier delivery, a sale to a customer, or a stock
-- correction. It has one or more lines (movements), one per product.
--   purchase       : boxes received from supplier (qty_change > 0)
--   sale_wholesale : boxes sold at wholesale      (qty_change < 0)
--   sale_retail    : boxes sold at retail         (qty_change < 0)
--   adjustment     : stock count correction, damage, expiry, opening stock (+/-)
-- A mistaken entry is never deleted: it is cancelled by a reversal entry
-- (reverses_entry_id) whose lines undo it, so the history stays complete.
CREATE TABLE IF NOT EXISTS entries (
  id                INTEGER PRIMARY KEY,
  type              TEXT NOT NULL CHECK (type IN ('purchase','sale_wholesale','sale_retail','adjustment')),
  party             TEXT NOT NULL DEFAULT '',  -- supplier or customer name (optional)
  note              TEXT NOT NULL DEFAULT '',
  reverses_entry_id INTEGER UNIQUE REFERENCES entries(id),
  user_id           INTEGER NOT NULL REFERENCES users(id),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS entries_created_idx ON entries(created_at);

-- products.stock_boxes always equals the sum of qty_change for that product
-- (checked by the tests and by /api/health).
CREATE TABLE IF NOT EXISTS movements (
  id          INTEGER PRIMARY KEY,
  entry_id    INTEGER NOT NULL REFERENCES entries(id),
  product_id  INTEGER NOT NULL REFERENCES products(id),
  qty_change  INTEGER NOT NULL CHECK (qty_change <> 0),
  price_paise INTEGER,          -- per box: cost for purchase, selling price for sales
  cost_paise  INTEGER NOT NULL, -- product cost per box at the time (for profit)
  stock_after INTEGER NOT NULL CHECK (stock_after >= 0)
);
CREATE INDEX IF NOT EXISTS movements_entry_idx ON movements(entry_id);
CREATE INDEX IF NOT EXISTS movements_product_idx ON movements(product_id, id);

CREATE TABLE IF NOT EXISTS price_changes (
  id         INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id),
  field      TEXT NOT NULL CHECK (field IN ('cost','retail','wholesale')),
  old_paise  INTEGER NOT NULL,
  new_paise  INTEGER NOT NULL,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS price_changes_product_idx ON price_changes(product_id, id);
`;

const DEFAULT_CATEGORIES = ['Cigarettes', 'Tobacco', 'Confectionery'];

function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version < SCHEMA_VERSION) {
    db.exec('BEGIN');
    try {
      db.exec(SCHEMA);
      const insert = db.prepare('INSERT OR IGNORE INTO categories (name) VALUES (?)');
      for (const name of DEFAULT_CATEGORIES) insert.run(name);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}

// Run fn inside a transaction; roll back if it throws.
function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = { openDatabase, transaction, SCHEMA_VERSION };
