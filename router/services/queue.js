'use strict';

// SQLite owns the schedule. The browser receives only a short-lived resolution lease.
const { randomUUID } = require('node:crypto');
const { get, run, all } = require('../db.js');
const { text } = require('../lib/core.js');
const tasks = require('./file-tasks.js');
const dispatch = require('./dispatch.js');
const adapter = require('../../bridge/service.js');
const pacing = require('../../extension/lib/queue-pacing.js');
const { collectionFolderName, sanitizeFilename } = require('../../extension/lib/collection-utils.js');

function number(value) {
  const id = text(value);
  if (!/^[1-9]\d{0,15}$/.test(id)) throw new Error('文件或游戏编号无效');
  return id;
}

function enqueue(input) {
  const gameDomain = text(input.gameDomain).toLowerCase();
  if (!/^[a-z0-9_-]{2,64}$/.test(gameDomain) || !Array.isArray(input.items) ||
      !input.items.length || input.items.length > 5000) throw new Error('合集任务参数无效');
  const gameId = number(input.gameId);
  const collection = { name: text(input.name).slice(0, 120), slug: text(input.slug).slice(0, 64) };
  const tag = collectionFolderName(collection);
  const subdir = collectionFolderName(collection, { suffix: input.suffix !== false });
  adapter.check({ subdir, names: [] }); // validate before committing the batch
  const gap = pacing.computeGapMs({ gapSeconds: input.gapSeconds });
  const limit = pacing.normalizeConcurrent(Number(input.limit) || 2);
  return dispatch.transaction(() => {
    let added = 0;
    for (const item of input.items) {
      const modId = number(item.modId);
      const fileId = number(item.fileId);
      const filename = sanitizeFilename(item.uri || item.fileName);
      if (!filename) throw new Error('缺少文件名');
      const payload = {
        gameDomain, modId, fileId, gameId, filename, subdir, gap, limit,
        modName: text(item.modName).slice(0, 240), version: text(item.version).slice(0, 100),
        exactBytes: Number(item.exactBytes) || 0, revision: Number(input.revision) || 0,
        onExisting: item.replace === true ? 'replace' : 'skip',
        referrer: 'https://www.nexusmods.com/' + gameDomain + '/mods/' + modId + '?tab=files&file_id=' + fileId
      };
      tasks.ensureFileTask(payload, gameDomain, tag);
      const result = run(`INSERT INTO queue_jobs(game_domain,mod_id,file_id,payload) VALUES (?,?,?,?)
        ON CONFLICT(game_domain,mod_id,file_id) DO UPDATE SET payload=excluded.payload,
          state='queued',reason='',until_ms=0,retries=0,lease='',attempt_id=''
        WHERE queue_jobs.state IN ('completed','skipped','cancelled','failed')`,
        [gameDomain, modId, fileId, JSON.stringify(payload)]);
      if (result.changes) {
        added++;
        run("UPDATE file_tasks SET status='queued',dispatched_at=0,last_error='',updated_at=? WHERE game_domain=? AND mod_id=? AND file_id=? AND status IN ('cancelled','failed','skipped')",
          [Date.now(), gameDomain, modId, fileId]);
      }
    }
    return { ok: true, added, merged: input.items.length - added };
  });
}

function setState(id, state, reason = '', until = 0) {
  run("UPDATE queue_jobs SET state=?,reason=?,lease='',until_ms=? WHERE id=?", [state, reason, until, id]);
  const status = { paused: 'paused', cancelled: 'cancelled', failed: 'failed', queued: 'queued', skipped: 'skipped' }[state];
  if (status) run(`UPDATE file_tasks SET status=?,last_error=?,updated_at=?,dispatched_at=0
      WHERE status <> 'completed' AND (game_domain,mod_id,file_id) IN
      (SELECT game_domain,mod_id,file_id FROM queue_jobs WHERE id=?)`, [status, reason, Date.now(), id]);
}

function reconcile(now) {
  run("UPDATE queue_jobs SET state='queued',lease='',until_ms=0 WHERE state='resolving' AND until_ms<=?", [now]);
  for (const row of all(`SELECT q.id,a.status,a.error FROM queue_jobs q JOIN download_attempts a ON a.id=q.attempt_id
      WHERE q.state='sent' AND a.status IN ('expired','failed','landed')`)) {
    if (row.status === 'landed') setState(row.id, 'completed');
    else setState(row.id, 'failed', row.error || '下发超时，请核对 IDM 再重试');
  }
}

function claim(now = Date.now()) {
  return dispatch.transaction(() => {
    reconcile(now);
    const clock = get('SELECT * FROM queue_clock');
    const remaining = Math.max(clock.next_at, clock.cooldown) - now;
    if (remaining > 0) return { ok: true, wait: remaining };
    const busy = get("SELECT count(*) AS n FROM queue_jobs WHERE state IN ('sent','resolving')").n;
    const job = get("SELECT * FROM queue_jobs WHERE state IN ('queued','retry') AND until_ms<=? ORDER BY id LIMIT 1", [now]);
    if (!job) return { ok: true, idle: !get("SELECT 1 FROM queue_jobs WHERE state IN ('sent','resolving','retry')") };
    const item = JSON.parse(job.payload);
    if (busy >= item.limit) return { ok: true, wait: 2000 };
    const lease = randomUUID();
    run("UPDATE queue_jobs SET state='resolving',lease=?,until_ms=? WHERE id=?", [lease, now + 120000, job.id]);
    run('UPDATE queue_clock SET next_at=?', [now + item.gap]);
    const { modId, fileId, gameId, gameDomain } = item;
    return { ok: true, job: { id: job.id, lease, modId, fileId, gameId, gameDomain } };
  });
}

async function resolve(input, now = Date.now(), engine = adapter) {
  const job = get("SELECT * FROM queue_jobs WHERE id=? AND state='resolving' AND lease=? AND until_ms>?",
    [input.id, text(input.lease), now]);
  if (!job) return { ok: false, stale: true, error: '任务已暂停、取消或租约过期' };
  const item = JSON.parse(job.payload);
  if (!input.url) {
    if (input.code === 'offline') setState(job.id, 'queued', '等待浏览器连接', now + 2000);
    else if (input.code === 'challenge' || input.code === 'login') {
      setState(job.id, 'verification', '请在 Nexus 完成验证，再点继续');
    } else if (input.code === 'rate_limited') {
      const clock = get('SELECT * FROM queue_clock');
      const strike = pacing.nextStrike(clock.strike);
      const cooldown = pacing.nextCooldown(clock.cooldown, strike, input.retryAfterSeconds, {}, now);
      run('UPDATE queue_clock SET strike=?,cooldown=?', [strike, cooldown.until]);
      setState(job.id, 'retry', 'Nexus 限流', cooldown.until);
    } else {
      run('UPDATE queue_jobs SET retries=retries+1 WHERE id=?', [job.id]);
      if (job.retries + 1 >= pacing.DEFAULTS.retryAttempts) setState(job.id, 'failed', '无法解析下载链接');
      else setState(job.id, 'retry', '稍后重新解析', now + pacing.retryDelayMs(job.retries + 1));
    }
    return { ok: true };
  }

  try {
    const result = await dispatch.dispatch({ ...item, url: input.url, source: 'desktop-queue' }, engine, job);
    if (result.skipped === 'active') {
      run("UPDATE queue_jobs SET state='sent',attempt_id=?,lease='' WHERE id=?", [result.id, job.id]);
    } else if (result.skipped || result.dryRun) {
      setState(job.id, 'skipped', result.dryRun ? '演练模式' : '已跳过');
    }
    run('UPDATE queue_clock SET strike=0,next_at=max(next_at,?)', [now + item.gap]);
    return { ok: true };
  } catch (err) {
    if (!err.uncertain) setState(job.id, 'failed', err.message.slice(0, 160));
    return { ok: false, error: err.message };
  }
}

function control({ id, action }) {
  const job = get('SELECT * FROM queue_jobs WHERE id=?', [id]);
  if (!job || ['sent','completed','skipped'].includes(job.state)) throw new Error('已下发的文件请在 IDM 中管理');
  if (action === 'cancel') setState(id, 'cancelled');
  else if (action === 'pause' && ['queued','retry','resolving'].includes(job.state)) setState(id, 'paused');
  else if (action === 'resume' && ['verification','failed','paused','cancelled'].includes(job.state)) {
    setState(id, 'queued');
    run("UPDATE queue_jobs SET retries=0,attempt_id='' WHERE id=?", [id]);
  } else throw new Error('当前状态不允许该操作');
  return { ok: true };
}

function list(now = Date.now()) {
  reconcile(now);
  return snapshot();
}

function snapshot() {
  const { cooldown } = get('SELECT cooldown FROM queue_clock');
  const jobs = all(`SELECT id,state,until_ms,reason,retries,payload FROM queue_jobs
    ORDER BY state IN ('completed','skipped','cancelled'), id`).map(({ payload, ...job }) => {
    const { filename, subdir, referrer } = JSON.parse(payload);
    return { ...job, filename, subdir, referrer };
  });
  return { ok: true, jobs, cooldown };
}

async function desktopList() {
  reconcile(Date.now());
  return require('../lib/desktop-core.js').read('queue', {}, snapshot);
}

module.exports = { enqueue, claim, resolve, control, list, desktopList };
