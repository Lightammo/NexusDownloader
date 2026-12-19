'use strict';

/**
 * Embedded SQLite store (schema v5).
 *
 * v2 makes the game part of every resource identity. Nexus assigns mod ids
 * per game, so `(game_domain, mod_id, file_id)` is the only globally unique
 * key. Collections are no longer an ownership column: they live in
 * `collection_file_links` as tags, which lets one archive belong to zero,
 * one or many collections.
 *
 * The migration from v1 is one-shot, transactional and leaves a VACUUM INTO
 * backup before touching anything.
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const cfg = require('./config.js');

const SCHEMA_VERSION = 5;

fs.mkdirSync(cfg.DATA_DIR, { recursive: true });

const db = new DatabaseSync(cfg.DB_PATH);
if (db.prepare('PRAGMA user_version').get().user_version > SCHEMA_VERSION) {
  db.close();
  throw new Error('Database schema is newer than this build of ModTrace. Refusing to downgrade.');
}
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 3000');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS queue_jobs (
    id INTEGER PRIMARY KEY,
    game_domain TEXT NOT NULL,
    mod_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',
    lease TEXT NOT NULL DEFAULT '',
    until_ms INTEGER NOT NULL DEFAULT 0,
    retries INTEGER NOT NULL DEFAULT 0,
    attempt_id TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    UNIQUE(game_domain,mod_id,file_id)
  );
  CREATE INDEX IF NOT EXISTS queue_by_state ON queue_jobs(state,until_ms);
  CREATE TABLE IF NOT EXISTS queue_clock (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    next_at INTEGER NOT NULL DEFAULT 0,
    cooldown INTEGER NOT NULL DEFAULT 0,
    strike INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO queue_clock(singleton) VALUES (1);

  -- Per-handoff history also covers manual downloads with no Nexus identity.
  -- Never persist a signed link, browser token or IDM command in this table.
  CREATE TABLE IF NOT EXISTS download_attempts (
    id TEXT PRIMARY KEY,
    game_domain TEXT NOT NULL,
    mod_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    target TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('starting','dispatched','failed','landed','expired')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_attempts_target ON download_attempts(target, status);
  CREATE INDEX IF NOT EXISTS idx_attempts_file ON download_attempts(game_domain, mod_id, file_id, status);

  CREATE TABLE IF NOT EXISTS file_index (
    game_domain      TEXT NOT NULL DEFAULT '',
    mod_id           TEXT NOT NULL,
    file_id          TEXT NOT NULL,
    filename         TEXT NOT NULL DEFAULT '',
    size             INTEGER NOT NULL DEFAULT 0,
    mod_page         TEXT NOT NULL DEFAULT '',
    mod_name         TEXT NOT NULL DEFAULT '',
    author           TEXT NOT NULL DEFAULT '',
    version          TEXT NOT NULL DEFAULT '',
    downloaded_at    INTEGER NOT NULL DEFAULT 0,
    path             TEXT NOT NULL DEFAULT '',
    status           TEXT NOT NULL DEFAULT 'present',
    updated_at       INTEGER NOT NULL DEFAULT 0,
    official_mod_id  TEXT NOT NULL DEFAULT '',
    official_file_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (game_domain, mod_id, file_id)
  );
  CREATE INDEX IF NOT EXISTS idx_file_index_game ON file_index(game_domain);
  CREATE INDEX IF NOT EXISTS idx_file_index_recent ON file_index(downloaded_at DESC);

  -- Guessed / legacy ids that resolve to one canonical row inside one game.
  CREATE TABLE IF NOT EXISTS file_aliases (
    game_domain           TEXT NOT NULL DEFAULT '',
    mod_id                TEXT NOT NULL,
    file_id               TEXT NOT NULL,
    canonical_game_domain TEXT NOT NULL DEFAULT '',
    canonical_mod_id      TEXT NOT NULL,
    canonical_file_id     TEXT NOT NULL,
    PRIMARY KEY (game_domain, mod_id, file_id)
  );

  -- One row per file, not per collection. Status lives here.
  CREATE TABLE IF NOT EXISTS file_tasks (
    game_domain      TEXT NOT NULL DEFAULT '',
    mod_id           TEXT NOT NULL,
    file_id          TEXT NOT NULL,
    filename         TEXT NOT NULL DEFAULT '',
    size             INTEGER NOT NULL DEFAULT 0,
    source_url       TEXT NOT NULL DEFAULT '',
    mod_name         TEXT NOT NULL DEFAULT '',
    version          TEXT NOT NULL DEFAULT '',
    status           TEXT NOT NULL DEFAULT 'queued',
    retries          INTEGER NOT NULL DEFAULT 0,
    last_error       TEXT NOT NULL DEFAULT '',
    dispatched_at    INTEGER NOT NULL DEFAULT 0,
    completed_at     INTEGER NOT NULL DEFAULT 0,
    created_at       INTEGER NOT NULL DEFAULT 0,
    updated_at       INTEGER NOT NULL DEFAULT 0,
    official_mod_id  TEXT NOT NULL DEFAULT '',
    official_file_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (game_domain, mod_id, file_id)
  );
  CREATE INDEX IF NOT EXISTS idx_file_tasks_status ON file_tasks(status);
  CREATE INDEX IF NOT EXISTS idx_file_tasks_recent ON file_tasks(updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_file_tasks_game ON file_tasks(game_domain);

  -- Collection membership as a tag: many-to-many, optionally empty.
  CREATE TABLE IF NOT EXISTS collection_file_links (
    collection_id     TEXT NOT NULL,
    game_domain       TEXT NOT NULL DEFAULT '',
    mod_id            TEXT NOT NULL,
    file_id           TEXT NOT NULL,
    revision_required TEXT NOT NULL DEFAULT '',
    manifest_version  TEXT NOT NULL DEFAULT '',
    added_at          INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (collection_id, game_domain, mod_id, file_id)
  );
  CREATE INDEX IF NOT EXISTS idx_links_collection ON collection_file_links(collection_id);
  CREATE INDEX IF NOT EXISTS idx_links_file ON collection_file_links(game_domain, mod_id, file_id);

  -- Physical copies of one logical file. The same archive can sit in several
  -- collection folders after a 0.3.x download; dedupe happens here, not by
  -- creating a second file_index row. file_index.path stays the primary copy.
  CREATE TABLE IF NOT EXISTS file_locations (
    game_domain TEXT NOT NULL DEFAULT '',
    mod_id      TEXT NOT NULL,
    file_id     TEXT NOT NULL,
    path        TEXT NOT NULL,
    size        INTEGER NOT NULL DEFAULT 0,
    mtime       INTEGER NOT NULL DEFAULT 0,
    added_at    INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (game_domain, mod_id, file_id, path)
  );
  CREATE INDEX IF NOT EXISTS idx_locations_path ON file_locations(path);
  CREATE INDEX IF NOT EXISTS idx_locations_file ON file_locations(game_domain, mod_id, file_id);

  -- Legacy compatibility row per extension report. New UI reads file_tasks.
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
    game_domain   TEXT NOT NULL DEFAULT '',
    name          TEXT NOT NULL DEFAULT '',
    author        TEXT NOT NULL DEFAULT '',
    version       TEXT NOT NULL DEFAULT '',
    url           TEXT NOT NULL DEFAULT '',
    first_seen_at INTEGER NOT NULL DEFAULT 0,
    last_seen_at  INTEGER NOT NULL DEFAULT 0,
    count         INTEGER NOT NULL DEFAULT 1,
    downloaded    INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_visit_mod ON visit_log(mod_id, game_domain);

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

  -- One row per game, so a fresh upgrade can label archives even before any
  -- mod metadata has been fetched.
  CREATE TABLE IF NOT EXISTS game_meta (
    game_domain TEXT PRIMARY KEY,
    game_id     TEXT NOT NULL DEFAULT '',
    name        TEXT NOT NULL DEFAULT '',
    updated_at  INTEGER NOT NULL DEFAULT 0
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

  -- Last byte-size comparison against the file that Nexus currently lists.
  CREATE TABLE IF NOT EXISTS file_size_checks (
    game_domain TEXT NOT NULL,
    mod_id      TEXT NOT NULL,
    file_id     TEXT NOT NULL,
    nexus_bytes INTEGER NOT NULL DEFAULT 0,
    local_bytes INTEGER NOT NULL DEFAULT 0,
    verdict     TEXT NOT NULL DEFAULT '',
    checked_at  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (game_domain, mod_id, file_id)
  );
`;

function all(sql, params) {
  return db.prepare(sql).all(...(params || []));
}

function get(sql, params) {
  return db.prepare(sql).get(...(params || []));
}

function run(sql, params) {
  return db.prepare(sql).run(...(params || []));
}

function tableExists(name) {
  return !!get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]);
}

function tableColumns(name) {
  if (!tableExists(name)) return [];
  return all('PRAGMA table_info(' + name + ')').map((row) => row.name);
}

function backupDatabase(version = 2) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(cfg.DATA_DIR, 'modtrace.db.pre-v' + version + '.' + stamp + '.bak');
  db.exec("VACUUM INTO '" + target.replace(/'/g, "''") + "'");
  return target;
}

function hasColumn(table, column) {
  return tableColumns(table).includes(column);
}

function ensureColumn(table, column, definition) {
  if (tableExists(table) && !hasColumn(table, column)) {
    db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + definition);
  }
}

/** Every indexed path is also a location row; idempotent for existing DBs. */
function backfillLocations() {
  db.exec(`
    INSERT OR IGNORE INTO file_locations
      (game_domain, mod_id, file_id, path, size, mtime, added_at, updated_at)
    SELECT game_domain, mod_id, file_id, path, size, 0,
           COALESCE(downloaded_at, 0), COALESCE(updated_at, 0)
      FROM file_index
     WHERE path <> ''`);
}

/** Known games from cached metadata become labels without another API call. */
function backfillGameMeta() {
  db.exec(`
    INSERT INTO game_meta (game_domain, game_id, name, updated_at)
    SELECT game_domain, COALESCE(MAX(NULLIF(game_id, '')), ''),
           COALESCE(MAX(NULLIF(game_name, '')), ''), COALESCE(MAX(fetched_at), 0)
      FROM mod_meta
     WHERE game_domain <> ''
     GROUP BY game_domain
    ON CONFLICT(game_domain) DO UPDATE SET
      game_id = CASE WHEN excluded.game_id <> '' THEN excluded.game_id ELSE game_meta.game_id END,
      name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE game_meta.name END,
      updated_at = MAX(game_meta.updated_at, excluded.updated_at)`);
}

function migrateFromV1() {
  const backup = backupDatabase();
  db.exec('BEGIN IMMEDIATE');
  try {
    // Old indexes keep their names after a rename; drop them first so the v2
    // CREATE INDEX statements actually build on the new tables.
    for (const index of ['idx_file_index_recent', 'idx_file_index_collection', 'idx_visit_mod']) {
      db.exec('DROP INDEX IF EXISTS ' + index);
    }

    db.exec('ALTER TABLE file_index RENAME TO file_index_v1');
    db.exec('ALTER TABLE file_aliases RENAME TO file_aliases_v1');
    if (tableExists('visit_log')) db.exec('ALTER TABLE visit_log RENAME TO visit_log_v1');

    db.exec(SCHEMA);

    // Game evidence order: the old column, then a Collection manifest whose
    // filename matches exactly, then empty. Never inferred from a page URL:
    // early imports wrote a default "skyrim" link for unknown games.
    const gameExpr = tableExists('collection_files')
      ? `COALESCE(NULLIF(game, ''), (SELECT cf.game_domain FROM collection_files cf
           WHERE cf.game_domain <> '' AND lower(cf.filename) = lower(file_index_v1.filename)
           LIMIT 1), '')`
      : "COALESCE(NULLIF(game, ''), '')";
    db.exec(`INSERT INTO file_index
      (game_domain, mod_id, file_id, filename, size, mod_page, mod_name, author, version,
       downloaded_at, path, status, updated_at, official_mod_id, official_file_id)
      SELECT ${gameExpr}, mod_id, file_id, filename, size, mod_page, mod_name, author, version,
             downloaded_at, path, status, updated_at, official_mod_id, official_file_id
        FROM file_index_v1`);

    db.exec(`INSERT INTO file_aliases
      (game_domain, mod_id, file_id, canonical_game_domain, canonical_mod_id, canonical_file_id)
      SELECT COALESCE(fi.game_domain, ''), a.mod_id, a.file_id, COALESCE(fi.game_domain, ''),
             a.canonical_mod_id, a.canonical_file_id
        FROM file_aliases_v1 a
        LEFT JOIN file_index fi ON fi.mod_id = a.canonical_mod_id AND fi.file_id = a.canonical_file_id`);

    if (tableExists('visit_log_v1')) {
      db.exec(`INSERT INTO visit_log
        (mod_id, game_domain, name, author, version, url, first_seen_at, last_seen_at, count, downloaded)
        SELECT mod_id, game, name, author, version, url, first_seen_at, last_seen_at, count, downloaded
          FROM visit_log_v1`);
    }

    // The old single-value collection column becomes a tag row.
    db.exec(`INSERT OR IGNORE INTO collection_file_links
      (collection_id, game_domain, mod_id, file_id, added_at)
      SELECT v.collection, fi.game_domain, fi.mod_id, fi.file_id, COALESCE(v.updated_at, 0)
        FROM file_index_v1 v
        JOIN file_index fi ON fi.mod_id = v.mod_id AND fi.file_id = v.file_id
       WHERE v.collection <> ''`);

    // Any locally present archive is a completed file task already.
    db.exec(`INSERT OR IGNORE INTO file_tasks
      (game_domain, mod_id, file_id, filename, size, mod_name, version, status,
       completed_at, created_at, updated_at, official_mod_id, official_file_id)
      SELECT game_domain, mod_id, file_id, filename, size, mod_name, version,
             CASE WHEN status = 'present' THEN 'completed' ELSE 'queued' END,
             CASE WHEN status = 'present' THEN downloaded_at ELSE 0 END,
             downloaded_at, updated_at, official_mod_id, official_file_id
        FROM file_index`);

    db.exec('DROP TABLE file_index_v1');
    db.exec('DROP TABLE file_aliases_v1');
    if (tableExists('visit_log_v1')) db.exec('DROP TABLE visit_log_v1');
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) { /* already rolled back */ }
    throw new Error('ModTrace 数据库 v1→v2 迁移失败（已保留备份 ' + backup + '）：' + err.message);
  }
  process.stdout.write('ModTrace db migrated to v2, backup: ' + backup + '\n');
}

function migrate() {
  const fileIndexExists = tableExists('file_index');
  if (fileIndexExists && !hasColumn('file_index', 'game_domain')) {
    migrateFromV1();
  } else if (fileIndexExists && db.prepare('PRAGMA user_version').get().user_version < SCHEMA_VERSION) {
    backupDatabase(SCHEMA_VERSION);
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA);
    finishMigration();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function finishMigration() {
  for (const name of ['stage', 'original', 'probe', 'error']) {
    ensureColumn('download_attempts', name, "TEXT NOT NULL DEFAULT ''");
  }
  for (const name of ['expected', 'probed_at']) {
    ensureColumn('download_attempts', name, 'INTEGER NOT NULL DEFAULT 0');
  }
  // Columns added after the first v2 build, idempotent.
  ensureColumn('file_aliases', 'canonical_game_domain', "TEXT NOT NULL DEFAULT ''");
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

  backfillLocations();
  backfillGameMeta();
  db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
}

migrate();

module.exports = {
  db,
  all,
  get,
  run,
  tableExists,
  tableColumns,
  SCHEMA_VERSION
};
