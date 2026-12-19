'use strict';

/** ModTrace router configuration. All data stays on this machine. */

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const REPO_ROOT = path.resolve(ROOT, '..');
// Tests and portable installs can point the whole data directory elsewhere.
const DATA_DIR = process.env.MODTRACE_DATA_DIR
  ? path.resolve(process.env.MODTRACE_DATA_DIR)
  : path.join(ROOT, 'data');
const DB_PATH = process.env.MODTRACE_DB_PATH
  ? path.resolve(process.env.MODTRACE_DB_PATH)
  : path.join(DATA_DIR, 'modtrace.db');
const STATE_PATH = path.join(DATA_DIR, 'dropzone-state.json');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

const VERSION = '1.0.1';
const HOST = '127.0.0.1';
const PORT = normalizePort(process.env.MODTRACE_PORT || 38766);
const BRIDGE_PORT = Number(process.env.NEXUS_BRIDGE_PORT || 38765);
const BRIDGE_URL = String(process.env.MODTRACE_BRIDGE_URL || 'http://127.0.0.1:' + BRIDGE_PORT).replace(/\/$/, '');

const DROPZONE_TEMPLATE = String(process.env.MODTRACE_DROPZONE_TEMPLATE || '{drive}:\\ModTrace_Dropzone');
const CHECK_TIMEOUT_MS = 1200;
const VISIT_MERGE_WINDOW_MS = 10 * 60 * 1000;
const COMPLETION_POLL_MS = 30000;
const COMPLETION_MAX_AGE_MS = 2 * 60 * 60 * 1000;

function normalizePort(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 1024 && n < 65536 ? n : 38766;
}

function loadRouterConfig() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (_) {
    /* first run or malformed file: use defaults */
  }
  return {
    version: VERSION,
    port: PORT,
    host: HOST,
    bridgeUrl: BRIDGE_URL,
    browseTracking: raw.browseTracking !== false,
    paused: !!raw.paused,
    dropzoneTemplate: String(raw.dropzoneTemplate || DROPZONE_TEMPLATE),
    visitMergeWindowMs: Number(raw.visitMergeWindowMs) || VISIT_MERGE_WINDOW_MS
  };
}

function saveRouterConfig(patch) {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (_) {
    /* ignore */
  }
  const next = Object.assign({}, raw, patch || {});
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

function dropzoneRootFor(sourcePath) {
  const full = path.resolve(String(sourcePath || ''));
  const root = path.parse(full).root;
  if (!/^[a-zA-Z]:[\\/]$/.test(root)) return ''; // UNC / non-Windows volume: manual handling
  const drive = root.slice(0, 1).toUpperCase();
  return loadRouterConfig().dropzoneTemplate.replace(/\{drive\}/g, drive);
}

module.exports = {
  ROOT,
  REPO_ROOT,
  DATA_DIR,
  DB_PATH,
  STATE_PATH,
  CONFIG_PATH,
  VERSION,
  HOST,
  PORT,
  BRIDGE_PORT,
  BRIDGE_URL,
  DROPZONE_TEMPLATE,
  CHECK_TIMEOUT_MS,
  VISIT_MERGE_WINDOW_MS,
  COMPLETION_POLL_MS,
  COMPLETION_MAX_AGE_MS,
  loadRouterConfig,
  saveRouterConfig,
  dropzoneRootFor
};
