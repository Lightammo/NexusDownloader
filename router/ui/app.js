'use strict';

/** ModTrace local panel: a game-first mod library. Vanilla JS, no external
 *  dependencies and no remote calls. */

const $ = (id) => document.getElementById(id);
const NO_GAME = '__none__';
const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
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

const state = {
  games: [],
  gameDomain: null, // null = all games, '' = unknown game
  rows: [],
  status: '',
  q: '',
  loadingIndex: false,
  pendingIndex: false
};

function gameLabel(game) {
  return game.gameName || game.gameDomain || '未识别游戏';
}

function gameParamValue() {
  if (state.gameDomain === null) return null;
  return state.gameDomain === '' ? NO_GAME : state.gameDomain;
}

async function loadStatus() {
  try {
    const data = await api('/api/status');
    const el = $('status');
    el.className = 'status ' + (data.ok ? 'on' : 'off');
    el.textContent = '本地助手 ' + (data.ok ? '已连接' : '未连接') +
      (data.paused ? ' · 已暂停监控' : '') + ' · ' + data.panel;
    if (data.version) {
      $('version').textContent = 'v' + data.version;
      $('settings-version').textContent = '版本 ' + data.version + ' · ' + data.panel;
    }
    $('toggle-browse').checked = !!data.browseTracking;
    $('toggle-pause').checked = !!data.paused;
    return data;
  } catch (_) {
    const el = $('status');
    el.className = 'status off';
    el.textContent = '本地助手未连接';
    return null;
  }
}

function fillCollections(data) {
  const list = (data && data.collections) || [];
  for (const id of ['collection-check-select', 'dropzone-collection']) {
    const el = $(id);
    if (!el) continue;
    const current = el.value;
    el.innerHTML = '';
    const first = document.createElement('option');
    first.value = '';
    first.textContent = '请选择 Collection';
    el.appendChild(first);
    for (const item of list) {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.name + ' (' + item.total + ')' +
        (item.source === 'folder' ? ' · 目录标签' : '');
      el.appendChild(option);
    }
    if (list.some((item) => item.id === current)) el.value = current;
  }
}

function fillGameSelect(select, games, allLabel) {
  if (!select) return;
  const current = select.value;
  select.innerHTML = '';
  const first = document.createElement('option');
  first.value = '';
  first.textContent = allLabel;
  select.appendChild(first);
  for (const game of games) {
    const option = document.createElement('option');
    option.value = game.gameDomain === '' ? NO_GAME : game.gameDomain;
    option.textContent = gameLabel(game) + ' (' + game.total + ')';
    select.appendChild(option);
  }
  if (games.some((game) => (game.gameDomain === '' ? NO_GAME : game.gameDomain) === current)) {
    select.value = current;
  }
}

function renderGames() {
  const total = state.games.reduce((sum, game) => sum + (Number(game.total) || 0), 0);
  const items = [{
    gameDomain: null,
    label: '全部游戏',
    total
  }].concat(state.games.map((game) => ({
    gameDomain: game.gameDomain === '' ? '' : game.gameDomain,
    label: gameLabel(game),
    total: Number(game.total) || 0,
    missing: Number(game.missing) || 0,
    pending: Number(game.pending) || 0
  })));

  $('games').innerHTML = items.map((item) => {
    const active = item.gameDomain === state.gameDomain ||
      (item.gameDomain === null && state.gameDomain === null);
    const value = item.gameDomain === null ? '__all__' : (item.gameDomain === '' ? NO_GAME : item.gameDomain);
    return `<button class="game${active ? ' active' : ''}" data-game="${esc(value)}" title="${esc(item.gameDomain || '全部游戏')}">
      <span class="game-name">${esc(item.label)}</span>
      <span class="game-count">${item.total}</span>
      ${item.missing ? `<span class="game-missing" title="${item.missing} 个缺失">${item.missing}</span>` : ''}
    </button>`;
  }).join('');
}

function renderIndex() {
  const rows = state.rows;
  const present = rows.filter((row) => row.status === 'present').length;
  const pending = rows.filter((row) => row.status === 'pending').length;
  const missing = rows.filter((row) => row.status === 'missing').length;
  const selected = state.gameDomain === null
    ? null
    : (state.games.find((game) => (game.gameDomain || '') === state.gameDomain) || null);

  $('library-title').textContent = selected ? gameLabel(selected) : '全部游戏';
  $('library-sub').textContent =
    rows.length + ' 个文件 · 已落盘 ' + present +
    (pending ? ' · 等待落盘 ' + pending : '') +
    (missing ? ' · 缺失 ' + missing : '') +
    (state.q ? ' · 搜索「' + state.q + '」' : '');
  $('index-bar').style.width = (rows.length ? Math.round((present / rows.length) * 100) : 0) + '%';
  $('index-progress').textContent =
    '已索引 ' + present + '/' + rows.length +
    (missing ? ' · 缺失 ' + missing : '') +
    ' · 磁盘覆盖 ' + (rows.length ? Math.round((present / rows.length) * 100) : 0) + '%';

  $('index-rows').innerHTML = rows.length ? rows.map((row) => {
    const status = row.status === 'present' ? 'present' : row.status === 'pending' ? 'pending' : 'missing';
    const statusLabel = status === 'present' ? '已落盘' : status === 'pending' ? '等待落盘' : '缺失';
    const integrity = row.integrity || { kind: 'unchecked', label: '未核对' };
    const tags = row.sourceCollections || [];
    const tagHtml = tags.length
      ? tags.slice(0, 3).map((tag) =>
        `<span class="tag" title="${esc(tag.id)}">${esc(tag.name)}</span>`).join('') +
        (tags.length > 3 ? `<span class="tag more">+${tags.length - 3}</span>` : '')
      : '<span class="muted">散装</span>';
    const copies = Number(row.copies) || 1;
    const copiesHtml = copies > 1
      ? `<span class="tag more" title="${esc((row.paths || []).join('\n'))}">${copies} 份副本</span>`
      : '';
    const gameDomain = row.gameDomain || row.game_domain || '';
    const page = row.mod_page || (gameDomain
      ? 'https://www.nexusmods.com/' + encodeURIComponent(gameDomain) +
        '/mods/' + encodeURIComponent(row.mod_id) +
        '?tab=files&file_id=' + encodeURIComponent(row.file_id)
      : '');
    const versionNote = row.mod_version && row.mod_version !== row.version
      ? 'Mod 当前 ' + esc(row.mod_version)
      : (row.metadata ? '官方元数据' : (row.version ? '文件名编号' : ''));
    return `<tr>
      <td>${row.image ? '<img class="thumb" src="' + esc(row.image) + '" alt="" loading="lazy">' : '<span class="thumb empty-thumb">—</span>'}</td>
      <td>
        <div class="cell-title">${esc(row.mod_name || ('Mod ' + row.mod_id))}</div>
        <span class="cell-sub" title="${esc(row.filename)}">${esc(row.filename || '—')}</span>
        <span class="cell-sub">ID ${esc(row.mod_id)} / 文件 ${esc(row.file_id)}</span>
        ${row.summary ? '<span class="summary">' + esc(row.summary.slice(0, 110)) + '</span>' : ''}
      </td>
      <td>${esc(row.version || '—')}${versionNote ? '<span class="version-note">' + versionNote + '</span>' : ''}</td>
      <td class="size">${fmtSize(row.size)}</td>
      <td class="tags-cell">${tagHtml}${copiesHtml}<span class="pill ${esc(integrity.kind)} tag-integrity">${esc(integrity.label)}</span></td>
      <td><span class="pill ${status}">${statusLabel}</span></td>
      <td>${fmtTime(row.downloaded_at)}</td>
      <td class="actions">
        <button data-act="folder" data-path="${esc(row.path)}" ${row.path ? '' : 'disabled'}>定位</button>
        <button data-act="open" data-page="${esc(page)}" ${page ? '' : 'disabled'}>打开</button>
        <button class="del" data-act="delete" data-mod="${esc(row.mod_id)}" data-file="${esc(row.file_id)}" data-game="${esc(gameDomain)}">删除</button>
      </td>
    </tr>`;
  }).join('') : '<tr><td colspan="8" class="empty">没有匹配的 Mod。可以点右上角「导入下载目录」或切换游戏筛选。</td></tr>';
}

async function loadIndex() {
  if (state.loadingIndex) {
    state.pendingIndex = true;
    return;
  }
  state.loadingIndex = true;
  try {
    const params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.status) params.set('status', state.status);
    const game = gameParamValue();
    if (game !== null) params.set('game', game);
    const data = await api('/api/index?' + params.toString());
    if (!data.ok) {
      toast('读取索引失败：' + (data.error || '未知错误'));
      return;
    }
    state.games = data.games || [];
    state.rows = data.files || [];
    renderGames();
    renderIndex();
    fillCollections(data);
    fillGameSelect($('task-game'), state.games, '全部游戏');
  } catch (err) {
    toast('面板读取失败：' + err.message);
  } finally {
    state.loadingIndex = false;
    if (state.pendingIndex) {
      state.pendingIndex = false;
      loadIndex();
    }
  }
}

async function loadTasks() {
  const params = new URLSearchParams();
  const game = $('task-game').value;
  if (game) params.set('game', game);
  const status = $('task-status').value;
  if (status) params.set('status', status);
  try {
    const data = await api('/api/tasks?' + params.toString());
    const rows = data.tasks || [];
    $('task-rows').innerHTML = rows.length ? rows.map((task) => {
      const tags = task.collections || [];
      const tagHtml = tags.length
        ? tags.map((tag) => `<span class="tag">${esc(tag.name)}</span>`).join('')
        : '<span class="muted">散装</span>';
      const statusLabel = task.status === 'completed' ? '已落盘'
        : task.status === 'dispatched' ? '已交给 IDM'
          : task.status === 'failed' ? '失败' : '待下发';
      const when = task.completedAt || task.dispatchedAt || task.updatedAt;
      const note = task.lastError || (task.retries ? '重试 ' + task.retries + ' 次' : '—');
      return `<tr>
        <td><div class="cell-title">${esc(task.gameName || task.gameDomain || '未识别游戏')}</div><span class="cell-sub">${esc(task.gameDomain || '未识别')}</span></td>
        <td><div class="cell-title">${esc(task.modName || task.filename || ('Mod ' + task.modId))}</div>
          <span class="cell-sub">${esc(task.filename || '—')}</span>
          <span class="cell-sub">ID ${esc(task.modId)} / 文件 ${esc(task.fileId)}${task.version ? ' · v' + esc(task.version) : ''}</span></td>
        <td class="tags-cell">${tagHtml}</td>
        <td><span class="pill ${esc(task.status)}">${statusLabel}</span></td>
        <td>${fmtTime(when)}</td>
        <td>${esc(note)}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="6" class="empty">还没有文件任务。下载时扩展会自动登记。</td></tr>';
  } catch (err) {
    toast('读取任务失败：' + err.message);
  }
}

async function loadVisits() {
  const from = $('visit-from').value ? Date.parse($('visit-from').value) : 0;
  const to = $('visit-to').value ? Date.parse($('visit-to').value) : Date.now() + 60000;
  const data = await api('/api/visits?from=' + from + '&to=' + to);
  const rows = data.visits || [];
  $('visit-rows').innerHTML = rows.length ? rows.map((row) => `<tr>
    <td><a href="${esc(row.url)}" target="_blank" rel="noreferrer">${esc(row.name || row.mod_id)}</a></td>
    <td>${esc(row.game_domain || '—')}</td><td>${esc(row.author || '—')}</td>
    <td>${esc(row.version || '—')}</td><td>${Number(row.count) || 1}</td>
    <td>${fmtTime(row.last_seen_at)}</td></tr>`).join('')
    : '<tr><td colspan="6" class="empty">时间范围内没有“看过但没下”的 Mod</td></tr>';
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
    <td>${esc(item.warning || item.status || '准备完成')}</td></tr>`).join('')
    : '<tr><td colspan="6" class="empty">尚未准备临时目录</td></tr>';
}

document.addEventListener('click', async (event) => {
  const tab = event.target.closest('.tab');
  if (tab) {
    document.querySelectorAll('.tab').forEach((el) => el.classList.toggle('active', el === tab));
    document.querySelectorAll('.panel').forEach((el) => el.classList.toggle('active', el.id === 'panel-' + tab.dataset.tab));
    if (tab.dataset.tab === 'tasks') loadTasks();
    if (tab.dataset.tab === 'visits') loadVisits();
    if (tab.dataset.tab === 'dropzone') loadDropzone();
    if (tab.dataset.tab === 'settings') loadStatus();
    return;
  }

  const game = event.target.closest('.game');
  if (game) {
    const value = game.dataset.game;
    state.gameDomain = value === '__all__' ? null : (value === NO_GAME ? '' : value);
    await loadIndex();
    return;
  }

  const button = event.target.closest('button[data-act]');
  if (!button) return;
  if (button.dataset.act === 'folder') {
    const data = await api('/api/index/open-folder', { method: 'POST', body: { path: button.dataset.path } });
    toast(data.ok ? '已在资源管理器中定位' : (data.error || '无法显示文件'));
  } else if (button.dataset.act === 'open') {
    window.open(button.dataset.page, '_blank', 'noopener');
  } else if (button.dataset.act === 'delete') {
    const data = await api('/api/index', {
      method: 'DELETE',
      body: {
        modId: button.dataset.mod,
        fileId: button.dataset.file,
        gameDomain: button.dataset.game
      }
    });
    toast(data.ok ? '记录已删除（源文件未删除）' : '删除失败');
    loadIndex();
  }
});

let searchTimer;
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = $('search').value.trim();
    loadIndex();
  }, 250);
});
$('status-filter').addEventListener('change', () => {
  state.status = $('status-filter').value;
  loadIndex();
});
$('task-game').addEventListener('change', loadTasks);
$('task-status').addEventListener('change', loadTasks);
$('refresh-tasks').addEventListener('click', loadTasks);

async function importLocalArchives() {
  const data = await api('/api/index/import-local', { method: 'POST', body: {} });
  if (!data.ok) {
    toast(data.error || '导入失败');
    return data;
  }
  if (data.unchanged) {
    toast('本地归档已是最新：' + data.scanned + ' 个（含 ' + (data.duplicates || 0) + ' 份副本）');
  } else {
    toast('已扫描 ' + data.scanned + ' 个归档：新增 ' + data.added +
      '，更新 ' + data.updated + '，副本 ' + (data.duplicates || 0));
  }
  await loadIndex();
  return data;
}

$('refresh-index').addEventListener('click', async () => {
  await api('/api/index/verify', { method: 'POST', body: {} });
  await loadIndex();
  toast('已按精确路径校验索引');
});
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
  toast('正在读取官方集合清单并绑定本地文件…');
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
    await loadIndex();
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

async function pollAdoption() {
  for (let i = 0; i < 60; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const status = await loadStatus();
    if (!status || !status.adopting) break;
  }
  await loadIndex();
  await loadTasks();
}

async function boot() {
  const status = await loadStatus();
  // Open the panel with an exact-path check, then read the index. The list
  // endpoint itself no longer stats every file on each request.
  api('/api/index/verify', { method: 'POST', body: {} }).catch(() => {});
  await loadIndex();
  if (!state.rows.length && !state.q && state.gameDomain === null) {
    // Fresh 0.3.2 -> 1.0.0 upgrade: the server adopts the archive tree on
    // first start. If it is still running, wait; otherwise ask it to scan.
    if (status && status.adopting) {
      toast('正在接管本地已有归档…');
      await pollAdoption();
    } else if (status && status.bridge) {
      await importLocalArchives();
    }
  }
  await loadTasks();
  await loadDropzone();
}

boot().catch((err) => toast('面板加载失败：' + err.message));
