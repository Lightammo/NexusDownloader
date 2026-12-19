'use strict';

// Compatibility implementation for standalone Bridge.
module.exports = function preflight(items) {
  const counts = { disk: 0, ledger: 0, idm: 0, index: 0, active: 0 };
  const statuses = Object.create(null);
  for (const item of items) {
    let duplicate = '';
    let detail = '';
    if (item.diskSize !== null) {
      duplicate = 'disk';
      detail = item.expected > 0 && item.diskSize !== item.expected ? '同名文件大小冲突，请核对后再重下' : '目标目录已存在';
    } else if (item.indexed) {
      duplicate = 'index';
      detail = '本地库已确认';
    } else if (item.active) {
      duplicate = 'active';
      detail = '正在处理';
    }
    if (duplicate) counts[duplicate]++;
    statuses[item.key] = { duplicate, detail };
  }
  return { statuses, counts };
};
