'use strict';

/**
 * File index + dedupe lookup. Identity is (game_domain, mod_id, file_id):
 * a mod id only means something inside one game.
 *
 * Reuses the existing bridge read endpoints and collection-utils.matchIdmRecord;
 * it never implements a second dedupe rule for the download path.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config.js');
const { all, get, run } = require('../db.js');
const bridge = require('../lib/bridge-client.js');
const core = require('../lib/core.js');
const links = require('../lib/links.js');
const NexusCollection = require('../../extension/lib/collection-utils.js');

let pingCache = { at: 0, value: null };

async function ping(force) {
  const now = Date.now();
  if (!force && pingCache.value && now - pingCache.at < 30000) return pingCache.value;
  const result = await bridge.ping();
  pingCache.value = result.ok ? result.data : null;
  pingCache.at = now;
  return pingCache.value;
}

function normalizeInput(input) {
  const modId = core.text(input && (input.modId || input.mod_id));
  const fileId = core.text(input && (input.fileId || input.file_id));
  if (!modId || !fileId) throw new Error('modId 和 fileId 必填');
  return {
    modId,
    fileId,
    gameDomain: core.text(input && (input.gameDomain || input.game_domain || input.game)).toLowerCase(),
    filename: core.text(input && (input.filename || input.fileName || input.name)),
    size: Number(input && input.size) || 0,
    modPage: core.text(input && (input.modPage || input.mod_page || input.url)),
    modName: core.text(input && (input.modName || input.mod_name)),
    author: core.text(input && input.author),
    version: core.text(input && input.version),
    downloadedAt: Number(input && (input.downloadedAt || input.downloaded_at)) || Date.now(),
    filePath: core.text(input && (input.path || input.filePath)),
    status: core.text(input && input.status) || 'present'
  };
}

function upsert(input) {
  const item = normalizeInput(input);
  const now = Date.now();
  let gameDomain = item.gameDomain;
  // A caller without a game (older extension build) must not fork the row.
  if (!gameDomain) {
    const existing = all('SELECT game_domain FROM file_index WHERE mod_id = ? AND file_id = ?', [item.modId, item.fileId]);
    if (existing.length === 1) gameDomain = core.text(existing[0].game_domain);
  }
  run(
    `INSERT INTO file_index
      (game_domain, mod_id, file_id, filename, size, mod_page, mod_name, author, version,
       downloaded_at, path, status, updated_at, official_mod_id, official_file_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '')
     ON CONFLICT(game_domain, mod_id, file_id) DO UPDATE SET
       filename = CASE WHEN excluded.filename <> '' THEN excluded.filename ELSE file_index.filename END,
       size = CASE WHEN excluded.size > 0 THEN excluded.size ELSE file_index.size END,
       mod_page = CASE WHEN excluded.mod_page <> '' THEN excluded.mod_page ELSE file_index.mod_page END,
       mod_name = CASE WHEN excluded.mod_name <> '' THEN excluded.mod_name ELSE file_index.mod_name END,
       author = CASE WHEN excluded.author <> '' THEN excluded.author ELSE file_index.author END,
       version = CASE WHEN excluded.version <> '' THEN excluded.version ELSE file_index.version END,
       downloaded_at = CASE WHEN excluded.downloaded_at > 0 THEN excluded.downloaded_at ELSE file_index.downloaded_at END,
       path = CASE WHEN excluded.path <> '' THEN excluded.path ELSE file_index.path END,
       status = excluded.status, updated_at = excluded.updated_at`,
    [
      gameDomain, item.modId, item.fileId, item.filename, item.size, item.modPage, item.modName,
      item.author, item.version, item.downloadedAt, item.filePath, item.status, now
    ]
  );
  const row = get('SELECT * FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
    gameDomain, item.modId, item.fileId
  ]);
  if (row && row.path) addLocation(row.game_domain, row.mod_id, row.file_id, { path: row.path, size: row.size });
  return row;
}

/**
 * Game-scoped lookup with a compatibility fallback to rows whose game is still
 * unknown (''): those predate the v2 migration and must not be lost.
 */
function find(modId, fileId, gameDomain) {
  const id = core.text(modId);
  const file = core.text(fileId);
  const game = core.text(gameDomain).toLowerCase();
  if (game) {
    const exact = get('SELECT * FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [game, id, file]);
    if (exact) return exact;
    const blank = get("SELECT * FROM file_index WHERE game_domain = '' AND mod_id = ? AND file_id = ?", [id, file]);
    if (blank) return blank;
  } else {
    const rows = all('SELECT * FROM file_index WHERE mod_id = ? AND file_id = ? LIMIT 2', [id, file]);
    if (rows.length === 1) return rows[0];
  }

  const alias = game
    ? (get('SELECT * FROM file_aliases WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [game, id, file]) ||
       get("SELECT * FROM file_aliases WHERE game_domain = '' AND mod_id = ? AND file_id = ?", [id, file]))
    : get('SELECT * FROM file_aliases WHERE mod_id = ? AND file_id = ? LIMIT 1', [id, file]);
  if (!alias) return null;
  return get('SELECT * FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
    core.text(alias.canonical_game_domain),
    core.text(alias.canonical_mod_id),
    core.text(alias.canonical_file_id)
  ]) || null;
}

function locationsOf(gameDomain, modId, fileId) {
  return all(
    'SELECT * FROM file_locations WHERE game_domain = ? AND mod_id = ? AND file_id = ? ORDER BY updated_at DESC, path ASC',
    [core.text(gameDomain).toLowerCase(), core.text(modId), core.text(fileId)]
  );
}

/** Move one logical file to a newly proven game. Related rows move with it. */
function assignGame(gameDomain, modId, fileId, fromGame) {
  const to = core.text(gameDomain).toLowerCase();
  const from = core.text(fromGame).toLowerCase();
  const mod = core.text(modId);
  const file = core.text(fileId);
  if (!to || to === from || !mod || !file) return false;
  const row = get('SELECT * FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [from, mod, file]);
  if (!row) return false;
  const conflict = get('SELECT 1 AS hit FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [to, mod, file]);
  if (conflict) return false;
  const now = Date.now();
  run('UPDATE file_index SET game_domain = ?, updated_at = ? WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
    to, now, from, mod, file
  ]);
  for (const table of ['file_locations', 'file_tasks', 'collection_file_links']) {
    run(
      `UPDATE OR IGNORE ${table} SET game_domain = ? WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
      [to, from, mod, file]
    );
    run(`DELETE FROM ${table} WHERE game_domain = ? AND mod_id = ? AND file_id = ?`, [from, mod, file]);
  }
  run('UPDATE file_aliases SET game_domain = ? WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
    to, from, mod, file
  ]);
  run(
    `UPDATE file_aliases SET canonical_game_domain = ?
      WHERE canonical_game_domain = ? AND canonical_mod_id = ? AND canonical_file_id = ?`,
    [to, from, mod, file]
  );
  return true;
}

/** Move files whose game is still unknown once cached metadata proves it.
 *  Only a single, unambiguous (modId -> game) pair is used; never guesses. */
function backfillGamesFromMeta() {
  const rows = all("SELECT mod_id, file_id FROM file_index WHERE game_domain = '' AND mod_id GLOB '[0-9]*'");
  let moved = 0;
  for (const row of rows) {
    const metas = all(
      "SELECT DISTINCT game_domain FROM mod_meta WHERE mod_id = ? AND game_id <> '' AND game_domain <> ''",
      [row.mod_id]
    );
    if (metas.length !== 1) continue;
    if (assignGame(core.text(metas[0].game_domain), row.mod_id, row.file_id, '')) moved += 1;
  }
  return { ok: true, moved };
}

function addLocation(gameDomain, modId, fileId, location) {
  const full = core.text(location && location.path);
  if (!full) return null;
  const resolved = path.resolve(full);
  const now = Date.now();
  run(
    `INSERT INTO file_locations (game_domain, mod_id, file_id, path, size, mtime, added_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(game_domain, mod_id, file_id, path) DO UPDATE SET
       size = excluded.size, mtime = excluded.mtime, updated_at = excluded.updated_at`,
    [core.text(gameDomain).toLowerCase(), core.text(modId), core.text(fileId), resolved,
      Number(location && location.size) || 0, Number(location && location.mtime) || 0, now, now]
  );
  return resolved;
}

function candidatePaths(row, pingInfo) {
  const out = [];
  if (row) {
    for (const location of locationsOf(row.game_domain, row.mod_id, row.file_id)) {
      if (location.path) out.push(path.resolve(location.path));
    }
  }
  if (row && row.path) out.push(path.resolve(row.path));
  if (row && row.status === 'pending') {
    // Collection targets live below a subfolder. An expected path is not yet a physical copy.
    const attempt = get(
      "SELECT target,stage,status,expected FROM download_attempts WHERE game_domain=? AND mod_id=? AND file_id=? AND status IN ('dispatched','landed') ORDER BY created_at DESC LIMIT 1",
      [row.game_domain, row.mod_id, row.file_id]);
    if (attempt && attempt.status === 'dispatched' && (attempt.stage || attempt.expected)) return [];
    // Legacy attempts without a known size use the exact reported destination.
    if (attempt && attempt.target) return [attempt.target];
  }
  if (!pingInfo || !row || !row.filename) return Array.from(new Set(out));
  const name = NexusCollection.sanitizeFilename(row.filename);
  if (!name) return Array.from(new Set(out));
  if (pingInfo.downloadDir) out.push(path.resolve(pingInfo.downloadDir, name));
  // Older bridges placed even loose downloads directly under collectionRoot.
  if (pingInfo.collectionRoot) out.push(path.resolve(pingInfo.collectionRoot, name));
  return Array.from(new Set(out));
}

function locateFile(row, pingInfo) {
  const found = locateAll(row, pingInfo);
  return found.length ? found[0] : null;
}

/** Every physical copy that still exists for this logical file. */
function locateAll(row, pingInfo) {
  const found = [];
  for (const candidate of candidatePaths(row, pingInfo)) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) found.push({ path: candidate, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch (_) {
      /* exact-path stat only: no directory walking */
    }
  }
  return found;
}

/** Called when the UI opens. Exact-path existence checks only, no full scan. */
async function verifyAll() {
  const rows = all('SELECT * FROM file_index');
  const info = await ping();
  let checked = 0;
  let missing = 0;
  let copies = 0;
  let lastYield = Date.now();
  for (const row of rows) {
    // Stat calls and small DB writes are synchronous; yield on a time budget so
    // a request that arrives while the panel is verifying is delayed by tens of
    // milliseconds instead of waiting behind the whole index.
    if (Date.now() - lastYield > 40) {
      await new Promise((resolve) => setImmediate(resolve));
      lastYield = Date.now();
    }
    const found = locateAll(row, info);
    checked += 1;
    if (found.length) {
      copies += found.length;
      for (const file of found) {
        addLocation(row.game_domain, row.mod_id, row.file_id, file);
      }
      const primary = found.find((file) => file.path.toLowerCase() === core.text(row.path).toLowerCase()) || found[0];
      if (row.status !== 'present' || primary.path !== row.path || primary.size !== Number(row.size)) {
        run(
          `UPDATE file_index SET status = 'present', path = ?, size = ?, updated_at = ?
            WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
          [primary.path, primary.size, Date.now(), row.game_domain, row.mod_id, row.file_id]
        );
      }
    } else if (row.status !== 'missing' && row.status !== 'pending') {
      missing += 1;
      run(
        `UPDATE file_index SET status = 'missing', updated_at = ?
          WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
        [Date.now(), row.game_domain, row.mod_id, row.file_id]
      );
    }
  }
  return { ok: true, checked, missing, copies, bridgeConnected: !!info };
}

/** Called by the router's bounded completion poll, not by a filesystem watcher. */
async function pollPending() {
  const rows = all("SELECT * FROM file_index WHERE status = 'pending'");
  if (!rows.length) return { checked: 0, completed: 0, landed: [], timedOut: [] };
  const info = await ping();
  const cutoff = Date.now() - config.COMPLETION_MAX_AGE_MS;
  const landed = [];
  const timedOut = [];
  for (const row of rows) {
    const found = locateFile(row, info);
    if (!found && Number(row.downloaded_at) < cutoff) {
      run(
        `UPDATE file_index SET status = 'missing', updated_at = ?
          WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
        [Date.now(), row.game_domain, row.mod_id, row.file_id]
      );
      timedOut.push({ gameDomain: row.game_domain, modId: row.mod_id, fileId: row.file_id });
      continue;
    }
    if (!found) continue;
    const at = Math.max(Number(row.downloaded_at) || 0, Math.round(found.mtimeMs));
    addLocation(row.game_domain, row.mod_id, row.file_id, found);
    run(
      `UPDATE file_index SET status = 'present', path = ?, size = ?, downloaded_at = ?, updated_at = ?
        WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
      [found.path, found.size, at, Date.now(), row.game_domain, row.mod_id, row.file_id]
    );
    landed.push({ gameDomain: row.game_domain, modId: row.mod_id, fileId: row.file_id, at });
  }
  return { checked: rows.length, completed: landed.length, landed, timedOut };
}

/** Read existing IDM records and reconcile paths/timestamps for known keys. */
async function syncFromIdmHistory(force) {
  const history = await bridge.idmHistory(!!force);
  const info = await ping();
  const records = Array.isArray(history.data && history.data.records) ? history.data.records : [];
  const rows = all('SELECT * FROM file_index');
  let updated = 0;
  for (const row of rows) {
    const item = {
      uri: row.filename,
      fileName: row.filename,
      key: core.resourceKey(row.game_domain, row.mod_id, row.file_id)
    };
    const match = NexusCollection.matchIdmRecord(item, records);
    if (!match) continue;
    const found = locateFile(row, info);
    if (!found && row.status === 'pending') continue;
    const downloadedAt = Date.parse(match.record.dateAdded) || Number(row.downloaded_at) || Date.now();
    run(
      `UPDATE file_index SET status = ?, path = ?, size = ?, downloaded_at = ?, updated_at = ?
        WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
      [
        found ? 'present' : 'missing',
        found ? found.path : row.path,
        found ? found.size : Number(row.size) || 0,
        downloadedAt,
        Date.now(),
        row.game_domain,
        row.mod_id,
        row.file_id
      ]
    );
    if (found) addLocation(row.game_domain, row.mod_id, row.file_id, found);
    updated += 1;
  }
  return { ok: true, updated, recordCount: records.length, bridgeConnected: history.connected };
}

/**
 * @param {string} query free text
 * @param {string} collection collection id (tag filter, optional)
 * @param {string|null} gameDomain exact game filter; null = all games
 * @param {string} status present|pending|missing (optional)
 */
function list(query, collection, gameDomain, status) {
  let rows = deduped();
  if (gameDomain !== null && gameDomain !== undefined) {
    const game = core.text(gameDomain).toLowerCase();
    rows = rows.filter((row) => core.text(row.game_domain).toLowerCase() === game);
  }
  const wanted = core.text(status).toLowerCase();
  if (wanted) rows = rows.filter((row) => core.text(row.status) === wanted);

  const collectionId = core.text(collection);
  if (collectionId) {
    const keys = new Set(links.linksOfCollection(collectionId)
      .map((link) => core.resourceKey(link.game_domain, link.mod_id, link.file_id)));
    rows = rows.filter((row) => keys.has(core.resourceKey(row.game_domain, row.mod_id, row.file_id)));
  }

  const q = core.text(query).toLowerCase();
  if (!q) return rows;
  return rows.filter((row) => [row.filename, row.mod_name, row.game_domain, row.path, row.mod_id]
    .some((field) => core.text(field).toLowerCase().includes(q)));
}

function deduped() {
  return core.dedupeIndex(all('SELECT * FROM file_index'));
}

/**
 * Batch presence check for the extension's collection preflight.
 * The extension only knows numeric game ids, so they are mapped through the
 * collection/mod metadata the router already cached; an unresolvable game still
 * gets a chance via the exact archive name.
 */
async function lookupMany(items) {
  const list = Array.isArray(items) ? items.slice(0, 500) : [];
  const info = list.length ? await ping() : null;
  const found = {};
  for (const item of list) {
    const raw = core.text(item && item.key);
    const parts = raw.split(':');
    const gameId = core.text(item && item.gameId) || core.text(parts[0]);
    const modId = core.text(item && item.modId) || core.text(parts[1]);
    const fileId = core.text(item && item.fileId) || core.text(parts[2]);
    const filename = core.text(item && (item.filename || item.uri));
    let domain = '';
    if (gameId && gameId !== '0') {
      const meta = get("SELECT game_domain FROM collection_files WHERE game_id = ? AND game_domain <> '' LIMIT 1", [gameId]) ||
        get("SELECT game_domain FROM mod_meta WHERE game_id = ? AND game_domain <> '' LIMIT 1", [gameId]);
      domain = core.text(meta && meta.game_domain).toLowerCase();
    }
    let row = null;
    if (modId && fileId && modId !== '0') {
      row = domain
        ? get('SELECT * FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [domain, modId, fileId])
        : get('SELECT * FROM file_index WHERE mod_id = ? AND file_id = ? LIMIT 1', [modId, fileId]);
    }
    if (!row && filename) {
      row = get('SELECT * FROM file_index WHERE filename = ? COLLATE NOCASE LIMIT 1', [filename]);
    }
    if (!row) {
      found[raw] = { present: false };
      continue;
    }
    const file = locateFile(row, info);
    found[raw] = {
      present: !!file,
      path: file ? file.path : '',
      size: file ? file.size : 0,
      status: core.text(row.status),
      modName: core.text(row.mod_name)
    };
  }
  return { ok: true, checked: list.length, found };
}

/** Fast dedupe query. Index hit returns without any network round-trip. */
async function checkDuplicate(input) {
  const modId = core.text(input && (input.modId || input.mod_id));
  const fileId = core.text(input && (input.fileId || input.file_id));
  if (!modId || !fileId) return { ok: false, error: 'modId 和 fileId 必填' };
  const gameDomain = core.text(input && (input.gameDomain || input.game_domain || input.game)).toLowerCase();

  const row = find(modId, fileId, gameDomain);
  const filename = core.text(input && (input.filename || input.fileName)) || (row && row.filename) || '';

  // Fast path: indexed file that still exists on disk. No bridge call at all.
  if (row) {
    const info = await ping();
    const found = locateFile(row, info);
    if (found) {
      const incomingVersion = core.text(input && input.version);
      const localVersion = core.text(row.version);
      return {
        ok: true,
        exists: true,
        path: found.path,
        version: localVersion,
        gameDomain: row.game_domain,
        source: 'index',
        stale: !!incomingVersion && !!localVersion &&
          core.normalizeVersion(incomingVersion) !== core.normalizeVersion(localVersion),
        downloadedAt: Number(row.downloaded_at) || 0
      };
    }
  }

  const info = await ping();
  const clean = filename ? NexusCollection.sanitizeFilename(filename) : '';
  const probe = info && clean ? bridge.check([clean], '') : { ok: false, data: {} };
  const history = clean ? bridge.idmHistory(false) : Promise.resolve({ ok: false, data: {} });
  const [probeResult, historyResult] = await Promise.all([probe, history]);

  let diskInfo = { exists: false, path: '', ownPathExists: false, version: '' };
  if (probeResult.ok && probeResult.data.files) {
    const entry = probeResult.data.files[clean] || {};
    diskInfo = {
      exists: !!entry.exists,
      path: entry.exists ? path.join(core.text(probeResult.data.dir), clean) : '',
      dir: core.text(probeResult.data.dir),
      ownPathExists: false
    };
  }
  if (row) {
    const found = locateFile(row, info);
    if (found) {
      diskInfo.ownPathExists = true;
      if (!diskInfo.path) {
        diskInfo.path = found.path;
        diskInfo.exists = true;
      }
    }
  }

  const records = Array.isArray(historyResult.data && historyResult.data.records) ? historyResult.data.records : [];
  const idmMatch = clean
    ? NexusCollection.matchIdmRecord(
      { uri: clean, fileName: clean, key: core.resourceKey(gameDomain, modId, fileId) },
      records
    )
    : null;

  return Object.assign({ ok: true, gameDomain }, core.duplicateVerdict(row, diskInfo, idmMatch, Date.now()));
}

// ---------------------------------------------------------------------------
// Bounded import of the configured download directory.
// This is NOT a full-disk scan: only the bridge's downloadDir tree is walked,
// with a hard depth/file cap. No existing download or dedupe module is changed.
// ---------------------------------------------------------------------------

const IMPORT_MAX_FILES = 2000;
const IMPORT_MAX_DEPTH = 4;

function parseArchiveName(filename) {
  const base = String(filename || '').replace(/\.(zip|7z|rar)$/i, '');
  const parts = base.split('-');
  if (/^\d{9,10}$/.test(parts[parts.length - 1] || '')) parts.pop();
  // Nexus archive names: <title>-<modId>-<fileId>-<version>-<timestamp>.
  // Walk the numeric run left of the timestamp; modId is its leftmost segment,
  // but a single-digit/0 segment is usually a version, so keep walking left
  // until a real (>=2 digit) mod id is found. This prevents titles like
  // "...-1670-1-1-1-<ts>" from collapsing to modId 1.
  const digits = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (/^\d{1,7}$/.test(part) || /^v\d+(?:\.\d+)*$/i.test(part)) digits.push({ value: part, index: i });
    else break;
  }
  let modEntry = null;
  for (let i = digits.length - 1; i >= 0; i--) {
    if (/^\d{2,7}$/.test(digits[i].value)) { modEntry = digits[i]; break; }
  }
  if (!modEntry && digits.length === 1 && /^\d{1,7}$/.test(digits[0].value)) modEntry = digits[0];
  if (!modEntry) return { modId: '', fileId: '', version: '', name: base };
  const modIdx = modEntry.index;
  const tail = parts.slice(modIdx + 1);
  const fileId = tail.find((part) => /^\d{1,7}$/.test(part)) || '';
  const version = tail.find((part) => part !== fileId && /^v?\d/.test(part)) || '';
  return {
    modId: modEntry.value,
    fileId,
    version: version.replace(/^v/i, ''),
    name: parts.slice(0, modIdx).join('-').trim() || base
  };
}

function localHash(filename) {
  return crypto.createHash('sha1').update(String(filename || '')).digest('hex').slice(0, 16);
}

function collectionFromPath(full, root, collectionRoot) {
  const roots = [];
  if (collectionRoot) roots.push({ dir: collectionRoot, direct: true });
  if (root) roots.push({ dir: root, direct: false });
  for (const entry of roots) {
    const rel = path.relative(entry.dir, full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const segments = rel.split(/[\\/]/).filter(Boolean);
    if (segments.length >= 2) {
      if (entry.direct) return segments[0];
      // downloads\Collections\<name>\<archive> — but a loose file directly
      // under Collections\ is not a collection.
      if (segments[0].toLowerCase() === 'collections' && segments.length >= 3) return segments[1];
    }
  }
  return '';
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function scanRoots(roots) {
  const found = [];
  const seen = new Set();
  const walk = (dir, depth, collectionRoot) => {
    if (depth > IMPORT_MAX_DEPTH || found.length >= IMPORT_MAX_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (found.length >= IMPORT_MAX_FILES) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1, collectionRoot);
      } else if (entry.isFile() && /\.(zip|7z|rar)$/i.test(entry.name)) {
        const key = full.toLowerCase();
        if (seen.has(key)) continue;
        try {
          const stat = fs.statSync(full);
          if (!stat.isFile()) continue;
          seen.add(key);
          found.push({ full, name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs, collectionRoot });
        } catch (_) {
          /* unreadable file: skip, never fatal */
        }
      }
    }
  };
  for (const root of roots) walk(root.dir, 0, root.collectionRoot || '');
  return found;
}

function knownGameDomains() {
  const map = new Map();
  for (const row of all("SELECT game_id, game_domain FROM collection_files WHERE game_id <> '' AND game_domain <> ''")) {
    map.set(core.text(row.game_id), core.text(row.game_domain).toLowerCase());
  }
  for (const row of all("SELECT game_id, game_domain FROM mod_meta WHERE game_id <> '' AND game_domain <> ''")) {
    const key = core.text(row.game_id);
    if (!map.has(key)) map.set(key, core.text(row.game_domain).toLowerCase());
  }
  // Games learned from a Collection (even before any mod metadata exists).
  for (const row of all("SELECT game_id, game_domain FROM game_meta WHERE game_id <> '' AND game_domain <> ''")) {
    const key = core.text(row.game_id);
    if (!map.has(key)) map.set(key, core.text(row.game_domain).toLowerCase());
  }
  return map;
}

/**
 * Resolve one archive on disk into a logical file. The identity priority is:
 * Collection manifest (official ids + game) > IDM record URL (CDN gameId or
 * page domain) > parsed filename > local hash. It never guesses a game.
 */
function resolveArchive(file, options) {
  const parsed = parseArchiveName(file.name);
  const match = NexusCollection.matchIdmRecord({ uri: file.name, fileName: file.name }, options.records);
  const record = match && match.record;
  const url = String((record && record.url) || '');
  const cdnGameId = (url.match(/nexus-cdn\.com\/(\d+)\//i) || [])[1] || '';
  const cdnMod = (url.match(/nexus-cdn\.com\/\d+\/(\d+)\//i) || [])[1] || '';
  const pageMod = (url.match(/nexusmods\.com\/[^/]+\/mods\/(\d+)/i) || [])[1] || '';
  const pageDomain = ((url.match(/nexusmods\.com\/([^/]+)\/mods\//i) || [])[1] || '').toLowerCase();
  const hash = localHash(file.name);
  const official = options.officialByFilename.get(NexusCollection.sanitizeFilename(file.name).toLowerCase());

  let modId = core.text(official && official.mod_id) || parsed.modId || cdnMod || pageMod || ('local:' + hash);
  let fileId = core.text(official && official.file_id) || parsed.fileId || hash;
  const gameDomain = core.text(official && official.game_domain).toLowerCase() ||
    pageDomain ||
    options.gameDomains.get(cdnGameId) ||
    '';
  return { parsed, record, modId, fileId, gameDomain, hash, official, recordUrl: url };
}

/**
 * Adopt existing archives into the library. Exported for tests; the caller
 * passes already-scanned files so the same code can be exercised without the
 * bridge. One logical file may have several physical copies (file_locations);
 * each containing collection folder becomes a tag.
 */
function adoptFiles(files, options) {
  const opts = options || {};
  const records = Array.isArray(opts.records) ? opts.records : [];
  const officialByFilename = new Map();
  for (const row of all(`SELECT mod_id, file_id, filename, mod_name, author, version, game_domain, page_url
                           FROM collection_files WHERE filename <> ''`)) {
    const key = NexusCollection.sanitizeFilename(row.filename).toLowerCase();
    if (key && !officialByFilename.has(key)) officialByFilename.set(key, row);
  }
  const context = { records, officialByFilename, gameDomains: knownGameDomains() };
  const occupied = new Map();
  for (const row of all('SELECT game_domain, mod_id, file_id, filename, path FROM file_index')) {
    occupied.set(core.resourceKey(row.game_domain, row.mod_id, row.file_id), row);
  }

  let added = 0;
  let updated = 0;
  let duplicates = 0;
  let linkedToIdm = 0;
  let collisionAvoided = 0;
  const now = Date.now();
  for (const file of files) {
    const resolved = resolveArchive(file, context);
    let { modId, fileId, gameDomain, parsed, record, official, hash } = resolved;
    if (record) linkedToIdm += 1;

    const key = core.resourceKey(gameDomain, modId, fileId);
    const clash = occupied.get(key);
    if (clash && clash.filename !== file.name) {
      fileId = fileId + '-' + hash.slice(0, 8);
      collisionAvoided += 1;
    }
    const finalKey = core.resourceKey(gameDomain, modId, fileId);
    const page = core.text(official && official.page_url) ||
      (/nexusmods\.com\/[^/]+\/mods\//i.test(resolved.recordUrl) ? resolved.recordUrl :
        (gameDomain && modId !== 'local:' + hash
          ? 'https://www.nexusmods.com/' + gameDomain + '/mods/' + modId + '?tab=files&file_id=' + fileId
          : ''));
    const downloadedAt = (record && Date.parse(record.dateAdded)) || Math.round(file.mtimeMs) || now;
    const exists = find(modId, fileId, gameDomain);
    const primaryPath = exists && exists.path && fs.existsSync(exists.path)
      ? exists.path
      : path.resolve(file.full);

    run(
      `INSERT INTO file_index
        (game_domain, mod_id, file_id, filename, size, mod_page, mod_name, author, version,
         downloaded_at, path, status, updated_at, official_mod_id, official_file_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'present', ?, ?, ?)
       ON CONFLICT(game_domain, mod_id, file_id) DO UPDATE SET
         path = CASE WHEN file_index.path = '' OR file_index.path = excluded.path
                     THEN excluded.path ELSE file_index.path END,
         size = CASE WHEN file_index.size = 0 THEN excluded.size ELSE file_index.size END,
         mod_page = CASE WHEN file_index.mod_page = '' THEN excluded.mod_page ELSE file_index.mod_page END,
         mod_name = CASE WHEN file_index.mod_name = '' THEN excluded.mod_name ELSE file_index.mod_name END,
         author = CASE WHEN file_index.author = '' THEN excluded.author ELSE file_index.author END,
         version = CASE WHEN file_index.version = '' THEN excluded.version ELSE file_index.version END,
         downloaded_at = CASE WHEN file_index.downloaded_at = 0 THEN excluded.downloaded_at ELSE file_index.downloaded_at END,
         official_mod_id = CASE WHEN excluded.official_mod_id <> '' THEN excluded.official_mod_id ELSE file_index.official_mod_id END,
         official_file_id = CASE WHEN excluded.official_file_id <> '' THEN excluded.official_file_id ELSE file_index.official_file_id END,
         status = 'present', updated_at = excluded.updated_at`,
      [gameDomain, modId, fileId, file.name, file.size, page,
        core.text(official && official.mod_name) || parsed.name,
        core.text(official && official.author),
        core.text(official && official.version) || parsed.version,
        downloadedAt, primaryPath, now,
        core.text(official && official.mod_id), core.text(official && official.file_id)]
    );
    addLocation(gameDomain, modId, fileId, {
      path: file.full, size: file.size, mtime: file.mtimeMs
    });
    // A renamed / moved archive replaces a primary path that no longer exists.
    if (exists && (!exists.path || !fs.existsSync(exists.path))) {
      run('UPDATE file_index SET path = ?, updated_at = ? WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
        primaryPath, now, gameDomain, modId, fileId
      ]);
    }
    occupied.set(finalKey, {
      game_domain: gameDomain, mod_id: modId, file_id: fileId, filename: file.name, path: file.full
    });

    const folder = collectionFromPath(file.full, file.root, file.collectionRoot);
    if (folder) {
      links.upsertLink({
        collectionId: folder,
        gameDomain,
        modId,
        fileId,
        revisionRequired: core.text(official && official.version),
        manifestVersion: core.text(official && official.version)
      });
    }
    if (exists) {
      updated += 1;
      if (exists.path && exists.path.toLowerCase() !== path.resolve(file.full).toLowerCase()) duplicates += 1;
    } else {
      added += 1;
    }
  }
  return { added, updated, duplicates, linkedToIdm, collisionAvoided };
}

/**
 * Derive collection tags from the real locations on disk. This repairs old
 * rows whose single collection column did not match the folder the archive
 * was actually stored in, and tags every physical copy of a file.
 */
async function locationCollectionTags() {
  const info = await ping();
  const root = core.text(info && info.downloadDir);
  if (!root) return [];
  const rootPath = path.resolve(root);
  const collectionRoot = core.text(info && info.collectionRoot)
    ? path.resolve(core.text(info.collectionRoot))
    : path.join(rootPath, 'Collections');
  const collectionPath = fs.existsSync(collectionRoot) ? collectionRoot : '';
  return all('SELECT game_domain, mod_id, file_id, path FROM file_locations')
    .map((row) => {
      const collectionId = collectionFromPath(row.path, rootPath, collectionPath);
      return collectionId ? {
        collectionId,
        gameDomain: row.game_domain,
        modId: row.mod_id,
        fileId: row.file_id
      } : null;
    })
    .filter(Boolean);
}

/** Import existing archives from the bridge's download + collection roots. */
let importPromise = null;
function importLocal() {
  if (importPromise) return importPromise;
  importPromise = importLocalOnce().finally(() => { importPromise = null; });
  return importPromise;
}

async function importLocalOnce() {
  const info = await ping();
  const downloadDir = core.text(info && info.downloadDir);
  if (!downloadDir || (!fs.existsSync(downloadDir) && !fs.existsSync(info.collectionRoot || ''))) {
    return { ok: false, error: '桥接未提供可访问的下载目录', scanned: 0, added: 0, updated: 0 };
  }
  const root = path.resolve(downloadDir);
  const collectionRoot = core.text(info && info.collectionRoot)
    ? path.resolve(core.text(info.collectionRoot))
    : path.join(root, 'Collections');
  const roots = [{ dir: root, collectionRoot: fs.existsSync(collectionRoot) ? collectionRoot : '' }];
  if (fs.existsSync(collectionRoot) && !isInside(root, collectionRoot)) {
    roots.push({ dir: collectionRoot, collectionRoot });
  }

  const files = scanRoots(roots).map((file) => Object.assign(file, { root }));
  const knownPaths = new Set();
  for (const row of all("SELECT path FROM file_index WHERE path <> ''")) knownPaths.add(String(row.path).toLowerCase());
  for (const row of all('SELECT path FROM file_locations')) knownPaths.add(String(row.path).toLowerCase());
  const pending = files.filter((file) => !knownPaths.has(path.resolve(file.full).toLowerCase()));

  // Nothing new on disk: skip the (slow) IDM history read entirely. This is
  // what makes startup adoption cheap after the first upgrade run.
  if (!pending.length) {
    return {
      ok: true, scanned: files.length, added: 0, updated: 0, duplicates: 0,
      linkedToIdm: 0, collisionAvoided: 0, recordCount: 0, dir: root,
      collectionRoot: fs.existsSync(collectionRoot) ? collectionRoot : '',
      unchanged: true, truncated: files.length >= IMPORT_MAX_FILES,
      dedupe: { ok: true, groups: 0, removed: 0, aliases: 0, renamed: 0 }
    };
  }

  const history = await bridge.idmHistory(false);
  const records = Array.isArray(history.data && history.data.records) ? history.data.records : [];
  const adopted = adoptFiles(pending, { records });
  const dedupe = canonicalizeIndex();
  return {
    ok: true,
    scanned: files.length,
    added: adopted.added,
    updated: adopted.updated,
    duplicates: adopted.duplicates,
    linkedToIdm: adopted.linkedToIdm,
    collisionAvoided: adopted.collisionAvoided,
    recordCount: records.length,
    dir: root,
    collectionRoot: fs.existsSync(collectionRoot) ? collectionRoot : '',
    truncated: files.length >= IMPORT_MAX_FILES,
    dedupe
  };
}

/**
 * Merge rows that describe the same archive (guessed id vs official id, or the
 * same path) into one row. Only file_index/file_aliases/link rows are touched;
 * source archives are never moved or deleted.
 */
function canonicalizeIndex() {
  const rows = all('SELECT * FROM file_index');
  const parent = new Map();
  const findSet = (key) => {
    const current = parent.get(key);
    if (current === undefined) {
      parent.set(key, key);
      return key;
    }
    if (current !== key) parent.set(key, findSet(current));
    return parent.get(key);
  };
  const union = (left, right) => {
    const a = findSet(left);
    const b = findSet(right);
    if (a !== b) parent.set(b, a);
  };
  const buckets = new Map();
  const linkIdentity = (identity, rowKey) => {
    if (!identity) return;
    const bucket = buckets.get(identity);
    if (bucket && bucket.length) union(bucket[0], rowKey);
    if (!bucket) buckets.set(identity, [rowKey]);
    else bucket.push(rowKey);
  };
  const physicalKey = (row) => {
    const value = core.text(row.path || row.filename).replace(/[\\/]+/g, '/').toLowerCase();
    return value ? 'physical:' + value : '';
  };
  const rowKey = (row) => core.resourceKey(row.game_domain, row.mod_id, row.file_id);

  for (const row of rows) {
    const key = rowKey(row);
    linkIdentity('pk:' + key, key);
    if (row.official_mod_id && row.official_file_id) {
      linkIdentity('official:' + core.resourceKey(row.game_domain, row.official_mod_id, row.official_file_id), key);
    }
    linkIdentity(physicalKey(row), key);
  }

  const groups = new Map();
  for (const row of rows) {
    const root = findSet(rowKey(row));
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(row);
  }

  const redirectAliases = (fromGame, fromMod, fromFile, toGame, toMod, toFile) => {
    run(
      `UPDATE file_aliases SET canonical_game_domain = ?, canonical_mod_id = ?, canonical_file_id = ?
        WHERE canonical_game_domain = ? AND canonical_mod_id = ? AND canonical_file_id = ?`,
      [toGame, toMod, toFile, fromGame, fromMod, fromFile]
    );
    run('UPDATE collection_files SET local_mod_id = ?, local_file_id = ? WHERE local_mod_id = ? AND local_file_id = ?', [
      toMod, toFile, fromMod, fromFile
    ]);
    run(
      `UPDATE OR IGNORE file_locations SET game_domain = ?, mod_id = ?, file_id = ?
        WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
      [toGame, toMod, toFile, fromGame, fromMod, fromFile]
    );
    run('DELETE FROM file_locations WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
      fromGame, fromMod, fromFile
    ]);
    run(
      `UPDATE OR IGNORE collection_file_links SET game_domain = ?, mod_id = ?, file_id = ?
        WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
      [toGame, toMod, toFile, fromGame, fromMod, fromFile]
    );
    run('DELETE FROM collection_file_links WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
      fromGame, fromMod, fromFile
    ]);
  };
  const addAlias = (fromGame, fromMod, fromFile, toGame, toMod, toFile) => {
    if (core.resourceKey(fromGame, fromMod, fromFile) === core.resourceKey(toGame, toMod, toFile)) return;
    run(
      `INSERT INTO file_aliases (game_domain, mod_id, file_id, canonical_game_domain, canonical_mod_id, canonical_file_id)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(game_domain, mod_id, file_id) DO UPDATE SET
         canonical_game_domain = excluded.canonical_game_domain,
         canonical_mod_id = excluded.canonical_mod_id,
         canonical_file_id = excluded.canonical_file_id`,
      [fromGame, fromMod, fromFile, toGame, toMod, toFile]
    );
  };

  let mergedGroups = 0;
  let removedRows = 0;
  let aliasesAdded = 0;
  let renamedRows = 0;

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    mergedGroups += 1;
    const sorted = group.slice().sort((a, b) => {
      const diff = core.indexRowScore(b) - core.indexRowScore(a);
      return diff || Number(b.updated_at || 0) - Number(a.updated_at || 0);
    });
    const keep = Object.assign({}, sorted[0]);
    for (const other of sorted.slice(1)) {
      for (const field of ['filename', 'mod_page', 'mod_name', 'author', 'version', 'path', 'official_mod_id', 'official_file_id', 'game_domain']) {
        if (!core.text(keep[field]) && core.text(other[field])) keep[field] = other[field];
      }
      if (!Number(keep.size) && Number(other.size)) keep.size = Number(other.size);
      if (!Number(keep.downloaded_at) && Number(other.downloaded_at)) keep.downloaded_at = Number(other.downloaded_at);
      if (core.text(other.status) === 'present') keep.status = 'present';
      keep.updated_at = Math.max(Number(keep.updated_at) || 0, Number(other.updated_at) || 0);
    }

    const targetGame = core.text(keep.game_domain);
    const targetMod = core.text(keep.official_mod_id) || core.text(keep.mod_id);
    const targetFile = core.text(keep.official_file_id) || core.text(keep.file_id);
    const targetKey = core.resourceKey(targetGame, targetMod, targetFile);

    for (const other of sorted.slice(1)) {
      addAlias(other.game_domain, other.mod_id, other.file_id, targetGame, targetMod, targetFile);
      aliasesAdded += 1;
      redirectAliases(other.game_domain, other.mod_id, other.file_id, targetGame, targetMod, targetFile);
      run('DELETE FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
        other.game_domain, other.mod_id, other.file_id
      ]);
      removedRows += 1;
    }

    const originalKey = rowKey(sorted[0]);
    run(
      `UPDATE file_index SET
         game_domain = ?, mod_id = ?, file_id = ?,
         filename = ?, size = ?, mod_page = ?, mod_name = ?, author = ?, version = ?,
         downloaded_at = ?, path = ?, status = ?, updated_at = ?,
         official_mod_id = ?, official_file_id = ?
       WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
      [targetGame, targetMod, targetFile,
        keep.filename, Number(keep.size) || 0, keep.mod_page, keep.mod_name, keep.author, keep.version,
        Number(keep.downloaded_at) || 0, keep.path, keep.status, Number(keep.updated_at) || 0,
        keep.official_mod_id, keep.official_file_id,
        sorted[0].game_domain, sorted[0].mod_id, sorted[0].file_id]
    );

    if (originalKey !== targetKey) {
      addAlias(sorted[0].game_domain, sorted[0].mod_id, sorted[0].file_id, targetGame, targetMod, targetFile);
      aliasesAdded += 1;
      redirectAliases(sorted[0].game_domain, sorted[0].mod_id, sorted[0].file_id, targetGame, targetMod, targetFile);
      renamedRows += 1;
    }
  }

  return { ok: true, groups: mergedGroups, removed: removedRows, aliases: aliasesAdded, renamed: renamedRows };
}

/** Remove index rows whose path points at a different archive that is already
 *  represented by a correct row. Files on disk are never touched. */
function pruneStaleRows() {
  const rows = all("SELECT game_domain, mod_id, file_id, filename, path FROM file_index WHERE path <> ''");
  let removed = 0;
  for (const row of rows) {
    const actual = NexusCollection.sanitizeFilename(path.basename(row.path)).toLowerCase();
    const expected = NexusCollection.sanitizeFilename(row.filename).toLowerCase();
    if (!actual || !expected || actual === expected) continue;
    const correct = rows.find((other) => {
      if (other === row) return false;
      const otherPath = NexusCollection.sanitizeFilename(path.basename(other.path)).toLowerCase();
      const otherName = NexusCollection.sanitizeFilename(other.filename).toLowerCase();
      return otherPath === expected && otherName === expected;
    });
    if (!correct) continue;
    run('DELETE FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
      row.game_domain, row.mod_id, row.file_id
    ]);
    run('DELETE FROM file_locations WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
      row.game_domain, row.mod_id, row.file_id
    ]);
    removed += 1;
  }
  return { ok: true, removed };
}

module.exports = {
  ping,
  upsert,
  find,
  locateFile,
  candidatePaths,
  verifyAll,
  pollPending,
  syncFromIdmHistory,
  importLocal,
  canonicalizeIndex,
  pruneStaleRows,
  list,
  deduped,
  checkDuplicate,
  lookupMany,
  locationsOf,
  addLocation,
  assignGame,
  backfillGamesFromMeta,
  adoptFiles,
  scanRoots,
  locationCollectionTags
};
