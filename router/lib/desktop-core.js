'use strict';

// Duplex protocol over inherited handles. A lost response must never trigger another IDM launch.
const prefix = process.env.MODTRACE_CORE_CHANNEL;
const enabled = /^@modtrace\/[a-f0-9]{32}\/$/.test(prefix);
delete process.env.MODTRACE_CORE_CHANNEL;
let sequence = 0;
const pending = new Map();

if (enabled) {
  const lines = require('node:readline').createInterface({ input: process.stdin });
  lines.on('line', line => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    const entry = pending.get(reply.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(reply.id);
    if (reply.error) entry.reject(new Error(reply.error));
    else entry.resolve(reply.result);
  });
}

function call(method, input) {
  if (!enabled) throw new Error('Desktop channel unavailable');
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Object.assign(new Error('桌面没有确认操作，请核对 IDM 状态'), { uncertain: true }));
    }, 15000);
    pending.set(id, { resolve, reject, timer });
    process.stdout.write(prefix + JSON.stringify({ id, method, input }) + '\n');
  });
}

async function library(rows) {
  if (enabled) {
    try {
      const indices = await call('library', rows);
      if (Array.isArray(indices) && indices.every(i => Number.isInteger(i) && rows[i]))
        return indices.map(i => rows[i]);
    } catch { /* read-only fallback */ }
  }
  return require('./core.js').dedupeIndex(rows);
}

module.exports = { enabled, call, library };
