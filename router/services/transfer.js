'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Keep staging files on the target volume and outside the archive scanner's extensions.
function fingerprint(filename) {
  const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isFile()) throw new Error('Expected a regular file');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
}

function prepare(plan, input) {
  const expected = Number(input.exactBytes || 0);
  if (!Number.isSafeInteger(expected) || expected < 0) throw new Error('Invalid expected size');
  const replacing = plan.exists && plan.onExisting === 'replace';
  if (replacing && !expected) throw new Error('缺少官方精确字节数，已保留旧文件，无法自动覆盖');
  const original = replacing ? fingerprint(plan.targetPath) : '';
  const stage = replacing ? path.join(plan.dir, '.modtrace-' + plan.id + '.part') : '';
  return { expected, original, stage };
}

function inspect(row, now) {
  const file = row.stage || row.target;
  if (!file) return 'waiting';
  if (row.stage && row.stage !== path.join(path.dirname(row.target), '.modtrace-' + row.id + '.part')) {
    throw new Error('Unexpected staging path');
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    // Recover a committed rename if the app exited before SQLite committed.
    if (row.stage && row.probe && fingerprint(row.target) === row.probe &&
        fingerprint(row.target + '.' + row.id + '.bak') === row.original) return 'landed';
    return 'waiting';
  }
  if (!stat.isFile()) throw new Error('Unexpected non-file download');
  if (stat.size === 0 || (row.expected && stat.size < row.expected)) return 'waiting';
  if (row.expected && stat.size !== row.expected) throw new Error('文件大小与发布信息不符');
  if (!row.stage) return 'landed';

  const current = fingerprint(file);
  if (row.probe !== current) return { probe: current };
  if (now - row.probed_at < 2000) return 'waiting';
  if (fingerprint(row.target) !== row.original) throw new Error('原文件已变更，停止覆盖');
  const backup = row.target + '.' + row.id + '.bak';
  // An exclusive backup link protects the original even if the rename fails.
  if (!fs.existsSync(backup)) fs.linkSync(row.target, backup);
  if (fingerprint(backup) !== row.original || fingerprint(file) !== current ||
      fingerprint(row.target) !== row.original) throw new Error('文件已变更，停止覆盖');
  fs.renameSync(file, row.target);
  return 'landed';
}

module.exports = { prepare, inspect };
