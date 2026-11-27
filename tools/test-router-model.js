'use strict';

/**
 * Integration checks for the v2 model (game key + file tasks + collection tags).
 * Uses a throw-away data directory, so the real index is never touched.
 *
 * Run: node tools\test-router-model.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modtrace-model-'));
process.env.MODTRACE_DATA_DIR = dir;
process.env.MODTRACE_DB_PATH = path.join(dir, 'modtrace.db');

const { get, run, all } = require('../router/db.js');
const core = require('../router/lib/core.js');
const links = require('../router/lib/links.js');
const collections = require('../router/services/collections.js');
const fileTasks = require('../router/services/file-tasks.js');
const extensionSync = require('../router/services/extension-sync.js');
const indexer = require('../router/services/indexer.js');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('ok   ' + name);
  } catch (err) {
    console.error('FAIL ' + name + ': ' + err.message);
    process.exitCode = 1;
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok   ' + name);
  } catch (err) {
    console.error('FAIL ' + name + ': ' + err.message);
    process.exitCode = 1;
  }
}

const now = Date.now();

function seedIndex(game, modId, fileId, filename, status, overrides) {
  const extra = overrides || {};
  run(
    `INSERT INTO file_index
      (game_domain, mod_id, file_id, filename, size, mod_name, version, status, path,
       downloaded_at, updated_at, official_mod_id, official_file_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [game, modId, fileId, filename, extra.size || 100, extra.modName || filename,
      extra.version || '1.0', status, extra.path || ('C:\\downloads\\' + filename),
      extra.downloadedAt || now, now, extra.officialMod || '', extra.officialFile || '']
  );
}

function seedCollection(id, slug, name, gameDomain) {
  run(
    `INSERT INTO collection_meta (id, slug, name, game_id, game_domain, revision, updated_at)
     VALUES (?, ?, ?, '', ?, 1, ?)`,
    [id, slug, name, gameDomain, now]
  );
}

function seedManifestFile(collectionId, modId, fileId, filename, gameDomain) {
  run(
    `INSERT INTO collection_files
      (collection_id, collection_name, mod_id, file_id, filename, version, mod_name, updated_at, game_domain)
     VALUES (?, ?, ?, ?, ?, '1.0', ?, ?, ?)`,
    [collectionId, collectionId, modId, fileId, filename, filename, now, gameDomain]
  );
}

async function main() {
  seedIndex('stellarblade', '98', '408', 'Stellar Sex Menu-98-408-2-0.zip', 'present', {
    officialMod: '98', officialFile: '408', modName: 'Stellar Sex Menu', version: '2.0'
  });
  seedIndex('skyrimspecialedition', '98', '408', 'Same ids other game.zip', 'present', {
    modName: 'Skyrim mod 98', version: '9.9'
  });
  seedIndex('stellarblade', '5', '7', 'Loose file-5-7-1-0.zip', 'present', { modName: 'Loose', version: '1.0' });

  seedCollection('C1 Collection [slug1]', 'slug1', 'C1 Collection', 'stellarblade');
  seedManifestFile('C1 Collection [slug1]', '98', '408', 'Stellar Sex Menu-98-408-2-0.zip', 'stellarblade');

  collections.linkCollectionFiles('C1 Collection [slug1]');
  check('manifest becomes a tag on the local file', () => {
    const tags = links.tagsForFile('stellarblade', '98', '408');
    assert.strictEqual(tags.length, 1);
    assert.strictEqual(tags[0].id, 'C1 Collection [slug1]');
  });

  const t1 = await fileTasks.ensureFileTask({ modId: '98', fileId: '408', version: '2.0' }, 'stellarblade', 'C1 Collection [slug1]');
  check('indexed present file becomes a completed task', () => {
    assert.strictEqual(t1.status, 'completed');
    assert.strictEqual(t1.game_domain, 'stellarblade');
  });

  await fileTasks.ensureFileTask({ modId: '98', fileId: '408', version: '2.0' }, 'stellarblade', 'C2 Other [slug2]');
  check('same file from a second collection reuses the task (one row)', () => {
    const rows = all("SELECT * FROM file_tasks WHERE game_domain = 'stellarblade' AND mod_id = '98' AND file_id = '408'");
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(links.tagsForFile('stellarblade', '98', '408').length, 2);
  });

  const otherGame = await fileTasks.ensureFileTask({ modId: '98', fileId: '408', version: '9.9' }, 'skyrimspecialedition', '');
  check('same modId/fileId in another game is a separate task', () => {
    assert.strictEqual(otherGame.status, 'completed');
    assert.strictEqual(otherGame.game_domain, 'skyrimspecialedition');
    assert.strictEqual(get("SELECT COUNT(*) c FROM file_tasks WHERE mod_id = '98' AND file_id = '408'").c, 2);
  });

  const queued = await fileTasks.ensureFileTask({ modId: '4242', fileId: '1', version: '3.0' }, 'stellarblade', 'C1 Collection [slug1]');
  check('unknown file starts queued and is tagged', () => {
    assert.strictEqual(queued.status, 'queued');
    assert.strictEqual(links.tagsForFile('stellarblade', '4242', '1').length, 1);
  });

  fileTasks.markDispatched('stellarblade', '4242', '1', { filename: 'new.zip', version: '3.0' });
  check('dispatch moves the task forward', () => {
    assert.strictEqual(fileTasks.find('stellarblade', '4242', '1').status, 'dispatched');
  });

  run(
    `INSERT INTO file_index (game_domain, mod_id, file_id, filename, size, version, status, path, downloaded_at, updated_at)
     VALUES ('stellarblade', '4242', '1', 'new.zip', 200, '3.0', 'present', 'C:\\downloads\\new.zip', ?, ?)`,
    [now, now]
  );
  fileTasks.reconcile();
  check('landing on disk completes the task', () => {
    assert.strictEqual(fileTasks.find('stellarblade', '4242', '1').status, 'completed');
  });

  check('loose download has no collection tag', () => {
    assert.strictEqual(links.tagsForFile('stellarblade', '5', '7').length, 0);
  });

  const legacy = await extensionSync.recordTask({
    kind: 'collection',
    status: 'queued',
    gameDomain: 'stellarblade',
    collection: { slug: 'slug1', name: 'C1 Collection', gameDomain: 'stellarblade', revision: 1 },
    total: 1,
    done: 0,
    items: [{ modId: '5252', fileId: '2', modName: 'Legacy', version: '1.0', uri: 'legacy.zip' }]
  });
  check('extension report creates one file task and a canonical collection link', () => {
    assert.strictEqual(legacy.ok, true);
    assert.strictEqual(legacy.task.collectionId, 'C1 Collection [slug1]');
    assert.strictEqual(fileTasks.find('stellarblade', '5252', '2').status, 'queued');
    assert.strictEqual(links.tagsForFile('stellarblade', '5252', '2')[0].id, 'C1 Collection [slug1]');
  });

  check('task list carries game name and collection tags', () => {
    const tasks = fileTasks.listTasks({ gameDomain: 'stellarblade' });
    const task = tasks.find((item) => item.modId === '5252');
    assert.ok(task);
    assert.strictEqual(task.gameName, 'stellarblade');
    assert.strictEqual(task.collections.length, 1);
  });

  check('stats group by game', () => {
    const stats = fileTasks.statsByGame();
    const stellar = stats.find((item) => item.gameDomain === 'stellarblade');
    assert.ok(stellar.total >= 3);
    assert.ok(stats.some((item) => item.gameDomain === 'skyrimspecialedition'));
  });

  check('resource key is game-scoped', () => {
    assert.notStrictEqual(
      core.resourceKey('stellarblade', '98', '408'),
      core.resourceKey('skyrimspecialedition', '98', '408')
    );
  });

  // --- adopting an existing 0.3.2 archive tree -------------------------------
  const downloads = path.join(dir, 'downloads');
  const collectionsRoot = path.join(downloads, 'Collections');
  const c1 = path.join(collectionsRoot, 'C1');
  const c2 = path.join(collectionsRoot, 'C2');
  fs.mkdirSync(c1, { recursive: true });
  fs.mkdirSync(c2, { recursive: true });
  const archiveName = 'Legacy Mod-777-1-2-0-1700000000.zip';
  const copyA = path.join(c1, archiveName);
  const copyB = path.join(c2, archiveName);
  fs.writeFileSync(copyA, Buffer.alloc(2048, 1));
  fs.writeFileSync(copyB, Buffer.alloc(2048, 1));

  const adopted = indexer.adoptFiles([
    { full: copyA, name: archiveName, size: 2048, mtimeMs: now, root: downloads, collectionRoot: collectionsRoot },
    { full: copyB, name: archiveName, size: 2048, mtimeMs: now, root: downloads, collectionRoot: collectionsRoot }
  ], { records: [] });

  check('one logical file is adopted once, with both physical copies', () => {
    assert.strictEqual(adopted.added, 1);
    assert.strictEqual(adopted.duplicates, 1);
    const rows = all("SELECT * FROM file_index WHERE mod_id = '777' AND file_id = '1'");
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(indexer.locationsOf('', '777', '1').length, 2);
  });

  check('both containing collection folders become tags', () => {
    const tags = links.tagsForFile('', '777', '1').map((tag) => tag.name).sort();
    assert.deepStrictEqual(tags, ['C1', 'C2']);
  });

  check('adopted local files appear as completed file tasks', () => {
    fileTasks.backfillFromIndex();
    const task = fileTasks.find('', '777', '1');
    assert.ok(task);
    assert.strictEqual(task.status, 'completed');
  });

  run(
    `INSERT INTO mod_meta (mod_id, game_id, name, game_domain, fetched_at, error)
     VALUES ('777', '7804', 'Legacy Mod', 'stellarblade', ?, '')`,
    [now]
  );
  check('cached official metadata moves an unknown-game row into that game', () => {
    const moved = indexer.backfillGamesFromMeta();
    assert.strictEqual(moved.moved, 1);
    const row = all("SELECT * FROM file_index WHERE mod_id = '777' AND file_id = '1'")[0];
    assert.strictEqual(row.game_domain, 'stellarblade');
    assert.strictEqual(indexer.locationsOf('stellarblade', '777', '1').length, 2);
    assert.strictEqual(links.tagsForFile('stellarblade', '777', '1').length, 2);
    assert.strictEqual(all("SELECT * FROM file_locations WHERE mod_id = '777'").length, 2);
  });

  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* db handle still open on Windows */ }
  console.log(passed + ' integration checks passed');
}

main().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
