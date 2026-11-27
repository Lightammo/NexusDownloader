'use strict';

/** Collection manifest import + integrity check against the local index.
 *  The manifest can come from a pasted JSON file or, preferably, from the
 *  public Nexus v2 GraphQL endpoint using a normal collection URL. */

const { all, get, run } = require('../db.js');
const core = require('../lib/core.js');
const links = require('../lib/links.js');
const indexer = require('./indexer.js');
const NexusCollection = require('../../extension/lib/collection-utils.js');

const GRAPHQL_URL = 'https://api.nexusmods.com/v2/graphql';
const FETCH_TIMEOUT_MS = 15000;
const COLLECTION_QUERY = `query CollectionRevision ($slug: String!, $domainName: String, $revision: Int, $adult: Boolean) {
  collection (slug: $slug, domainName: $domainName) {
    id
    slug
    name
    collectionStatus
    game { domainName id }
    latestPublishedRevision { id revisionNumber modCount totalSize }
  }
  collectionRevision (slug: $slug, domainName: $domainName, revision: $revision, viewAdultContent: $adult) {
    id
    revisionNumber
    modCount
    totalSize
    status
    adultContent
    modFiles {
      optional
      updatePolicy
      fileId
      file {
        fileId
        modId
        name
        version
        size
        sizeInBytes
        uri
        category
        mod { modId name author status adultContent }
      }
    }
  }
}`;

const COLLECTION_GAME_QUERY = `query CollectionGame ($slug: String!) {
  collection (slug: $slug) {
    name
    slug
    game { id domainName name }
  }
}`;
const GAME_CACHE_MS = 6 * 60 * 60 * 1000;
const gameCache = new Map();

function pick(item, names) {
  for (const name of names) {
    const value = item && item[name];
    if (value !== undefined && value !== null && String(value) !== '') return value;
  }
  return '';
}

function normalizedName(value) {
  return NexusCollection.sanitizeFilename(core.text(value)).toLowerCase();
}

function canonicalId(meta) {
  return NexusCollection.collectionFolderName(
    { name: core.text(meta && meta.name), slug: core.text(meta && meta.slug) },
    { suffix: true }
  );
}

function collectionKey(row) {
  return core.text(row && row.slug).toLowerCase() + '@' + core.text(row && row.game_domain).toLowerCase();
}

/** One collection == one (game, slug). Different callers used to key by the
 *  Nexus numeric id or by the folder-style name, which produced two dropdown
 *  entries for the same collection. Keep the folder-style row, fold the rest. */
function mergeDuplicateCollections() {
  const groups = all(
    `SELECT lower(slug) AS slug_key, lower(game_domain) AS game_key, COUNT(*) AS n
       FROM collection_meta
      WHERE slug <> ''
      GROUP BY slug_key, game_key
     HAVING n > 1`
  );
  let merged = 0;
  let movedFiles = 0;
  for (const group of groups) {
    const rows = all(
      `SELECT cm.*, (SELECT COUNT(*) FROM collection_files cf WHERE cf.collection_id = cm.id) AS file_count
         FROM collection_meta cm
        WHERE lower(cm.slug) = ? AND lower(cm.game_domain) = ?
        ORDER BY cm.updated_at DESC`,
      [group.slug_key, group.game_key]
    );
    if (rows.length < 2) continue;
    const canonical = rows.find((row) => row.id === canonicalId(row)) ||
      rows.slice().sort((a, b) => (Number(b.file_count) - Number(a.file_count)) || (Number(b.updated_at) - Number(a.updated_at)))[0];
    const known = collectionKey(canonical);
    let folded = 0;
    for (const row of rows) {
      if (row.id === canonical.id) continue;
      if (collectionKey(row) !== known) continue;
      run('UPDATE OR IGNORE collection_files SET collection_id = ? WHERE collection_id = ?', [canonical.id, row.id]);
      run('DELETE FROM collection_files WHERE collection_id = ?', [row.id]);
      links.renameCollection(row.id, canonical.id);
      run('DELETE FROM collection_file_links WHERE collection_id = ?', [row.id]);
      run('DELETE FROM collection_meta WHERE id = ?', [row.id]);
      folded += 1;
      movedFiles += Number(row.file_count) || 0;
    }
    merged += folded;
    if (folded > 0) {
      run(
        `UPDATE collection_meta SET
           mod_count = CASE WHEN mod_count > 0 THEN mod_count ELSE (SELECT COUNT(*) FROM collection_files WHERE collection_id = ?) END,
           updated_at = ? WHERE id = ?`,
        [canonical.id, Date.now(), canonical.id]
      );
    }
  }
  return { merged, movedFiles };
}

function parseCollectionInput(input) {
  const value = typeof input === 'string' ? { url: input } : (input || {});
  let gameDomain = core.text(pick(value, ['gameDomain', 'game', 'domainName'])).toLowerCase();
  let slug = core.text(pick(value, ['slug', 'collectionId', 'collectionSlug']));
  let revision = Number(pick(value, ['revision', 'revisionNumber'])) || 0;
  const rawUrl = core.text(pick(value, ['url', 'pageUrl', 'link']));
  if (rawUrl) {
    try {
      const parsedUrl = new URL(rawUrl);
      const parsed = NexusCollection.parseCollectionPath(parsedUrl.pathname, parsedUrl.search);
      if (parsed) {
        gameDomain = parsed.gameDomain;
        slug = parsed.slug;
        revision = revision || parsed.revision;
      }
    } catch (_) {
      /* a bare slug may be passed in url; handled below */
      if (!slug && /^[A-Za-z0-9_-]{2,64}$/.test(rawUrl)) slug = rawUrl;
    }
  }
  if (!gameDomain || !slug) throw new Error('请提供 collection URL，或同时提供 gameDomain 与 slug');
  return { gameDomain, slug, revision, adult: value.adult !== false };
}

async function fetchCollectionRevision(input) {
  const parsed = parseCollectionInput(input);
  const variables = { slug: parsed.slug, domainName: parsed.gameDomain, adult: parsed.adult };
  if (parsed.revision > 0) variables.revision = parsed.revision;
  const response = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: COLLECTION_QUERY, variables, operationName: 'CollectionRevision' }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (!response.ok) return { ok: false, error: 'Nexus Collection API 返回 HTTP ' + response.status };
  let payload;
  try {
    payload = await response.json();
  } catch (_) {
    return { ok: false, error: 'Nexus Collection API 返回了无法解析的内容' };
  }
  if (payload && Array.isArray(payload.errors) && payload.errors.length) {
    return { ok: false, error: core.text(payload.errors[0].message).slice(0, 300) || 'Nexus Collection API 报错' };
  }
  const collection = payload && payload.data && payload.data.collection;
  const revision = payload && payload.data && payload.data.collectionRevision;
  if (!collection || !revision) return { ok: false, error: '找不到这个 Collection（可能已删除或未公开）' };
  const normalized = NexusCollection.normalizeCollectionRevision(
    { collection, revision },
    { gameDomain: parsed.gameDomain, slug: parsed.slug }
  );
  if (!normalized || !normalized.ok) return { ok: false, error: 'Collection 数据格式无法识别' };
  const revisionNumber = Number(normalized.meta.revision) || parsed.revision || 0;
  return {
    ok: true,
    meta: Object.assign({}, normalized.meta, {
      revision: revisionNumber,
      pageUrl: NexusCollection.collectionPageUrl({ gameDomain: normalized.meta.gameDomain, slug: normalized.meta.slug, revision: revisionNumber })
    }),
    items: normalized.items,
    canonicalId: canonicalId(normalized.meta)
  };
}

function resolveMeta(id) {
  const value = core.text(id);
  if (!value) return null;
  return get(
    'SELECT * FROM collection_meta WHERE id = ? OR slug = ? OR name = ? ORDER BY updated_at DESC LIMIT 1',
    [value, value, value]
  );
}

function importManifest(input) {
  const id = core.text(pick(input, ['id', 'slug', 'collectionId']));
  if (!id) return { ok: false, error: '缺少 Collection id/slug' };
  const name = core.text(pick(input, ['name', 'collectionName'])) || id;
  const items = Array.isArray(input && (input.items || input.files)) ? input.items : [];
  const now = Date.now();
  for (const item of items) {
    const modId = core.text(pick(item, ['modId', 'mod_id']));
    const fileId = core.text(pick(item, ['fileId', 'file_id']));
    if (!modId || !fileId) continue;
    run(
      `INSERT INTO collection_files
        (collection_id, collection_name, mod_id, file_id, filename, version, mod_name, updated_at,
         game_id, game_domain, author, size_bytes, page_url, local_mod_id, local_file_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(collection_id, mod_id, file_id) DO UPDATE SET
         collection_name = excluded.collection_name, filename = excluded.filename,
         version = excluded.version, mod_name = excluded.mod_name, updated_at = excluded.updated_at,
         game_id = CASE WHEN excluded.game_id <> '' THEN excluded.game_id ELSE collection_files.game_id END,
         game_domain = CASE WHEN excluded.game_domain <> '' THEN excluded.game_domain ELSE collection_files.game_domain END,
         author = CASE WHEN excluded.author <> '' THEN excluded.author ELSE collection_files.author END,
         size_bytes = CASE WHEN excluded.size_bytes > 0 THEN excluded.size_bytes ELSE collection_files.size_bytes END,
         page_url = CASE WHEN excluded.page_url <> '' THEN excluded.page_url ELSE collection_files.page_url END,
         local_mod_id = CASE WHEN excluded.local_mod_id <> '' THEN excluded.local_mod_id ELSE collection_files.local_mod_id END,
         local_file_id = CASE WHEN excluded.local_file_id <> '' THEN excluded.local_file_id ELSE collection_files.local_file_id END`,
      [id, name, modId, fileId,
        core.text(pick(item, ['filename', 'fileName', 'uri'])),
        core.text(item && item.version),
        core.text(pick(item, ['modName', 'mod_name', 'name'])), now,
        core.text(pick(item, ['gameId', 'game_id'])),
        core.text(pick(item, ['gameDomain', 'game_domain'])),
        core.text(item && item.author),
        Number(pick(item, ['sizeBytes', 'size_bytes'])) || 0,
        core.text(pick(item, ['pageUrl', 'page_url'])),
        core.text(pick(item, ['localModId', 'local_mod_id'])),
        core.text(pick(item, ['localFileId', 'local_file_id']))]
    );
  }
  return { ok: true, id, name, imported: items.length, linked: linkCollectionFiles(id) };
}

/** Import the official revision list for a collection URL and enrich matching
 *  local archive rows. Existing download/dedupe keys are never rewritten. */
async function importFromUrl(input) {
  const fetched = await fetchCollectionRevision(input);
  if (!fetched.ok) return fetched;
  const meta = fetched.meta;
  const id = fetched.canonicalId;
  const now = Date.now();
  run(
    `INSERT INTO collection_meta
      (id, slug, name, game_id, game_domain, revision, revision_id, mod_count, total_size, page_url, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
      slug = excluded.slug, name = excluded.name, game_id = excluded.game_id,
      game_domain = excluded.game_domain, revision = excluded.revision,
      revision_id = excluded.revision_id, mod_count = excluded.mod_count,
      total_size = excluded.total_size, page_url = excluded.page_url, updated_at = excluded.updated_at`,
    [id, meta.slug, meta.name, core.text(meta.gameId), core.text(meta.gameDomain),
      Number(meta.revision) || 0, core.text(meta.revisionId), Number(meta.modCount) || 0,
      Number(meta.totalSize) || 0, core.text(meta.pageUrl), now]
  );

  // Fold a numeric-id row left by an extension sync into this canonical row.
  mergeDuplicateCollections();

  const stats = applyLocalMatches(id, meta, fetched.items);
  return {
    ok: true,
    id,
    meta,
    imported: fetched.items.length,
    pageUrl: core.text(meta.pageUrl),
    ...stats
  };
}

/** Match a stored manifest against the current index and fill evidential
 *  fields. Reused after a local re-scan has recovered more archive rows. */
function applyLocalMatches(id, meta, items) {
  // One archive may have both a guessed id and an official id. Merge those
  // aliases before matching so a Collection cannot bind the same file twice.
  indexer.canonicalizeIndex();
  const lookup = buildLocalLookup(all('SELECT * FROM file_index'));
  const used = new Set();
  const now = Date.now();
  const metaGame = core.text(meta && meta.gameDomain).toLowerCase();
  let matchedLocal = 0;
  let enrichedFields = 0;

  for (const item of Array.isArray(items) ? items : []) {
    const local = findLocalForItem(item, lookup, used);
    if (local) used.add(core.resourceKey(local.game_domain, local.mod_id, local.file_id));
    const modId = core.text(pick(item, ['modId', 'mod_id']));
    const fileId = core.text(pick(item, ['fileId', 'file_id']));
    const version = core.text(item && item.version);
    const itemGame = core.text(item && (item.gameDomain || item.game_domain)).toLowerCase() || metaGame;
    run(
      `INSERT INTO collection_files
        (collection_id, collection_name, mod_id, file_id, filename, version, mod_name, updated_at,
         game_id, game_domain, author, size_bytes, page_url, local_mod_id, local_file_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(collection_id, mod_id, file_id) DO UPDATE SET
         collection_name = excluded.collection_name, filename = excluded.filename,
         version = excluded.version, mod_name = excluded.mod_name, updated_at = excluded.updated_at,
         game_id = excluded.game_id, game_domain = excluded.game_domain, author = excluded.author,
         size_bytes = excluded.size_bytes, page_url = excluded.page_url,
         local_mod_id = excluded.local_mod_id, local_file_id = excluded.local_file_id`,
      [id, meta.name + ' [' + meta.slug + ']', modId, fileId,
        core.text(pick(item, ['uri', 'filename', 'fileName'])),
        version, core.text(pick(item, ['modName', 'mod_name'])), now,
        core.text(meta.gameId || pick(item, ['gameId', 'game_id'])),
        core.text(meta.gameDomain || pick(item, ['gameDomain', 'game_domain'])),
        core.text(item.author), Number(pick(item, ['sizeBytes', 'size_bytes'])) || 0,
        core.text(pick(item, ['pageUrl', 'page_url'])),
        local ? core.text(local.mod_id) : '', local ? core.text(local.file_id) : '']
    );
    if (!local) continue;
    matchedLocal += 1;
    const targetGame = itemGame || core.text(local.game_domain);
    const before = [local.mod_name, local.author, local.version, local.mod_page, local.official_mod_id, local.official_file_id].join('|');
    const conflict = targetGame && targetGame !== core.text(local.game_domain) &&
      get('SELECT 1 AS hit FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
        targetGame, local.mod_id, local.file_id
      ]);
    run(
      `UPDATE file_index SET
         mod_name = CASE WHEN ? <> '' THEN ? ELSE mod_name END,
         author = CASE WHEN ? <> '' THEN ? ELSE author END,
         version = CASE WHEN ? <> '' THEN ? ELSE version END,
         mod_page = CASE WHEN ? <> '' THEN ? ELSE mod_page END,
         game_domain = CASE WHEN ? <> '' AND ? = 0 THEN ? ELSE game_domain END,
         size = CASE WHEN size > 0 THEN size ELSE ? END,
         official_mod_id = ?, official_file_id = ?, updated_at = ?
       WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
      [core.text(pick(item, ['modName', 'mod_name'])), core.text(pick(item, ['modName', 'mod_name'])),
        core.text(item.author), core.text(item.author),
        version, version,
        core.text(pick(item, ['pageUrl', 'page_url'])), core.text(pick(item, ['pageUrl', 'page_url'])),
        targetGame, conflict ? 1 : 0, targetGame,
        Number(pick(item, ['sizeBytes', 'size_bytes'])) || 0,
        modId, fileId, now,
        local.game_domain, local.mod_id, local.file_id]
    );
    links.upsertLink({
      collectionId: id,
      gameDomain: targetGame,
      modId: local.mod_id,
      fileId: local.file_id,
      revisionRequired: version,
      manifestVersion: version
    });
    if (before !== [core.text(item.modName || item.mod_name), core.text(item.author), version,
      core.text(pick(item, ['pageUrl', 'page_url'])), modId, fileId].join('|')) enrichedFields += 1;
  }
  return {
    matchedLocal,
    missingLocal: (Array.isArray(items) ? items.length : 0) - matchedLocal,
    enrichedFields
  };
}

function rebindLocal(id) {
  const metaRow = resolveMeta(id);
  if (!metaRow) return { ok: false, error: '没有找到这个 Collection 的元数据' };
  const meta = {
    slug: core.text(metaRow.slug),
    name: core.text(metaRow.name),
    gameId: core.text(metaRow.game_id),
    gameDomain: core.text(metaRow.game_domain)
  };
  const stored = items(metaRow.id).map((row) => ({
    modId: row.mod_id,
    fileId: row.file_id,
    uri: row.filename,
    filename: row.filename,
    version: row.version,
    modName: row.mod_name,
    author: row.author,
    sizeBytes: row.size_bytes,
    pageUrl: row.page_url
  }));
  return Object.assign({ ok: true, id: metaRow.id }, applyLocalMatches(metaRow.id, meta, stored));
}

function list() {
  const rows = all(
    `SELECT cm.id, cm.name, cm.slug, cm.revision, cm.game_domain, cm.page_url,
            COUNT(cf.mod_id) AS total, MAX(cm.updated_at) AS updated_at
       FROM collection_meta cm
       LEFT JOIN collection_files cf ON cf.collection_id = cm.id
      GROUP BY cm.id
      ORDER BY cm.updated_at DESC`
  );
  // Same (game, slug) must never appear twice, even if a row slipped in before
  // mergeDuplicateCollections() ran.
  const byKey = new Map();
  for (const row of rows) {
    const key = row.slug ? collectionKey(row) : 'id:' + row.id;
    if (!byKey.has(key)) byKey.set(key, row);
  }
  const dedupedRows = Array.from(byKey.values());
  const known = new Set(dedupedRows.map((row) => row.id));
  const legacy = all(
    `SELECT collection_id AS id, collection_name AS name, COUNT(*) AS total, MAX(updated_at) AS updated_at
       FROM collection_files
      GROUP BY collection_id
      ORDER BY updated_at DESC`
  ).filter((row) => !known.has(row.id));
  const legacyIds = new Set(legacy.map((row) => row.id));
  // Collections that exist only as folder tags (never imported) still show up,
  // because the library uses them as labels rather than ownership.
  const tagOnly = links.collectionGroups()
    .filter((row) => !known.has(row.id) && !legacyIds.has(row.id))
    .map((row) => ({
      id: row.id,
      name: row.name,
      total: row.total,
      revision: 0,
      gameDomain: row.gameDomain,
      pageUrl: '',
      updatedAt: 0,
      source: 'folder'
    }));
  return dedupedRows.concat(legacy).map((row) => ({
    id: row.id,
    name: row.name || row.id,
    total: Number(row.total) || 0,
    revision: Number(row.revision) || 0,
    gameDomain: core.text(row.game_domain),
    pageUrl: core.text(row.page_url),
    updatedAt: Number(row.updated_at) || 0,
    source: known.has(row.id) ? 'nexus' : 'manifest'
  })).concat(tagOnly);
}

function items(id) {
  const meta = resolveMeta(id);
  const collectionId = meta ? meta.id : core.text(id);
  return all('SELECT * FROM collection_files WHERE collection_id = ? ORDER BY mod_name, filename', [collectionId]);
}

function buildLocalLookup(rows) {
  const byFilename = new Map();
  const byOfficial = new Map();
  const byLocalKey = new Map();
  const byOfficialLoose = new Map();
  const byLocalLoose = new Map();
  const byMod = new Map();
  const byModLoose = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const game = core.text(row.game_domain).toLowerCase();
    const nameKey = normalizedName(row.filename);
    if (nameKey && !byFilename.has(nameKey)) byFilename.set(nameKey, row);
    const localKey = core.resourceKey(game, row.mod_id, row.file_id);
    byLocalKey.set(localKey, row);
    byLocalLoose.set(core.text(row.mod_id) + ':' + core.text(row.file_id), row);
    if (row.official_mod_id && row.official_file_id) {
      const officialKey = core.resourceKey(game, row.official_mod_id, row.official_file_id);
      if (!byOfficial.has(officialKey)) byOfficial.set(officialKey, row);
      const looseOfficial = core.text(row.official_mod_id) + ':' + core.text(row.official_file_id);
      if (!byOfficialLoose.has(looseOfficial)) byOfficialLoose.set(looseOfficial, row);
    }
    const modId = core.text(row.mod_id);
    if (/^\d+$/.test(modId)) {
      const modKey = game + '|' + modId;
      if (!byMod.has(modKey)) byMod.set(modKey, []);
      byMod.get(modKey).push(row);
      if (!byModLoose.has(modId)) byModLoose.set(modId, []);
      byModLoose.get(modId).push(row);
    }
  }
  return { byFilename, byOfficial, byLocalKey, byOfficialLoose, byLocalLoose, byMod, byModLoose };
}

function findLocalForItem(item, lookup, used) {
  const game = core.text(item && (item.gameDomain || item.game_domain || item.game)).toLowerCase();
  const modId = core.text(pick(item, ['modId', 'mod_id']));
  const fileId = core.text(pick(item, ['fileId', 'file_id']));
  const localMod = core.text(pick(item, ['localModId', 'local_mod_id']));
  const localFile = core.text(pick(item, ['localFileId', 'local_file_id']));
  const nameKey = normalizedName(pick(item, ['uri', 'filename', 'fileName', 'file_name']));

  // Exact filename / stored local key is decisive. It must win even if a
  // previous manifest row happened to fall back to the same mod id.
  const exact = (localMod && localFile && lookup.byLocalKey.get(core.resourceKey(game, localMod, localFile))) ||
    lookup.byFilename.get(nameKey) ||
    (modId && fileId && lookup.byOfficial.get(core.resourceKey(game, modId, fileId)));
  if (exact) return exact;

  // Extension rows can omit the game; use the loose (mod, file) maps then.
  if (!game) {
    const loose = (localMod && localFile && lookup.byLocalLoose.get(localMod + ':' + localFile)) ||
      (modId && fileId && lookup.byOfficialLoose.get(modId + ':' + fileId));
    if (loose) return loose;
  }

  const pool = game
    ? (lookup.byMod.get(game + '|' + modId) || [])
    : (lookup.byModLoose.get(modId) || []);
  return pool.find((row) => !used || !used.has(core.resourceKey(row.game_domain, row.mod_id, row.file_id))) || null;
}

function integrityOf(item, row) {
  if (!row || row.status === 'missing') return { kind: 'missing', label: '缺失' };
  const expectedVersion = core.normalizeVersion(pick(item, ['version']));
  const localVersion = core.normalizeVersion(row && row.version);
  if (expectedVersion && localVersion && expectedVersion !== localVersion) {
    return { kind: 'version', label: '版本不符' };
  }
  const expectedSize = Number(pick(item, ['sizeBytes', 'size_bytes', 'size'])) || 0;
  const localSize = Number(row && row.size) || 0;
  if (expectedSize > 0 && localSize > 0 && expectedSize !== localSize) {
    return { kind: 'size', label: '大小不符' };
  }
  if (expectedSize > 0 && !localSize) return { kind: 'size', label: '大小待核' };
  return { kind: 'matched', label: '已核对' };
}

/** Per-row badge used by the file index table. */
function integrityMap() {
  const manifest = all('SELECT * FROM collection_files');
  const lookup = buildLocalLookup(indexer.deduped());
  const map = new Map();
  for (const item of manifest) {
    const row = findLocalForItem(item, lookup, null);
    if (!row) continue;
    map.set(core.resourceKey(row.game_domain, row.mod_id, row.file_id), integrityOf(item, row));
  }
  return map;
}

async function check(id) {
  const meta = resolveMeta(id);
  const collectionId = meta ? meta.id : core.text(id);
  const manifest = items(collectionId);
  if (!manifest.length) return { ok: false, error: '没有找到这个 Collection 的 manifest' };
  await indexer.verifyAll();
  const lookup = buildLocalLookup(indexer.deduped());
  const used = new Set();
  const result = {
    missing: [], versionMismatch: [], sizeMismatch: [], present: []
  };
  for (const item of manifest) {
    const row = findLocalForItem(item, lookup, used);
    if (row) used.add(core.resourceKey(row.game_domain, row.mod_id, row.file_id));
    const entry = {
      gameDomain: core.text(item.game_domain) || core.text(row && row.game_domain),
      modId: core.text(pick(item, ['mod_id', 'modId'])),
      fileId: core.text(pick(item, ['file_id', 'fileId'])),
      modName: core.text(pick(item, ['mod_name', 'modName'])) || core.text(row && row.mod_name),
      author: core.text(item.author) || core.text(row && row.author),
      fileName: core.text(pick(item, ['filename', 'fileName', 'uri'])) || core.text(row && row.filename),
      expectedVersion: core.normalizeVersion(pick(item, ['version'])),
      localVersion: core.normalizeVersion(row && row.version),
      expectedSize: Number(pick(item, ['sizeBytes', 'size_bytes'])) || 0,
      localSize: Number(row && row.size) || 0,
      path: core.text(row && row.path),
      status: core.text(row && row.status)
    };
    const verdict = integrityOf(item, row);
    entry.integrity = verdict.label;
    if (verdict.kind === 'missing') result.missing.push(entry);
    else if (verdict.kind === 'version') result.versionMismatch.push(entry);
    else if (verdict.kind === 'size') result.sizeMismatch.push(entry);
    else result.present.push(entry);
  }
  return {
    ok: true,
    id: collectionId,
    name: meta ? core.text(meta.name) : core.text(manifest[0].collection_name),
    gameDomain: meta ? core.text(meta.game_domain) : '',
    revision: meta ? Number(meta.revision) || 0 : 0,
    pageUrl: meta ? core.text(meta.page_url) : '',
    total: manifest.length,
    missingCount: result.missing.length,
    versionMismatchCount: result.versionMismatch.length,
    sizeMismatchCount: result.sizeMismatch.length,
    missing: result.missing,
    versionMismatch: result.versionMismatch,
    sizeMismatch: result.sizeMismatch,
    present: result.present
  };
}

/** Turn one collection's manifest rows into tag rows for local files only. */
function linkCollectionFiles(collectionId) {
  const meta = resolveMeta(collectionId);
  const id = meta ? meta.id : core.text(collectionId);
  const game = core.text(meta && meta.game_domain).toLowerCase();
  const rows = all('SELECT * FROM collection_files WHERE collection_id = ?', [id]);
  const lookup = buildLocalLookup(all('SELECT * FROM file_index'));
  let linked = 0;
  for (const item of rows) {
    const local = findLocalForItem(
      Object.assign({}, item, { gameDomain: core.text(item.game_domain) || game }),
      lookup,
      null
    );
    if (!local) continue;
    links.upsertLink({
      collectionId: id,
      gameDomain: local.game_domain || core.text(item.game_domain) || game,
      modId: local.mod_id,
      fileId: local.file_id,
      revisionRequired: core.text(item.version),
      manifestVersion: core.text(item.version)
    });
    linked += 1;
  }
  if (game) assignCollectionGame(id, game);
  return linked;
}

function linkAllCollectionFiles() {
  const ids = all('SELECT DISTINCT collection_id FROM collection_files').map((row) => row.collection_id);
  let linked = 0;
  for (const id of ids) linked += linkCollectionFiles(id);
  return { collections: ids.length, linked };
}

/** Local files tagged with this collection (already de-duplicated by the key). */
function filesOf(collectionId) {
  return all(
    `SELECT fi.* FROM file_index fi
       JOIN collection_file_links l
         ON l.game_domain = fi.game_domain AND l.mod_id = fi.mod_id AND l.file_id = fi.file_id
      WHERE l.collection_id = ?
      ORDER BY fi.downloaded_at DESC`,
    [core.text(collectionId)]
  );
}

/** Resolve a collection's game from its slug only (official public API). */
async function fetchCollectionGame(slug) {
  const key = core.text(slug).toLowerCase();
  if (!/^[a-z0-9_-]{2,64}$/.test(key)) return null;
  const cached = gameCache.get(key);
  if (cached && Date.now() - cached.at < GAME_CACHE_MS) return cached.value;
  let value = null;
  try {
    const response = await fetch(GRAPHQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: COLLECTION_GAME_QUERY, variables: { slug: key }, operationName: 'CollectionGame' }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (response.ok) {
      const payload = await response.json();
      const collection = payload && payload.data && payload.data.collection;
      const game = collection && collection.game;
      if (game && game.domainName) {
        value = {
          name: core.text(collection.name),
          gameDomain: core.text(game.domainName).toLowerCase(),
          gameId: core.text(game.id),
          gameName: core.text(game.name)
        };
        run(
          `INSERT INTO game_meta (game_domain, game_id, name, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(game_domain) DO UPDATE SET
             game_id = CASE WHEN excluded.game_id <> '' THEN excluded.game_id ELSE game_meta.game_id END,
             name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE game_meta.name END,
             updated_at = excluded.updated_at`,
          [value.gameDomain, value.gameId, value.gameName, Date.now()]
        );
      }
    }
  } catch (_) {
    /* offline: try again on a later start */
  }
  gameCache.set(key, { value, at: Date.now() });
  return value;
}

/** Files can be pre-game when adopted from a 0.3.x folder. A collection's
 *  official game is evidence, so move those rows into that game. */
function assignCollectionGame(collectionId, gameDomain) {
  const game = core.text(gameDomain).toLowerCase();
  if (!game) return 0;
  let moved = 0;
  for (const link of all('SELECT mod_id, file_id FROM collection_file_links WHERE collection_id = ?', [core.text(collectionId)])) {
    const empty = get("SELECT * FROM file_index WHERE game_domain = '' AND mod_id = ? AND file_id = ?", [
      link.mod_id, link.file_id
    ]);
    if (empty && indexer.assignGame(game, link.mod_id, link.file_id, '')) moved += 1;
  }
  return moved;
}

/** Resolve games for folder-only collection tags such as "Name [slug]". */
async function resolveFolderGames() {
  const knownMeta = new Set(all('SELECT id FROM collection_meta').map((row) => row.id));
  const slugPattern = /\[([A-Za-z0-9_-]{2,64})\]\s*$/;
  const perFile = new Map();
  for (const link of links.allLinks()) {
    if (knownMeta.has(link.collection_id)) continue;
    const match = slugPattern.exec(core.text(link.collection_id));
    if (!match) continue;
    const empty = get("SELECT mod_id, file_id FROM file_index WHERE game_domain = '' AND mod_id = ? AND file_id = ?", [
      link.mod_id, link.file_id
    ]);
    if (!empty) continue;
    const key = core.resourceKey('', link.mod_id, link.file_id);
    if (!perFile.has(key)) perFile.set(key, { modId: link.mod_id, fileId: link.file_id, slugs: new Set() });
    perFile.get(key).slugs.add(match[1]);
  }
  if (!perFile.size) return { ok: true, files: 0, moved: 0, games: [] };

  const domainsBySlug = new Map();
  for (const slug of new Set([...perFile.values()].flatMap((item) => [...item.slugs]))) {
    const game = await fetchCollectionGame(slug);
    if (game) domainsBySlug.set(slug, game.gameDomain);
  }
  let moved = 0;
  const games = new Set();
  for (const item of perFile.values()) {
    const domains = new Set([...item.slugs].map((slug) => domainsBySlug.get(slug)).filter(Boolean));
    if (domains.size !== 1) continue; // unresolved or ambiguous: leave unknown
    const game = [...domains][0];
    if (indexer.assignGame(game, item.modId, item.fileId, '')) {
      moved += 1;
      games.add(game);
    }
  }
  return { ok: true, files: perFile.size, moved, games: [...games] };
}

module.exports = {
  importManifest,
  importFromUrl,
  rebindLocal,
  fetchCollectionRevision,
  fetchCollectionGame,
  parseCollectionInput,
  canonicalId,
  mergeDuplicateCollections,
  linkCollectionFiles,
  linkAllCollectionFiles,
  resolveFolderGames,
  assignCollectionGame,
  filesOf,
  list,
  items,
  check,
  integrityMap
};
