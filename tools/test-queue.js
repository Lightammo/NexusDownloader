'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-queue-'));
Object.assign(process.env, {
  MODTRACE_DATA_DIR: dir, MODTRACE_DB_PATH: path.join(dir, 'library.db'),
  NEXUS_BRIDGE_CONFIG: path.join(dir, 'local.json'), NEXUS_BRIDGE_LOG: path.join(dir, 'test.log'),
  NEXUS_BRIDGE_COLLECTION_ROOT: '', NEXUS_BRIDGE_DRY_RUN: '0'
});
fs.writeFileSync(process.env.NEXUS_BRIDGE_CONFIG, JSON.stringify({
  collectionRoot: path.join(dir, 'collections'), downloadDir: dir, idmPath: path.join(dir,'absent')
}));
const { db, get } = require('../router/db.js');
const queue = require('../router/services/queue.js');
const dispatch = require('../router/services/dispatch.js');
const engine = {
  prepare: require('../bridge/service.js').prepare,
  launch: async plan => ({ ok: true, id: plan.id })
};
const batch = {
  gameDomain: 'skyrim', gameId: '1', slug: 'test', name: 'Demo', limit: 1, gapSeconds: 2,
  items: ['101', '102', '103'].map(fileId => ({ modId: '3', fileId, uri: fileId + '.zip' }))
};
const now = Date.now();
test.after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('batch is atomic, jobs merge across collections and ignore incoming URLs', () => {
  assert.throws(() => queue.enqueue({ ...batch, items: [batch.items[0], {}] }));
  assert.equal(queue.list().jobs.length, 0);
  assert.equal(queue.enqueue(batch).added, 3);
  assert.equal(queue.enqueue({ ...batch, slug: 'other' }).merged, 3);
  assert.equal(get('SELECT count(*) n FROM collection_file_links').n, 6);
});

test('pause invalidates a lease, cancel survives restart, resume preserves the queue order', async () => {
  const { job } = queue.claim(now);
  queue.control({ id: job.id, action: 'pause' });
  const stale = await queue.resolve({ ...job, url: 'https://cdn.nexusmods.com/1.zip' }, now, engine);
  assert.equal(stale.stale, true);
  queue.control({ id: job.id, action: 'cancel' });
  const child = spawnSync(process.execPath, ['-e',
    "console.log(require('./router/services/queue.js').list().jobs.find(j=>j.id===1).state)"],
    { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
  assert.equal(child.stdout.trim(), 'cancelled');
  queue.control({ id: job.id, action: 'resume' });
  assert.ok(!queue.claim(now + 100).job);
});

test('cooldown, browser loss, verification, stale replies and concurrency limit', async () => {
  const one = queue.claim(now + 2100).job;
  assert.equal(one.fileId, '101');
  await queue.resolve({ ...one, code: 'rate_limited', retryAfterSeconds: 20 }, now + 2200);
  assert.ok(!queue.claim(now + 21000).job);
  const next = queue.claim(now + 23000).job;
  await queue.resolve({ ...next, code: 'challenge' }, now + 24000);
  assert.equal(queue.list(now + 24000).jobs[0].state, 'verification');
  queue.control({ id: one.id, action: 'resume' });
  const lost = queue.claim(now + 26000).job;
  assert.ok(!queue.claim(now + 30000).job);
  const recovered = queue.claim(now + 150000).job;
  assert.notEqual(lost.lease, recovered.lease);
  const result = await queue.resolve({ ...recovered, url: 'https://cdn.nexusmods.com/1.zip?secret=PRIVATE' }, now + 150100, engine);
  assert.ok(result.ok);
  assert.ok(!queue.claim(now + 160000).job);
  const attempt = get('SELECT * FROM download_attempts');
  assert.ok(!JSON.stringify(attempt).includes('PRIVATE'));
  assert.equal(get('SELECT attempt_id FROM queue_jobs WHERE id=1').attempt_id, attempt.id);
  assert.equal((await queue.resolve(recovered, now + 160000, engine)).stale, true);
  fs.writeFileSync(attempt.target, 'file');
  dispatch.reconcile(now + 161000);
  assert.equal(queue.claim(now + 162000).job.fileId, '102');
  assert.equal(get('SELECT state FROM queue_jobs WHERE id=1').state, 'completed');
});

test('bounded retries can be resumed manually', async () => {
  let time = now + 300000;
  queue.control({ id: 3, action: 'cancel' });
  for (let i = 0; i < 3; i++) {
    const { job } = queue.claim(time);
    assert.equal(job.fileId, '102');
    await queue.resolve({ ...job, code: 'no_link' }, time);
    time += 60000;
  }
  assert.equal(get('SELECT state FROM queue_jobs WHERE id=2').state, 'failed');
  queue.control({ id: 2, action: 'resume' });
  assert.equal(queue.claim(time).job.fileId, '102');
});
