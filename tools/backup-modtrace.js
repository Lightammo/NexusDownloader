'use strict';

// Importing router/db.js runs migrations. Always open the source read-only here.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync, backup } = require('node:sqlite');
const cfg = require('../router/config.js');

function inspect(db) {
  const check = db.prepare('PRAGMA integrity_check').all();
  if (check.length !== 1 || check[0].integrity_check !== 'ok') throw new Error('SQLite integrity check failed');
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const rows = Object.fromEntries(tables.map(({ name }) => [
    name, db.prepare('SELECT count(*) AS n FROM "' + name.replaceAll('"', '""') + '"').get().n
  ]));
  return { version: db.prepare('PRAGMA user_version').get().user_version, rows };
}

async function snapshot() {
  const source = new DatabaseSync(cfg.DB_PATH, { readOnly: true });
  const base = path.join(cfg.DATA_DIR, 'backups');
  let dir;
  try {
    fs.mkdirSync(base, { recursive: true });
    dir = fs.mkdtempSync(path.join(base, new Date().toISOString().replace(/[:.]/g, '-') + '-'));
    await backup(source, path.join(dir, 'modtrace.db'));
  } finally {
    source.close();
  }

  const copy = new DatabaseSync(path.join(dir, 'modtrace.db'), { readOnly: true });
  let report;
  try { report = inspect(copy); } finally { copy.close(); }
  const settings = [
    [cfg.CONFIG_PATH, 'config.json'],
    [cfg.STATE_PATH, 'dropzone-state.json'],
    [process.env.NEXUS_BRIDGE_CONFIG || path.join(cfg.REPO_ROOT, 'native-host', 'config.json'), 'bridge-config.json']
  ];
  report.files = [];
  for (const [file, name] of settings) {
    if (!fs.existsSync(file)) continue;
    fs.copyFileSync(file, path.join(dir, name), fs.constants.COPYFILE_EXCL);
    report.files.push(name);
  }
  // Only complete, verified snapshots have a manifest.
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(report, null, 2) + '\n');
  return { dir, ...report };
}

if (require.main === module) snapshot().then(console.log).catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});

module.exports = { snapshot, inspect };
