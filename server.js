#!/usr/bin/env node
'use strict';
// Start the stock tracker.
//   PORT     port to listen on (default 3000)
//   DB_FILE  where the data is kept (default ./data/stock.db)
//   BACKUP_DIR where daily backups go (default: backups/ next to the data file)
//   BACKUP_KEEP how many daily backups to keep (default 30)
//   SECURE_COOKIES=1 when the app is served over https

// node:sqlite prints an "experimental" notice on every start; hide only that one.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...args) {
  if (String(warning).includes('SQLite is an experimental feature')) return;
  return emitWarning.call(process, warning, ...args);
};

const path = require('node:path');
const os = require('node:os');
const { createApp } = require('./src/server');
const { scheduleBackups } = require('./src/backup');

const port = Number(process.env.PORT || 3000);
const dbFile = process.env.DB_FILE || path.join(__dirname, 'data', 'stock.db');
const { server, db } = createApp({ dbFile, secureCookies: process.env.SECURE_COOKIES === '1' });
const backupDir = process.env.BACKUP_DIR || path.join(path.dirname(dbFile), 'backups');
scheduleBackups(db, backupDir, { keep: Number(process.env.BACKUP_KEEP || 30) });

server.listen(port, '0.0.0.0', () => {
  console.log(`Stock tracker is running.`);
  console.log(`  On this computer:  http://localhost:${port}`);
  for (const nets of Object.values(os.networkInterfaces())) {
    for (const n of nets || []) {
      if (n.family === 'IPv4' && !n.internal) console.log(`  On phones (same Wi-Fi): http://${n.address}:${port}`);
    }
  }
  console.log(`  Data file: ${dbFile}`);
  console.log(`  Daily backups: ${backupDir}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
