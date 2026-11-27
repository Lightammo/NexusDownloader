'use strict';

/** ModTrace local panel: a game-first mod library. Vanilla JS, no external
 *  dependencies and no remote calls. */

const $ = (id) => document.getElementById(id);
const NO_GAME = '__none__';
const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const fmtSize = (n) => {
  const bytes = Number(n);
  if (!(bytes > 0)) return '—';
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
};

const fmtTime = (ms) => ms ? new Date(Number(ms)).toLocaleString('zh-CN') : '—';

const fmtAgo = (ms) => {
  const value = Number(ms);
  if (!value) return '—';
  const diff = Date.now() - value;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return Math.round(diff / 60e3) + ' 分钟前';
  if (diff < 86400e3) return Math.round(diff / 3600e3) + ' 小时前';
  if (diff < 86400e3 * 30) return Math.round(diff / 86400e3) + ' 天前';
  return new Date(value).toLocaleDateString('zh-CN');
};

const ICON = {
  search: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.4-3.4"/></svg>',
  open: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4 10.5 13.5"/><path d="M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6"/></svg>',
  folder: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 7a1 1 0 0 1 1-1h4.6l2 2H20a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/></svg>',
  chevron: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  trash: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12"/></svg>'
};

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

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(label + '已复制');
  } catch (_) {
    toast('复制失败，请手动选择文本');
  }
}

const state = {
  games: [],
  gameDomain: null, // null = all games, '' = unknown game
  allRows: [],      // current game + search scope, unfiltered by status
  rows: [],         // what the table renders
  status: '',
  q: '',
  collection: '',
  sort: 'recent',
  expanded: openKeyFromHash(),
  dzEntries: [],
  dzRunning: false,
  loadingIndex: false,
  pendingIndex: false
};

/** #open=<game|mod|file> lets a row be linked to directly. */
function openKeyFromHash() {
  const match = location.hash.match(/^#open=(.+)$/);
  if (!match) return '';
  try { return decodeURIComponent(match[1]); } catch (_) { return ''; }
}

function gameLabel(game) {
  return game.gameName || game.gameDomain || '未识别游戏';
}

function gameParamValue() {
  if (state.gameDomain === null) return null;
  return state.gameDomain === '' ? NO_GAME : state.gameDomain;
}

function rowKey(row) {
  return String(row.game_domain || '') + '|' + String(row.mod_id) + '|' + String(row.file_id);
}

function rowPage(row) {
  const gameDomain = row.gameDomain || row.game_domain || '';
  const modId = row.official_mod_id || row.mod_id;
  const fileId = row.official_file_id || row.file_id;
  if (row.mod_page && !row.official_file_id) return row.mod_page;
  if (!gameDomain || String(modId).startsWith('local:')) return '';
  return 'https://www.nexusmods.com/' + encodeURIComponent(gameDomain) +
    '/mods/' + encodeURIComponent(modId) +
    (fileId ? '?tab=files&file_id=' + encodeURIComponent(fileId) : '');
}

const STATUS_LABEL = { present: '已落盘', pending: '等待落盘', missing: '缺失' };
const INTEGRITY_ICON = { matched: '已核对', version: '版本不符', size: '大小不符', missing: '缺失', unchecked: '未核对' };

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

  $('games').innerHTML = '<span class="games-label">游戏</span>' + items.map((item) => {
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

function renderStats(rows) {
  const total = rows.length;
  const present = rows.filter((row) => row.status === 'present').length;
  const pending = rows.filter((row) => row.status === 'pending').length;
  const missing = rows.filter((row) => row.status === 'missing').length;
  const bytes = rows.reduce((sum, row) => sum + (Number(row.size) || 0), 0);

  $('stat-total').textContent = total;
  $('stat-total-sub').textContent = state.gameDomain === null ? '全部游戏' : '当前游戏';
  $('stat-present').textContent = present;
  $('stat-present-sub').textContent = total ? Math.round((present / total) * 100) + '% 可定位' : '磁盘可定位';
  $('stat-pending').textContent = pending + missing;
  $('stat-pending-sub').textContent = '等待 ' + pending + ' · 缺失 ' + missing;
  $('stat-size').textContent = fmtSize(bytes);
  $('stat-pending').parentElement.classList.toggle('is-bad', missing > 0);

  for (const chip of document.querySelectorAll('#status-chips .chip')) {
    const status = chip.dataset.status;
    const count = status === '' ? total : rows.filter((row) => row.status === status).length;
    chip.querySelector('b').textContent = count;
    chip.classList.toggle('active', status === state.status);
    chip.classList.toggle('is-empty', status !== '' && count === 0);
  }
}

function sortRows(rows) {
  const list = rows.slice();
  const nameOf = (row) => String(row.mod_name || row.filename || '');
  if (state.sort === 'name') list.sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'zh-CN'));
  else if (state.sort === 'size') list.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
  else list.sort((a, b) => (Number(b.downloaded_at) || 0) - (Number(a.downloaded_at) || 0) ||
    nameOf(a).localeCompare(nameOf(b), 'zh-CN'));
  return list;
}

function tagHtml(tags, max) {
  if (!tags || !tags.length) return '<span class="loose">散装</span>';
  const shown = tags.slice(0, max);
  const extra = tags.length - shown.length;
  return shown.map((tag) => `<span class="tag" title="${esc(tag.id)}">${esc(tag.name)}</span>`).join('') +
    (extra > 0 ? `<span class="tag more" title="${esc(tags.map((tag) => tag.name).join('\n'))}">+${extra}</span>` : '');
}

function detailHtml(row) {
  const page = rowPage(row);
  const tags = row.sourceCollections || [];
  const integrity = row.integrity || { kind: 'unchecked', label: '未核对' };
  const isLocal = String(row.mod_id).startsWith('local:');
  const versionNote = row.mod_version && row.mod_version !== row.version
    ? '官方当前 v' + esc(row.mod_version)
    : (row.metadata ? '来自 N 网元数据' : (row.version ? '来自文件名' : '未知'));
  const tagLine = tags.length
    ? tags.map((tag) => `<span class="tag" title="${esc(tag.id)}">${esc(tag.name)}</span>`).join('')
    : '<span class="loose">散装 · 不属于任何 Collection</span>';
  const officialMod = row.official_mod_id || '';
  const officialFile = row.official_file_id || '';
  const identified = !!officialMod;
  const displayMod = officialMod || row.mod_id;
  const displayFile = officialFile || row.file_id;
  const identityLine = identified
    ? `<span class="v">Mod ${esc(displayMod)} / 文件 ${esc(displayFile)} <span class="muted">· 已匹配</span></span>`
    : `<span class="v">${esc(isLocal ? '本地归档，未匹配' : '未匹配')} <span class="muted">· ${esc(row.file_id)}</span></span>`;
  const check = row.sizeCheck || null;
  const sizeCheckLabel = !check ? '未核对'
    : check.verdict === 'match' ? '<span class="ok-text">与 N 网一致</span>'
      : check.verdict === 'mismatch'
        ? `<span class="bad-text">不一致，N 网记录 ${fmtSize(check.nexus_bytes)}</span>`
        : 'N 网无该文件大小记录';
  const sizeMismatch = check && check.verdict === 'mismatch';
  const req = row.requirements || { checked: false, total: 0, missing: 0, list: [] };
  const reqChips = (req.list || []).map((item) => {
    const cls = item.external ? 'ext' : (item.present ? 'ok' : 'bad');
    const label = item.name || ((item.gameDomain || '') + ' #' + item.modId);
    const suffix = item.external ? ' · 站外' : (item.present ? ' · 已有' : ' · 缺');
    return `<span class="req-chip ${cls}" title="${esc(item.notes || '')}">${esc(label)}${suffix}</span>`;
  }).join('');
  const reqSummary = !req.checked
    ? '未检查'
    : (req.total ? `${req.total} 个 · 缺 ${req.missing} 个` : '<span class="ok-text">无前置</span>');
  const reqBlock = `<div class="req-block"><span class="k">前置依赖</span>${req.checked
    ? (reqChips || '<span class="muted">N 网没有登记前置</span>')
    : '<span class="muted">点「查前置」从 N 网读取</span>'}</div>`;
  return `<tr class="detail" data-detail="${esc(rowKey(row))}"><td colspan="7">
    <div class="detail-inner">
      <div class="detail-grid">
        <div><span class="k">N 网标识</span>${identityLine}</div>
        <div><span class="k">作者</span><span class="v">${esc(row.author || '—')}</span></div>
        <div><span class="k">版本</span><span class="v">${esc(row.version || '—')} <span class="muted">· ${versionNote}</span></span></div>
        <div><span class="k">完整性</span><span class="v"><i class="integrity-dot ${esc(integrity.kind)}"></i>${esc(INTEGRITY_ICON[integrity.kind] || integrity.label)}</span></div>
        <div><span class="k">入库时间</span><span class="v">${fmtTime(row.downloaded_at)}</span></div>
        <div><span class="k">归档大小</span><span class="v">${fmtSize(row.size)}${Number(row.copies) > 1 ? ' · ' + row.copies + ' 份副本' : ''}</span></div>
        <div><span class="k">N 网大小</span><span class="v">${sizeCheckLabel}</span></div>
        <div><span class="k">前置</span><span class="v">${reqSummary}</span></div>
        <div><span class="k">游戏</span><span class="v">${esc(row.gameName || '未识别')}</span></div>
        <div><span class="k">本地记录</span><span class="v">${esc(row.mod_id)} / ${esc(row.file_id)}</span></div>
      </div>
      <div class="detail-path"><span class="k">归档文件</span><span class="v mono">${esc(row.path || row.filename || '—')}</span></div>
      ${reqBlock}
      <p class="detail-summary">${esc(row.summary || '暂无简介。可在右上角「更多」里用「从 N 网补全信息」或「从归档提取信息」补齐。')}</p>
      <div class="detail-bar">
        <div class="detail-tags">${tagLine}</div>
        <div class="detail-actions">
          ${!req.checked && /^\d+$/.test(String(displayMod)) ? `<button data-act="requirements" data-game="${esc(row.gameDomain || '')}" data-mod="${esc(displayMod)}" title="从 N 网读取这个 Mod 的前置列表">查前置</button>` : ''}
          ${sizeMismatch && page ? `<button class="danger" data-act="redownload" data-page="${esc(page)}" title="本地 ${fmtSize(check.local_bytes)} / N 网 ${fmtSize(check.nexus_bytes)}">重新下载</button>` : ''}
          ${!identified ? `<button data-act="identify" data-mod="${esc(row.mod_id)}" data-file="${esc(row.file_id)}" data-game="${esc(row.gameDomain || '')}" title="按文件名/大小比对 N 网文件列表，必要时计算 MD5">识别来源</button>` : ''}
          ${page ? `<button data-act="open" data-page="${esc(page)}">在 N 网打开</button>` : ''}
          <button data-act="copy-path" data-path="${esc(row.path || '')}" ${row.path ? '' : 'disabled'}>复制路径</button>
          <button data-act="copy-name" data-name="${esc(row.filename || '')}" ${row.filename ? '' : 'disabled'}>复制文件名</button>
          <button class="danger" data-act="delete" data-mod="${esc(row.mod_id)}" data-file="${esc(row.file_id)}" data-game="${esc(row.gameDomain || '')}" title="只删索引记录，不删除磁盘归档">${ICON.trash} 移除索引</button>
        </div>
      </div>
    </div>
  </td></tr>`;
}

function rowHtml(row) {
  const key = rowKey(row);
  const status = STATUS_LABEL[row.status] ? row.status : 'missing';
  const expanded = state.expanded === key;
  const page = rowPage(row);
  const gameChip = state.gameDomain === null
    ? `<span class="game-chip">${esc(row.gameName || '未识别')}</span>` : '';
  const initial = String(row.mod_name || row.filename || '?').trim().slice(0, 2).toUpperCase();
  // The fallback stays in the DOM so a missing/broken cover degrades to the
  // initials instead of a broken-image icon.
  const thumb = row.image
    ? `<span class="thumb-wrap"><img class="thumb" src="${esc(row.image)}" alt="" loading="lazy">` +
      `<span class="thumb-fallback" hidden>${esc(initial)}</span></span>`
    : `<span class="thumb-fallback">${esc(initial)}</span>`;
  const copies = Number(row.copies) > 1
    ? `<span class="tag more copies" title="${esc((row.paths || []).join('\n'))}">${row.copies} 份</span>` : '';
  const check = row.sizeCheck;
  const req = row.requirements || { checked: false, total: 0, missing: 0, list: [] };
  const reqFlag = req.checked && req.missing
    ? `<span class="req-flag" title="${esc((req.list || []).filter((item) => !item.external && !item.present)
      .map((item) => item.name || ('Mod ' + item.modId)).join('、'))}">缺前置 ${req.missing}</span>` : '';
  const sizeFlag = check && check.verdict === 'mismatch'
    ? `<span class="size-warn" title="与 N 网记录不一致：本地 ${fmtSize(check.local_bytes)} / N 网 ${fmtSize(check.nexus_bytes)}">!</span>`
    : '';
  return `<tr class="row${expanded ? ' expanded' : ''}" data-key="${esc(key)}" tabindex="0" aria-expanded="${expanded}">
    <td class="thumb-cell">${thumb}</td>
    <td class="main-cell">
      <div class="title-line"><span class="cell-title">${esc(row.mod_name || ('Mod ' + row.mod_id))}</span>${gameChip}${reqFlag}</div>
      <span class="filename" title="${esc(row.filename)}">${esc(row.filename || '—')}</span>
    </td>
    <td class="version">${esc(row.version || '—')}</td>
    <td class="size">${fmtSize(row.size)}${sizeFlag}</td>
    <td class="source-cell">${tagHtml(row.sourceCollections, 2)}${copies}</td>
    <td class="status-cell"><span class="pill ${status}">${STATUS_LABEL[status]}</span><span class="when" title="${fmtTime(row.downloaded_at)}">${fmtAgo(row.downloaded_at)}</span></td>
    <td>
      <div class="acts">
        <button class="icon-btn" data-act="open" data-page="${esc(page)}" title="在 N 网打开" ${page ? '' : 'disabled'}>${ICON.open}</button>
        <button class="icon-btn" data-act="folder" data-path="${esc(row.path || '')}" title="定位文件" ${row.path ? '' : 'disabled'}>${ICON.folder}</button>
        <button class="icon-btn chev" data-act="toggle" title="详情">${ICON.chevron}</button>
      </div>
    </td>
  </tr>${expanded ? detailHtml(row) : ''}`;
}

const LOOSE = '__loose__';
let collectionLabels = new Map();

/**
 * Collections seen in the current game scope, with file counts. The selection
 * survives re-renders; it is dropped only when that collection disappears from
 * the scope (e.g. after switching games).
 */
function renderCollectionFilter() {
  const select = $('collection-filter');
  if (!select) return;
  const counts = new Map();
  let loose = 0;
  for (const row of state.allRows) {
    const tags = row.sourceCollections || [];
    if (!tags.length) { loose += 1; continue; }
    for (const tag of tags) {
      const current = counts.get(tag.id) || { id: tag.id, name: tag.name, count: 0 };
      current.count += 1;
      counts.set(tag.id, current);
    }
  }
  if (state.collection && state.collection !== LOOSE && !counts.has(state.collection)) {
    state.collection = '';
  }
  const list = Array.from(counts.values()).sort((a, b) =>
    (b.count - a.count) || String(a.name).localeCompare(String(b.name), 'zh-CN'));
  collectionLabels = new Map(list.map((item) => [item.id, item.name]));
  const options = ['<option value="">全部来源</option>'];
  if (loose) options.push(`<option value="${LOOSE}">散装（无合集） · ${loose}</option>`);
  for (const item of list) {
    options.push(`<option value="${esc(item.id)}">${esc(item.name)} · ${item.count}</option>`);
  }
  const html = options.join('');
  if (select.dataset.signature !== html) {
    select.dataset.signature = html;
    select.innerHTML = html;
  }
  select.value = state.collection || '';
}

function renderIndex() {
  renderCollectionFilter();
  const rows = state.allRows;
  const q = state.q.toLowerCase();
  let query = q
    ? rows.filter((row) => [row.filename, row.mod_name, row.author, row.mod_id, row.path, row.game_domain]
      .some((field) => String(field || '').toLowerCase().includes(q)))
    : rows.slice();
  if (state.collection === LOOSE) {
    query = query.filter((row) => !(row.sourceCollections || []).length);
  } else if (state.collection) {
    query = query.filter((row) => (row.sourceCollections || []).some((tag) => tag.id === state.collection));
  }
  const filtered = state.status ? query.filter((row) => row.status === state.status) : query;
  state.rows = sortRows(filtered);

  renderStats(query);

  const present = query.filter((row) => row.status === 'present').length;
  $('library-title').textContent = state.gameDomain === null
    ? '全部游戏'
    : (gameLabel(state.games.find((game) => (game.gameDomain || '') === state.gameDomain) || {}) || '未识别游戏');
  const narrowed = !!state.q || !!state.status || !!state.collection;
  const collectionLabel = state.collection === LOOSE
    ? '只看散装'
    : (state.collection ? '合集「' + (collectionLabels.get(state.collection) || state.collection) + '」' : '');
  $('library-sub').textContent = (narrowed ? state.rows.length + ' / ' + rows.length : rows.length) + ' 个文件' +
    (state.q ? ' · 搜索「' + state.q + '」' : '') +
    (collectionLabel ? ' · ' + collectionLabel : '') +
    (state.status ? ' · 只看' + STATUS_LABEL[state.status] : '') +
    (state.sort === 'name' ? ' · 按名称' : state.sort === 'size' ? ' · 按体积' : ' · 按最近入库');

  $('index-rows').innerHTML = state.rows.length ? state.rows.map(rowHtml).join('')
    : `<tr><td colspan="7" class="empty"><strong>${state.q ? '没有匹配的 Mod' : (state.status ? '这个状态下没有文件' : (state.collection ? '这个合集下没有文件' : '还没有本地归档'))}</strong>
        ${state.q ? '换个关键词，或清空搜索。' : (state.status ? '试试切回「全部」。' : (state.collection ? '换一个合集，或切回「全部来源」。' : '点右上角「更多」→「导入下载目录」开始建立索引。'))}</td></tr>`;

  const coverage = query.length ? Math.round((present / query.length) * 100) : 0;
  $('index-bar').style.width = coverage + '%';
  const missing = query.filter((row) => row.status === 'missing').length;
  $('index-progress').textContent = '已索引 ' + present + '/' + query.length +
    (missing ? ' · 缺失 ' + missing : '') + ' · 磁盘覆盖 ' + coverage + '%';
}

async function loadIndex() {
  if (state.loadingIndex) {
    state.pendingIndex = true;
    return;
  }
  state.loadingIndex = true;
  const panel = $('panel-index');
  if (panel) panel.classList.add('is-loading');
  try {
    const params = new URLSearchParams();
    const game = gameParamValue();
    if (game !== null) params.set('game', game);
    const data = await api('/api/index?' + params.toString());
    if (!data.ok) {
      toast('读取索引失败：' + (data.error || '未知错误'));
      return;
    }
    state.games = data.games || [];
    state.allRows = data.files || [];
    if (state.expanded && !state.allRows.some((row) => rowKey(row) === state.expanded)) {
      state.expanded = '';
    }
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
    } else if (panel) {
      panel.classList.remove('is-loading');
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

function renderRequirements(data) {
  const counts = data.counts || {};
  const missing = data.missing || [];
  const inLibrary = data.inLibraryOnly || [];
  const external = (data.entries || []).filter((entry) => entry.status === 'external');
  const block = (title, items, cls, suffix) => items.length ? `<div class="${cls}"><h4>${title} (${items.length})</h4><ul>${items.map((entry) =>
    `<li><strong>${esc(entry.modName || ('Mod ' + entry.modId))}</strong> 需要 ${esc(entry.reqName || entry.reqModId)}${suffix ? esc(suffix(entry)) : ''}${entry.notes ? ' · ' + esc(entry.notes) : ''}</li>`).join('')}</ul></div>` : '';
  $('requirements-result').innerHTML =
    `<p>${esc(data.name || '')}：${data.mods} 个 Mod，已检查 ${data.checked}` +
    (data.pending ? `，待检查 ${data.pending}（再点一次继续）` : '') +
    `。前置：合集内 ${counts['in-collection'] || 0} · 本地已有 ${counts['in-library'] || 0} · ` +
    `缺失 <strong>${counts.missing || 0}</strong>${counts.external ? ' · 站外 ' + counts.external : ''}` +
    (data.errors ? ` · 读取失败 ${data.errors}` : '') + '。</p>' +
    block('缺失前置', missing, 'bad', () => '') +
    block('本地有但不在合集', inLibrary, 'warn', () => '') +
    block('站外依赖（需手动确认）', external, 'warn', () => '') +
    (!missing.length && !inLibrary.length && !external.length ? '<p>没有发现缺失前置。</p>' : '');
}

async function runRequirements() {
  const id = $('collection-check-select').value;
  if (!id) return toast('请先导入并选择一个 Collection');
  toast('正在读取 N 网前置信息，首次可能较慢…');
  $('requirements-result').innerHTML = '<p class="muted">正在读取前置信息…</p>';
  let data = null;
  try {
    for (let round = 0; round < 6; round += 1) {
      data = await api('/api/collections/requirements', {
        method: 'POST',
        body: { collectionId: id, limit: 120 }
      });
      if (!data || !data.ok) return toast((data && data.error) || '前置检查失败');
      if (!data.pending) break;
      $('requirements-result').innerHTML =
        `<p class="muted">已检查 ${data.checked} / ${data.mods} 个 Mod，继续读取…</p>`;
    }
    renderRequirements(data);
    const missing = (data.counts && data.counts.missing) || 0;
    toast('前置检查完成：缺 ' + missing + ' 项' + (data.pending ? '，还有 ' + data.pending + ' 个待检查' : ''));
  } catch (err) {
    toast('前置检查失败：' + err.message);
  }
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

function renderDropzone(files) {
  $('dropzone-rows').innerHTML = files.length ? files.map((item) => {
    const name = (item.dest || item.source || item.filename || '').split(/[\\/]/).pop();
    const warn = item.status === 'not-local' || item.status === 'missing' || item.status === 'failed';
    const source = item.source || '—';
    const dest = item.dest || '—';
    return `<tr${warn ? ' class="row-warn"' : ''}>
      <td title="${esc(name || '')}">${esc(name || '—')}</td>
      <td title="${esc(source)}">${esc(source)}</td>
      <td title="${esc(item.collection || '')}">${esc(item.collection || '—')}</td>
      <td title="${esc(dest)}">${esc(dest)}</td>
      <td>${esc(item.method || '—')}</td>
      <td>${esc(item.message || item.status || '准备完成')}</td></tr>`;
  }).join('') : '<tr><td colspan="6" class="empty">尚未准备临时目录</td></tr>';
}

function setDzProgress(percent, text) {
  $('dz-progress').hidden = false;
  $('dz-bar').style.width = Math.max(0, Math.min(100, percent)) + '%';
  $('dz-progress-text').textContent = text || '';
}

function refreshOpenState() {
  const id = $('dropzone-collection').value;
  const has = (state.dzEntries || []).some((entry) => entry.collection === id);
  $('open-dropzone').disabled = !!state.dzRunning || !has;
}

async function loadDropzone() {
  const data = await api('/api/dropzone');
  state.dzEntries = data.files || [];
  renderDropzone(state.dzEntries);
  $('dropzone-summary').textContent = '';
  $('dropzone-summary').className = 'hint';
  $('dz-progress').hidden = true;
  $('dz-bar').style.width = '0%';
  refreshOpenState();
}

function closeMenu() {
  const menu = $('more-menu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  $('more-actions').setAttribute('aria-expanded', 'false');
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

  if (!event.target.closest('.menu-wrap')) closeMenu();

  const game = event.target.closest('.game');
  if (game) {
    const value = game.dataset.game;
    state.gameDomain = value === '__all__' ? null : (value === NO_GAME ? '' : value);
    state.expanded = '';
    renderGames();
    await loadIndex();
    return;
  }

  const chip = event.target.closest('#status-chips .chip');
  if (chip) {
    state.status = chip.dataset.status || '';
    renderIndex();
    return;
  }

  const more = event.target.closest('#more-actions');
  if (more) {
    const menu = $('more-menu');
    menu.hidden = !menu.hidden;
    more.setAttribute('aria-expanded', String(!menu.hidden));
    return;
  }
  if (event.target.closest('#more-menu button')) closeMenu();

  const button = event.target.closest('button[data-act]');
  if (button) {
    event.stopPropagation();
    const act = button.dataset.act;
    if (act === 'toggle') {
      const key = button.closest('tr.row').dataset.key;
      state.expanded = state.expanded === key ? '' : key;
      renderIndex();
      return;
    }
    if (act === 'open') {
      window.open(button.dataset.page, '_blank', 'noopener');
      return;
    }
    if (act === 'folder') {
      const data = await api('/api/index/open-folder', { method: 'POST', body: { path: button.dataset.path } });
      toast(data.ok ? '已在资源管理器中定位' : (data.error || '无法显示文件'));
      return;
    }
    if (act === 'copy-path') return copyText(button.dataset.path || '', '路径');
    if (act === 'copy-name') return copyText(button.dataset.name || '', '文件名');
    if (act === 'redownload') {
      window.open(button.dataset.page, '_blank', 'noopener');
      toast('已打开 N 网文件页：重新下载后点「同步状态」刷新大小');
      return;
    }
    if (act === 'requirements') {
      const original = button.textContent;
      button.disabled = true;
      button.textContent = '读取中…';
      try {
        const data = await api('/api/index/requirements', {
          method: 'POST',
          body: { gameDomain: button.dataset.game, modId: button.dataset.mod }
        });
        if (data.checked) {
          toast(data.total
            ? '前置 ' + data.total + ' 个，本地缺 ' + data.missing + ' 个'
            : '这个 Mod 在 N 网没有登记前置');
          await loadIndex();
        } else {
          toast('没有读到前置信息（可能是网络或 N 网接口问题）');
          button.disabled = false;
          button.textContent = original;
        }
      } catch (err) {
        toast('读取失败：' + err.message);
        button.disabled = false;
        button.textContent = original;
      }
      return;
    }
    if (act === 'identify') {
      const original = button.textContent;
      button.disabled = true;
      button.textContent = '识别中…';
      toast('正在比对 N 网文件列表，必要时计算 MD5…');
      try {
        const data = await api('/api/index/identify', {
          method: 'POST',
          body: {
            gameDomain: button.dataset.game,
            modId: button.dataset.mod,
            fileId: button.dataset.file
          }
        });
        if (data.match) {
          toast('已匹配 ' + (data.match.name || 'Mod ' + data.match.modId) +
            ' · 文件 ' + data.match.fileId + (data.source === 'md5' ? '（按 MD5）' : ''));
          state.expanded = '';
          await loadIndex();
          // Metadata (name/image) is fetched in the background after the ids land.
          setTimeout(() => loadIndex(), 2500);
        } else {
          toast('没有匹配到明确的 N 网文件，可在 N 网文件页手动确认');
          button.disabled = false;
          button.textContent = original;
        }
      } catch (err) {
        toast('识别失败：' + err.message);
        button.disabled = false;
        button.textContent = original;
      }
      return;
    }
    if (act === 'delete') {
      if (!confirm('从索引移除这条记录？磁盘上的归档不会被删除。')) return;
      const data = await api('/api/index', {
        method: 'DELETE',
        body: {
          modId: button.dataset.mod,
          fileId: button.dataset.file,
          gameDomain: button.dataset.game
        }
      });
      toast(data.ok ? '记录已移除（源文件未删除）' : '删除失败');
      state.expanded = '';
      loadIndex();
      return;
    }
  }

  const row = event.target.closest('tr.row');
  if (row && !event.target.closest('button')) {
    state.expanded = state.expanded === row.dataset.key ? '' : row.dataset.key;
    renderIndex();
  }
});

// A cover that fails to load falls back to the initials tile.
document.addEventListener('error', (event) => {
  const img = event.target;
  if (!img || img.tagName !== 'IMG' || !img.classList.contains('thumb')) return;
  img.hidden = true;
  const fallback = img.nextElementSibling;
  if (fallback && fallback.classList.contains('thumb-fallback')) fallback.hidden = false;
}, true);

document.addEventListener('keydown', (event) => {  if (event.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
    event.preventDefault();
    $('search').focus();
    return;
  }
  if (event.key === 'Escape') {
    if (!$('more-menu').hidden) return closeMenu();
    if (document.activeElement === $('search') && $('search').value) {
      $('search').value = '';
      state.q = '';
      renderIndex();
    }
    return;
  }
  if ((event.key === 'Enter' || event.key === ' ') && document.activeElement.classList.contains('row')) {
    event.preventDefault();
    const key = document.activeElement.dataset.key;
    state.expanded = state.expanded === key ? '' : key;
    renderIndex();
  }
});

let searchTimer;
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = $('search').value.trim();
    renderIndex();
  }, 120);
});
$('sort').addEventListener('change', () => {
  state.sort = $('sort').value;
  renderIndex();
});
$('collection-filter').addEventListener('change', () => {
  state.collection = $('collection-filter').value;
  renderIndex();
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
$('idm-backfill').addEventListener('click', async () => {
  toast('正在用 IDM 下载记录回填编号…');
  try {
    const data = await api('/api/index/idm-backfill', { method: 'POST', body: {} });
    toast('扫描 ' + data.records + ' 条 IDM 记录，匹配 ' + data.matched + ' 条，回填 ' + data.updated + ' 条');
    loadIndex();
    setTimeout(() => loadIndex(), 2500);
  } catch (err) {
    toast('回填失败：' + err.message);
  }
});
$('identify-loose').addEventListener('click', async () => {
  toast('正在识别散装条目（最多 5 个，必要时计算 MD5，可能较慢）…');
  try {
    const data = await api('/api/index/identify-loose', { method: 'POST', body: { limit: 5 } });
    toast('检查 ' + data.checked + ' / ' + data.scanned + ' 条，识别出 ' + data.identified + ' 条');
    loadIndex();
  } catch (err) {
    toast('识别失败：' + err.message);
  }
});
$('check-size').addEventListener('click', async () => {
  const button = $('check-size');
  button.disabled = true;
  toast('正在与 N 网核对文件大小，首次可能要 1–2 分钟…');
  try {
    const data = await api('/api/index/check-size', { method: 'POST', body: { maxMods: 500 } });
    const parts = ['核对 ' + data.checked + ' 个文件：一致 ' + data.match + '，不符 ' + data.mismatch];
    if (data.unknown) parts.push('N 网无记录 ' + data.unknown);
    if (data.errors) parts.push('失败 ' + data.errors);
    if (data.modsRemaining) parts.push('还有 ' + data.modsRemaining + ' 个 Mod 未核对');
    toast(parts.join('；'));
    await loadIndex();
  } catch (err) {
    toast('核对失败：' + err.message);
  } finally {
    button.disabled = false;
  }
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
$('run-requirements').addEventListener('click', runRequirements);
$('dropzone-collection').addEventListener('change', () => {
  $('dz-progress').hidden = true;
  $('dz-bar').style.width = '0%';
  refreshOpenState();
});
$('prepare-dropzone').addEventListener('click', async () => {
  const id = $('dropzone-collection').value;
  if (!id) return toast('请先选择 Collection');
  if (state.dzRunning) return toast('正在准备中，请稍候');
  state.dzRunning = true;
  refreshOpenState();
  $('prepare-dropzone').disabled = true;
  setDzProgress(0, '正在准备硬链接…');
  toast('正在准备硬链接…');

  const timer = setInterval(async () => {
    if (!state.dzRunning) return;
    try {
      const p = await api('/api/dropzone/progress');
      if (!state.dzRunning || !p.total) return;
      setDzProgress(p.percent, '正在创建 ' + p.done + ' / ' + p.total + '（' + p.percent + '%）');
    } catch (_) { /* polling is best effort */ }
  }, 300);

  try {
    const data = await api('/api/dropzone/prepare', { method: 'POST', body: { collectionId: id } });
    clearInterval(timer);
    if (!data.ok) {
      setDzProgress(0, data.error || '准备失败');
      return toast(data.error || '准备失败');
    }
    renderDropzone(data.files || []);
    const counts = data.counts || {};
    const missing = (counts.notLocal || 0) + (counts.missing || 0);
    setDzProgress(100, '完成：' + (data.prepared || 0) + ' / ' + (data.expected || (data.files || []).length) +
      ' 项' + (missing ? '（本地缺 ' + missing + ' 个）' : ''));
    $('dropzone-summary').className = 'hint' + (missing ? ' warn' : '');
    $('dropzone-summary').textContent =
      '已准备 ' + (data.prepared || 0) + ' / ' + (data.expected || (data.files || []).length) + ' 项' +
      (missing ? ' · 本地缺 ' + missing + ' 个（需先下载）' : '') +
      (counts.crossDrive ? ' · 跨盘 ' + counts.crossDrive + ' 个（需手动处理）' : '') +
      ' · ' + data.orderHint;
    toast(missing
      ? '已准备 ' + (data.prepared || 0) + ' 项，还有 ' + missing + ' 个文件本地没有'
      : '已准备 ' + (data.prepared || 0) + ' 项');
    // New links were created: show the folder so it can go straight into Vortex.
    if (counts.ready || counts.copied) {
      api('/api/dropzone/open', { method: 'POST', body: { collectionId: id } }).catch(() => {});
    }
  } catch (err) {
    clearInterval(timer);
    setDzProgress(0, '准备失败：' + err.message);
    toast('准备失败：' + err.message);
  } finally {
    state.dzRunning = false;
    $('prepare-dropzone').disabled = false;
    try {
      const list = await api('/api/dropzone');
      state.dzEntries = list.files || [];
    } catch (_) { /* keep the previous list */ }
    refreshOpenState();
  }
});
$('open-dropzone').addEventListener('click', async () => {
  const id = $('dropzone-collection').value;
  if (!id) return toast('请先选择 Collection');
  const data = await api('/api/dropzone/open', { method: 'POST', body: { collectionId: id } });
  toast(data.ok ? '已在资源管理器中打开：' + data.path : (data.error || '无法打开目录'));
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
  if (!state.allRows.length && !state.q && state.gameDomain === null) {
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
