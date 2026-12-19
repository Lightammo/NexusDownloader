'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const channel = require('../router/lib/desktop-core.js');
const { dedupeIndex } = require('../router/lib/core.js');

async function compare(rows) {
  const indices = await channel.call('library', rows);
  assert.deepEqual(indices.map(i => rows[i]), dedupeIndex(rows));
  console.error('Desktop library matched Node for ' + rows.length + ' inputs');
}

async function main() {
  assert.ok(channel.enabled, 'Run via dotnet run --project tools/CoreTests');
  const row = { game_domain: 'skyrim', mod_id: '5', file_id: '1', status: 'present',
    path: 'D:\\测试 目录\\重复.zip', size: 32, downloaded_at: 10 };
  const official = { ...row, official_mod_id: '5', official_file_id: '2' };
  await Promise.all([
    compare([]),
    compare([row, { ...row, mod_id: '7', path: 'd://测试 目录/重复.zip', author: 'Player' },
      { ...official, file_id: '2' }, { ...official, file_id: '3', updated_at: 150 },
      { ...official, file_id: '4', game_domain: 'other' }, { ...row, updated_at: 500 }]),
    compare(Array.from({ length: 10000 }, (_, i) => ({ ...row, mod_id: String(i), path: i + '.zip' })))
  ]);
  if (process.argv[2]) {
    const { DatabaseSync } = require('node:sqlite');
    const copy = process.env.MODTRACE_DB_PATH;
    fs.copyFileSync(path.join(process.argv[2], 'modtrace.db'), copy, fs.constants.COPYFILE_EXCL);
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      const rows = db.prepare('SELECT * FROM file_index').all();
      await compare(rows);
      assert.deepEqual(await channel.call('index', {}), JSON.parse(JSON.stringify(dedupeIndex(rows))));
    } finally { db.close(); }
  }
  const store = require('../router/db.js');
  const visits = require('../router/services/visits.js');
  try {
    store.db.exec('BEGIN IMMEDIATE');
    store.db.exec("INSERT INTO visit_log(mod_id, game_domain, last_seen_at) VALUES('test', 'core-test', 101)");
    const interval = { from: 100, to: 102 };
    const previous = await channel.call('visits', interval);
    assert.ok(!previous.some(v => v.game === 'core-test'));
    store.db.exec('COMMIT');
    const after = await channel.call('visits', interval);
    assert.ok(after.some(v => v.game === 'core-test'));
    assert.deepEqual(after, visits.listUndownloaded(100, 102));
    assert.deepEqual(await channel.call('index', {}),
      JSON.parse(JSON.stringify(dedupeIndex(store.all('SELECT * FROM file_index')))));
    process.env.NEXUS_BRIDGE_CONFIG = path.join(process.env.MODTRACE_DATA_DIR, 'mock.json');
    process.env.NEXUS_BRIDGE_LOG = path.join(process.env.MODTRACE_DATA_DIR, 'test.log');
    fs.writeFileSync(process.env.NEXUS_BRIDGE_CONFIG, JSON.stringify({ dryRun: true, downloadDir: process.env.MODTRACE_DATA_DIR }));
    const tasks = require('../router/services/file-tasks.js');
    store.db.exec("INSERT INTO file_tasks(game_domain,mod_id,file_id,status) VALUES('core-test','1','2','queued')");
    store.db.exec("INSERT INTO queue_jobs(game_domain,mod_id,file_id,payload) VALUES('core-test','1','2','{}')");
    const queue = require('../router/services/queue.js');
    store.run("UPDATE queue_jobs SET payload=? WHERE game_domain='core-test'", [JSON.stringify({
      filename: '例子.zip', subdir: 'Example', referrer: 'https://www.nexusmods.com/game/mods/1', privateField: 'hidden'
    })]);
    const expectedQueue = JSON.parse(JSON.stringify(queue.list()));
    assert.deepEqual(await channel.call('queue', {}), expectedQueue);
    assert.deepEqual(await queue.desktopList(), expectedQueue);
    for (const filter of [{}, { game: 'core-test' }, { game: '' }, { status: 'completed' }, { status: 'queued' }]) {
      const expected = tasks.listTasks({ gameDomain: filter.game, status: filter.status });
      assert.deepEqual(await channel.call('tasks', filter), expected);
    }
    assert.deepEqual(await channel.call('stats', {}), tasks.statsByGame());
    console.error('SQLite reads matched before and after WAL commit');
  } finally { store.db.close(); }
  const evidence = [
    { key: 'a', diskSize: 0, expected: 0, indexed: true, active: true },
    { key: 'b', diskSize: 1, expected: 42, indexed: false, active: false },
    { key: 'c', diskSize: null, expected: 0, indexed: true, active: true },
    { key: 'd', diskSize: null, expected: 0, indexed: false, active: true },
    { key: '__proto__', diskSize: null, expected: 0, indexed: false, active: false }
  ];
  assert.deepEqual(await channel.call('preflight', evidence),
    JSON.parse(JSON.stringify(require('../router/lib/preflight.js')(evidence))));
  const request = {
    id: 'dl_example', directory: 'D:\\测试 目录', filename: 'a b.zip', silent: true,
    executable: 'D:\\fake\\IDMan.exe', url: 'https://cdn.nexusmods.com/example?example=1&x=2',
    exists: false, stage: ''
  };
  const args = ['/n', '/d', request.url, '/p', request.directory, '/f', request.filename];
  assert.deepEqual(await channel.call('idm', request), args);
  request.exists = true;
  await assert.rejects(channel.call('idm', request), /无效参数/);
  request.stage = path.join(request.directory, '.modtrace-dl_example.part');
  assert.deepEqual(await channel.call('idm', request), [...args.slice(0, -1), path.basename(request.stage)]);
  await assert.rejects(channel.call('idm', { ...request, url: 'file:///a' }));
  console.error('IDM arguments verified without launching a process');
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
