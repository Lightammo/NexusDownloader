'use strict';

/** File tasks: the unit of "what to download" is one file, not a collection.
 *  Collection membership lives in collection_file_links (tags). */

const { all, get, run } = require('../db.js');
const core = require('../lib/core.js');
const links = require('../lib/links.js');
const config = require('../config.js');

const STATUSES = ['queued', 'skipped', 'paused', 'cancelled', 'dispatched', 'completed', 'failed'];
const PAGE_LIMIT = 1000;

function taskKey(gameDomain, modId, fileId) {
  return core.resourceKey(gameDomain, modId, fileId);
}

function find(gameDomain, modId, fileId) {
  return get(
    'SELECT * FROM file_tasks WHERE game_domain = ? AND mod_id = ? AND file_id = ?',
    [core.text(gameDomain).toLowerCase(), core.text(modId), core.text(fileId)]
  );
}

function normalizeItem(item) {
  return {
    modId: core.text(item && (item.modId || item.mod_id)),
    fileId: core.text(item && (item.fileId || item.file_id)),
    filename: core.text(item && (item.filename || item.fileName || item.uri)),
    size: Number(item && (item.size || item.sizeBytes || item.size_bytes)) || 0,
    modName: core.text(item && (item.modName || item.mod_name || item.name)),
    version: core.text(item && item.version),
    pageUrl: core.text(item && (item.pageUrl || item.page_url || item.modPage)),
    sourceUrl: core.text(item && (item.sourceUrl || item.source_url || item.url))
  };
}

function createFileTask(item, gameDomain, status, extra) {
  const now = Date.now();
  const options = extra || {};
  run(
    `INSERT INTO file_tasks
      (game_domain, mod_id, file_id, filename, size, source_url, mod_name, version, status,
       dispatched_at, completed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(game_domain, mod_id, file_id) DO UPDATE SET
       filename = CASE WHEN excluded.filename <> '' THEN excluded.filename ELSE file_tasks.filename END,
       size = CASE WHEN excluded.size > 0 THEN excluded.size ELSE file_tasks.size END,
       mod_name = CASE WHEN excluded.mod_name <> '' THEN excluded.mod_name ELSE file_tasks.mod_name END,
       version = CASE WHEN excluded.version <> '' THEN excluded.version ELSE file_tasks.version END,
       status = excluded.status,
       dispatched_at = CASE WHEN excluded.dispatched_at > 0 THEN excluded.dispatched_at ELSE file_tasks.dispatched_at END,
       completed_at = CASE WHEN excluded.completed_at > 0 THEN excluded.completed_at ELSE file_tasks.completed_at END,
       updated_at = excluded.updated_at`,
    [
      core.text(gameDomain).toLowerCase(), item.modId, item.fileId, item.filename, item.size,
      item.sourceUrl, item.modName, item.version, status,
      Number(options.dispatchedAt) || 0, Number(options.completedAt) || 0,
      now, now
    ]
  );
  return find(gameDomain, item.modId, item.fileId);
}

/**
 * Create (or reuse) the file task for one item.
 *
 * Dedupe happens here, at the file level: an existing task, or a locally
 * present archive, is reused instead of creating a second task. This works the
 * same for loose downloads and for files that belong to several collections.
 */
function ensureFileTask(item, gameDomain, collectionId) {
  const normalized = normalizeItem(item);
  if (!normalized.modId || !normalized.fileId) return null;
  const game = core.text(gameDomain).toLowerCase() || '';

  const existing = find(game, normalized.modId, normalized.fileId);
  if (existing) {
    if (collectionId) {
      links.upsertLink({
        collectionId,
        gameDomain: existing.game_domain || game,
        modId: existing.mod_id,
        fileId: existing.file_id,
        revisionRequired: normalized.version,
        manifestVersion: normalized.version
      });
    }
    return existing;
  }

  // Local index (including alias resolution) is the first dedupe source.
  const indexed = require('./indexer.js').find(normalized.modId, normalized.fileId, game);
  if (indexed && core.gameMatch(indexed.game_domain, game) && indexed.status === 'present') {
    const task = createFileTask(normalized, indexed.game_domain || game, 'completed', {
      completedAt: Number(indexed.downloaded_at) || Date.now(),
      dispatchedAt: Number(indexed.downloaded_at) || 0
    });
    if (collectionId) {
      links.upsertLink({
        collectionId,
        gameDomain: task.game_domain || game,
        modId: task.mod_id,
        fileId: task.file_id,
        revisionRequired: normalized.version,
        manifestVersion: normalized.version
      });
    }
    return task;
  }

  const task = createFileTask(normalized, game, 'queued');
  if (collectionId) {
    links.upsertLink({
      collectionId,
      gameDomain: game,
      modId: task.mod_id,
      fileId: task.file_id,
      revisionRequired: normalized.version,
      manifestVersion: normalized.version
    });
  }
  return task;
}

/** The extension handed this file to IDM. Never downgrades a completed task. */
function markDispatched(gameDomain, modId, fileId, options) {
  const game = core.text(gameDomain).toLowerCase();
  const id = core.text(modId);
  const file = core.text(fileId);
  if (!id || !file) return null;
  const now = Date.now();
  const opts = options || {};
  run(
    `INSERT INTO file_tasks
      (game_domain, mod_id, file_id, filename, size, source_url, mod_name, version, status,
       dispatched_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'dispatched', ?, ?, ?)
     ON CONFLICT(game_domain, mod_id, file_id) DO UPDATE SET
       filename = CASE WHEN excluded.filename <> '' THEN excluded.filename ELSE file_tasks.filename END,
       size = CASE WHEN excluded.size > 0 THEN excluded.size ELSE file_tasks.size END,
       source_url = CASE WHEN excluded.source_url <> '' THEN excluded.source_url ELSE file_tasks.source_url END,
       mod_name = CASE WHEN excluded.mod_name <> '' THEN excluded.mod_name ELSE file_tasks.mod_name END,
       version = CASE WHEN excluded.version <> '' THEN excluded.version ELSE file_tasks.version END,
       status = CASE WHEN file_tasks.status = 'completed' THEN 'completed' ELSE 'dispatched' END,
       dispatched_at = CASE WHEN file_tasks.dispatched_at > 0 THEN file_tasks.dispatched_at ELSE excluded.dispatched_at END,
       updated_at = excluded.updated_at`,
    [
      game, id, file,
      core.text(opts.filename), Number(opts.size) || 0, core.text(opts.sourceUrl),
      core.text(opts.modName), core.text(opts.version),
      Number(opts.dispatchedAt) || now, now, now
    ]
  );
  return find(game, id, file);
}

function control({ gameDomain, modId, fileId, action }) {
  const row = find(gameDomain, modId, fileId);
  const next = {
    queued: { pause: 'paused', cancel: 'cancelled' },
    paused: { resume: 'queued', cancel: 'cancelled' },
    cancelled: { resume: 'queued' },
    failed: { retry: 'queued' }
  }[row?.status]?.[action];
  if (typeof next !== 'string') throw new Error('当前状态不允许此操作，已下发的任务请在 IDM 管理');
  const active = get("SELECT 1 FROM download_attempts WHERE game_domain=? AND mod_id=? AND file_id=? AND status IN ('starting','dispatched')",
    [row.game_domain, row.mod_id, row.file_id]);
  if (active) throw new Error('已下发的任务请在 IDM 管理');
  run("UPDATE file_tasks SET status=?, updated_at=?, dispatched_at=0, last_error='' WHERE game_domain=? AND mod_id=? AND file_id=?",
    [next, Date.now(), row.game_domain, row.mod_id, row.file_id]);
  return { ok: true, status: next };
}

function markCompleted(gameDomain, modId, fileId, completedAt) {
  const now = Date.now();
  run(
    `UPDATE file_tasks SET status = 'completed', completed_at = ?, last_error = '', updated_at = ?
      WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
    [Number(completedAt) || now, now, core.text(gameDomain).toLowerCase(), core.text(modId), core.text(fileId)]
  );
  return find(gameDomain, modId, fileId);
}

function markFailed(gameDomain, modId, fileId, error) {
  const now = Date.now();
  run(
    `UPDATE file_tasks SET status = 'failed', last_error = ?, retries = retries + 1, updated_at = ?
      WHERE game_domain = ? AND mod_id = ? AND file_id = ? AND status <> 'completed'`,
    [core.text(error).slice(0, 300), now, core.text(gameDomain).toLowerCase(), core.text(modId), core.text(fileId)]
  );
  return find(gameDomain, modId, fileId);
}

/** Bring task status in line with the index, without any filesystem scan. */
function reconcile() {
  const now = Date.now();
  const done = run(
    `UPDATE file_tasks SET status = 'completed',
            completed_at = CASE WHEN completed_at > 0 THEN completed_at ELSE ? END,
            last_error = '', updated_at = ?
      WHERE status IN ('queued','dispatched')
        AND EXISTS (SELECT 1 FROM file_index fi
                     WHERE fi.game_domain = file_tasks.game_domain
                       AND fi.mod_id = file_tasks.mod_id
                       AND fi.file_id = file_tasks.file_id
                       AND fi.status = 'present')`,
    [now, now]
  );
  const failed = run(
    `UPDATE file_tasks SET status = 'failed', last_error = '超时未落盘', updated_at = ?
      WHERE status IN ('queued', 'dispatched') AND dispatched_at > 0 AND dispatched_at < ?
        AND NOT EXISTS (SELECT 1 FROM file_index fi
                         WHERE fi.game_domain = file_tasks.game_domain
                           AND fi.mod_id = file_tasks.mod_id
                           AND fi.file_id = file_tasks.file_id
                           AND fi.status IN ('present', 'pending'))`,
    [now, now - config.COMPLETION_MAX_AGE_MS]
  );
  return {
    ok: true,
    completed: Number(done.changes) || 0,
    failed: Number(failed.changes) || 0
  };
}

function gameNames() {
  const map = new Map();
  for (const row of all("SELECT game_domain, MAX(game_name) AS name FROM mod_meta WHERE game_domain <> '' GROUP BY game_domain")) {
    const key = core.text(row.game_domain).toLowerCase();
    if (row.name) map.set(key, core.text(row.name));
  }
  for (const row of all("SELECT game_domain, name FROM game_meta WHERE name <> ''")) {
    map.set(core.text(row.game_domain).toLowerCase(), core.text(row.name));
  }
  return map;
}

function toTask(row, names) {
  const gameDomain = core.text(row.game_domain).toLowerCase();
  return {
    gameDomain,
    gameName: names.get(gameDomain) || gameDomain || '未识别游戏',
    modId: row.mod_id,
    fileId: row.file_id,
    filename: row.filename,
    size: Number(row.size) || 0,
    modName: row.mod_name,
    version: row.version,
    status: row.status,
    retries: Number(row.retries) || 0,
    lastError: row.last_error,
    dispatchedAt: Number(row.dispatched_at) || 0,
    completedAt: Number(row.completed_at) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    collections: links.tagsForFile(row.game_domain, row.mod_id, row.file_id)
  };
}

function listTasks(filters) {
  reconcile();
  const where = [];
  const params = [];
  const game = filters && filters.gameDomain;
  if (game !== undefined && game !== null) {
    where.push('game_domain = ?');
    params.push(core.text(game).toLowerCase());
  }
  const status = core.text(filters && filters.status);
  if (status && STATUSES.includes(status)) {
    where.push('status = ?');
    params.push(status);
  }
  const sql = 'SELECT * FROM file_tasks' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY updated_at DESC LIMIT ' + PAGE_LIMIT;
  const names = gameNames();
  const managed = new Set(all("SELECT game_domain,mod_id,file_id FROM queue_jobs WHERE state NOT IN ('completed','skipped')")
    .map(row => taskKey(row.game_domain, row.mod_id, row.file_id)));
  return all(sql, params).map(row => ({
    ...toTask(row, names), managed: managed.has(taskKey(row.game_domain, row.mod_id, row.file_id))
  }));
}

function statsByGame() {
  return all(
    `SELECT game_domain,
            COUNT(*) AS total,
            SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN status = 'dispatched' THEN 1 ELSE 0 END) AS dispatched,
            SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM file_tasks GROUP BY game_domain`
  ).map((row) => ({
    gameDomain: core.text(row.game_domain),
    total: Number(row.total) || 0,
    completed: Number(row.completed) || 0,
    dispatched: Number(row.dispatched) || 0,
    queued: Number(row.queued) || 0,
    failed: Number(row.failed) || 0
  }));
}

/** Any present archive that predates the task model becomes a completed task.
 *  This is the 0.3.2 -> 1.0.0 path: local files are not "new downloads", but
 *  they still belong in the task view. Idempotent. */
function backfillFromIndex() {
  const now = Date.now();
  const result = run(
    `INSERT OR IGNORE INTO file_tasks
      (game_domain, mod_id, file_id, filename, size, mod_name, version, status,
       completed_at, created_at, updated_at, official_mod_id, official_file_id)
     SELECT game_domain, mod_id, file_id, filename, size, mod_name, version, 'completed',
            CASE WHEN downloaded_at > 0 THEN downloaded_at ELSE ? END,
            CASE WHEN downloaded_at > 0 THEN downloaded_at ELSE ? END,
            CASE WHEN updated_at > 0 THEN updated_at ELSE ? END,
            official_mod_id, official_file_id
       FROM file_index
      WHERE status = 'present'`,
    [now, now, now]
  );
  return { ok: true, added: Number(result.changes) || 0 };
}

/** Move legacy `tasks` rows into file tasks (idempotent, for existing users). */
function migrateLegacyTasks() {
  const rows = all('SELECT * FROM tasks');
  let migrated = 0;
  for (const row of rows) {
    let payload = {};
    try { payload = JSON.parse(row.payload || '{}'); } catch (_) { payload = {}; }
    const collection = payload.collection || {};
    const gameDomain = core.text(row.game_domain || collection.gameDomain || payload.gameDomain).toLowerCase();
    const collectionId = core.text(row.collection_id || collection.id);
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (payload.item && Object.keys(payload.item).length) items.push(payload.item);
    for (const item of items) {
      const normalized = normalizeItem(item);
      if (!normalized.modId || !normalized.fileId) continue;
      const existing = find(gameDomain, normalized.modId, normalized.fileId);
      if (!existing) {
        const status = row.status === 'done' ? 'dispatched' : 'queued';
        createFileTask(normalized, gameDomain, status, {
          dispatchedAt: row.status === 'done' ? Number(row.updated_at) || Date.now() : 0
        });
        migrated += 1;
      }
      if (collectionId) {
        links.upsertLink({
          collectionId,
          gameDomain,
          modId: normalized.modId,
          fileId: normalized.fileId,
          revisionRequired: normalized.version,
          manifestVersion: normalized.version
        });
      }
    }
  }
  return { ok: true, migrated };
}

module.exports = {
  STATUSES,
  control,
  taskKey,
  find,
  ensureFileTask,
  markDispatched,
  markCompleted,
  markFailed,
  reconcile,
  listTasks,
  statsByGame,
  backfillFromIndex,
  migrateLegacyTasks,
  gameNames
};
