'use strict';
// Opens the database file with Node's built-in SQLite (node:sqlite), so there
// are no native modules to compile on install. The tables are in schema.js.

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { migrate, transaction, SCHEMA_VERSION } = require('./schema');

function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

module.exports = { openDatabase, transaction, SCHEMA_VERSION };
