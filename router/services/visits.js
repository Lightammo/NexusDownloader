'use strict';

/** Browsing records: short-window merge, "viewed but not downloaded" list.
 *  Scoped by game domain, exactly like the file index. */

const config = require('../config.js');
const { all, get, run } = require('../db.js');
const core = require('../lib/core.js');

function normalize(input) {
  return {
    modId: core.text(input && (input.modId || input.mod_id)),
    game: core.text(input && (input.game || input.gameDomain)).toLowerCase(),
    name: core.text(input && (input.name || input.modName)),
    author: core.text(input && input.author),
    version: core.text(input && (input.version || input.versionSnapshot)),
    url: core.text(input && (input.url || input.modPage)),
    visitAt: Number(input && (input.visitAt || input.time)) || Date.now()
  };
}

function record(input) {
  const item = normalize(input);
  if (!item.modId) return { ok: false, error: 'modId 必填' };
  const windowMs = config.loadRouterConfig().visitMergeWindowMs;
  const previous = get('SELECT * FROM visit_log WHERE mod_id = ? AND game_domain = ?', [item.modId, item.game]);
  const merged = core.mergeVisit(previous, item, Date.now(), windowMs);

  if (!merged) {
    run(
      `INSERT INTO visit_log
        (mod_id, game_domain, name, author, version, url, first_seen_at, last_seen_at, count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [item.modId, item.game, item.name, item.author, item.version, item.url, item.visitAt, item.visitAt]
    );
  } else if (previous) {
    run(
      `UPDATE visit_log SET name = ?, author = ?, version = ?, url = ?, last_seen_at = ?, count = ?
        WHERE id = ?`,
      [merged.name, merged.author, merged.version, merged.url, merged.lastSeenAt, merged.count, previous.id]
    );
  }
  return { ok: true, merged: !!merged };
}

/** Only rows without a matching (mod_id, game_domain) in the file index. */
function listUndownloaded(from, to) {
  const start = Number(from) || 0;
  const end = Number(to) || Date.now() + 60000;
  return all(
    `SELECT v.* FROM visit_log v
      LEFT JOIN file_index f ON f.mod_id = v.mod_id AND f.game_domain = v.game_domain
     WHERE f.mod_id IS NULL AND v.last_seen_at >= ? AND v.last_seen_at <= ?
     ORDER BY v.last_seen_at DESC`,
    [start, end]
  ).map((row) => ({
    id: row.id,
    mod_id: row.mod_id,
    game: row.game_domain,
    game_domain: row.game_domain,
    name: row.name,
    author: row.author,
    version: row.version,
    url: row.url,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    count: row.count,
    downloaded: row.downloaded
  }));
}

function clear(from, to) {
  if (from === undefined && to === undefined) {
    run('DELETE FROM visit_log');
    return { ok: true, deleted: 'all' };
  }
  const start = Number(from) || 0;
  const end = Number(to) || Date.now();
  const result = run('DELETE FROM visit_log WHERE last_seen_at >= ? AND last_seen_at <= ?', [start, end]);
  return { ok: true, deleted: Number(result.changes) || 0, from: start, to: end };
}

module.exports = { record, listUndownloaded, clear };
