'use strict';

/** ModTrace local panel. Vanilla JS, no external dependencies or remote calls. */

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtSize = (n) => Number(n) > 0 ? (Number(n) / 1024 / 1024).toFixed(1) + ' MB' : '—';
const fmtTime = (ms) => ms ? new Date(Number(ms)).toLocaleString('zh-CN') : '—';

async function api(path, options) {
  const opts = Object.assign({ headers: {} }, options || {});
  if (opts.body && typeof opts.body !== 'string') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const response = await fetch(path, opts);
  return response.json();
}

let toastTimer;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

async function loadStatus() {
  try {
    const data = await api('/api/status');
    const el = $('status');
    el.className = 'status ' + (data.ok ? 'on' : 'off');
    el.textContent = '本地助手 ' + (data.ok ? '已连接' : '未连接') + (data.paused ? ' · 已暂停监控' : '') + ' · ' + data.panel;
    $('toggle-browse').checked = !!data.browseTracking;
    $('toggle-pause').checked = !!data.paused;
  } catch (_) {
    const el = $('status');
    el.className = 'status off';
    el.textContent = '本地助手未连接';
  }
}

function fillCollections(data) {
  const list = (data && data.collections) || [];
  for (const id of ['collection-filter', 'collection-check-select', 'dropzone-collection']) {
    const el = $(id);
    const current = el.value;
    el.innerHTML = '';
    const first = document.createElement('option');
    first.value = '';
    first.textContent = id === 'collection-filter' ? '全部 Collection（聚合视图）' : '请选择 Collection';
    el.appendChild(first);
    for (const item of list) {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.name + ' (' + item.total + ')';
      el.appendChild(option);
    }
    if (list.some((item) => item.id === current)) el.value = current;
  }
}

let indexRows = [];
let indexSelection = new Set();
const indexKey = (row) => row.mod_id + ':' + row.file_id;

function updateIndexProgress() {
  const total = indexRows.length;
  const present = indexRows.filter((row) => row.status === 'present').length;
  const missing = indexRows.filter((row) => row.status === 'missing').length;
  const selected = indexRows.filter((row) => indexSelection.has(indexKey(row))).length;
  const percent = total ? Math.round((present / total) * 100) : 0;
  $('index-bar').style.width = percent + '%';
  $('index-progress').textContent =
    '已选 ' + selected + ' · 已索引 ' + present + '/' + total +
    (missing ? ' · 缺失 ' + missing : '') + ' · 磁盘覆盖 ' + percent + '%';
  const all = $('index-all');
  all.checked = total > 0 && selected === total;
  all.indeterminate = selected > 0 && selected < total;
}

async function loadIndex() {
  const q = encodeURIComponent($('search').value.trim());
  const collection = encodeURIComponent($('collection-filter').value);
  const data = await api('/api/index?q=' + q + '&collection=' + collection);
  fillCollections(data);
  indexRows = data.files || [];
  const visible = new Set(indexRows.map(indexKey));
  indexSelection = new Set(Array.from(indexSelection).filter((key) => visible.has(key)));
  $('index-rows').innerHTML = indexRows.length ? indexRows.map((row) => {
    const status = row.status === 'present' ? 'present' : row.status === 'pending' ? 'pending' : 'missing';
    const integrity = row.integrity || { kind: 'unchecked', label: '未核对' };
    const key = indexKey(row);
    const page = row.mod_page || ('https://www.nexusmods.com/' + encodeURIComponent(row.game || 'skyrim') + '/mods/' + encodeURIComponent(row.mod_id) + '?tab=files&file_id=' + encodeURIComponent(row.file_id));
    const versionNote = row.mod_version && row.mod_version !== row.version
      ? 'Mod 当前 ' + esc(row.mod_version) : (row.metadata ? '官方元数据' : (row.version ? '文件名编号' : ''));
    return `<tr>
      <td><input type="checkbox" class="row-check" data-key="${esc(key)}" ${indexSelection.has(key) ? 'checked' : ''} aria-label="选择 ${esc(row.filename || key)}"></td>
      <td>${row.image ? '<img class="thumb" src="' + esc(row.image) + '" alt="" loading="lazy">' : '<span class="thumb empty-thumb">—</span>'}</td>
      <td>
        <div class="cell-title">${esc(row.filename || '—')}</div>
        <span class="cell-sub">${esc(row.collection || '未归属 Collection')}</span>
        <div class="cell-title" style="margin-top:4px">${esc(row.mod_name || row.mod_id)}</div>
        <span class="cell-sub">ID ${esc(row.mod_id)} / 文件 ${esc(row.file_id)}</span>
        ${row.summary ? '<span class="summary">' + esc(row.summary.slice(0, 110)) + '</span>' : ''}
      </td>
      <td><div class="cell-title">${esc(row.game || '—')}</div><span class="cell-sub">${esc(row.author || '作者未知')}</span></td>
      <td class="size">${fmtSize(row.size)}</td>
      <td>${esc(row.version || '—')}${versionNote ? '<span class="version-note">' + versionNote + '</span>' : ''}</td>
      <td><span class="pill ${esc(integrity.kind)}">${esc(integrity.label)}</span></td>
      <td><span class="pill ${status}">${status === 'present' ? '已索引' : status === 'pending' ? '等待落盘' : '缺失'}</span></td>
      <td>${fmtTime(row.downloaded_at)}</td>
      <td class="actions">
        <button data-act="folder" data-path="${esc(row.path)}">定位</button>
        <button data-act="redownload" data-page="${esc(page)}" title="打开 Mod 文件页，手动点一次下载">重下</button>
        <button class="del" data-act="delete" data-mod="${esc(row.mod_id)}" data-file="${esc(row.file_id)}">删除</button>
      </td>
    </tr>`;
  }).join('') : '<tr><td colspan="10" class="empty">没有匹配的索引记录</td></tr>';
  updateIndexProgress();
}

function setIndexSelection(predicate) {
  indexSelection = new Set(indexRows.filter(predicate).map(indexKey));
  for (const box of document.querySelectorAll('.row-check')) {
    box.checked = indexSelection.has(box.dataset.key);
  }
  updateIndexProgress();
}


async function loadVisits() {
  const from = $('visit-from').value ? Date.parse($('visit-from').value) : 0;
  const to = $('visit-to').value ? Date.parse($('visit-to').value) : Date.now() + 60000;
  const data = await api('/api/visits?from=' + from + '&to=' + to);
  const rows = data.visits || [];
  $('visit-rows').innerHTML = rows.length ? rows.map((row) => `<tr>
    <td><a href="${esc(row.url)}" target="_blank" rel="noreferrer">${esc(row.name || row.mod_id)}</a></td>
    <td>${esc(row.game || '—')}</td><td>${esc(row.author || '—')}</td>
    <td>${esc(row.version || '—')}</td><td>${Number(row.count) || 1}</td>
    <td>${fmtTime(row.last_seen_at)}</td></tr>`).join('') : '<tr><td colspan="6" class="empty">时间范围内没有“看过但没下”的 Mod</td></tr>';
}

async function loadTasks() {
  const data = await api('/api/tasks');
  const rows = data.tasks || [];
  $('task-rows').innerHTML = rows.length ? rows.map((task) => {
    const p = task.payload || {};
    const item = p.item || {};
    const collection = p.collection || {};
    const title = task.kind === 'collection'
      ? (task.collectionName || collection.name || task.collectionId || 'Collection')
      : (item.modName || item.name || ('Mod ' + (item.modId || '')));
    const detail = task.kind === 'collection'
      ? (collection.slug || '') + (collection.revision ? ' · v' + collection.revision : '') + ' · ' + (p.items || []).length + ' 个文件'
      : 'file ' + (item.fileId || '') + (item.version ? ' · v' + item.version : '');
    const percent = task.total ? Math.round((task.done / task.total) * 100) : 0;
    return `<tr>
      <td><span class="kind ${esc(task.kind)}">${task.kind === 'collection' ? '整个 Collection' : '单个 Mod'}</span></td>
      <td><div class="cell-title">${esc(title)}</div><span class="cell-sub">${esc(detail)}</span></td>
      <td>${esc(task.gameDomain || '—')}</td>
      <td><span class="pill ${esc(task.status)}">${esc(task.status === 'done' ? '已完成' : task.status === 'running' ? '下载中' : task.status === 'failed' ? '失败' : '已登记')}</span></td>
      <td>${task.done}/${task.total || 0} <span class="version-note">${percent}%</span></td>
      <td>${fmtTime(task.createdAt)}</td>
      <td><span class="cell-sub">${esc((p.source || 'extension'))}</span></td>
    </tr>`;
  }).join('') : '<tr><td colspan="7" class="empty">还没有从扩展收到下载任务</td></tr>';
}

async function runIntegrity() {
  const id = $('collection-check-select').value;
  if (!id) return toast('请先导入并选择一个 Collection');
  const data = await api('/api/collections/check?id=' + encodeURIComponent(id));
  if (!data.ok) return toast(data.error || '检查失败');
  const block = (title, items, cls) => items.length ? `<div class="${cls}"><h4>${title} (${items.length})</h4><ul>${items.map((i) =>
    `<li>${esc(i.modName || i.modId)} · ${esc(i.author || '作者未知')} · ${esc(i.fileName || i.fileId)} · 版本 ${esc(i.expectedVersion || '—')}/${esc(i.localVersion || '—')} · 大小 ${fmtSize(i.expectedSize)}/${fmtSize(i.localSize)} · ${esc(i.integrity || i.status || '')}</li>`).join('')}</ul></div>` : '';
  $('integrity-result').innerHTML =
    `<p>${esc(data.name || '')}${data.revision ? ' · v' + data.revision : ''}：共 ${data.total} 项，缺失 <strong>${data.missingCount}</strong>，版本不匹配 <strong>${data.versionMismatchCount}</strong>，大小不一致 <strong>${data.sizeMismatchCount}</strong>，已核对 ${data.present.length}。</p>` +
    block('缺失文件', data.missing, 'bad') +
    block('版本不匹配', data.versionMismatch, 'warn') +
    block('大小不一致', data.sizeMismatch, 'warn');
}

async function loadDropzone() {
  const data = await api('/api/dropzone');
  $('dropzone-rows').innerHTML = data.files.length ? data.files.map((item) => `<tr>
    <td>${esc((item.dest || item.source || '').split(/[\\/]/).pop())}</td>
    <td>${esc(item.source)}</td><td>${esc(item.collection)}</td>
    <td>${esc(item.dest || '—')}</td><td>${esc(item.method || '—')}</td>
    <td>${esc(item.warning || item.status || '准备完成')}</td></tr>`).join('') : '<tr><td colspan="6" class="empty">尚未准备临时目录</td></tr>';
}

document.addEventListener('click', async (event) => {
  const tab = event.target.closest('.tab');
  if (tab) {
    document.querySelectorAll('.tab').forEach((el) => el.classList.toggle('active', el === tab));
    document.querySelectorAll('.panel').forEach((el) => el.classList.toggle('active', el.id === 'panel-' + tab.dataset.tab));
    if (tab.dataset.tab === 'tasks') loadTasks();
    if (tab.dataset.tab === 'visits') loadVisits();
    if (tab.dataset.tab === 'dropzone') loadDropzone();
    return;
  }
  const button = event.target.closest('button[data-act]');
  if (!button) return;
  const row = button.closest('tr');
  if (button.dataset.act === 'folder') {
    const data = await api('/api/index/open-folder', { method: 'POST', body: { path: button.dataset.path } });
    toast(data.ok ? '已在资源管理器中定位' : (data.error || '无法显示文件'));
  } else if (button.dataset.act === 'redownload') {
    window.open(button.dataset.page, '_blank', 'noopener');
    toast('已打开 Mod 文件页，请手动点一次下载');
  } else if (button.dataset.act === 'delete') {
    const data = await api('/api/index', { method: 'DELETE', body: { modId: button.dataset.mod, fileId: button.dataset.file } });
    toast(data.ok ? '记录已删除（源文件未删除）' : '删除失败');
    loadIndex();
  }
});

$('index-rows').addEventListener('change', (event) => {
  const box = event.target.closest('.row-check');
  if (!box) return;
  if (box.checked) indexSelection.add(box.dataset.key);
  else indexSelection.delete(box.dataset.key);
  updateIndexProgress();
});
$('index-all').addEventListener('change', (event) => {
  setIndexSelection(() => event.target.checked);
});
$('index-none').addEventListener('click', () => setIndexSelection(() => false));
$('index-invert').addEventListener('click', () => {
  setIndexSelection((row) => !indexSelection.has(indexKey(row)));
});
$('index-missing').addEventListener('click', () => {
  setIndexSelection((row) => row.status === 'missing' || (row.integrity && row.integrity.kind === 'missing'));
});
$('refresh-tasks').addEventListener('click', loadTasks);

async function importLocalArchives() {
  const data = await api('/api/index/import-local', { method: 'POST', body: {} });
  if (!data.ok) {
    toast(data.error || '导入失败');
    return data;
  }
  toast('已扫描 ' + data.scanned + ' 个归档：新增 ' + data.added + '，更新 ' + data.updated);
  await loadIndex();
  return data;
}

$('refresh-index').addEventListener('click', async () => { await loadIndex(); toast('已校验索引路径'); });
$('import-local').addEventListener('click', importLocalArchives);
$('extract-meta').addEventListener('click', async () => {
  toast('正在从本地归档的 modinfo.ini / 封面图提取…');
  const data = await api('/api/meta/from-archives', { method: 'POST', body: {} });
  toast('读取 ' + data.scanned + ' 个归档，补全 ' + data.enriched + ' 条，提取 ' + data.images + ' 张封面');
  loadIndex();
});
$('enrich-meta').addEventListener('click', async () => {
  toast('正在从 N 网公开接口补全 Mod 信息…');
  const data = await api('/api/meta/enrich', { method: 'POST', body: {} });
  if (!data.ok) return toast('补全失败：' + (data.error || '未知错误'));
  toast('补全 ' + data.fetched + ' 个 Mod，缓存 ' + data.images + ' 张简介图（候选 ' + data.candidates + '）');
  loadIndex();
});
$('search').addEventListener('input', () => loadIndex());
$('collection-filter').addEventListener('change', () => loadIndex());
$('sync-idm').addEventListener('click', async () => {
  const data = await api('/api/index/sync', { method: 'POST', body: { force: true } });
  toast(data.ok ? '已同步 ' + data.updated + ' 条 IDM 记录' : '同步失败');
  loadIndex();
});
$('refresh-visits').addEventListener('click', loadVisits);
$('clear-visits').addEventListener('click', async () => {
  const from = $('visit-from').value ? Date.parse($('visit-from').value) : 0;
  const to = $('visit-to').value ? Date.parse($('visit-to').value) : Date.now();
  const data = await api('/api/visits', { method: 'DELETE', body: { from, to } });
  toast('已清除 ' + data.deleted + ' 条浏览记录');
  loadVisits();
});
$('import-collection-url').addEventListener('click', async () => {
  const url = $('collection-url').value.trim();
  if (!url) return toast('请先粘贴 Collection 链接');
  toast('正在读取官方集合清单并补全本地文件…');
  try {
    const data = await api('/api/collections/import-url', { method: 'POST', body: { url } });
    if (!data.ok) return toast(data.error || '导入失败');
    const e = data.enrichment || {};
    toast('已导入 ' + data.imported + ' 项，匹配本地 ' + data.matchedLocal + ' 个；补全元数据 ' + (e.fetched || 0) + ' 个、图片 ' + (e.images || 0) + ' 张');
    const cols = await api('/api/collections');
    fillCollections(cols);
    $('collection-check-select').value = data.id;
    $('dropzone-collection').value = data.id;
    await loadIndex();
  } catch (err) {
    toast('导入失败：' + err.message);
  }
});
$('import-manifest').addEventListener('click', async () => {
  try {
    const data = await api('/api/collections/import', { method: 'POST', body: JSON.parse($('manifest-input').value) });
    toast(data.ok ? '已导入 ' + data.imported + ' 项' : (data.error || '导入失败'));
    const cols = await api('/api/collections');
    fillCollections(cols);
  } catch (err) {
    toast('JSON 解析失败：' + err.message);
  }
});
$('run-check').addEventListener('click', runIntegrity);
$('prepare-dropzone').addEventListener('click', async () => {
  const id = $('dropzone-collection').value;
  if (!id) return toast('请先选择 Collection');
  const data = await api('/api/dropzone/prepare', { method: 'POST', body: { collectionId: id } });
  if (!data.ok) return toast(data.error || '准备失败');
  toast('已准备 ' + data.files.length + ' 项 · ' + data.orderHint);
  loadDropzone();
});
$('clean-dropzone').addEventListener('click', async () => {
  const data = await api('/api/dropzone/clean', { method: 'POST', body: {} });
  toast('已清理 ' + data.removed + ' 个临时入口（源文件保留）');
  loadDropzone();
});
$('toggle-browse').addEventListener('change', async (event) => {
  await api('/api/settings', { method: 'POST', body: { browseTracking: event.target.checked } });
  toast('浏览记录开关已更新');
});
$('toggle-pause').addEventListener('change', async (event) => {
  await api('/api/pause', { method: 'POST', body: { paused: event.target.checked } });
  toast(event.target.checked ? '监控已暂停' : '监控已恢复');
});

async function boot() {
  await loadStatus();
  const first = await api('/api/index');
  fillCollections(first);
  // First run with an empty index: pull in the configured download directory once.
  // Bounded by the router (known directory, depth/file caps), never a full-disk scan.
  if (!(first.files || []).length && !sessionStorage.getItem('modtrace-local-import')) {
    sessionStorage.setItem('modtrace-local-import', '1');
    const result = await api('/api/index/import-local', { method: 'POST', body: {} });
    if (result.ok && result.added) toast('已自动导入下载目录中的 ' + result.added + ' 个归档文件');
  }
  await loadIndex();
  await loadTasks();
  await loadDropzone();
}

boot().catch((err) => toast('面板加载失败：' + err.message));
