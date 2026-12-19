'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../src/db');
const { dailyBackup } = require('../src/backup');

test('daily backup: one per day, readable, old ones pruned', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  const db = openDatabase(path.join(dir, 'live.db'));
  db.prepare("INSERT INTO categories (name) VALUES ('Paan')").run();
  const backups = path.join(dir, 'backups');

  const r1 = dailyBackup(db, backups, { now: new Date(2026, 0, 1) });
  assert.equal(r1.created, true);
  assert.equal(dailyBackup(db, backups, { now: new Date(2026, 0, 1) }).created, false, 'same day: not repeated');

  const copy = new DatabaseSync(r1.file);
  assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM categories WHERE name = 'Paan'").get().n, 1);
  copy.close();

  for (let d = 2; d <= 5; d++) dailyBackup(db, backups, { now: new Date(2026, 0, d), keep: 3 });
  assert.deepEqual(fs.readdirSync(backups).sort(), ['stock-2026-01-03.db', 'stock-2026-01-04.db', 'stock-2026-01-05.db']);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
