'use strict';

const $ = (id) => document.getElementById(id);

async function send(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

function setInlineMsg(id, text, ok) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.className = 'inline-msg' + (text ? (ok ? ' ok' : ' bad') : '');
}

function setNotice(text, title) {
  const el = $('hostHint');
  el.textContent = text || '';
  el.hidden = !text;
  el.className = 'notice';
  if (title) el.title = title;
  else el.removeAttribute('title');
}

function setStatusState(state, label) {
  $('statusPill').className = 'status-pill ' + state;
  $('statusLabel').textContent = label;
  $('statusDot').className = 'dot';
}

function setPathText(el, value, fallback) {
  const text = value || fallback || '—';
  el.textContent = '';
  for (const part of text.split(/(?<=[\\/])/)) {
    el.appendChild(document.createTextNode(part));
    if (/[\\/]$/.test(part)) el.appendChild(document.createElement('wbr'));
  }
  el.title = value || '';
}

function setSettingsLoading(loading) {
  const toggles = $('toggles');
  toggles.setAttribute('aria-busy', loading ? 'true' : 'false');
  for (const input of toggles.querySelectorAll('input')) input.disabled = loading;
  $('refreshBtn').disabled = loading;
}

function fmtTime(timestamp) {
  try {
    return new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false });
  } catch (_) {
    return '--:--';
  }
}

function renderEmptyEvents(list) {
  const empty = document.createElement('li');
  empty.className = 'empty';
  empty.textContent = '还没有下发记录。在 Nexus 文件页选择 Manual download 即可开始。';
  list.appendChild(empty);
}

async function renderPage(){
  const [tab] = await chrome.tabs.query({active:true,currentWindow:true}).catch(()=>[]);
  const url = tab?.url || '';
  const path = url.split(/[?#]/,1)[0];
  const nexus = /^https:\/\/(www\.)?nexusmods\.com\//i.test(path);
  let page = nexus ? await send({ type:'nd:pageSummary', url:path }) : {};
  // An unpacked popup may be newer than the still-running service worker.
  if (!page || page.error) {
    const mod = nexus && new URL(path).pathname.match(/^\/([\w-]+)\/mods\/([1-9]\d*)\/?$/i);
    if (!mod) {
      $('completion').hidden = true;
      $('pageType').textContent = 'NEXUS MODS';
      $('pageName').textContent = '页面状态不可用';
      $('pageHint').textContent = '请在扩展管理中重新加载 ModTrace，然后刷新页面。';
      return;
    }
    const [,game,modId] = mod;
    const result = await send({type:'nd:modtraceCheck',game,modId});
    page = {referrer:path,gameDomain:game,modId,libraryCount:result?.ok ? result.libraryCount : null};
  }
  const title = (tab?.title || '').replace(/ at .+ Nexus.*$/i,'').trim()
    .replace(/^(请稍候|Just a moment)[.…]*$/i,'');
  const progress = $('completion');
  progress.hidden = true;
  $('pageType').textContent = page.gameDomain ? page.gameDomain + (page.modId ? '  /  MOD '+page.modId : '  /  合集') : 'NEXUS MODS';
  $('pageName').textContent = page.referrer ? title || (page.modId ? 'Mod #'+page.modId : page.gameDomain) : '打开一个 Mod 或合集';
  $('pageHint').textContent = '在 Nexus 页面查看本地收录情况，或在下方发送单条链接。';
  if (page.modId) {
    $('pageHint').textContent = Number.isInteger(page.libraryCount)
      ? (page.libraryCount ? '资源库已有 '+page.libraryCount+' 个文件，可在桌面查看详情。' : '尚未入库。选择 Manual download 下载文件。')
      : '未能核对入库状态，请检查桌面连接并重新加载扩展。';
  } else if (page.collectionId) {
    const list = await chrome.tabs.sendMessage(tab.id,{type:'nd:collectionSummary'}).catch(()=>null);
    $('pageHint').textContent = '展开页面中的合集面板，读取清单后再刷新。';
    if (list?.total) {
      $('pageName').textContent = list.name || title;
      $('pageHint').textContent = '本地已有 '+list.present+' / '+list.total+' 项，在合集面板中核对缺失项。';
      progress.max = list.total;
      progress.value = list.present;
      progress.hidden = false;
    }
  }
}

function renderEvents(events) {
  const list = $('eventList');
  list.textContent = '';

  if (!Array.isArray(events) || events.length === 0) {
    renderEmptyEvents(list);
    return;
  }

  for (const ev of events.slice(0, 12)) {
    const li = document.createElement('li');
    li.className = 'event ' + (ev.ok ? 'ok' : 'bad');
    li.title = ev.filename || '';

    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = fmtTime(ev.at);

    const main = document.createElement('div');
    main.className = 'main';

    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = ev.filename || '下载';

    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = ev.message || '';

    main.appendChild(title);
    main.appendChild(sub);
    li.appendChild(time);
    li.appendChild(main);
    list.appendChild(li);
  }
}

async function refreshStatus() {
  renderPage().catch(() => { $('pageName').textContent = '暂时无法读取页面'; });
  setStatusState('loading', '检测中');
  setSettingsLoading(true);
  $('openConfigBtn').disabled = true;
  $('hostState').textContent = '检测中…';
  $('hostState').className = 'value';
  $('idmState').textContent = '—';
  $('idmState').className = 'value';
  setNotice('');

  let results;
  try {
    results = await Promise.all([
      send({ type: 'nd:ping' }),
      send({ type: 'nd:getSettings' }),
      send({ type: 'nd:getEvents' }),
      send({ type: 'nd:modtraceStatus' })
    ]);
  } finally {
    setSettingsLoading(false);
  }

  const [ping, settings, events, modtrace] = results;

  if (settings && settings.ok) {
    const s = settings.settings;
    $('enabled').checked = !!s.enabled;
    $('clickDownload').checked = s.clickDownload !== false;
    $('autoIntercept').checked = !!s.autoIntercept;
    $('devAllDownloads').checked = !!s.devAllDownloads;
    $('browseTracking').checked = s.browseTracking !== false;
  }

  // ModTrace router is optional: only the popup surfaces its offline state.
  $('modtraceState').textContent = modtrace && modtrace.ok ? '已连接' : '本地助手未连接';
  $('modtraceState').className = 'value ' + (modtrace && modtrace.ok ? 'ok' : 'bad');

  if (ping && ping.ok) {
    setStatusState(ping.idmExists ? 'ok' : 'warn', ping.idmExists ? '已连接' : 'IDM 未找到');
    $('hostState').textContent = ping.dryRun ? '已连接 (dry-run)' : '已连接';
    $('hostState').className = 'value ok';
    $('idmState').textContent = ping.idmExists ? '已找到' : '未找到';
    $('idmState').className = 'value ' + (ping.idmExists ? 'ok' : 'bad');
    setPathText($('dirState'), ping.downloadDir, '—');
    setPathText($('collectionDirState'), ping.collectionRoot, '需重启桌面应用');
    if (ping.configPath) {
      $('openConfigBtn').disabled = false;
      $('openConfigBtn').title = '打开 ' + ping.configPath;
    } else {
      $('openConfigBtn').title = '重启桌面应用后可打开配置文件';
    }
    if (!ping.idmExists) {
      setNotice('IDM 路径无效：' + (ping.idmPath || '未配置'), ping.idmPath || '');
    }
  } else {
    setStatusState('bad', '未连接');
    $('hostState').textContent = '未连接';
    $('hostState').className = 'value bad';
    $('idmState').textContent = '—';
    $('idmState').className = 'value';
    setPathText($('dirState'), '', '—');
    setPathText($('collectionDirState'), '', '—');
    $('openConfigBtn').title = '启动桌面应用后可打开配置文件';
    setNotice('打开 ModTrace 桌面应用后刷新状态。', ping && ping.error ? ping.error : '');
  }

  if (events && events.ok) renderEvents(events.events);
}

async function saveToggle(patch) {
  const res = await send({ type: 'nd:setSettings', patch });
  if (!res || !res.ok) {
    setInlineMsg('settingsMsg', '保存失败：' + ((res && res.error) || '未知错误'), false);
  } else {
    setInlineMsg('settingsMsg', '', true);
  }
}

async function manualSend() {
  const url = $('manualUrl').value.trim();
  const filename = $('manualName').value.trim();

  if (!/^https?:\/\//i.test(url)) {
    setInlineMsg('manualMsg', '请粘贴 http(s) 链接。', false);
    return;
  }

  const button = $('sendBtn');
  button.disabled = true;
  button.textContent = '发送中…';
  setInlineMsg('manualMsg', '', true);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  const res = await send({ type: 'nd:manual', url, filename, referrer: tab?.url });

  button.disabled = false;
  button.textContent = '发送';

  if (res && res.ok) {
    setInlineMsg('manualMsg', res.notice || '已发送：' + (res.filename || filename || '下载'), true);
    $('manualUrl').value = '';
    $('manualName').value = '';
  } else {
    setInlineMsg('manualMsg', '发送失败：' + ((res && res.error) || '未知错误'), false);
  }

  const events = await send({ type: 'nd:getEvents' });
  if (events && events.ok) renderEvents(events.events);
}

async function openConfigFile() {
  const button = $('openConfigBtn');
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '打开中…';

  let res = await send({ type: 'nd:openConfig' });

  button.disabled = false;
  button.textContent = label;

  if (!res || !res.ok) {
    let reason = (res && res.error) || '扩展后台未响应';
    if (/Failed to fetch|NetworkError/i.test(reason)) reason = '桌面应用未响应，请重启桌面应用';
    if (reason === 'not found') reason = '请更新 ModTrace 桌面应用';
    setNotice('打开配置失败：' + reason);
  }
}

async function copyDiagnostic() {
  const button = $('diagBtn');
  const data = await chrome.storage.local.get({ lastDiagnostic: null });
  if (!data.lastDiagnostic) {
    button.textContent = '暂无诊断';
    setTimeout(() => {
      button.textContent = '复制诊断';
    }, 1500);
    return;
  }

  const text = JSON.stringify(data.lastDiagnostic, null, 2);
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch (_) {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.appendChild(area);
      area.select();
      copied = document.execCommand('copy');
      area.remove();
    } catch (_) {
      copied = false;
    }
  }

  button.textContent = copied ? '已复制' : '复制失败';
  setTimeout(() => {
    button.textContent = '复制诊断';
  }, 1800);
}

function bind() {
  // The manifest is the single source of truth for the extension version.
  const versionLine = $('versionLine');
  if (versionLine && chrome.runtime.getManifest) {
    versionLine.textContent = 'v' + chrome.runtime.getManifest().version + ' · IDM 接管';
  }
  $('enabled').addEventListener('change', (e) => saveToggle({ enabled: e.target.checked }));
  $('clickDownload').addEventListener('change', (e) => saveToggle({ clickDownload: e.target.checked }));
  $('autoIntercept').addEventListener('change', (e) => saveToggle({ autoIntercept: e.target.checked }));
  $('devAllDownloads').addEventListener('change', (e) => saveToggle({ devAllDownloads: e.target.checked }));
  $('browseTracking').addEventListener('change', (e) => {
    saveToggle({ browseTracking: e.target.checked });
    send({ type: 'nd:modtraceSettings', patch: { browseTracking: e.target.checked } });
  });

  $('sendBtn').addEventListener('click', manualSend);
  $('manualName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') manualSend();
  });
  $('manualUrl').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') manualSend();
  });

  $('refreshBtn').addEventListener('click', refreshStatus);
  $('diagBtn').addEventListener('click', copyDiagnostic);

  $('openConfigBtn').addEventListener('click', openConfigFile);

  $('openDirBtn').addEventListener('click', async () => {
    const res = await send({ type: 'nd:openFolder' });
    if (!res || !res.ok) {
      setNotice('打开目录失败：' + ((res && res.error) || '未知错误'));
    }
  });

  $('clearBtn').addEventListener('click', async () => {
    await send({ type: 'nd:clearEvents' });
    renderEvents([]);
  });
}

document.addEventListener('DOMContentLoaded', () => {
  bind();
  renderEvents([]);
  refreshStatus();
});

$('pairBtn').onclick = async () => {
  const result = await send({ type: 'nd:pair', code: $('pairCode').value.trim() });
  $('pairCode').value = '';
  $('pairMsg').textContent = result?.ok ? '已配对' : result?.error || '桌面应用未连接';
};
