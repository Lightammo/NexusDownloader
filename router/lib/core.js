'use strict';

/** Pure helpers for ModTrace. No I/O here so they can be unit tested. */

const path = require('path');

function text(value) {
  return String(value == null ? '' : value).trim();
}

function driveRoot(filePath) {
  const full = path.resolve(text(filePath) || 'C:\\');
  const root = path.parse(full).root;
  return /^[a-zA-Z]:[\\/]$/.test(root) ? root.slice(0, 1).toUpperCase() + ':' : '';
}

function sameDrive(a, b) {
  const left = driveRoot(a);
  const right = driveRoot(b);
  return !!left && !!right && left === right;
}

function isArchive(name) {
  return /\.(zip|7z|rar)$/i.test(text(name));
}

/**
 * Global resource identity. Nexus mod ids are allocated per game, so the game
 * domain must be part of the key; the same modId in two games is two mods.
 */
function resourceKey(gameDomain, modId, fileId) {
  return text(gameDomain).toLowerCase() + '|' + text(modId) + ':' + text(fileId);
}

/** Empty game on either side means "unknown", which is allowed to match. */
function gameMatch(left, right) {
  const a = text(left).toLowerCase();
  const b = text(right).toLowerCase();
  return !a || !b || a === b;
}

function normalizeVersion(value) {
  return text(value).replace(/^v/i, '');
}

/**
 * Short-window visit merge: the same mod only bumps count / last-seen time.
 * A new row is created once the gap exceeds the window.
 */
function mergeVisit(previous, incoming, nowMs, windowMs) {
  const at = Number(incoming && incoming.visitAt) || nowMs;
  if (!previous) {
    return {
      modId: text(incoming && incoming.modId),
      game: text(incoming && incoming.game),
      name: text(incoming && incoming.name),
      author: text(incoming && incoming.author),
      version: text(incoming && incoming.version),
      url: text(incoming && incoming.url),
      firstSeenAt: at,
      lastSeenAt: at,
      count: 1
    };
  }
  const gap = Math.abs(at - Number(previous.lastSeenAt || 0));
  if (gap > (Number(windowMs) || 0)) return null; // caller inserts a new row
  return {
    modId: text(incoming && incoming.modId) || text(previous.modId),
    game: text(incoming && incoming.game) || text(previous.game),
    name: text(incoming && incoming.name) || text(previous.name),
    author: text(incoming && incoming.author) || text(previous.author),
    version: text(incoming && incoming.version) || text(previous.version),
    url: text(incoming && incoming.url) || text(previous.url),
    firstSeenAt: Number(previous.firstSeenAt) || at,
    lastSeenAt: at,
    count: (Number(previous.count) || 1) + 1
  };
}

/** Identity used by the local index UI. A downloaded archive is one file even
 *  when a guessed id and the official Nexus id both point at it. */
function indexIdentity(row) {
  const officialMod = text(row && row.official_mod_id);
  const officialFile = text(row && row.official_file_id);
  if (officialMod && officialFile) {
    return 'official:' + resourceKey(row && row.game_domain, officialMod, officialFile);
  }
  // A physical archive is unique on disk, whichever game a row claims.
  const physical = text(row && (row.path || row.filename)).replace(/[\\/]+/g, '/').toLowerCase();
  if (physical) return 'file:' + physical + '|' + Number((row && row.size) || 0);
  return 'key:' + resourceKey(row && row.game_domain, row && row.mod_id, row && row.file_id);
}

/** Prefer the row that carries the official key and the most evidence. */
function indexRowScore(row) {
  if (!row) return -1;
  let score = 0;
  const officialMod = text(row.official_mod_id);
  const officialFile = text(row.official_file_id);
  if (officialMod && officialFile) score += 100;
  if (officialMod && officialFile && text(row.mod_id) === officialMod && text(row.file_id) === officialFile) score += 50;
  if (text(row.status) === 'present') score += 20;
  if (text(row.path)) score += 10;
  if (text(row.game_domain)) score += 8;
  for (const field of ['mod_name', 'author', 'version', 'mod_page']) {
    if (text(row[field])) score += 2;
  }
  return score;
}

/** Keep one row per (game, mod_id, file_id), then one row per archive. */
function dedupeIndex(rows) {
  const byKey = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = resourceKey(row.game_domain, row.mod_id, row.file_id);
    const current = byKey.get(key);
    if (!current || Number(row.updated_at || 0) >= Number(current.updated_at || 0)) byKey.set(key, row);
  }
  const byIdentity = new Map();
  for (const row of byKey.values()) {
    const key = indexIdentity(row);
    const current = byIdentity.get(key);
    if (!current || indexRowScore(row) > indexRowScore(current) ||
        (indexRowScore(row) === indexRowScore(current) && Number(row.updated_at || 0) > Number(current.updated_at || 0))) {
      byIdentity.set(key, row);
    }
  }
  return Array.from(byIdentity.values()).sort((a, b) => Number(b.downloaded_at || 0) - Number(a.downloaded_at || 0));
}

/**
 * Compare a collection manifest with the local index.
 * Version mismatch is only reported when both sides have a version.
 */
function compareManifest(items, indexRows) {
  const exact = new Map();
  const loose = new Map();
  for (const row of dedupeIndex(indexRows)) {
    const key = resourceKey(row.game_domain, row.mod_id, row.file_id);
    if (!exact.has(key)) exact.set(key, row);
    const looseKey = text(row.mod_id) + ':' + text(row.file_id);
    if (!loose.has(looseKey)) loose.set(looseKey, row);
  }

  const result = { missing: [], versionMismatch: [], present: [] };
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    const modId = text(item.modId || item.mod_id);
    const fileId = text(item.fileId || item.file_id);
    const gameDomain = text(item.gameDomain || item.game_domain || item.game);
    const key = resourceKey(gameDomain, modId, fileId);
    if (!modId || !fileId || seen.has(key)) continue;
    seen.add(key);

    const row = gameDomain
      ? exact.get(key)
      : loose.get(text(modId) + ':' + text(fileId));
    const entry = {
      modId,
      fileId,
      gameDomain: gameDomain || text(row && row.game_domain),
      modName: text(item.modName || item.name || (row && row.mod_name)),
      fileName: text(item.fileName || item.filename || (row && row.filename)),
      expectedVersion: normalizeVersion(item.version || (row && row.version)),
      localVersion: normalizeVersion(row && row.version),
      path: text(row && row.path),
      status: text(row && row.status)
    };
    if (!row || row.status === 'missing') {
      result.missing.push(entry);
    } else if (entry.expectedVersion && entry.localVersion && entry.expectedVersion !== entry.localVersion) {
      result.versionMismatch.push(entry);
    } else {
      result.present.push(entry);
    }
  }
  return result;
}

/**
 * One dedupe verdict. Disk probe results come from the existing bridge /check;
 * idmMatch comes from collection-utils.matchIdmRecord (both read-only calls).
 */
function duplicateVerdict(indexRow, diskInfo, idmMatch, nowMs) {
  const row = indexRow || null;
  const pathExists = !!text(row && row.path) && !!(diskInfo && diskInfo.ownPathExists);
  const bridgeExists = !!(diskInfo && diskInfo.exists);
  const version = text(row && row.version);
  const now = Number(nowMs) || Date.now();

  if (row && pathExists) {
    return { exists: true, path: text(row.path), version, source: 'index', stale: false, downloadedAt: Number(row.downloaded_at) || 0 };
  }
  const foundPath = text(diskInfo && diskInfo.path);
  if (bridgeExists || foundPath) {
    return {
      exists: true,
      path: foundPath || text(diskInfo && diskInfo.dir),
      version,
      source: 'bridge',
      stale: !!version && !!text(diskInfo && diskInfo.version) && normalizeVersion(diskInfo.version) !== normalizeVersion(version),
      downloadedAt: Number(row && row.downloaded_at) || 0
    };
  }
  if (idmMatch) {
    return {
      exists: true,
      path: text(idmMatch.record && (idmMatch.record.path || idmMatch.record.targetPath || idmMatch.record.fileName)),
      version,
      source: 'idm',
      stale: false,
      downloadedAt: Number(row && row.downloaded_at) || 0,
      note: 'IDM 历史中有记录，路径需人工确认'
    };
  }
  if (row && row.status === 'missing') {
    return { exists: false, path: '', version, source: 'stale-index', stale: false, downloadedAt: Number(row && row.downloaded_at) || 0 };
  }
  // A heartbeat so callers can tell the probe ran, without claiming existence.
  return { exists: false, path: '', version, source: 'none', stale: false, checkedAt: now };
}

module.exports = {
  text,
  driveRoot,
  sameDrive,
  isArchive,
  resourceKey,
  gameMatch,
  indexIdentity,
  indexRowScore,
  normalizeVersion,
  mergeVisit,
  dedupeIndex,
  compareManifest,
  duplicateVerdict
};
