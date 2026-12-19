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
