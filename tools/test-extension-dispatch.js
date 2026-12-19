'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');

function worker(reply) {
  const requests = [];
  const storage = { settings: { browseTracking: false }, events: [{ message: 'old' }] };
  let handle, install;
  const chrome = {
    downloads: { onCreated: { addListener() {} } },
    runtime: {
      onMessage: { addListener(fn) { handle = fn; } },
      onInstalled: { addListener(fn) { install = fn; } }
    },
    storage: { local: {
      get: async () => structuredClone(storage),
      set: async patch => Object.assign(storage, patch)
    } }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'), 'utf8'), {
    chrome, importScripts() {}, URL, AbortSignal,
    async fetch(url, options) {
      requests.push({ route: new URL(url).pathname, ...JSON.parse(options.body) });
      return { ok: true, json: async () => ({ ok: true, ...reply }) };
    }
  });
  function send(type) {
    return new Promise(resolve => handle({
      type, key: '1:2:3', modId: '2', fileId: '3', gameDomain: 'skyrim',
      url: 'https://cdn.nexusmods.com/example.zip?secret=PRIVATE', filename: 'example.zip'
    }, {}, resolve));
  }
  return { requests, storage, install, send };
}

test('new desktop records once, legacy bridge still gets a side-channel report', async () => {
  for (const type of ['nd:clickDownload', 'nd:collectionSend']) {
    for (const recorded of [false, true]) {
      const { requests, storage, send, install } = worker({ recorded });
      await install();
      assert.equal(storage.events[0].message, 'old');
      assert.equal(storage.settings.browseTracking, false);
      assert.ok((await send(type)).ok);
      await new Promise(resolve => setImmediate(resolve)); // fire-and-forget legacy report reads pairing state first
      assert.deepEqual(requests.map(req => req.route),
        recorded ? ['/download'] : ['/download', '/api/index/note-dispatched']);
      assert.equal(requests[0].modId, '2');
      assert.equal(requests[0].gameDomain, 'skyrim');
      assert.ok(!JSON.stringify(storage.events).includes('PRIVATE'));
      if (type === 'nd:collectionSend') assert.ok(storage.dispatchLedger['1:2:3']);
    }
  }
});

test('skips and dry runs do not register a transfer', async () => {
  for (const type of ['nd:clickDownload', 'nd:collectionSend', 'nd:manual']) {
    for (const result of [{ skipped: 'disk' }, { skipped: 'active' }, { dryRun: true }]) {
      const { send, requests, storage } = worker(result);
      const reply = await send(type);
      assert.ok(reply.notice);
      assert.equal(requests.length, 1);
      assert.equal(storage.dispatchLedger, undefined);
    }
  }
});
