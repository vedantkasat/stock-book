'use strict';
// Automatic daily backups: one copy of the database per day in a folder,
// keeping the newest `keep` copies.

const fs = require('node:fs');
const path = require('node:path');

function dailyBackup(db, dir, { keep = 30, now = new Date() } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const file = path.join(dir, `stock-${day}.db`);
  let created = false;
  if (!fs.existsSync(file)) {
    const tmp = file + '.tmp';
    fs.rmSync(tmp, { force: true });
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    fs.renameSync(tmp, file); // only a complete copy gets the real name
    created = true;
  }
  const all = fs.readdirSync(dir).filter((f) => /^stock-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  const removed = all.slice(0, Math.max(0, all.length - keep));
  for (const f of removed) fs.rmSync(path.join(dir, f), { force: true });
  return { file, created, removed };
}

// Run now, then every hour (a new file is only made once per day).
function scheduleBackups(db, dir, opts) {
  const run = () => {
    try {
      const r = dailyBackup(db, dir, opts);
      if (r.created) console.log(`Backup saved: ${r.file}`);
    } catch (err) {
      console.error('Backup failed:', err.message);
    }
  };
  run();
  const timer = setInterval(run, 60 * 60 * 1000);
  timer.unref();
  return timer;
}

module.exports = { dailyBackup, scheduleBackups };
