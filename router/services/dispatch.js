'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { db, get, run, all } = require('../db.js');
const { text } = require('../lib/core.js');
const { COMPLETION_MAX_AGE_MS } = require('../config.js');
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
function reconcile() {
  const cutoff = Date.now() - COMPLETION_MAX_AGE_MS;
  for (const row of all("SELECT * FROM download_attempts WHERE status IN ('starting','dispatched')")) {
    let present = false;
    try { present = row.target && fs.statSync(row.target, { throwIfNoEntry: false })?.isFile(); }
    catch { /* One offline drive must not prevent other downloads. */ }
    if (present) {
      finish(row.id, 'landed');
    } else if (row.created_at < cutoff) {
      finish(row.id, 'expired');
    }
  }
}

function reserve(plan, identity) {
  const { gameDomain, modId, fileId } = identity;
  const target = plan.targetPath ? path.resolve(plan.targetPath) : '';
  const now = Date.now();
  return transaction(() => {
    const active = get(
      `SELECT id FROM download_attempts WHERE status IN ('starting','dispatched')
       AND ((? <> '' AND target = ? COLLATE NOCASE)
         OR (? <> '' AND ? <> '' AND ? <> '' AND game_domain=? AND mod_id=? AND file_id=?))
       LIMIT 1`,
      [target, target, gameDomain, modId, fileId, gameDomain, modId, fileId]);
    if (active) return active.id;
    run(`INSERT INTO download_attempts
      (id,game_domain,mod_id,file_id,target,status,created_at,updated_at)
      VALUES (?,?,?,?,?,'starting',?,?)`, [plan.id, gameDomain, modId, fileId, target, now, now]);
    return null;
  });
}

async function dispatch(input, adapter = require('../../bridge/service.js')) {
  const plan = adapter.prepare(input);
  if (plan.ok) return plan; // dry run or existing file
  const identity = {
    gameDomain: text(input.gameDomain).toLowerCase(),
    modId: text(input.modId), fileId: text(input.fileId)
  };
  reconcile();
  const active = reserve(plan, identity);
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

module.exports = { dispatch, noteDispatched, reconcile };
