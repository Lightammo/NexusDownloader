'use strict';

/** Data pushed by the browser extension. The extension runs inside Nexus with
 *  a valid session, so its normalized rows are evidence: nothing here guesses
 *  ids or reads Vortex.
 *
 *  Collections are tags. Download work is tracked per file in file_tasks. */

const { all, get, run } = require('../db.js');
const core = require('../lib/core.js');
const collections = require('./collections.js');
const fileTasks = require('./file-tasks.js');

function parseJson(value) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function taskRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    collectionId: row.collection_id,
    collectionName: row.collection_name,
    gameDomain: row.game_domain,
    total: Number(row.total) || 0,
    done: Number(row.done) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    payload: parseJson(row.payload)
  };
}

function canonicalCollection(input) {
  const meta = (input && input.collection) || {};
  const slug = core.text(meta.slug);
  if (!slug) return { id: core.text(input && input.collectionId), name: core.text(input && input.collectionName) };
  const name = core.text(meta.name) || slug;
  return {
    id: collections.canonicalId({ name, slug }),
    name,
    gameDomain: core.text(meta.gameDomain).toLowerCase(),
    revision: Number(meta.revision) || 0
  };
}

/** Store an extension-collected revision as local evidence. */
function syncCollection(input) {
  const meta = (input && input.collection) || {};
  const items = Array.isArray(input && input.items) ? input.items : [];
  const slug = core.text(meta.slug);
  if (!slug) return { ok: false, error: '缺少 collection slug' };
  const gameDomain = core.text(meta.gameDomain).toLowerCase();
  if (!gameDomain) return { ok: false, error: '缺少 collection gameDomain' };

  // Identity is (game, slug), never the Nexus numeric id: the URL importer and
  // the extension used different keys before, which duplicated the collection.
  const name = core.text(meta.name) || slug;
  const id = collections.canonicalId({ name, slug });
  const gameId = core.text(meta.gameId);
  const revision = Number(meta.revision) || 0;
  const pageUrl = core.text(meta.pageUrl) ||
    'https://www.nexusmods.com/games/' + gameDomain + '/collections/' + slug +
    (revision ? '/revisions/' + revision : '');
  const now = Date.now();

  run(
    `INSERT INTO collection_meta
      (id, slug, name, game_id, game_domain, revision, revision_id, mod_count, total_size, page_url, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
      slug = excluded.slug, name = excluded.name,
      game_id = CASE WHEN excluded.game_id <> '' THEN excluded.game_id ELSE collection_meta.game_id END,
      game_domain = CASE WHEN excluded.game_domain <> '' THEN excluded.game_domain ELSE collection_meta.game_domain END,
      revision = CASE WHEN excluded.revision > 0 THEN excluded.revision ELSE collection_meta.revision END,
      mod_count = CASE WHEN excluded.mod_count > 0 THEN excluded.mod_count ELSE collection_meta.mod_count END,
      total_size = CASE WHEN excluded.total_size > 0 THEN excluded.total_size ELSE collection_meta.total_size END,
      page_url = CASE WHEN excluded.page_url <> '' THEN excluded.page_url ELSE collection_meta.page_url END,
      updated_at = excluded.updated_at`,
    [id, slug, name, gameId, gameDomain, revision, core.text(meta.revisionId),
      Number(meta.modCount) || items.length, Number(meta.totalSize) || 0, pageUrl, now]
  );

  // An older row may be keyed by the Nexus numeric id; fold it into ours.
  collections.mergeDuplicateCollections();

  let files = 0;
  let modMeta = 0;
  for (const item of items) {
    const modId = core.text(item.modId);
    const fileId = core.text(item.fileId);
    if (!modId || !fileId) continue;
    run(
      `INSERT INTO collection_files
        (collection_id, collection_name, mod_id, file_id, filename, version, mod_name, updated_at,
         game_id, game_domain, author, size_bytes, page_url, local_mod_id, local_file_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '')
       ON CONFLICT(collection_id, mod_id, file_id) DO UPDATE SET
         collection_name = excluded.collection_name,
         filename = CASE WHEN excluded.filename <> '' THEN excluded.filename ELSE collection_files.filename END,
         version = CASE WHEN excluded.version <> '' THEN excluded.version ELSE collection_files.version END,
         mod_name = CASE WHEN excluded.mod_name <> '' THEN excluded.mod_name ELSE collection_files.mod_name END,
         game_id = CASE WHEN excluded.game_id <> '' THEN excluded.game_id ELSE collection_files.game_id END,
         game_domain = CASE WHEN excluded.game_domain <> '' THEN excluded.game_domain ELSE collection_files.game_domain END,
         author = CASE WHEN excluded.author <> '' THEN excluded.author ELSE collection_files.author END,
         size_bytes = CASE WHEN collection_files.size_bytes > 0 THEN collection_files.size_bytes
                           ELSE excluded.size_bytes END,
         page_url = CASE WHEN excluded.page_url <> '' THEN excluded.page_url ELSE collection_files.page_url END,
         updated_at = excluded.updated_at`,
      [id, name + ' [' + slug + ']', modId, fileId,
        core.text(item.uri || item.fileName), core.text(item.version), core.text(item.modName), now,
        gameId, gameDomain, core.text(item.author), Number(item.sizeBytes) || 0, core.text(item.pageUrl)]
    );
    files += 1;

    if (!gameId) continue;
    run(
      `INSERT INTO mod_meta
        (mod_id, game_id, name, version, author, game_domain, fetched_at, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'extension')
       ON CONFLICT(mod_id, game_id) DO UPDATE SET
         name = CASE WHEN mod_meta.name <> '' THEN mod_meta.name ELSE excluded.name END,
         version = CASE WHEN excluded.version <> '' THEN excluded.version ELSE mod_meta.version END,
         author = CASE WHEN mod_meta.author <> '' THEN mod_meta.author ELSE excluded.author END,
         game_domain = CASE WHEN excluded.game_domain <> '' THEN excluded.game_domain ELSE mod_meta.game_domain END,
         fetched_at = excluded.fetched_at,
         error = CASE WHEN mod_meta.error = '' THEN 'extension' ELSE mod_meta.error END`,
      [modId, gameId, core.text(item.modName), core.text(item.version), core.text(item.author), gameDomain, now]
    );
    modMeta += 1;
  }

  // A page-side revision can also recover local file ids; merge aliases first,
  // then turn the manifest into per-file tags.
  const dedupe = require('./indexer.js').canonicalizeIndex();
  const linked = collections.linkCollectionFiles(id);
  return { ok: true, id, items: files, modMeta, linked, dedupe, source: 'extension' };
}

/** Create or update a download task. Kind is explicit: 'mod' or 'collection'. */
async function recordTask(input) {
  const body = input || {};
  const kind = body.kind === 'collection' ? 'collection' : 'mod';
  const item = (body.item && typeof body.item === 'object') ? body.item : {};
  const collection = (body.collection && typeof body.collection === 'object') ? body.collection : {};
  const modId = core.text(body.modId || item.modId);
  const fileId = core.text(body.fileId || item.fileId);
  if (kind === 'mod' && (!modId || !fileId)) return { ok: false, error: '单个 Mod 任务需要 modId 与 fileId' };
  if (kind === 'collection' && !core.text(collection.slug || collection.name || body.collectionId)) {
    return { ok: false, error: 'Collection 任务需要 collection 信息' };
  }

  const canonical = canonicalCollection(body);
  const gameDomain = core.text(body.gameDomain || collection.gameDomain).toLowerCase();
  const now = Date.now();
  const id = core.text(body.id) || (kind === 'collection'
    ? 'collection:' + core.text(collection.slug || canonical.id) + ':' + core.text(collection.revision) + ':' + now
    : 'mod:' + modId + ':' + fileId + ':' + now);
  const existing = taskRow(get('SELECT * FROM tasks WHERE id = ?', [id]));
  const payload = Object.assign({}, existing && existing.payload, body.payload || {});
  if (item && Object.keys(item).length) payload.item = Object.assign({}, payload.item, item);
  if (Object.keys(collection).length) payload.collection = Object.assign({}, payload.collection, collection);
  if (Array.isArray(body.items)) payload.items = body.items;

  const total = Number(body.total !== undefined ? body.total : (payload.items ? payload.items.length : (existing && existing.total) || 0)) || 0;
  const done = Number(body.done !== undefined ? body.done : (existing && existing.done) || 0) || 0;
  let status = core.text(body.status) || (existing && existing.status) || 'queued';
  if (!body.status && total > 0 && done >= total) status = 'done';
  else if (!body.status && done > 0) status = 'running';

  // Legacy aggregate row: kept so an older extension build still shows up.
  run(
    `INSERT INTO tasks
      (id, kind, status, collection_id, collection_name, game_domain, total, done, created_at, updated_at, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
      kind = excluded.kind, status = excluded.status,
      collection_id = excluded.collection_id, collection_name = excluded.collection_name,
      game_domain = excluded.game_domain, total = excluded.total, done = excluded.done,
      updated_at = excluded.updated_at, payload = excluded.payload`,
    [id, kind, status, canonical.id, canonical.name || core.text(body.collectionName),
      gameDomain || canonical.gameDomain || (existing && existing.gameDomain),
      total, done, (existing && existing.createdAt) || now, now, JSON.stringify(payload)]
  );

  const entries = kind === 'collection'
    ? (Array.isArray(body.items) ? body.items : [])
    : [Object.keys(item).length
        ? item
        : { modId, fileId, filename: core.text(body.filename), version: core.text(body.version) }];

  const tasks = [];
  for (const entry of entries) {
    const task = await fileTasks.ensureFileTask(entry, gameDomain, kind === 'collection' ? canonical.id : '');
    if (task) tasks.push(task);
  }

  // A single-file report can also carry the dispatch moment. Collection
  // batches are marked per file by /api/index/note-dispatched instead.
  if (kind === 'mod' && tasks[0]) {
    if (body.status === 'completed') {
      fileTasks.markCompleted(tasks[0].game_domain, tasks[0].mod_id, tasks[0].file_id);
    } else if (body.status === 'dispatched' || body.status === 'done') {
      fileTasks.markDispatched(tasks[0].game_domain, tasks[0].mod_id, tasks[0].file_id, {
        filename: core.text(item.filename || body.filename),
        version: core.text(item.version || body.version)
      });
    }
  }

  return {
    ok: true,
    task: taskRow(get('SELECT * FROM tasks WHERE id = ?', [id])),
    fileTasks: tasks.map((task) => ({
      gameDomain: task.game_domain,
      modId: task.mod_id,
      fileId: task.file_id,
      status: task.status
    }))
  };
}

/** File-level task list (the UI reads this); legacy rows are not exposed. */
function listTasks(filters) {
  return fileTasks.listTasks(filters);
}

module.exports = { syncCollection, recordTask, listTasks };
