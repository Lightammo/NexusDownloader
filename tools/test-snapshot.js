'use strict';

// Only copy the SQLite file, never replay Dropzone cleanup or scan the user's directories.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const dir = process.argv[2];
if (!dir) throw new Error('Usage: node tools/test-snapshot.js <snapshot-directory>');
const { rows, version } = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'modtrace-restore-'));
process.env.MODTRACE_DATA_DIR = temp;
process.env.MODTRACE_DB_PATH = path.join(temp, 'modtrace.db');
const { inspect } = require('./backup-modtrace.js');
let db;
try {
  fs.copyFileSync(path.join(dir, 'modtrace.db'), process.env.MODTRACE_DB_PATH);
  db = new DatabaseSync(process.env.MODTRACE_DB_PATH, { readOnly: true });
  assert.deepEqual(inspect(db), { rows, version });
  db.close();
  db = null;
  const store = require('../router/db.js');
  db = store.db;
  const restored = inspect(db);
  assert.equal(restored.version, store.SCHEMA_VERSION);
  for (const [table, count] of Object.entries(rows)) {
    assert.ok(restored.rows[table] >= count, table + ': missing rows after opening the restored database');
  }
  if (version >= 2 && version < store.SCHEMA_VERSION) {
    const before = fs.readdirSync(temp).find(file => file.includes('.pre-v' + store.SCHEMA_VERSION + '.'));
    assert.ok(before, 'No automatic backup before migration');
    const original = new DatabaseSync(path.join(temp, before), { readOnly: true });
    try {
      assert.deepEqual(inspect(original), { rows, version });
      for (const table of ['file_index', 'file_tasks', 'collection_file_links', 'visit_log', 'file_locations']) {
        const query = 'SELECT * FROM ' + table + ' ORDER BY rowid';
        assert.deepEqual(db.prepare(query).all(), original.prepare(query).all(), table);
      }
    } finally { original.close(); }
  }
  console.log('Verified ' + Object.keys(rows).length + ' tables, schema ' + version + ' -> ' + restored.version);
} finally {
  if (db) db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
