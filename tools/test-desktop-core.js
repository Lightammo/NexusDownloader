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
    fs.mkdirSync('tmp', { recursive: true });
    const temp = fs.mkdtempSync(path.resolve('tmp', 'mt-parity-'));
    try {
      const copy = path.join(temp, 'test.db');
      fs.copyFileSync(path.join(process.argv[2], 'modtrace.db'), copy);
      const db = new DatabaseSync(copy, { readOnly: true });
      try { await compare(db.prepare('SELECT * FROM file_index').all()); }
      finally { db.close(); }
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  }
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
