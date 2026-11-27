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
const config = require('../config.js');
const core = require('../lib/core.js');
const indexer = require('./indexer.js');
const collections = require('./collections.js');
const NexusCollection = require('../../extension/lib/collection-utils.js');

const COPY_WARNING = '因安全软件拦截使用了复制，会占用额外空间';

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

  // Collection membership is a tag table now; source files are still the
  // local archives it points at.
  const rows = collections.filesOf(collectionId);
  const meta = collections.list().find((item) => item.id === collectionId);
  const folderName = NexusCollection.sanitizeSegment(meta ? meta.name : collectionId, 80) || 'Collection';
  const info = await indexer.ping();
  const files = [];
  const state = readState();
  let index = 0;

  for (const row of rows) {
    if (!core.isArchive(row.filename)) continue;
    const source = indexer.locateFile(row, info);
    if (!source) {
      files.push({ source: row.path, filename: row.filename, collection: collectionId, status: 'missing', message: '源文件不存在' });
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
    index += 1;
    const dest = path.join(destDir, String(index).padStart(2, '0') + '_' + NexusCollection.sanitizeFilename(source.path.split(/[\\/]/).pop(), 160));
    if (fs.existsSync(dest)) {
      files.push({ source: source.path, dest, filename: row.filename, collection: collectionId, status: 'exists', message: '目标已存在，跳过' });
      continue;
    }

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

  writeState(state);
  return {
    ok: true,
    collection: collectionId,
    root: files.find((item) => item.dest) ? config.dropzoneRootFor(files.find((item) => item.dest).source) : '',
    files,
    orderHint: '拖入后请在 Vortex 中确认安装顺序',
    _state: undefined
  };
}

function current() {
  const state = readState();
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

module.exports = { prepare, clean, current, startupClean, COPY_WARNING };
