'use strict';

const http = require('node:http');
const service = require('./service.js');
const { log } = service;
const MAX_BODY = 1024 * 1024;

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

function listen(port, { integrated = false, download = require('../router/services/dispatch.js').dispatch } = {}) {
  const routes = new Map([
    ['/download', download],
    ['/preflight', body => require('../router/services/dispatch.js').preflight(body)],
    ['/check', body => require('../router/services/dispatch.js').check(body)],
    ['/idmHistory', service.history],
    ['/openFolder', service.openFolder],
    ['/openConfig', service.openConfig]
  ]);
  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Private-Network': 'true'
      });
      return res.end();
    }
    try {
      if (req.method === 'GET' && req.url === '/ping') {
        return writeJson(res, 200, { ...service.ping(), integrated, desktopQueue: integrated });
      }
      const handle = routes.get(req.url);
      if (req.method !== 'POST' || !handle) {
        return writeJson(res, 404, { ok: false, error: 'not found' });
      }
      const body = await readBody(req);
      writeJson(res, 200, await handle(body ? JSON.parse(body) : {}));
    } catch (err) {
      log({ event: 'request-error', route: req.url.split('?')[0], error: err.message });
      writeJson(res, 400, { ok: false, error: err.message });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      const address = 'http://127.0.0.1:' + server.address().port;
      const info = service.ping();
      log({ event: integrated ? 'integrated-start' : 'bridge-start', version: info.bridge,
        address, pid: process.pid, idmPath: info.idmPath, downloadDir: info.downloadDir });
      process.stdout.write('ModTrace bridge listening on ' + address + '\n');
      resolve(server);
    });
  });
}

if (require.main === module) {
  const dispatch = require('../router/services/dispatch.js');
  setInterval(() => {
    try { dispatch.reconcile(); } catch (err) { console.error('Transfer check:', err.message); }
  }, 5000).unref();
  listen(Number(process.env.NEXUS_BRIDGE_PORT || 38765)).catch(err => {
    log({ event: 'bridge-error', error: err.message });
    console.error('bridge error:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { listen };
