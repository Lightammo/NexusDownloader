'use strict';

/**
 * Hard-link dropzone preparation.
 * - destination is on the SAME drive as the source (X:\ModTrace_Dropzone\<Collection>)
 * - CreateHardLink via fs.linkSync (Node maps this to CreateHardLinkW on Windows)
 * - on anti-virus / filesystem refusal: copyFileSync + explicit UI warning
 * - cross-drive: never copy, mark "需手动处理"
 * - no .lnk shortcuts are ever created
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('../config.js');
const core = require('../lib/core.js');
const indexer = require('./indexer.js');
const collections = require('./collections.js');
const NexusCollection = require('../../extension/lib/collection-utils.js');

const COPY_WARNING = '因安全软件拦截使用了复制，会占用额外空间';

/** Live progress for the long-running link creation, polled by the panel. */
const progress = {
  running: false,
  collection: '',
  total: 0,
  done: 0,
  startedAt: 0,
  finishedAt: 0,
  error: '',
  summary: null
};

function resetProgress(collectionId) {
  progress.running = false;
  progress.collection = collectionId || '';
  progress.total = 0;
  progress.done = 0;
  progress.startedAt = 0;
  progress.finishedAt = 0;
  progress.error = '';
  progress.summary = null;
}

function progressSnapshot() {
  const total = progress.total;
  const done = progress.done;
  return {
    ok: true,
    running: progress.running,
    collection: progress.collection,
    total,
    done,
    percent: total ? Math.min(100, Math.round((done / total) * 100)) : (progress.finishedAt ? 100 : 0),
    startedAt: progress.startedAt,
    finishedAt: progress.finishedAt,
    error: progress.error,
    summary: progress.summary
  };
}

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(config.STATE_PATH, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function writeState(entries) {
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  fs.writeFileSync(config.STATE_PATH, JSON.stringify(entries, null, 2) + '\n', 'utf8');
}

function isInsideRoot(dest, root) {
  const relative = path.relative(path.resolve(root), path.resolve(dest));
  return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function safeDropzoneEntry(entry) {
  const dest = core.text(entry && entry.dest);
  if (!dest || !core.isArchive(dest)) return false;
  const root = config.dropzoneRootFor(dest);
  return !!root && isInsideRoot(dest, root);
}

/** Startup cleanup: only removes entries this router created, never sources. */
function startupClean() {
  const state = readState();
  if (!state.length) return { removed: 0 };
  return clean();
}

function clean() {
  const state = readState();
  let removed = 0;
  const kept = [];
  for (const entry of state) {
    const dest = core.text(entry && entry.dest);
    if (!safeDropzoneEntry(entry)) {
      kept.push(entry);
      continue;
    }
    try {
      fs.rmSync(dest, { force: true });
      removed += 1;
    } catch (_) {
      kept.push(entry);
    }
  }
  // Remove empty collection folders we created, but keep the drive root itself.
  const roots = new Set(state.map((entry) => config.dropzoneRootFor(entry.dest)).filter(Boolean));
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      try {
        if (fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch (_) {
        /* leave it alone */
      }
    }
  }
  writeState(kept);
  return { ok: true, removed, kept: kept.length };
}

async function prepare(input) {
  const collectionId = core.text(input && (input.collectionId || input.collection));
  if (!collectionId) return { ok: false, error: '缺少 collectionId' };
  if (progress.running) return { ok: false, error: '上一个准备任务还在进行中' };

  // Collection membership is a tag table now; source files are still the
  // local archives it points at.
  const rows = collections.filesOf(collectionId);
  const manifest = collections.items(collectionId);
  const meta = collections.list().find((item) => item.id === collectionId);
  const folderName = NexusCollection.sanitizeSegment(meta ? meta.name : collectionId, 80) || 'Collection';
  const info = await indexer.ping();
  const state = readState();
  const files = [];

  // 1) Manifest entries with no local archive: the folder cannot be complete,
  //    so say so instead of silently shipping a shorter list.
  const localKeys = new Set(rows.map((row) => core.text(row.mod_id) + '|' + core.text(row.file_id)));
  for (const item of manifest) {
    if (localKeys.has(core.text(item.mod_id) + '|' + core.text(item.file_id))) continue;
    files.push({
      filename: core.text(item.filename) || core.text(item.mod_name),
      collection: collectionId,
      status: 'not-local',
      message: '本地没有这个文件，需要下载'
    });
  }

  // 2) Stable set: an archive already linked for this collection keeps its
  //    current name, so a new download never renumbers (and duplicates) the rest.
  const existingBySource = new Map();
  for (const entry of state) {
    if (core.text(entry.collection) !== collectionId) continue;
    const dest = core.text(entry.dest);
    const source = core.text(entry.source);
    if (!dest || !source || !fs.existsSync(dest)) continue;
    existingBySource.set(source.toLowerCase(), dest);
  }

  const archives = rows
    .filter((row) => core.isArchive(row.filename))
    .sort((a, b) => (Number(b.downloaded_at) || 0) - (Number(a.downloaded_at) || 0) ||
      String(a.filename).localeCompare(String(b.filename)));

  progress.running = true;
  progress.collection = collectionId;
  progress.total = archives.length;
  progress.done = 0;
  progress.startedAt = Date.now();
  progress.finishedAt = 0;
  progress.error = '';
  progress.summary = null;

  // >99 files must not sort as 100_ < 11_.
  const width = Math.max(2, String(archives.length).length);
  // Per-directory counter seeded from what already exists, so a re-run can
  // never hand two files the same "NN_" prefix.
  const nextIndexByDir = new Map();
  const nextIndexFor = (dir) => {
    if (!nextIndexByDir.has(dir)) {
      let max = 0;
      try {
        for (const entry of fs.readdirSync(dir)) {
          const match = /^(\d+)_/.exec(entry);
          if (match) max = Math.max(max, Number(match[1]));
        }
      } catch (_) { /* missing dir -> start at 0 */ }
      nextIndexByDir.set(dir, max);
    }
    return nextIndexByDir.get(dir);
  };

  let failed = null;
  try {
    for (let i = 0; i < archives.length; i += 1) {
    const row = archives[i];
    progress.done = i;
    // Yield regularly: the panel polls progress while links are created, and a
    // synchronous loop would freeze every other request.
    if (i % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
    const source = indexer.locateFile(row, info);
    if (!source) {
      files.push({ source: row.path, filename: row.filename, collection: collectionId, status: 'missing', message: '源文件不存在' });
      continue;
    }

    const prior = existingBySource.get(source.path.toLowerCase());
    if (prior) {
      files.push({ source: source.path, dest: prior, filename: row.filename, collection: collectionId, status: 'exists', message: '已存在，跳过' });
      continue;
    }

    const root = config.dropzoneRootFor(source.path);
    if (!root || !core.sameDrive(source.path, path.join(root, 'probe'))) {
      files.push({
        source: source.path,
        filename: row.filename,
        collection: collectionId,
        status: 'cross-drive',
        message: '跨盘，不做复制，需手动处理'
      });
      continue;
    }

    const destDir = path.join(root, folderName);
    fs.mkdirSync(destDir, { recursive: true });
    const baseName = NexusCollection.sanitizeFilename(source.path.split(/[\\/]/).pop(), 160);
    let dest = '';
    let number = nextIndexFor(destDir);
    do {
      number += 1;
      dest = path.join(destDir, String(number).padStart(width, '0') + '_' + baseName);
    } while (fs.existsSync(dest));
    nextIndexByDir.set(destDir, number);

    let method = 'hardlink';
    let warning = '';
    let status = 'ready';
    try {
      fs.linkSync(source.path, dest); // CreateHardLinkW on Windows
    } catch (err) {
      if (err && err.code === 'EXDEV') {
        files.push({ source: source.path, filename: row.filename, collection: collectionId, status: 'cross-drive', message: '跨盘，不做复制，需手动处理' });
        continue;
      }
      try {
        fs.copyFileSync(source.path, dest);
        method = 'copy';
        status = 'copied';
        warning = COPY_WARNING;
      } catch (copyErr) {
        files.push({
          source: source.path,
          filename: row.filename,
          collection: collectionId,
          status: 'failed',
          message: '硬链接和复制都失败：' + ((copyErr && copyErr.message) || String(copyErr))
        });
        continue;
      }
    }

    const entry = {
      source: source.path,
      dest,
      collection: collectionId,
      method,
      warning,
      createdAt: Date.now()
    };
    state.push(entry);
    files.push({
      source: source.path,
      dest,
      filename: row.filename,
      collection: collectionId,
      status,
      method,
      warning,
      message: method === 'copy' ? COPY_WARNING : '已创建硬链接'
    });
  }
  } catch (err) {
    progress.running = false;
    progress.error = String((err && err.message) || err);
    progress.finishedAt = Date.now();
    throw err;
  }

  writeState(state);
  const counts = { ready: 0, copied: 0, exists: 0, missing: 0, notLocal: 0, crossDrive: 0, failed: 0 };
  for (const item of files) {
    if (item.status === 'ready') counts.ready += 1;
    else if (item.status === 'copied') counts.copied += 1;
    else if (item.status === 'exists') counts.exists += 1;
    else if (item.status === 'missing') counts.missing += 1;
    else if (item.status === 'not-local') counts.notLocal += 1;
    else if (item.status === 'cross-drive') counts.crossDrive += 1;
    else if (item.status === 'failed') counts.failed += 1;
  }
  const complete = counts.ready + counts.copied + counts.exists;
  progress.done = archives.length;
  progress.running = false;
  progress.finishedAt = Date.now();
  progress.summary = { prepared: complete, expected: manifest.length || files.length, counts };
  return {
    ok: true,
    collection: collectionId,
    root: files.find((item) => item.dest) ? config.dropzoneRootFor(files.find((item) => item.dest).source) : '',
    files,
    counts,
    prepared: complete,
    expected: manifest.length || files.length,
    complete: manifest.length ? complete >= manifest.length : counts.notLocal === 0,
    orderHint: '拖入后请在 Vortex 中确认安装顺序'
  };
}

/** Export folder for a collection, or '' when nothing points at one yet. */
function folderFor(collectionId) {
  const state = readState();
  const entry = state.find((item) => core.text(item.collection) === collectionId && core.text(item.dest));
  if (entry) {
    const dest = core.text(entry.dest);
    const root = config.dropzoneRootFor(dest);
    if (root && isInsideRoot(dest, root)) return path.dirname(dest);
  }
  const meta = collections.list().find((item) => item.id === collectionId);
  const folderName = NexusCollection.sanitizeSegment(meta ? meta.name : collectionId, 80) || 'Collection';
  for (const row of collections.filesOf(collectionId)) {
    const source = core.text(row.path);
    if (!source) continue;
    const root = config.dropzoneRootFor(source);
    if (root) return path.join(root, folderName);
  }
  return '';
}

/** Open the prepared folder in Explorer. Only paths inside the dropzone root. */
function openFolder(collectionId) {
  const dir = folderFor(collectionId);
  if (!dir) return { ok: false, error: '还没有导出目录（先准备一次）' };
  const probe = path.join(dir, 'probe');
  const root = config.dropzoneRootFor(probe);
  if (!root || !isInsideRoot(probe, root)) return { ok: false, error: '目录不在 Dropzone 根目录内' };
  if (!fs.existsSync(dir)) return { ok: false, error: '目录还不存在，先点「准备硬链接」', path: dir };
  // No windowsHide here: explorer.exe treats SW_HIDE literally and the window
  // never appears (the process starts and exits silently).
  const child = spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  return { ok: true, path: dir };
}

function current() {  const state = readState();
  return {
    ok: true,
    files: state.map((entry) => ({
      source: core.text(entry.source),
      dest: core.text(entry.dest),
      collection: core.text(entry.collection),
      method: core.text(entry.method),
      warning: core.text(entry.warning),
      createdAt: Number(entry.createdAt) || 0
    })),
    orderHint: '拖入后请在 Vortex 中确认安装顺序'
  };
}

module.exports = {
  prepare,
  clean,
  current,
  startupClean,
  folderFor,
  openFolder,
  progressSnapshot,
  resetProgress,
  COPY_WARNING
};
