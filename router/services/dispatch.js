'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { db, get, run, all } = require('../db.js');
const { text } = require('../lib/core.js');
const { COMPLETION_MAX_AGE_MS } = require('../config.js');
const transfer = require('./transfer.js');
const indexer = require('./indexer.js');
const tasks = require('./file-tasks.js');

function transaction(action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function record(input) {
  const file = indexer.upsert({
    gameDomain: input.gameDomain, modId: input.modId, fileId: input.fileId,
    filename: input.filename, size: input.size, version: input.version,
    modPage: input.modPage, modName: input.modName, author: input.author, status: 'pending', downloadedAt: Date.now()
  });
  const task = tasks.markDispatched(file.game_domain, file.mod_id, file.file_id, {
    filename: file.filename, size: file.size, version: file.version, modName: file.mod_name
  });
  return { ok: true, file, task };
}

function noteDispatched(input) {
  return transaction(() => record(input));
}

function finish(id, state) {
  run('UPDATE download_attempts SET status=?, updated_at=? WHERE id=?', [state, Date.now(), id]);
}

// A restart can interrupt the gap between spawn and recording its result.
// Keep an uncertain attempt reserved until there's a file or the existing poll deadline passes.
function reconcile(now = Date.now()) {
  const cutoff = now - COMPLETION_MAX_AGE_MS;
  for (const attempt of all("SELECT id FROM download_attempts WHERE status IN ('starting','dispatched')")) {
    transaction(() => {
      const row = get("SELECT * FROM download_attempts WHERE id=? AND status IN ('starting','dispatched')", [attempt.id]);
      if (!row) return;
      let state;
      try {
        state = transfer.inspect(row, now);
      } catch (err) {
        if (['EBUSY','EACCES','EPERM'].includes(err.code) && row.created_at >= cutoff) return;
        run("UPDATE download_attempts SET error=? WHERE id=?", [err.message, row.id]);
        state = 'failed';
      }
      if (state.probe) {
        run('UPDATE download_attempts SET probe=?,probed_at=? WHERE id=?', [state.probe, now, row.id]);
        return;
      }
      if (state === 'waiting' && row.created_at >= cutoff) return;
      if (state === 'waiting') state = 'expired';
      finish(row.id, state);
      if (!row.mod_id || !row.file_id) return;
      if (state === 'landed') {
        const size = fs.statSync(row.target).size;
        const file = indexer.upsert({ gameDomain: row.game_domain, modId: row.mod_id, fileId: row.file_id,
          filename: path.basename(row.target), path: row.target, size, status: 'present' });
        tasks.markCompleted(file.game_domain, file.mod_id, file.file_id);
      } else {
        run("UPDATE file_index SET status=? WHERE game_domain=? AND mod_id=? AND file_id=? AND status='pending'",
          [row.stage && fs.existsSync(row.target) ? 'present' : 'missing', row.game_domain, row.mod_id, row.file_id]);
        tasks.markFailed(row.game_domain, row.mod_id, row.file_id, state === 'expired' ? '超时未落盘' : '校验失败');
      }
    });
  }
}

function existingFile(identity, expected = 0) {
  if (!identity.gameDomain || !identity.modId || !identity.fileId) return null;
  const indexed = indexer.find(identity.modId, identity.fileId, identity.gameDomain);
  if (!indexed || indexed.game_domain !== identity.gameDomain || indexed.status !== 'present') return null;
  const file = indexer.locateFile(indexed);
  return file && file.size > 0 && (!expected || file.size === Number(expected)) ? file : null;
}

function check(input, adapter = require('../../bridge/service.js')) {
  const result = adapter.check(input);
  for (const [name, file] of Object.entries(result.files)) {
    if (file.exists && get("SELECT id FROM download_attempts WHERE target=? COLLATE NOCASE AND status IN ('starting','dispatched') AND stage<>''",
      [path.resolve(result.dir, name)])) result.files[name] = { exists: false, pending: true };
  }
  return result;
}

function preflight({ items, subdir }, adapter = require('../../bridge/service.js')) {
  if (!Array.isArray(items) || items.length > 5000) throw new Error('Invalid file list');
  const names = items.map(item => item.uri || item.fileName);
  const disk = adapter.check({ names, subdir });
  const counts = { disk: 0, ledger: 0, idm: 0, index: 0, active: 0 };
  const statuses = Object.create(null);
  const clean = require('../../extension/lib/collection-utils.js').sanitizeFilename;
  for (const item of items) {
    const name = clean(item.uri || item.fileName);
    const file = disk.files[name];
    const identity = { gameDomain: text(item.gameDomain).toLowerCase(), modId: text(item.modId), fileId: text(item.fileId) };
    let duplicate = '';
    let detail = '';
    if (file && file.exists) {
      duplicate = 'disk';
      detail = item.exactBytes && file.size !== item.exactBytes ? '同名文件大小冲突，请核对后再重下' : '目标目录已存在';
    } else if (existingFile(identity, item.exactBytes)) {
      duplicate = 'index';
      detail = '本地库已确认';
    } else if (findActive(identity, name ? path.resolve(disk.dir, name) : '')) {
      duplicate = 'active';
      detail = '正在处理';
    }
    if (duplicate) counts[duplicate]++;
    statuses[item.key] = { duplicate, detail };
  }
  return { ok: true, statuses, counts, dir: disk.dir };
}

function findActive({gameDomain, modId, fileId}, target) {
  return get(
    "SELECT id FROM download_attempts WHERE status IN ('starting','dispatched')" +
    " AND ((? <> '' AND target = ? COLLATE NOCASE)" +
    " OR (? <> '' AND ? <> '' AND ? <> '' AND game_domain=? AND mod_id=? AND file_id=?)) LIMIT 1",
    [target, target, gameDomain, modId, fileId, gameDomain, modId, fileId]);
}

function reserve(plan, identity, job) {
  const { gameDomain, modId, fileId } = identity;
  const target = plan.targetPath ? path.resolve(plan.targetPath) : '';
  const now = Date.now();
  return transaction(() => {
    const active = findActive(identity, target);
    if (active) return active.id;
    run(`INSERT INTO download_attempts
      (id,game_domain,mod_id,file_id,target,status,created_at,updated_at,stage,original,expected)
      VALUES (?,?,?,?,?,'starting',?,?,?,?,?)`, [plan.id, gameDomain, modId, fileId, target, now, now, plan.stage, plan.original, plan.expected]);
    // The lease and attempt must be committed together before starting IDM.
    if (job) {
      const claimed = run("UPDATE queue_jobs SET state='sent',attempt_id=?,lease='' WHERE id=? AND state='resolving' AND lease=?",
        [plan.id, job.id, job.lease]);
      if (!claimed.changes) throw new Error('Expired queue lease');
    }
    return null;
  });
}

async function dispatch(input, adapter = require('../../bridge/service.js'), job = null) {
  const plan = adapter.prepare(input);
  if (plan.ok) return plan; // dry run or existing file
  const identity = {
    gameDomain: text(input.gameDomain).toLowerCase(),
    modId: text(input.modId), fileId: text(input.fileId)
  };
  reconcile();
  if (plan.onExisting !== 'replace' && existingFile(identity, input.exactBytes)) {
    return { ok: true, skipped: 'index', filename: plan.filename, dir: plan.dir };
  }
  const task = tasks.find(identity.gameDomain, identity.modId, identity.fileId);
  if (task && ['paused', 'cancelled'].includes(task.status)) {
    return { ok: true, skipped: task.status, filename: plan.filename, dir: plan.dir };
  }
  Object.assign(plan, transfer.prepare(plan, input));
  const active = reserve(plan, identity, job);
  if (active) return { ok: true, skipped: 'active', id: active, filename: plan.filename, dir: plan.dir };

  let result;
  try {
    result = await adapter.launch(plan);
  } catch (err) {
    finish(plan.id, 'failed');
    throw err;
  }

  // Once the process has started, a failed database write must not cause a second launch.
  try {
    transaction(() => {
      finish(plan.id, 'dispatched');
      if (identity.modId && identity.fileId) {
        record({ ...identity, filename: plan.filename, version: input.version, modPage: input.referrer,
          modName: input.modName, author: input.author });
      }
    });
    return { ...result, recorded: !!(identity.modId && identity.fileId) };
  } catch (err) {
    console.error('Failed to record IDM handoff', plan.id, err.message);
    return { ...result, recorded: false };
  }
}

module.exports = { transaction, check, preflight, dispatch, noteDispatched, reconcile };
