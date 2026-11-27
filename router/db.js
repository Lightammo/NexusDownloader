'use strict';

/** Embedded SQLite store. New tables only; existing IDM/download records are untouched. */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const cfg = require('./config.js');

fs.mkdirSync(cfg.DATA_DIR, { recursive: true });

const db = new DatabaseSync(cfg.DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 3000');

db.exec(`
  CREATE TABLE IF NOT EXISTS file_index (
    mod_id        TEXT NOT NULL,
    file_id       TEXT NOT NULL,
    filename      TEXT NOT NULL DEFAULT '',
    size          INTEGER NOT NULL DEFAULT 0,
    mod_page      TEXT NOT NULL DEFAULT '',
    mod_name      TEXT NOT NULL DEFAULT '',
    game          TEXT NOT NULL DEFAULT '',
    author        TEXT NOT NULL DEFAULT '',
    version       TEXT NOT NULL DEFAULT '',
    downloaded_at INTEGER NOT NULL DEFAULT 0,
    path          TEXT NOT NULL DEFAULT '',
    collection    TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'present',
    updated_at    INTEGER NOT NULL DEFAULT 0,
    official_mod_id  TEXT NOT NULL DEFAULT '',
    official_file_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (mod_id, file_id)
  );
  CREATE INDEX IF NOT EXISTS idx_file_index_recent ON file_index(downloaded_at DESC);
  CREATE INDEX IF NOT EXISTS idx_file_index_collection ON file_index(collection);

  -- Legacy/derived ids that resolve to one canonical file_index row. This is
  -- what keeps dedupe working when a guessed fileId and the official fileId
  -- both refer to the same downloaded archive.
  CREATE TABLE IF NOT EXISTS file_aliases (
    mod_id            TEXT NOT NULL,
    file_id           TEXT NOT NULL,
    canonical_mod_id  TEXT NOT NULL,
    canonical_file_id TEXT NOT NULL,
    PRIMARY KEY (mod_id, file_id)
  );

  -- Download jobs coming from the extension. One task is either a single mod
  -- file (kind='mod') or a whole collection revision (kind='collection').
  CREATE TABLE IF NOT EXISTS tasks (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL DEFAULT 'mod',
    status          TEXT NOT NULL DEFAULT 'queued',
    collection_id   TEXT NOT NULL DEFAULT '',
    collection_name TEXT NOT NULL DEFAULT '',
    game_domain     TEXT NOT NULL DEFAULT '',
    total           INTEGER NOT NULL DEFAULT 0,
    done            INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL DEFAULT 0,
    updated_at      INTEGER NOT NULL DEFAULT 0,
    payload         TEXT NOT NULL DEFAULT '{}'
  );

  CREATE TABLE IF NOT EXISTS visit_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    mod_id        TEXT NOT NULL,
    game          TEXT NOT NULL DEFAULT '',
    name          TEXT NOT NULL DEFAULT '',
    author        TEXT NOT NULL DEFAULT '',
    version       TEXT NOT NULL DEFAULT '',
    url           TEXT NOT NULL DEFAULT '',
    first_seen_at INTEGER NOT NULL DEFAULT 0,
    last_seen_at  INTEGER NOT NULL DEFAULT 0,
    count         INTEGER NOT NULL DEFAULT 1,
    downloaded    INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_visit_mod ON visit_log(mod_id, game);

  CREATE TABLE IF NOT EXISTS mod_meta (
    mod_id        TEXT NOT NULL,
    game_id       TEXT NOT NULL DEFAULT '',
    name          TEXT NOT NULL DEFAULT '',
    version       TEXT NOT NULL DEFAULT '',
    author        TEXT NOT NULL DEFAULT '',
    summary       TEXT NOT NULL DEFAULT '',
    picture_url   TEXT NOT NULL DEFAULT '',
    image_path    TEXT NOT NULL DEFAULT '',
    game_name     TEXT NOT NULL DEFAULT '',
    game_domain   TEXT NOT NULL DEFAULT '',
    fetched_at    INTEGER NOT NULL DEFAULT 0,
    error         TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (mod_id, game_id)
  );

  CREATE TABLE IF NOT EXISTS collection_files (
    collection_id TEXT NOT NULL,
    collection_name TEXT NOT NULL DEFAULT '',
    mod_id        TEXT NOT NULL,
    file_id       TEXT NOT NULL,
    filename      TEXT NOT NULL DEFAULT '',
    version       TEXT NOT NULL DEFAULT '',
    mod_name      TEXT NOT NULL DEFAULT '',
    updated_at    INTEGER NOT NULL DEFAULT 0,
    game_id       TEXT NOT NULL DEFAULT '',
    game_domain   TEXT NOT NULL DEFAULT '',
    author        TEXT NOT NULL DEFAULT '',
    size_bytes    INTEGER NOT NULL DEFAULT 0,
    page_url      TEXT NOT NULL DEFAULT '',
    local_mod_id  TEXT NOT NULL DEFAULT '',
    local_file_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (collection_id, mod_id, file_id)
  );

  CREATE TABLE IF NOT EXISTS collection_meta (
    id           TEXT PRIMARY KEY,
    slug         TEXT NOT NULL DEFAULT '',
    name         TEXT NOT NULL DEFAULT '',
    game_id      TEXT NOT NULL DEFAULT '',
    game_domain  TEXT NOT NULL DEFAULT '',
    revision     INTEGER NOT NULL DEFAULT 0,
    revision_id  TEXT NOT NULL DEFAULT '',
    mod_count    INTEGER NOT NULL DEFAULT 0,
    total_size   INTEGER NOT NULL DEFAULT 0,
    page_url     TEXT NOT NULL DEFAULT '',
    updated_at   INTEGER NOT NULL DEFAULT 0
  );
`);

// Existing v1.0.0 databases predate these columns; add them idempotently.
function hasColumn(table, column) {
  return db.prepare('PRAGMA table_info(' + table + ')').all().some((row) => row.name === column);
}
function ensureColumn(table, column, definition) {
  if (!hasColumn(table, column)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + definition);
}
ensureColumn('file_index', 'official_mod_id', "TEXT NOT NULL DEFAULT ''");
ensureColumn('file_index', 'official_file_id', "TEXT NOT NULL DEFAULT ''");
for (const [column, definition] of [
  ['game_id', "TEXT NOT NULL DEFAULT ''"],
  ['game_domain', "TEXT NOT NULL DEFAULT ''"],
  ['author', "TEXT NOT NULL DEFAULT ''"],
  ['size_bytes', 'INTEGER NOT NULL DEFAULT 0'],
  ['page_url', "TEXT NOT NULL DEFAULT ''"],
  ['local_mod_id', "TEXT NOT NULL DEFAULT ''"],
  ['local_file_id', "TEXT NOT NULL DEFAULT ''"]
]) ensureColumn('collection_files', column, definition);

function all(sql, params) {
  return db.prepare(sql).all(...(params || []));
}

function get(sql, params) {
  return db.prepare(sql).get(...(params || []));
}

function run(sql, params) {
  return db.prepare(sql).run(...(params || []));
}

module.exports = { db, all, get, run };
