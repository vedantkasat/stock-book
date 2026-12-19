'use strict';
// Makes a sql.js database look like Node's node:sqlite DatabaseSync, so the
// server's code (schema.js, store.js, auth.js) runs unchanged in the browser.
// Only the parts the app uses: exec(sql), prepare(sql).run/get/all(...params).

// sql.js frees every prepared statement when the database is exported, so a
// statement is prepared fresh on each call instead of being kept.
class Statement {
  constructor(raw, sql) { this.raw = raw; this.sql = sql; }
  _withStatement(params, fn) {
    const st = this.raw.prepare(this.sql);
    try {
      st.bind(params.map((p) => (p === undefined ? null : p)));
      return fn(st);
    } finally {
      st.free();
    }
  }
  run(...params) {
    this._withStatement(params, (st) => { while (st.step()) { /* run to the end */ } });
    const changes = this.raw.getRowsModified();
    const lastInsertRowid = this.raw.exec('SELECT last_insert_rowid() AS id')[0].values[0][0];
    return { changes, lastInsertRowid };
  }
  get(...params) {
    return this._withStatement(params, (st) => (st.step() ? st.getAsObject() : undefined));
  }
  all(...params) {
    return this._withStatement(params, (st) => {
      const rows = [];
      while (st.step()) rows.push(st.getAsObject());
      return rows;
    });
  }
}

class BrowserDatabase {
  constructor(SQL, bytes) {
    this.raw = bytes ? new SQL.Database(bytes) : new SQL.Database();
    this.exec('PRAGMA foreign_keys = ON;');
  }
  exec(sql) { this.raw.exec(sql); }
  prepare(sql) { return new Statement(this.raw, sql); }
  // The whole database as bytes. Exporting resets pragmas, so set them again.
  export() {
    const bytes = this.raw.export();
    this.exec('PRAGMA foreign_keys = ON;');
    return bytes;
  }
  close() { this.raw.close(); }
}

module.exports = { BrowserDatabase };
