'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-dispatch-'));
const cfg = {
  downloadDir: path.join(dir, 'loose'),
  collectionRoot: path.join(dir, 'collections'),
  idmPath: path.join(dir, 'missing.exe')
};
Object.assign(process.env, {
  MODTRACE_DATA_DIR: dir, MODTRACE_DB_PATH: path.join(dir, 'test.db'),
  MODTRACE_BRIDGE_URL: 'http://127.0.0.1:1',
  NEXUS_BRIDGE_CONFIG: path.join(dir, 'test-config.json'),
  NEXUS_BRIDGE_LOG: path.join(dir, 'test.log'),
  NEXUS_BRIDGE_DRY_RUN: '0', NEXUS_BRIDGE_COLLECTION_ROOT: ''
});
fs.writeFileSync(process.env.NEXUS_BRIDGE_CONFIG, JSON.stringify(cfg));
const adapter = require('../bridge/service.js');
const { db, all, get, run } = require('../router/db.js');
const { dispatch, reconcile } = require('../router/services/dispatch.js');
const indexer = require('../router/services/indexer.js');
const tasks = require('../router/services/file-tasks.js');
const input = {
  gameDomain: 'skyrim', modId: '42', fileId: '123', subdir: 'First [abc]',
  filename: 'demo.zip', url: 'https://cdn.nexusmods.com/file.zip?secret=EXAMPLE'
};
const fake = {
  prepare: adapter.prepare,
  launch: async plan => ({ ok: true, id: plan.id, dir: plan.dir, filename: plan.filename })
};
test.after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reservations survive concurrent requests, the library waits for the exact collection path', async () => {
  const [a, b] = await Promise.all([dispatch(input, fake), dispatch({ ...input, subdir: 'Other' }, fake)]);
  assert.equal(a.recorded, true);
  assert.equal(b.skipped, 'active');
  assert.equal(a.id, b.id);
  assert.equal((await dispatch({ ...input, modId: '67' }, fake)).skipped, 'active');
  assert.equal(all('SELECT * FROM download_attempts').length, 1);
  assert.equal(tasks.find('skyrim', '42', '123').source_url, '');
  assert.equal(tasks.find('skyrim', '42', '123').status, 'dispatched');
  await indexer.verifyAll();
  assert.equal(indexer.find('42', '123', 'skyrim').status, 'pending');
  const target = path.join(a.dir, a.filename);
  fs.writeFileSync(target, 'archive');
  // A file completed while the process was offline must win over the timeout.
  run('UPDATE file_index SET downloaded_at=1 WHERE mod_id=?', [input.modId]);
  reconcile();
  await indexer.pollPending();
  tasks.reconcile();
  assert.equal(get('SELECT status FROM download_attempts WHERE id=?', [a.id]).status, 'landed');
  assert.equal(indexer.find('42', '123', 'skyrim').path, target);
  assert.equal(tasks.find('skyrim', '42', '123').status, 'completed');
  assert.equal((await dispatch(input, fake)).skipped, 'disk');
  assert.equal(fs.readFileSync(target, 'utf8'), 'archive');
  assert.equal(all('SELECT * FROM download_attempts').length, 1);
});

test('launch failure releases the reservation, and another game gets its own task', async () => {
  const other = { ...input, gameDomain: 'fallout4', subdir: 'Second' };
  await assert.rejects(dispatch(other), /IDM executable not found/);
  assert.equal(tasks.find('fallout4', '42', '123'), undefined);
  const sent = await dispatch(other, fake);
  assert.ok(sent.recorded);
  assert.equal(tasks.find('fallout4', '42', '123').status, 'dispatched');
  assert.equal(tasks.find('skyrim', '42', '123').status, 'completed');
  assert.equal(get("SELECT count(*) n FROM download_attempts WHERE status='failed'").n, 1);
});

test('unidentified downloads reserve a destination but never invent a Mod ID', async () => {
  const manual = { filename: 'manual.7z', url: input.url };
  const sent = await dispatch(manual, fake);
  assert.equal(sent.recorded, false);
  assert.equal((await dispatch(manual, fake)).skipped, 'active');
  assert.equal(get("SELECT count(*) n FROM file_tasks WHERE mod_id=''").n, 0);
  run('UPDATE download_attempts SET created_at=1 WHERE id=?', [sent.id]);
  reconcile();
  assert.equal(get('SELECT status FROM download_attempts WHERE id=?', [sent.id]).status, 'expired');
});

test('an uncertain handoff remains reserved across process restarts', async () => {
  const item = { ...input, fileId: '789', filename: 'restarted.zip' };
  const first = await dispatch(item, fake);
  run("UPDATE download_attempts SET status='starting' WHERE id=?", [first.id]);
  const child = require('node:child_process').spawnSync(process.execPath, ['-e', [
    "const service = require('./bridge/service.js');",
    "const {dispatch} = require('./router/services/dispatch.js');",
    "const adapter = {prepare:service.prepare, launch() { throw Error('unexpected second launch'); }};",
    "dispatch(JSON.parse(process.argv[1]), adapter).then(result => console.log(JSON.stringify(result)));"
  ].join('\n'), JSON.stringify(item)], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const second = JSON.parse(child.stdout);
  assert.equal(second.skipped, 'active');
  assert.equal(second.id, first.id);
});

test('explicit replacement restores the old file on spawn failure', async () => {
  const target = path.join(cfg.downloadDir, 'replace.zip');
  fs.writeFileSync(target, 'old');
  const badExe = path.join(dir, 'not-an-executable');
  fs.mkdirSync(badExe);
  fs.writeFileSync(process.env.NEXUS_BRIDGE_CONFIG, JSON.stringify({ ...cfg, idmPath: badExe }));
  adapter.ping();
  await assert.rejects(dispatch({ filename: 'replace.zip', url: input.url, onExisting: 'replace', exactBytes: 5 }));
  assert.equal(fs.readFileSync(target, 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(cfg.downloadDir), ['replace.zip']);
});

test('replacement waits for a stable, exact size and preserves a backup', async () => {
  const transfer = require('../router/services/dispatch.js');
  const request = { ...input, fileId: '911', filename: 'safe.zip', onExisting: 'replace', exactBytes: 6 };
  const target = path.join(cfg.collectionRoot, input.subdir, request.filename);
  fs.writeFileSync(target, 'old');
  await assert.rejects(dispatch({ ...request, exactBytes: 0 }, fake), /精确/);
  const sent = await dispatch(request, fake);
  const { stage } = get('SELECT stage FROM download_attempts WHERE id=?', [sent.id]);
  const now = Date.now();
  fs.writeFileSync(stage, 'new');
  reconcile(now);
  await indexer.verifyAll();
  assert.equal(indexer.find(input.modId, '911', input.gameDomain).status, 'pending');
  assert.equal(transfer.check({ subdir: request.subdir, names: [request.filename] }).files[request.filename].exists, false);
  fs.appendFileSync(stage, 'zip');
  reconcile(now + 1000);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old');
  reconcile(now + 4000);
  assert.equal(fs.readFileSync(target, 'utf8'), 'newzip');
  assert.equal(fs.readFileSync(target + '.' + sent.id + '.bak', 'utf8'), 'old');
  assert.equal(tasks.find(input.gameDomain, '42', '911').status, 'completed');
  assert.equal((await dispatch({ ...request, onExisting: 'skip', subdir: 'Other' }, fake)).skipped, 'index');
  const pre = transfer.preflight({ subdir: 'Other', items: [{ ...request, key: 'a', uri: request.filename }] });
  assert.equal(pre.statuses.a.duplicate, 'index');
});

test('oversized or concurrently changed replacement never overwrites original', async () => {
  for (const name of ['oversize', 'changed']) {
    const filename = name + '.zip';
    const target = path.join(cfg.downloadDir, filename);
    fs.writeFileSync(target, 'original');
    const sent = await dispatch({ filename, url: input.url, exactBytes: 4, onExisting: 'replace' }, fake);
    const { stage } = get('SELECT stage FROM download_attempts WHERE id=?', [sent.id]);
    fs.writeFileSync(stage, name === 'oversize' ? 'invalid' : 'good');
    reconcile();
    if (name === 'changed') fs.writeFileSync(target, 'editing');
    reconcile(Date.now() + 5000);
    assert.equal(get('SELECT status FROM download_attempts WHERE id=?', [sent.id]).status, 'failed');
    assert.equal(fs.readFileSync(target, 'utf8'), name === 'oversize' ? 'original' : 'editing');
  }
});

test('paused and cancelled file tasks reject all handoffs until resumed', async () => {
  const item = { ...input, modId: '777', filename: 'control.zip' };
  await tasks.ensureFileTask(item, item.gameDomain);
  for (const [action, state] of [['pause', 'paused'], ['cancel', 'cancelled']]) {
    tasks.control({ ...item, action });
    assert.equal((await dispatch(item, fake)).skipped, state);
  }
  tasks.control({ ...item, action: 'resume' });
  assert.ok((await dispatch(item, fake)).recorded);
  assert.throws(() => tasks.control({ ...item, action: 'cancel' }));
});

test('losing the desktop response keeps the attempt reserved until reconciliation', async () => {
  const item = { ...input, modId: '888', filename: 'uncertain.zip' };
  const lost = { prepare: adapter.prepare, launch: async () => {
    throw Object.assign(new Error('no acknowledgement'), { uncertain: true });
  } };
  await assert.rejects(dispatch(item, lost), /acknowledgement/);
  assert.equal((await dispatch(item, fake)).skipped, 'active');
  fs.writeFileSync(path.join(cfg.collectionRoot, input.subdir, item.filename), 'landed');
  reconcile();
  assert.equal((await dispatch(item, fake)).skipped, 'disk');
});
