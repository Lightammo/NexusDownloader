'use strict';

/** Read-only-by-default HTTP client for the EXISTING local bridge.
 *  The bridge source is never imported, patched or restarted by the router. */

const cfg = require('../config.js');
const { text } = require('./core.js');

async function call(pathname, body, timeoutMs) {
  const url = cfg.BRIDGE_URL + pathname;
  const options = {
    method: body === undefined ? 'GET' : 'POST',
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
const download = (input) => call('/download', input, 5000);
const openFolder = (subdir) => call('/openFolder', { subdir: subdir || '' }, 3000);

module.exports = { call, ping, check, idmHistory, download, openFolder };
