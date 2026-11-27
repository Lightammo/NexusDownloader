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
  return get('SELECT * FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
    gameDomain, item.modId, item.fileId
  ]);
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

function candidatePaths(row, pingInfo) {
  const out = [];
  if (row && row.path) out.push(path.resolve(row.path));
  if (!pingInfo || !row || !row.filename) return out;
  const name = NexusCollection.sanitizeFilename(row.filename);
  if (!name) return out;
  if (pingInfo.downloadDir) out.push(path.resolve(pingInfo.downloadDir, name));
  return Array.from(new Set(out));
}

function locateFile(row, pingInfo) {
  for (const candidate of candidatePaths(row, pingInfo)) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return { path: candidate, size: stat.size, mtimeMs: stat.mtimeMs };
    } catch (_) {
      /* exact-path stat only: no directory walking */
    }
  }
  return null;
}

/** Called when the UI opens. Exact-path existence checks only, no full scan. */
async function verifyAll() {
  const rows = all('SELECT * FROM file_index');
  const info = await ping();
  let checked = 0;
  let missing = 0;
  for (const row of rows) {
    const found = locateFile(row, info);
    checked += 1;
    if (found) {
      if (row.status !== 'present' || found.path !== row.path || found.size !== Number(row.size)) {
        run(
          `UPDATE file_index SET status = 'present', path = ?, size = ?, updated_at = ?
            WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
          [found.path, found.size, Date.now(), row.game_domain, row.mod_id, row.file_id]
        );
      }
    } else if (row.status !== 'missing') {
      missing += 1;
      run(
        `UPDATE file_index SET status = 'missing', updated_at = ?
          WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
        [Date.now(), row.game_domain, row.mod_id, row.file_id]
      );
    }
  }
  return { ok: true, checked, missing, bridgeConnected: !!info };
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
    if (Number(row.downloaded_at) < cutoff) {
      run(
        `UPDATE file_index SET status = 'missing', updated_at = ?
          WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
        [Date.now(), row.game_domain, row.mod_id, row.file_id]
      );
      timedOut.push({ gameDomain: row.game_domain, modId: row.mod_id, fileId: row.file_id });
      continue;
    }
    const found = locateFile(row, info);
    if (!found) continue;
    const at = Math.max(Number(row.downloaded_at) || 0, Math.round(found.mtimeMs));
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

function collectionFromPath(full, downloadDir) {
  const rel = path.relative(downloadDir, full);
  const segments = rel.split(/[\\/]/);
  // archives directly under Collections\ are loose files, not a collection
  if (segments.length > 2 && segments[0] && segments[0].toLowerCase() === 'collections' && segments[1]) return segments[1];
  return '';
}

/** Import existing archives from the configured download directory only. */
async function importLocal() {
  const info = await ping();
  const downloadDir = core.text(info && info.downloadDir);
  if (!downloadDir || !fs.existsSync(downloadDir)) {
    return { ok: false, error: '桥接未提供可访问的下载目录', scanned: 0, added: 0, updated: 0 };
  }
  const root = path.resolve(downloadDir);
  const history = await bridge.idmHistory(false);
  const records = Array.isArray(history.data && history.data.records) ? history.data.records : [];

  // An imported Collection revision gives authoritative modId/fileId values.
  // Without them, filename parsing can collide between two files of one mod.
  const officialByFilename = new Map();
  for (const row of all(`SELECT mod_id, file_id, filename, mod_name, author, version, game_domain, page_url
                           FROM collection_files WHERE filename <> ''`)) {
    const key = NexusCollection.sanitizeFilename(row.filename).toLowerCase();
    if (key && !officialByFilename.has(key)) officialByFilename.set(key, row);
  }
  const occupied = new Map();
  for (const row of all('SELECT game_domain, mod_id, file_id, filename, path FROM file_index')) {
    occupied.set(core.resourceKey(row.game_domain, row.mod_id, row.file_id), row);
  }

  const found = [];
  const walk = (dir, depth) => {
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
        walk(full, depth + 1);
      } else if (entry.isFile() && /\.(zip|7z|rar)$/i.test(entry.name)) {
        try {
          const stat = fs.statSync(full);
          if (stat.isFile()) found.push({ full, name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
        } catch (_) {
          /* unreadable file: skip, never fatal */
        }
      }
    }
  };
  walk(root, 0);

  let added = 0;
  let updated = 0;
  let linkedToIdm = 0;
  let collisionAvoided = 0;
  const now = Date.now();
  for (const file of found) {
    const parsed = parseArchiveName(file.name);
    const match = NexusCollection.matchIdmRecord({ uri: file.name, fileName: file.name }, records);
    const record = match && match.record;
    if (record) linkedToIdm += 1;
    const url = String((record && record.url) || '');
    const cdnMod = (url.match(/nexus-cdn\.com\/\d+\/(\d+)\//i) || [])[1] || '';
    const pageMod = (url.match(/nexusmods\.com\/[^/]+\/mods\/(\d+)/i) || [])[1] || '';
    const hash = localHash(file.name);
    const localKey = 'local:' + hash;
    const official = officialByFilename.get(NexusCollection.sanitizeFilename(file.name).toLowerCase());
    let modId = core.text(official && official.mod_id) || parsed.modId || cdnMod || pageMod || localKey;
    let fileId = core.text(official && official.file_id) || parsed.fileId || hash;
    // Evidence only: a manifest row, a real IDM/Nexus URL, or nothing.
    // Never guess "skyrim" for an unknown game (that is how the old rows got
    // a wrong page URL and no usable game key).
    const gameDomain = core.text(official && official.game_domain).toLowerCase() ||
      ((url.match(/nexusmods\.com\/([^/]+)\/mods\//i) || [])[1] || '').toLowerCase();
    const key = core.resourceKey(gameDomain, modId, fileId);
    const clash = occupied.get(key);
    if (clash && clash.filename !== file.name) {
      fileId = fileId + '-' + hash.slice(0, 8);
      collisionAvoided += 1;
    }
    const finalKey = core.resourceKey(gameDomain, modId, fileId);
    const page = core.text(official && official.page_url) ||
      (/nexusmods\.com\/[^/]+\/mods\//i.test(url) ? url :
        (gameDomain && modId !== localKey
          ? 'https://www.nexusmods.com/' + gameDomain + '/mods/' + modId + '?tab=files&file_id=' + fileId
          : ''));
    const downloadedAt = (record && Date.parse(record.dateAdded)) || Math.round(file.mtimeMs) || now;
    const exists = find(modId, fileId, gameDomain);
    run(
      `INSERT INTO file_index
        (game_domain, mod_id, file_id, filename, size, mod_page, mod_name, author, version,
         downloaded_at, path, status, updated_at, official_mod_id, official_file_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'present', ?, ?, ?)
       ON CONFLICT(game_domain, mod_id, file_id) DO UPDATE SET
         path = excluded.path,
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
        downloadedAt, file.full, now,
        core.text(official && official.mod_id), core.text(official && official.file_id)]
    );
    occupied.set(finalKey, { game_domain: gameDomain, mod_id: modId, file_id: fileId, filename: file.name, path: file.full });

    // A folder under Collections\ is a tag, not an ownership column.
    const folder = collectionFromPath(file.full, root);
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
    if (exists) updated += 1;
    else added += 1;
  }
  const dedupe = canonicalizeIndex();
  return {
    ok: true,
    scanned: found.length,
    added,
    updated,
    linkedToIdm,
    collisionAvoided,
    recordCount: records.length,
    dir: root,
    truncated: found.length >= IMPORT_MAX_FILES,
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
  checkDuplicate
};
