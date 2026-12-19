'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR } = require('../config.js');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const key = require('../../extension/manifest.json').key;
const origin = 'chrome-extension://' + digest(Buffer.from(key, 'base64')).slice(0, 32)
  .replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
const file = path.join(DATA_DIR, 'pairing.json');
const allowed = new Set(['/api/check-duplicate', '/api/index/lookup', '/api/index/note-dispatched',
  '/api/visits', '/api/meta/sync', '/api/tasks', '/api/settings', '/api/status',
  '/api/queue/submit', '/api/queue/claim', '/api/queue/result', '/api/pair/exchange',
  '/ping', '/download', '/check', '/preflight', '/idmHistory', '/openFolder', '/openConfig']);
let challenge;
const sockets = new Map();

function load() {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; }
  catch (e) { return e.code === 'ENOENT' ? null : {}; }
}

function save(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
  for (const socket of sockets.keys()) socket.terminate();
  challenge = null;
}

function issue(now = Date.now()) {
  const code = crypto.randomInt(10000000, 100000000).toString();
  challenge = { code, until: now + 120000, attempts: 5 };
  return { ok: true, code, until: challenge.until };
}

function exchange(code, now = Date.now()) {
  if (!challenge || now >= challenge.until || challenge.attempts-- <= 0 || code !== challenge.code)
    return { ok: false, error: '配对码无效或已过期，请在桌面重新生成' };
  const token = crypto.randomBytes(32).toString('hex');
  const until = now + 30 * 86400000;
  save({ hash: digest(token), until });
  return { ok: true, token, until };
}

function valid(state, token, now = Date.now()) {
  return !!state && state.until > now && typeof token === 'string' && token.length === 64 && digest(token) === state.hash;
}

function authorize(req, res, route, json, desktop) {
  const h = req.headers;
  const host = '127.0.0.1:' + req.socket.localPort;
  const ext = h.origin === origin || !!h['x-modtrace-version'];
  const deny = (status, error) => { json(res, status, { ok: false, error }); return false; };
  if (h.host !== host || !req.url.startsWith('/') || req.url.startsWith('//') ||
      (h.origin && h.origin !== origin && !(desktop && h.origin === 'http://' + host)) ||
      (!ext && ['cross-site', 'same-site'].includes(h['sec-fetch-site'])) ||
      (ext && (!allowed.has(route) || req.method === 'DELETE'))) return deny(403, '来源或操作未获允许');
  if (h.origin === origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-ModTrace-Version, X-ModTrace-Token');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return false; }
  if (req.method === 'POST' && h.origin && !/^application\/json\b/i.test(h['content-type'] || ''))
    return deny(415, '需要 JSON 请求');
  if (route === '/api/pair/exchange') return h.origin === origin || deny(403, '请从扩展配对');
  if (ext) {
    const state = load();
    if (state && !valid(state, h['x-modtrace-token'])) return deny(401, '请在桌面设置中重新配对扩展');
  }
  return true;
}

function attach(server) {
  let WebSocketServer;
  try { ({ WebSocketServer } = require('ws')); }
  catch { return; } // Source installs without npm retain HTTP polling.
  const ws = new WebSocketServer({ noServer: true, maxPayload: 256, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (req.headers.host !== '127.0.0.1:' + socket.localPort || req.headers.origin !== origin ||
        req.url !== '/api/events/ws') return socket.destroy();
    ws.handleUpgrade(req, socket, head, client => {
      const timer = setTimeout(() => client.terminate(), 4000);
      client.on('error', () => client.terminate());
      client.once('close', () => { clearTimeout(timer); sockets.delete(client); });
      client.on('message', (data, binary) => {
        clearTimeout(timer);
        const token = data.toString();
        if (binary || sockets.has(client) || !valid(load(), token)) return client.terminate();
        sockets.set(client, token);
        client.send('ready');
      });
    });
  });
  server.once('close', () => { for (const client of ws.clients) client.terminate(); });
}

function wake() {
  if (!sockets.size) return;
  const state = load();
  for (const [client, token] of sockets) {
    if (valid(state, token)) client.send('queue');
    else client.terminate();
  }
}

module.exports = { origin, issue, exchange, authorize, attach, wake,
  revoke() { save({}); return { ok: true }; },
  status() {
    const state = load();
    return { ok: true, legacy: !state, paired: !!state?.hash && state.until > Date.now(), until: state?.until || 0 };
  }
};
