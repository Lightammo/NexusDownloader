'use strict';

/** File index + dedupe lookup. Reuses the existing bridge's read endpoints and
 *  collection-utils.matchIdmRecord; it never implements a second dedupe rule. */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config.js');
const { all, get, run } = require('../db.js');
const bridge = require('../lib/bridge-client.js');
const core = require('../lib/core.js');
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
    filename: core.text(input && (input.filename || input.fileName || input.name)),
    size: Number(input && input.size) || 0,
    modPage: core.text(input && (input.modPage || input.mod_page || input.url)),
    modName: core.text(input && (input.modName || input.mod_name)),
    game: core.text(input && (input.game || input.gameDomain)),
    author: core.text(input && input.author),
    version: core.text(input && input.version),
    downloadedAt: Number(input && (input.downloadedAt || input.downloaded_at)) || Date.now(),
    filePath: core.text(input && (input.path || input.filePath)),
    collection: core.text(input && (input.collection || input.collectionName)),
    status: core.text(input && input.status) || 'present'
  };
}

function upsert(input) {
  const item = normalizeInput(input);
  const now = Date.now();
  run(
    `INSERT INTO file_index
      (mod_id, file_id, filename, size, mod_page, mod_name, game, author, version,
       downloaded_at, path, collection, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(mod_id, file_id) DO UPDATE SET
       filename = excluded.filename, size = excluded.size, mod_page = excluded.mod_page,
       mod_name = excluded.mod_name, game = excluded.game, author = excluded.author,
       version = excluded.version, downloaded_at = excluded.downloaded_at,
       path = excluded.path, collection = excluded.collection,
       status = excluded.status, updated_at = excluded.updated_at`,
    [
      item.modId, item.fileId, item.filename, item.size, item.modPage, item.modName,
      item.game, item.author, item.version, item.downloadedAt, item.filePath,
      item.collection, item.status, now
    ]
  );
  return get('SELECT * FROM file_index WHERE mod_id = ? AND file_id = ?', [item.modId, item.fileId]);
}

function find(modId, fileId) {
  const id = core.text(modId);
  const file = core.text(fileId);
  const direct = get('SELECT * FROM file_index WHERE mod_id = ? AND file_id = ?', [id, file]);
  if (direct) return direct;
  const alias = get(
    'SELECT canonical_mod_id, canonical_file_id FROM file_aliases WHERE mod_id = ? AND file_id = ?',
    [id, file]
  );
  if (!alias) return null;
  return get('SELECT * FROM file_index WHERE mod_id = ? AND file_id = ?', [
    core.text(alias.canonical_mod_id), core.text(alias.canonical_file_id)
  ]) || null;
}

function candidatePaths(row, pingInfo) {
  const out = [];
  if (row && row.path) out.push(path.resolve(row.path));
  if (!pingInfo || !row || !row.filename) return out;
  const name = NexusCollection.sanitizeFilename(row.filename);
  if (!name) return out;
  if (pingInfo.downloadDir) out.push(path.resolve(pingInfo.downloadDir, name));
  if (row.collection && pingInfo.collectionRoot) {
    const subdir = path.join(pingInfo.collectionRoot, NexusCollection.sanitizeSegment(row.collection, 120));
    out.push(path.resolve(subdir, name));
  }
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
        run('UPDATE file_index SET status = ?, path = ?, size = ?, updated_at = ? WHERE mod_id = ? AND file_id = ?', [
          'present', found.path, found.size, Date.now(), row.mod_id, row.file_id
        ]);
      }
    } else if (row.status !== 'missing') {
      missing += 1;
      run('UPDATE file_index SET status = ?, updated_at = ? WHERE mod_id = ? AND file_id = ?', [
        'missing', Date.now(), row.mod_id, row.file_id
      ]);
    }
  }
  return { ok: true, checked, missing, bridgeConnected: !!info };
}

/** Called by the router's bounded completion poll, not by a filesystem watcher. */
async function pollPending() {
  const rows = all("SELECT * FROM file_index WHERE status = 'pending'");
  if (!rows.length) return { checked: 0, completed: 0 };
  const info = await ping();
  let completed = 0;
  const cutoff = Date.now() - config.COMPLETION_MAX_AGE_MS;
  for (const row of rows) {
    if (Number(row.downloaded_at) < cutoff) {
      run("UPDATE file_index SET status = 'missing', updated_at = ? WHERE mod_id = ? AND file_id = ?", [
        Date.now(), row.mod_id, row.file_id
      ]);
      continue;
    }
    const found = locateFile(row, info);
    if (found) {
      run("UPDATE file_index SET status = 'present', path = ?, size = ?, downloaded_at = ?, updated_at = ? WHERE mod_id = ? AND file_id = ?", [
        found.path, found.size, Math.max(Number(row.downloaded_at) || 0, Math.round(found.mtimeMs)), Date.now(), row.mod_id, row.file_id
      ]);
      completed += 1;
    }
  }
  return { checked: rows.length, completed };
}

/** Read existing IDM records and reconcile paths/timestamps for known keys. */
async function syncFromIdmHistory(force) {
  const history = await bridge.idmHistory(!!force);
  const info = await ping();
  const records = Array.isArray(history.data && history.data.records) ? history.data.records : [];
  const rows = all('SELECT * FROM file_index');
  let updated = 0;
  for (const row of rows) {
    const item = { uri: row.filename, fileName: row.filename, key: core.fileKey(row.mod_id, row.file_id) };
    const match = NexusCollection.matchIdmRecord(item, records);
    if (!match) continue;
    const found = locateFile(row, info);
    const downloadedAt = Date.parse(match.record.dateAdded) || Number(row.downloaded_at) || Date.now();
    run('UPDATE file_index SET status = ?, path = ?, size = ?, downloaded_at = ?, updated_at = ? WHERE mod_id = ? AND file_id = ?', [
      found ? 'present' : 'missing',
      found ? found.path : row.path,
      found ? found.size : Number(row.size) || 0,
      downloadedAt,
      Date.now(),
      row.mod_id,
      row.file_id
    ]);
    updated += 1;
  }
  return { ok: true, updated, recordCount: records.length, bridgeConnected: history.connected };
}

function list(query, collection) {
  const rows = deduped();
  const q = core.text(query).toLowerCase();
  const col = core.text(collection);
  return rows.filter((row) => {
    if (col && core.text(row.collection) !== col) return false;
    if (!q) return true;
    return [row.filename, row.mod_name, row.game, row.collection, row.path]
      .some((field) => core.text(field).toLowerCase().includes(q));
  });
}

function deduped() {
  return core.dedupeIndex(all('SELECT * FROM file_index'));
}

/** Collections seen in the index, so the filter works even before a manifest is imported. */
function collectionNames() {
  const rows = all("SELECT collection, COUNT(*) AS total FROM file_index WHERE collection <> '' GROUP BY collection ORDER BY collection");
  return rows.map((row) => ({ id: row.collection, name: row.collection, total: Number(row.total) || 0, source: 'index' }));
}

/** Fast dedupe query. Index hit returns without any network round-trip. */
async function checkDuplicate(input) {
  const modId = core.text(input && (input.modId || input.mod_id));
  const fileId = core.text(input && (input.fileId || input.file_id));
  if (!modId || !fileId) return { ok: false, error: 'modId 和 fileId 必填' };

  const row = find(modId, fileId);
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
        source: 'index',
        stale: !!incomingVersion && !!localVersion &&
          core.normalizeVersion(incomingVersion) !== core.normalizeVersion(localVersion),
        downloadedAt: Number(row.downloaded_at) || 0
      };
    }
  }

  const info = await ping();
  const probe = info && filename ? bridge.check([NexusCollection.sanitizeFilename(filename)], row ? row.collection : '') : { ok: false, data: {} };
  const history = filename ? bridge.idmHistory(false) : Promise.resolve({ ok: false, data: {} });
  const [probeResult, historyResult] = await Promise.all([probe, history]);

  let diskInfo = { exists: false, path: '', ownPathExists: false, version: '' };
  if (probeResult.ok && probeResult.data.files) {
    const entry = probeResult.data.files[NexusCollection.sanitizeFilename(filename)] || {};
    diskInfo = {
      exists: !!entry.exists,
      path: entry.exists ? path.join(core.text(probeResult.data.dir), NexusCollection.sanitizeFilename(filename)) : '',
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
  const idmMatch = filename ? NexusCollection.matchIdmRecord({ uri: filename, fileName: filename, key: core.fileKey(modId, fileId) }, records) : null;

  return Object.assign({ ok: true }, core.duplicateVerdict(row, diskInfo, idmMatch, Date.now()));
}

// ---------------------------------------------------------------------------
// Bounded import of the configured download directory.
// This is NOT a full-disk scan: only the bridge's downloadDir tree is walked,
// with a hard depth/file cap. No existing download or dedupe module is changed.
// ---------------------------------------------------------------------------

const IMPORT_MAX_FILES = 2000;
const IMPORT_MAX_DEPTH = 4;
const GAME_HINT_RE = /(monsterhunterwilds|monsterhunterworld|monsterhunterrise|skyrimspecialedition|skyrim|fallout4|fallout76|stardewvalley|cyberpunk2077|baldursgate3|eldenring)/i;

function parseArchiveName(filename) {
  const base = String(filename || '').replace(/\.(zip|7z|rar)$/i, '');
  const parts = base.split('-');
  let timestamp = 0;
  if (/^\d{9,10}$/.test(parts[parts.length - 1] || '')) timestamp = Number(parts.pop());
  // Nexus archive names: <title>-<modId>-<fileId>-<version>-<timestamp>.
  // Walk the numeric run left of the timestamp; modId is its leftmost segment,
  // but a single-digit/0 segment is usually a version, so keep walking left
  // until a real (>=2 digit) mod id is found. This prevents titles like
  // "...-1670-1-1-1-<ts>" from collapsing to modId 1.
  const digits = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    // Vortex staging names use "v3" / "v1.2" as the version segment.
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
  // Without them, Vortex-style names like "<mod>-<fileId>-<version>-<ts>" can
  // collide: two different files of one mod both look like fileId 1.
  const officialByFilename = new Map();
  for (const row of all("SELECT mod_id, file_id, filename, mod_name, author, version, game_domain, page_url FROM collection_files WHERE filename <> ''")) {
    const key = NexusCollection.sanitizeFilename(row.filename).toLowerCase();
    if (key && !officialByFilename.has(key)) officialByFilename.set(key, row);
  }
  const occupied = new Map();
  for (const row of all('SELECT mod_id, file_id, filename, path FROM file_index')) {
    occupied.set(core.fileKey(row.mod_id, row.file_id), row);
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
    const key = core.fileKey(modId, fileId);
    const clash = occupied.get(key);
    if (clash && clash.filename !== file.name) {
      fileId = fileId + '-' + hash.slice(0, 8);
      collisionAvoided += 1;
    }
    const finalKey = core.fileKey(modId, fileId);
    const game = core.text(official && official.game_domain) ||
      (url.match(/nexusmods\.com\/([^/]+)\/mods\//i) || [])[1] ||
      ((GAME_HINT_RE.exec(file.full) || [])[1] || '');
    const page = core.text(official && official.page_url) ||
      (/nexusmods\.com\/[^/]+\/mods\//i.test(url) ? url :
        (modId === localKey ? '' : 'https://www.nexusmods.com/' + (game || 'skyrim') + '/mods/' + modId + '?tab=files&file_id=' + fileId));
    const downloadedAt = (record && Date.parse(record.dateAdded)) || Math.round(file.mtimeMs) || now;
    const exists = find(modId, fileId);
    run(
      `INSERT INTO file_index
        (mod_id, file_id, filename, size, mod_page, mod_name, game, author, version,
         downloaded_at, path, collection, status, updated_at, official_mod_id, official_file_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'present', ?, ?, ?)
       ON CONFLICT(mod_id, file_id) DO UPDATE SET
         path = excluded.path,
         size = CASE WHEN file_index.size = 0 THEN excluded.size ELSE file_index.size END,
         mod_page = CASE WHEN file_index.mod_page = '' THEN excluded.mod_page ELSE file_index.mod_page END,
         mod_name = CASE WHEN file_index.mod_name = '' THEN excluded.mod_name ELSE file_index.mod_name END,
         game = CASE WHEN file_index.game = '' THEN excluded.game ELSE file_index.game END,
         author = CASE WHEN file_index.author = '' THEN excluded.author ELSE file_index.author END,
         version = CASE WHEN file_index.version = '' THEN excluded.version ELSE file_index.version END,
         downloaded_at = CASE WHEN file_index.downloaded_at = 0 THEN excluded.downloaded_at ELSE file_index.downloaded_at END,
         official_mod_id = CASE WHEN excluded.official_mod_id <> '' THEN excluded.official_mod_id ELSE file_index.official_mod_id END,
         official_file_id = CASE WHEN excluded.official_file_id <> '' THEN excluded.official_file_id ELSE file_index.official_file_id END,
         status = 'present', updated_at = excluded.updated_at`,
      [modId, fileId, file.name, file.size, page,
        core.text(official && official.mod_name) || parsed.name,
        game, core.text(official && official.author), core.text(official && official.version) || parsed.version,
        downloadedAt, file.full, collectionFromPath(file.full, root), now,
        core.text(official && official.mod_id), core.text(official && official.file_id)]
    );
    occupied.set(finalKey, { mod_id: modId, file_id: fileId, filename: file.name, path: file.full });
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

/** Optional: import archives from known Vortex mod-root folders.
 *  Explicitly invoked only; never automatic, never a full-disk scan.
 *  The game comes from the Vortex folder name; name/version from modinfo.ini. */
function importVortexRoots(roots) {
  const list = Array.isArray(roots) ? roots : [];
  if (!list.length) return { ok: false, error: '未指定 Vortex 目录', added: 0, scanned: 0 };
  const archiveMeta = require('./archive-meta.js');
  let scanned = 0;
  let added = 0;
  let withMeta = 0;
  const now = Date.now();
  for (const rootName of list) {
    const root = path.resolve(String(rootName));
    if (!fs.existsSync(root)) continue;
    let gameDirs = [];
    try {
      gameDirs = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch (_) {
      continue;
    }
    for (const gameDir of gameDirs) {
      const gameDomain = gameDir.name;
      const gamePath = path.join(root, gameDir.name);
      let folders = [];
      try {
        folders = fs.readdirSync(gamePath, { withFileTypes: true }).filter((entry) => entry.isDirectory());
      } catch (_) {
        continue;
      }
      for (const folder of folders.slice(0, IMPORT_MAX_FILES)) {
        const folderPath = path.join(gamePath, folder.name);
        let archives = [];
        try {
          archives = fs.readdirSync(folderPath).filter((name) => /\.(zip|7z|rar)$/i.test(name));
        } catch (_) {
          continue;
        }
        for (const name of archives) {
          scanned += 1;
          const full = path.join(folderPath, name);
          try {
            const stat = fs.statSync(full);
            const parsed = parseArchiveName(name);
            const meta = archiveMeta.extractOne(full);
            if (meta && meta.name) {
              withMeta += 1;
              run(
                `INSERT INTO mod_meta
                  (mod_id, game_id, name, version, author, summary, image_path, game_domain, fetched_at, error)
                 VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, 'archive')
                 ON CONFLICT(mod_id, game_id) DO UPDATE SET
                  name = excluded.name, version = CASE WHEN mod_meta.version = '' THEN excluded.version ELSE mod_meta.version END,
                  author = CASE WHEN mod_meta.author = '' THEN excluded.author ELSE mod_meta.author END,
                  summary = CASE WHEN mod_meta.summary = '' THEN excluded.summary ELSE mod_meta.summary END,
                  image_path = CASE WHEN excluded.image_path <> '' THEN excluded.image_path ELSE mod_meta.image_path END,
                  game_domain = excluded.game_domain, fetched_at = excluded.fetched_at,
                  error = CASE WHEN mod_meta.error = '' THEN 'archive' ELSE mod_meta.error END`,
                [parsed.modId || localHash(name), meta.name, meta.version, meta.author, meta.summary,
                  meta.imagePath, gameDomain, now]
              );
            }
            const hash = localHash(name);
            const modId = parsed.modId || hash;
            const fileId = parsed.fileId || hash;
            const exists = find(modId, fileId);
            run(
              `INSERT INTO file_index
                (mod_id, file_id, filename, size, mod_page, mod_name, game, author, version,
                 downloaded_at, path, collection, status, updated_at)
               VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, '', 'present', ?)
               ON CONFLICT(mod_id, file_id) DO UPDATE SET
                path = excluded.path, size = excluded.size, status = 'present', updated_at = excluded.updated_at`,
              [modId, fileId, name, stat.size, (meta && meta.name) || parsed.name || name,
                gameDomain, (meta && meta.author) || '', (meta && meta.version) || parsed.version || '',
                Math.round(stat.mtimeMs), full, now]
            );
            if (!exists) added += 1;
          } catch (_) {
            /* unreadable archive: skip */
          }
        }
      }
    }
  }
  return { ok: true, scanned, added, withMeta, roots: list };
}

/** Import Vortex's *installed* staging folders (not archives).
 *  Vortex names them "<title>-<modId>-<version>-<fileId>-<timestamp>" and
 *  stores them under a game-domain folder, so no archive parsing is needed.
 *  Existing archive rows keep their path; only missing fields are filled. */
function importVortexInstalled(roots) {
  const list = Array.isArray(roots) ? roots : [];
  if (!list.length) return { ok: false, error: '未指定 Vortex 目录', added: 0, scanned: 0 };
  let scanned = 0;
  let added = 0;
  let updated = 0;
  const now = Date.now();
  for (const rootName of list) {
    const root = path.resolve(String(rootName));
    if (!fs.existsSync(root)) continue;
    let gameDirs = [];
    try {
      gameDirs = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch (_) {
      continue;
    }
    for (const gameDir of gameDirs) {
      const gameDomain = gameDir.name.toLowerCase();
      const gamePath = path.join(root, gameDir.name);
      let folders = [];
      try {
        folders = fs.readdirSync(gamePath, { withFileTypes: true }).filter((entry) => entry.isDirectory());
      } catch (_) {
        continue;
      }
      for (const folder of folders.slice(0, IMPORT_MAX_FILES)) {
        scanned += 1;
        const full = path.join(gamePath, folder.name);
        const parsed = parseArchiveName(folder.name);
        if (!parsed.modId || /^local:/.test(parsed.modId)) continue;
        const fileId = parsed.fileId || localHash(folder.name);
        const exists = find(parsed.modId, fileId);
        const ts = Number((folder.name.match(/-(\d{9,11})$/) || [])[1]) || 0;
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch (_) {
          /* folder unreadable: still index the name */
        }
        const page = 'https://www.nexusmods.com/' + gameDomain + '/mods/' + parsed.modId;
        run(
          `INSERT INTO file_index
            (mod_id, file_id, filename, size, mod_page, mod_name, game, author, version,
             downloaded_at, path, collection, status, updated_at)
           VALUES (?, ?, ?, 0, ?, ?, ?, '', ?, ?, ?, '', 'present', ?)
           ON CONFLICT(mod_id, file_id) DO UPDATE SET
            game = CASE WHEN file_index.game = '' THEN excluded.game ELSE file_index.game END,
            mod_page = CASE WHEN file_index.mod_page = '' THEN excluded.mod_page ELSE file_index.mod_page END,
            mod_name = CASE WHEN file_index.mod_name = '' THEN excluded.mod_name ELSE file_index.mod_name END,
            version = CASE WHEN file_index.version = '' THEN excluded.version ELSE file_index.version END,
            downloaded_at = CASE WHEN file_index.downloaded_at = 0 THEN excluded.downloaded_at ELSE file_index.downloaded_at END,
            updated_at = excluded.updated_at`,
          [parsed.modId, fileId, folder.name, page, parsed.name || folder.name, gameDomain,
            parsed.version, ts || Math.round(mtimeMs) || now, full, now]
        );
        if (exists) updated += 1;
        else added += 1;
      }
    }
  }
  return { ok: true, scanned, added, updated, roots: list };
}

/** Merge index rows that describe the same downloaded archive.
 *  A guessed fileId and the official Nexus fileId are aliases, not two files.
 *  Only file_index/collection_files rows are touched; source archives are not. */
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
  const link = (identity, rowKey) => {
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

  for (const row of rows) {
    const rowKey = core.fileKey(row.mod_id, row.file_id);
    link('pk:' + rowKey, rowKey);
    if (row.official_mod_id && row.official_file_id) {
      link('official:' + core.fileKey(row.official_mod_id, row.official_file_id), rowKey);
    }
    link(physicalKey(row), rowKey);
  }

  const groups = new Map();
  for (const row of rows) {
    const root = findSet(core.fileKey(row.mod_id, row.file_id));
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(row);
  }

  const redirectAliases = (fromMod, fromFile, toMod, toFile) => {
    run('UPDATE file_aliases SET canonical_mod_id = ?, canonical_file_id = ? WHERE canonical_mod_id = ? AND canonical_file_id = ?', [
      toMod, toFile, fromMod, fromFile
    ]);
    run('UPDATE collection_files SET local_mod_id = ?, local_file_id = ? WHERE local_mod_id = ? AND local_file_id = ?', [
      toMod, toFile, fromMod, fromFile
    ]);
  };
  const addAlias = (fromMod, fromFile, toMod, toFile) => {
    if (core.fileKey(fromMod, fromFile) === core.fileKey(toMod, toFile)) return;
    run(`INSERT INTO file_aliases (mod_id, file_id, canonical_mod_id, canonical_file_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(mod_id, file_id) DO UPDATE SET
           canonical_mod_id = excluded.canonical_mod_id, canonical_file_id = excluded.canonical_file_id`,
      [fromMod, fromFile, toMod, toFile]);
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
    const targetMod = core.text(keep.official_mod_id) || core.text(keep.mod_id);
    const targetFile = core.text(keep.official_file_id) || core.text(keep.file_id);
    const targetKey = core.fileKey(targetMod, targetFile);

    for (const other of sorted.slice(1)) {
      for (const field of ['filename', 'mod_page', 'mod_name', 'game', 'author', 'version', 'path', 'collection', 'official_mod_id', 'official_file_id']) {
        if (!core.text(keep[field]) && core.text(other[field])) keep[field] = other[field];
      }
      if (!Number(keep.size) && Number(other.size)) keep.size = Number(other.size);
      if (!Number(keep.downloaded_at) && Number(other.downloaded_at)) keep.downloaded_at = Number(other.downloaded_at);
      if (core.text(other.status) === 'present') keep.status = 'present';
      keep.updated_at = Math.max(Number(keep.updated_at) || 0, Number(other.updated_at) || 0);

      addAlias(other.mod_id, other.file_id, targetMod, targetFile);
      aliasesAdded += 1;
      redirectAliases(other.mod_id, other.file_id, targetMod, targetFile);
      run('DELETE FROM file_index WHERE mod_id = ? AND file_id = ?', [other.mod_id, other.file_id]);
      removedRows += 1;
    }

    run(
      `UPDATE file_index SET
        filename = ?, size = ?, mod_page = ?, mod_name = ?, game = ?, author = ?, version = ?,
        downloaded_at = ?, path = ?, collection = ?, status = ?, updated_at = ?,
        official_mod_id = ?, official_file_id = ?
       WHERE mod_id = ? AND file_id = ?`,
      [keep.filename, Number(keep.size) || 0, keep.mod_page, keep.mod_name, keep.game, keep.author,
        keep.version, Number(keep.downloaded_at) || 0, keep.path, keep.collection, keep.status,
        Number(keep.updated_at) || 0, keep.official_mod_id, keep.official_file_id,
        sorted[0].mod_id, sorted[0].file_id]
    );

    const originalKey = core.fileKey(sorted[0].mod_id, sorted[0].file_id);
    if (originalKey !== targetKey) {
      run('UPDATE file_index SET mod_id = ?, file_id = ? WHERE mod_id = ? AND file_id = ?', [
        targetMod, targetFile, sorted[0].mod_id, sorted[0].file_id
      ]);
      addAlias(sorted[0].mod_id, sorted[0].file_id, targetMod, targetFile);
      aliasesAdded += 1;
      redirectAliases(sorted[0].mod_id, sorted[0].file_id, targetMod, targetFile);
      renamedRows += 1;
    }
  }

  return { ok: true, groups: mergedGroups, removed: removedRows, aliases: aliasesAdded, renamed: renamedRows };
}

/** Remove index rows whose path points at a different archive that is already
 *  represented by a correct row. Files on disk are never touched. */
function pruneStaleRows() {
  const rows = all("SELECT mod_id, file_id, filename, path FROM file_index WHERE path <> ''");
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
    run('DELETE FROM file_index WHERE mod_id = ? AND file_id = ?', [row.mod_id, row.file_id]);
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
  importVortexRoots,
  importVortexInstalled,
  list,
  deduped,
  collectionNames,
  checkDuplicate
};
