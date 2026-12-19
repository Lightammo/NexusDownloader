'use strict';

// Router-only launches and existing external bridges keep their 1.x HTTP contract.
// A desktop-owned bridge exposes the same reads directly, without localhost round trips.

const cfg = require('../config.js');
const { text } = require('./core.js');

let local = null;

async function attach(download) {
  if (process.env.MODTRACE_BRIDGE_URL) return;
  if (!Number.isInteger(cfg.BRIDGE_PORT) || cfg.BRIDGE_PORT <= 1024 || cfg.BRIDGE_PORT > 65535 ||
      cfg.BRIDGE_PORT === cfg.PORT) throw new Error('Invalid or conflicting Bridge port');
  const bridge = require('../../bridge/server.js');
  try {
    await bridge.listen(cfg.BRIDGE_PORT, { integrated: true, download });
    local = require('../../bridge/service.js');
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    const existing = await ping();
    const info = existing.data;
    if (!existing.ok || !info.bridge || !info.downloadDir || !info.collectionRoot || info.integrated) {
      throw new Error('Bridge port ' + cfg.BRIDGE_PORT + ' is occupied by another application or desktop instance');
    }
  }
}

function mode() { return local ? 'integrated' : 'external'; }

async function call(pathname, body, timeoutMs) {
  if (local) {
    const read = { '/ping': local.ping, '/check': local.check, '/idmHistory': local.history }[pathname];
    if (typeof read !== 'function') throw new Error('Unsupported internal Bridge operation');
    try {
      const data = await read(body);
      return { ok: data.ok, connected: true, data };
    } catch (err) {
      return { ok: false, connected: true, data: { error: err.message } };
    }
  }
  const url = cfg.BRIDGE_URL + pathname;
  const options = {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    headers: {},
    signal: AbortSignal.timeout(Number(timeoutMs) || cfg.CHECK_TIMEOUT_MS)
  };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  try {
    const response = await fetch(url, options);
    const data = await response.json();
    return { ok: response.ok && !!(data && data.ok), connected: true, data: data || {} };
  } catch (err) {
    return { ok: false, connected: false, data: { error: text(err && err.message) || String(err) } };
  }
}

const ping = () => call('/ping', undefined, 2500);
const check = (names, subdir) => call('/check', { subdir: subdir || '', names: names || [] });
// The bridge's reg.exe query can take ~5s on a large history before it returns
// its partial result; wait long enough to actually receive those records.
const idmHistory = (force) => call('/idmHistory', { force: !!force }, 15000);

module.exports = { attach, mode, ping, check, idmHistory };
