'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');

async function port() {
  const socket = http.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const number = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return number;
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.MODTRACE_PACKAGE_TEST ? path.dirname(process.env.MODTRACE_PACKAGE_TEST) : os.tmpdir(), 'mt-integration-'));
  const downloadDir = path.join(root, 'loose files');
  const collectionRoot = path.join(root, 'collections');
  const config = path.join(root, 'bridge-config.json');
  fs.writeFileSync(config, JSON.stringify({ downloadDir, collectionRoot, idmPath: path.join(root, 'absent.exe') }));
  const routerPort = await port();
  let bridgePort = await port();
  while (bridgePort === routerPort) bridgePort = await port();
  const base = 'http://127.0.0.1:';
  const env = {
    ...process.env, MODTRACE_PORT: String(routerPort), MODTRACE_DATA_DIR: root,
    MODTRACE_DB_PATH: path.join(root, 'test.db'), MODTRACE_BRIDGE_URL: '',
    NEXUS_BRIDGE_PORT: String(bridgePort), NEXUS_BRIDGE_CONFIG: config,
    NEXUS_BRIDGE_LOG: path.join(root, 'bridge.log'), NEXUS_BRIDGE_COLLECTION_ROOT: '',
    NEXUS_BRIDGE_DRY_RUN: '1', NEXUS_BRIDGE_ALLOW_ANY: '0'
  };
  const children = [];
  t.after(async () => {
    for (const child of children.reverse()) {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await child.done;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  function start(...args) {
    const child = spawn(process.execPath, args, { cwd: process.env.MODTRACE_PACKAGE_TEST || path.join(__dirname, '..'), env, windowsHide: true });
    children.push(child);
    child.log = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { child.log += data; });
    child.done = once(child, 'exit');
    return child;
  }
  async function request(route, body) {
    const origin = base + (route.startsWith('/api/') ? routerPort : bridgePort);
    const res = await fetch(origin + route, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(2000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return res.json();
  }
  async function ready(child, route = '/api/status') {
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      try {
        const data = await request(route);
        assert.equal(data.pid, child.pid);
        return data;
      } catch (err) { if (err.name !== 'TypeError') throw err; }
      await wait(60);
    }
    throw new Error('Startup failure: ' + child.log);
  }
  return { start, ready, request, downloadDir, collectionRoot, root, env, bridgePort, routerPort };
}

test('desktop owns both ports, uses configured paths and closes both listeners on EOF', { timeout: 15000 }, async t => {
  const { start, ready, request, downloadDir, collectionRoot, root } = await fixture(t);
  const child = start('router/server.js', '--desktop');
  const status = await ready(child);
  assert.equal(status.bridgeMode, 'integrated');
  const queue = await request('/api/queue/submit', {
    gameDomain: 'skyrim', gameId: '1', name: 'Queue', slug: 'queue',
    items: [{ modId: '21', fileId: '30', uri: 'queue.zip' }]
  });
  assert.equal(queue.added, 1);
  const { job } = await request('/api/queue/claim', {});
  assert.ok(job.lease);
  assert.equal((await request('/api/queue/result', { ...job, url: 'https://cdn.nexusmods.com/queue.zip' })).ok, true);
  assert.equal((await request('/api/queue')).jobs[0].state, 'skipped');
  assert.equal(status.bridge, true);
  assert.equal((await request('/ping')).pid, child.pid);
  const item = { gameDomain: 'skyrim', modId: '1', fileId: '2', url: 'https://cdn.nexusmods.com/sample.zip?token=PRIVATE', filename: 'sample.zip' };
  const dry = await request('/download', item);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.dir, downloadDir);
  const batch = await request('/download', { ...item, subdir: 'Demo [abc]' });
  assert.equal(batch.dir, path.join(collectionRoot, 'Demo [abc]'));
  assert.equal((await request('/download', { ...item, subdir: '../outside' })).ok, false);
  assert.equal((await request('/download', { url: 'https://example.org/file' })).ok, false);
  assert.ok(!fs.readFileSync(path.join(root, 'bridge.log'), 'utf8').includes('PRIVATE'));
  const existing = path.join(downloadDir, item.filename);
  fs.writeFileSync(existing, 'fixture');
  assert.equal((await request('/check', { names: [item.filename] })).files[item.filename].size, 7);
  assert.equal((await request('/download', item)).skipped, 'disk');
  assert.equal((await request('/api/status')).taskCount, 1);
  const legacy = { gameDomain: 'test', modId: '123', fileId: '99', filename: 'pending.zip' };
  assert.ok((await request('/api/index/note-dispatched', legacy)).ok);
  await request('/api/index/verify', {});
  assert.equal((await request('/api/status')).taskCount, 2);
  assert.equal(fs.readFileSync(existing, 'utf8'), 'fixture');
  child.stdin.end();
  assert.equal((await child.done)[0], 0);
  await assert.rejects(request('/api/status'));
  await assert.rejects(request('/ping'));
});

test('desktop reuses independently launched Bridge without assuming ownership', { timeout: 15000 }, async t => {
  const { start, ready, request } = await fixture(t);
  const bridge = start('bridge/server.js');
  await ready(bridge, '/ping');
  const router = start('router/server.js', '--desktop');
  const status = await ready(router);
  assert.equal(status.bridgeMode, 'external');
  assert.equal(status.bridge, true);
  await request('/api/exit', {});
  assert.equal((await router.done)[0], 0);
  assert.equal((await request('/ping')).pid, bridge.pid);
});

test('unrelated listener is never treated as the download service', { timeout: 10000 }, async t => {
  const { start, bridgePort } = await fixture(t);
  const other = http.createServer((req, res) => res.end('{"ok":true}'));
  other.listen(bridgePort, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const child = start('router/server.js', '--desktop');
  assert.equal((await child.done)[0], 1);
  assert.match(child.log, /occupied/);
  assert.ok(other.listening);
});

test('one pairing gates both ports, with no secrets in diagnostics', async t => {
  const { start, ready, request, routerPort, bridgePort, root } = await fixture(t);
  const child = start('router/server.js', '--desktop');
  await ready(child);
  const { origin } = require('../router/services/pairing.js');
  const { code } = await request('/api/pair/issue', {});
  const result = await fetch('http://127.0.0.1:' + routerPort + '/api/pair/exchange', {
    method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ code })
  });
  const { token } = await result.json();
  assert.equal(token.length, 64);
  for (const endpoint of [bridgePort + '/ping', routerPort + '/api/status']) {
    const url = 'http://127.0.0.1:' + endpoint;
    assert.equal((await fetch(url, { headers: { origin } })).status, 401);
    assert.equal((await fetch(url, { headers: { origin, 'X-ModTrace-Token': token } })).status, 200);
  }
  await request('/api/pair/revoke', {});
  const log = child.log + fs.readFileSync(path.join(root, 'bridge.log'), 'utf8');
  assert.ok(!log.includes(token) && !log.includes(code));
});
