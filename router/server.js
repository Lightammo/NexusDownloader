'use strict';

/**
 * ModTrace router v1.0.1 - local HTTP API + local web UI + tray control.
 * This process only *calls* the existing bridge (bridge/server.js untouched).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const cfg = require('./config.js');
const { all, run } = require('./db.js');
const bridge = require('./lib/bridge-client.js');
const core = require('./lib/core.js');
const links = require('./lib/links.js');
const indexer = require('./services/indexer.js');
const visits = require('./services/visits.js');
const collections = require('./services/collections.js');
const dropzone = require('./services/dropzone.js');
const metadata = require('./services/metadata.js');
const archiveMeta = require('./services/archive-meta.js');
const extensionSync = require('./services/extension-sync.js');
const fileTasks = require('./services/file-tasks.js');
const identity = require('./services/identity.js');
const requirements = require('./services/requirements.js');

const MAX_BODY = 2 * 1024 * 1024;
const startTime = Date.now();

/** Local archives are adopted exactly once per changed set of paths. The
 *  first run after 0.3.2 may read IDM history; later starts are cheap. */
const adoptState = { running: false, startedAt: 0, last: null, promise: null };

function adoptLocalLibrary(source) {
  if (adoptState.promise) return adoptState.promise;
  adoptState.running = true;
  adoptState.startedAt = Date.now();
  adoptState.promise = (async () => {
    try {
      const result = await indexer.importLocal();
      indexer.canonicalizeIndex();
      collections.linkAllCollectionFiles();
      // Tags come from the folders the archives are actually in, including
      // every secondary copy, not from a stale single-value column.
      for (const tag of await indexer.locationCollectionTags()) links.upsertLink(tag);
      // A folder name like "Name [slug]" can be resolved to its official game,
      // which is how a fresh 0.3.2 upgrade avoids a giant "unknown game" pile.
      const resolvedGames = await collections.resolveFolderGames();
      const metaGames = indexer.backfillGamesFromMeta();
      fileTasks.backfillFromIndex();
      fileTasks.reconcile();
      adoptState.last = Object.assign({ source, at: Date.now() }, result, {
        folderGames: resolvedGames.moved,
        metaGames: metaGames.moved
      });
      process.stdout.write(
        'local library adopted (' + source + '): scanned ' + (result.scanned || 0) +
        ', added ' + (result.added || 0) + ', copies ' + (result.duplicates || 0) +
        ', folder games ' + (resolvedGames.moved || 0) +
        (result.error ? ', error: ' + result.error : '') + '\n'
      );
      return result;
    } catch (err) {
      adoptState.last = { source, at: Date.now(), ok: false, error: err.message };
      process.stderr.write('local adoption failed: ' + err.message + '\n');
      return { ok: false, error: err.message, scanned: 0, added: 0, updated: 0 };
    } finally {
      adoptState.running = false;
      adoptState.promise = null;
    }
  })();
  return adoptState.promise;
}

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('invalid JSON body: ' + err.message));
      }
    });
    req.on('error', reject);
  });
}

function serveUi(res, urlPath) {
  const name = urlPath === '/' || urlPath === '/index.html' ? 'index.html' : urlPath.replace(/^\//, '');
  const file = path.resolve(cfg.UI_DIR, name);
  if (!file.startsWith(path.resolve(cfg.UI_DIR) + path.sep) && file !== path.resolve(cfg.UI_DIR, 'index.html')) {
    return writeJson(res, 403, { ok: false, error: 'forbidden' });
  }
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
  try {
    const body = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch (_) {
    writeJson(res, 404, { ok: false, error: 'not found' });
  }
}

function buildGames(rows, names) {
  const map = new Map();
  for (const row of rows) {
    const key = core.text(row.game_domain).toLowerCase();
    const current = map.get(key) || {
      gameDomain: key,
      gameName: names.get(key) || (key || '未识别游戏'),
      total: 0,
      present: 0,
      pending: 0,
      missing: 0,
      lastDownloadedAt: 0
    };
    current.total += 1;
    if (row.status === 'present') current.present += 1;
    else if (row.status === 'pending') current.pending += 1;
    else if (row.status === 'missing') current.missing += 1;
    current.lastDownloadedAt = Math.max(current.lastDownloadedAt, Number(row.downloaded_at) || 0);
    map.set(key, current);
  }
  return Array.from(map.values())
    .sort((a, b) => (b.total - a.total) || String(a.gameName).localeCompare(String(b.gameName)));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  const route = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Private-Network': 'true'
    });
    return res.end();
  }

  try {
    // ---- local web UI -----------------------------------------------------
    if (req.method === 'GET' && (route === '/' || route.startsWith('/ui/'))) {
      return serveUi(res, route === '/' ? '/index.html' : route.replace(/^\/ui/, ''));
    }

    // cached public mod thumbnails (downloaded once, served from local disk)
    if (req.method === 'GET' && route.startsWith('/api/meta/image/')) {
      const name = route.slice('/api/meta/image/'.length);
      const file = path.resolve(metadata.META_DIR, name);
      if (!/^[A-Za-z0-9_-]+\.(png|jpe?g|webp|gif)$/i.test(name) || !file.startsWith(path.resolve(metadata.META_DIR) + path.sep)) {
        return writeJson(res, 403, { ok: false, error: 'forbidden' });
      }
      try {
        const body = fs.readFileSync(file);
        const types = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
        res.writeHead(200, { 'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
        return res.end(body);
      } catch (_) {
        return writeJson(res, 404, { ok: false, error: 'not found' });
      }
    }

    // ---- status / control -------------------------------------------------
    if (req.method === 'GET' && route === '/api/status') {
      const config = cfg.loadRouterConfig();
      return writeJson(res, 200, {
        ok: true,
        product: 'ModTrace',
        version: cfg.VERSION,
        host: cfg.HOST,
        port: cfg.PORT,
        pid: process.pid,
        paused: config.paused,
        browseTracking: config.browseTracking,
        uptimeMs: Date.now() - startTime,
        bridge: (await bridge.ping()).connected,
        panel: 'http://' + cfg.HOST + ':' + cfg.PORT + '/',
        adopting: adoptState.running,
        adoption: adoptState.last,
        indexCount: Number((all('SELECT COUNT(*) AS c FROM file_index')[0] || {}).c) || 0,
        taskCount: Number((all('SELECT COUNT(*) AS c FROM file_tasks')[0] || {}).c) || 0
      });
    }

    if (req.method === 'POST' && route === '/api/pause') {
      const body = await readBody(req);
      const paused = body.paused === undefined ? !cfg.loadRouterConfig().paused : !!body.paused;
      cfg.saveRouterConfig({ paused });
      return writeJson(res, 200, { ok: true, paused });
    }

    if (req.method === 'POST' && route === '/api/settings') {
      const body = await readBody(req);
      const patch = {};
      if (body.browseTracking !== undefined) patch.browseTracking = !!body.browseTracking;
      cfg.saveRouterConfig(patch);
      return writeJson(res, 200, Object.assign({ ok: true }, cfg.loadRouterConfig()));
    }

    if (req.method === 'POST' && route === '/api/exit') {
      writeJson(res, 200, { ok: true, exiting: true });
      setTimeout(() => process.exit(0), 200);
      return;
    }

    // reserved for the future WebSocket transport; no socket is opened yet
    if (req.method === 'GET' && route === '/api/events') {
      return writeJson(res, 200, { ok: true, websocket: false, plannedPath: '/ws', events: [] });
    }

    // ---- phase 1: index + dedupe -----------------------------------------
    if (req.method === 'GET' && route === '/api/index') {
      const allRows = indexer.deduped();
      const names = fileTasks.gameNames();
      // Nexus metadata knows the display name of a domain, which the task table
      // may not (an identified row can introduce a game nobody downloaded yet).
      for (const meta of all("SELECT game_domain, game_name FROM mod_meta WHERE game_domain <> '' AND game_name <> ''")) {
        const domain = core.text(meta.game_domain).toLowerCase();
        if (domain && !names.has(domain)) names.set(domain, core.text(meta.game_name));
      }
      const games = buildGames(allRows, names);
      const declared = collections.list();
      const integrity = collections.integrityMap();
      const tagMap = links.tagsByFile();
      const sizeChecks = new Map();
      for (const check of all('SELECT * FROM file_size_checks')) {
        sizeChecks.set(core.resourceKey(check.game_domain, check.mod_id, check.file_id), check);
      }
      // Prerequisites are cached per mod; build the lookup once per request.
      const reqChecked = new Set();
      for (const check of all('SELECT game_domain, mod_id FROM mod_req_checks')) {
        reqChecked.add(core.text(check.game_domain).toLowerCase() + '|' + core.text(check.mod_id));
      }
      const reqByMod = new Map();
      for (const requirement of all('SELECT * FROM mod_requirements')) {
        const key = core.text(requirement.game_domain).toLowerCase() + '|' + core.text(requirement.mod_id);
        if (!reqByMod.has(key)) reqByMod.set(key, []);
        reqByMod.get(key).push(requirement);
      }
      const libraryMods = new Set();
      for (const item of all('SELECT DISTINCT game_domain, mod_id FROM file_index')) {
        libraryMods.add(core.text(item.game_domain).toLowerCase() + '|' + core.text(item.mod_id));
      }
      const locationMap = new Map();
      for (const location of all('SELECT game_domain, mod_id, file_id, path FROM file_locations')) {
        const key = core.resourceKey(location.game_domain, location.mod_id, location.file_id);
        if (!locationMap.has(key)) locationMap.set(key, []);
        locationMap.get(key).push(location.path);
      }
      const gameParam = url.searchParams.has('game')
        ? (url.searchParams.get('game') === '_none_' ? '' : url.searchParams.get('game'))
        : null;
      const files = indexer.list(
        url.searchParams.get('q'),
        url.searchParams.get('collection'),
        gameParam,
        url.searchParams.get('status')
      ).map((row) => {
        const metaId = core.text(row.official_mod_id) || row.mod_id;
        const meta = metadata.forIndexRow({ mod_id: metaId, game_domain: row.game_domain });
        const gameDomain = core.text(row.game_domain) || core.text(meta && meta.game_domain);
        const key = core.resourceKey(row.game_domain, row.mod_id, row.file_id);
        const paths = locationMap.get(key) || [];
        const enriched = meta ? {
          mod_name: meta.name || row.mod_name,
          // A Collection pins a specific file version, which is more precise
          // than the mod's current version from the public metadata endpoint.
          version: (row.official_mod_id && row.version) ? row.version : (meta.version || row.version),
          mod_version: meta.version || '',
          game_name: meta.game_name || '',
          author: meta.author || row.author,
          summary: meta.summary || '',
          image: meta.image_path ? '/api/meta/image/' + path.basename(meta.image_path) : '',
          metadata: true
        } : {};
        return Object.assign({}, row, enriched, {
          gameDomain,
          gameName: names.get(core.text(gameDomain).toLowerCase()) ||
            core.text(meta && meta.game_name) || (gameDomain || '未识别游戏'),
          sourceCollections: tagMap.get(key) || [],
          copies: paths.length || (row.path ? 1 : 0),
          paths: paths.length > 1 ? paths : undefined,
          sizeCheck: sizeChecks.get(key) || null,
          requirements: (() => {
            const reqKey = core.text(row.game_domain).toLowerCase() + '|' + core.text(metaId);
            if (!reqChecked.has(reqKey)) return { checked: false, total: 0, missing: 0, list: [] };
            const list = (reqByMod.get(reqKey) || []).map((requirement) => {
              const domain = core.text(requirement.req_game_domain).toLowerCase();
              const modId = core.text(requirement.req_mod_id);
              return {
                name: core.text(requirement.req_name),
                gameDomain: domain,
                modId,
                notes: core.text(requirement.notes),
                external: !!requirement.external,
                present: !requirement.external && !!domain && libraryMods.has(domain + '|' + modId)
              };
            });
            return {
              checked: true,
              total: list.length,
              missing: list.filter((item) => !item.external && !item.present).length,
              list
            };
          })(),
          integrity: integrity.get(key) || { kind: 'unchecked', label: '未核对' }
        });
      });
      return writeJson(res, 200, {
        ok: true,
        files,
        games,
        collections: declared
      });
    }

    if (req.method === 'GET' && route === '/api/games') {
      const names = fileTasks.gameNames();
      return writeJson(res, 200, { ok: true, games: buildGames(indexer.deduped(), names) });
    }

    if (req.method === 'POST' && route === '/api/check-duplicate') {
      return writeJson(res, 200, await indexer.checkDuplicate(await readBody(req)));
    }

    if (req.method === 'POST' && route === '/api/index/upsert') {
      return writeJson(res, 200, { ok: true, file: indexer.upsert(await readBody(req)) });
    }

    if (req.method === 'DELETE' && route === '/api/index') {
      const body = await readBody(req);
      const hasGame = body.gameDomain !== undefined || body.game_domain !== undefined;
      const game = core.text(body.gameDomain || body.game_domain).toLowerCase();
      const result = hasGame
        ? run('DELETE FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
          game, String(body.modId || ''), String(body.fileId || '')
        ])
        : run('DELETE FROM file_index WHERE mod_id = ? AND file_id = ?', [
          String(body.modId || ''), String(body.fileId || '')
        ]);
      // "Forget this file" means the logical record, its physical copies and
      // its tags; source archives are never touched.
      if (hasGame) {
        for (const table of ['file_locations', 'file_tasks', 'collection_file_links']) {
          run(`DELETE FROM ${table} WHERE game_domain = ? AND mod_id = ? AND file_id = ?`, [
            game, String(body.modId || ''), String(body.fileId || '')
          ]);
        }
      } else {
        for (const table of ['file_locations', 'file_tasks', 'collection_file_links']) {
          run(`DELETE FROM ${table} WHERE mod_id = ? AND file_id = ?`, [
            String(body.modId || ''), String(body.fileId || '')
          ]);
        }
      }
      return writeJson(res, 200, { ok: true, deleted: Number(result.changes) || 0 });
    }

    if (req.method === 'POST' && route === '/api/index/open-folder') {
      const body = await readBody(req);
      const target = path.resolve(String(body.path || ''));
      const allowed = [cfg.loadRouterConfig().downloadDir, cfg.loadRouterConfig().collectionRoot];
      const pingInfo = (await bridge.ping()).data || {};
      if (pingInfo.downloadDir) allowed.push(pingInfo.downloadDir);
      if (pingInfo.collectionRoot) allowed.push(pingInfo.collectionRoot);
      if (!fs.existsSync(target) || !allowed.some((dir) => dir && target.startsWith(path.resolve(dir) + path.sep))) {
        return writeJson(res, 400, { ok: false, error: '路径不在已知下载目录内' });
      }
      // windowsHide must stay off: explorer.exe would start with a hidden window.
      const child = spawn('explorer.exe', ['/select,', target], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return writeJson(res, 200, { ok: true, path: target });
    }

    if (req.method === 'POST' && route === '/api/index/note-dispatched') {
      const body = await readBody(req);
      const file = indexer.upsert(Object.assign({}, body, { status: 'pending', downloadedAt: Date.now() }));
      const task = fileTasks.markDispatched(file.game_domain, body.modId || file.mod_id, body.fileId || file.file_id, {
        filename: file.filename,
        size: file.size,
        version: core.text(body.version),
        sourceUrl: core.text(body.url)
      });
      return writeJson(res, 200, { ok: true, file, task });
    }

    if (req.method === 'POST' && route === '/api/index/sync') {
      return writeJson(res, 200, await indexer.syncFromIdmHistory((await readBody(req)).force));
    }

    if (req.method === 'POST' && route === '/api/index/import-local') {
      const result = await adoptLocalLibrary('manual');
      result.pruned = indexer.pruneStaleRows();
      return writeJson(res, 200, result);
    }

    if (req.method === 'POST' && route === '/api/index/canonicalize') {
      return writeJson(res, 200, indexer.canonicalizeIndex());
    }

    if (req.method === 'POST' && route === '/api/meta/enrich') {
      const body = await readBody(req);
      const result = await metadata.enrich({ force: !!body.force });
      // Freshly learned (gameId, modId) pairs can now move unknown files.
      result.games = indexer.backfillGamesFromMeta();
      return writeJson(res, 200, result);
    }

    if (req.method === 'GET' && route === '/api/meta') {
      return writeJson(res, 200, { ok: true, meta: metadata.list() });
    }

    if (req.method === 'POST' && route === '/api/meta/from-archives') {
      return writeJson(res, 200, archiveMeta.extractAll());
    }

    if (req.method === 'POST' && route === '/api/meta/sync') {
      return writeJson(res, 200, extensionSync.syncCollection(await readBody(req)));
    }

    if (req.method === 'GET' && route === '/api/tasks') {
      const gameParam = url.searchParams.has('game')
        ? (url.searchParams.get('game') === '_none_' ? '' : url.searchParams.get('game'))
        : undefined;
      return writeJson(res, 200, {
        ok: true,
        tasks: extensionSync.listTasks({ gameDomain: gameParam, status: url.searchParams.get('status') })
      });
    }

    if (req.method === 'POST' && route === '/api/tasks') {
      return writeJson(res, 200, await extensionSync.recordTask(await readBody(req)));
    }

    if (req.method === 'GET' && route === '/api/tasks/stats') {
      return writeJson(res, 200, { ok: true, games: fileTasks.statsByGame() });
    }

    if (req.method === 'POST' && route === '/api/index/verify') {
      return writeJson(res, 200, await indexer.verifyAll());
    }

    // ---- identity: fill official_mod_id / official_file_id -----------------
    // Metadata is decorative, so it is refreshed in the background instead of
    // holding the response (a bridge read can take seconds).
    if (req.method === 'POST' && route === '/api/index/identify') {
      const body = await readBody(req);
      const result = await identity.identifyRow({
        gameDomain: body.gameDomain || body.game_domain || '',
        modId: body.modId || body.mod_id,
        fileId: body.fileId || body.file_id,
        useHash: body.useHash !== false
      });
      if (result && result.match) metadata.enrich({}).catch(() => {});
      return writeJson(res, 200, result);
    }

    if (req.method === 'POST' && route === '/api/index/idm-backfill') {
      const result = await identity.backfillFromIdm();
      if (result && result.updated) metadata.enrich({}).catch(() => {});
      return writeJson(res, 200, result);
    }

    if (req.method === 'POST' && route === '/api/index/identify-loose') {
      const result = await identity.identifyLoose(await readBody(req));
      if (result && result.identified) metadata.enrich({}).catch(() => {});
      return writeJson(res, 200, result);
    }

    if (req.method === 'POST' && route === '/api/index/check-size') {
      return writeJson(res, 200, await identity.checkSizes(await readBody(req)));
    }

    // Batch presence check for the extension's collection preflight.
    if (req.method === 'POST' && route === '/api/index/lookup') {
      const body = await readBody(req);
      return writeJson(res, 200, await indexer.lookupMany(body.items));
    }

    // ---- phase 2: browsing records ---------------------------------------
    if (req.method === 'POST' && route === '/api/visits') {
      const body = await readBody(req);
      if (!cfg.loadRouterConfig().browseTracking) return writeJson(res, 200, { ok: true, ignored: true });
      return writeJson(res, 200, visits.record(body));
    }

    if (req.method === 'GET' && route === '/api/visits') {
      return writeJson(res, 200, {
        ok: true,
        visits: visits.listUndownloaded(url.searchParams.get('from'), url.searchParams.get('to'))
      });
    }

    if (req.method === 'DELETE' && route === '/api/visits') {
      const body = await readBody(req);
      return writeJson(res, 200, visits.clear(body.from, body.to));
    }

    // ---- phase 3: collections + dropzone ---------------------------------
    if (req.method === 'POST' && route === '/api/collections/import') {
      return writeJson(res, 200, collections.importManifest(await readBody(req)));
    }

    if (req.method === 'POST' && route === '/api/collections/import-url') {
      const body = await readBody(req);
      const imported = await collections.importFromUrl(body);
      if (imported.ok && body.scanLocal !== false) {
        // The official revision list lets us recover archives whose Vortex-style
        // names collide on a parsed file id; then bind the recovered rows back.
        imported.localScan = await indexer.importLocal();
        imported.localScan.pruned = indexer.pruneStaleRows();
        imported.rebind = collections.rebindLocal(imported.id);
      }
      if (imported.ok && body.enrich !== false) {
        imported.enrichment = await metadata.enrich({ force: !!body.force });
      }
      return writeJson(res, 200, imported);
    }

    if (req.method === 'GET' && route === '/api/collections') {
      return writeJson(res, 200, { ok: true, collections: collections.list() });
    }

    if (req.method === 'GET' && route === '/api/collections/check') {
      return writeJson(res, 200, await collections.check(url.searchParams.get('id')));
    }

    // ---- prerequisites (Nexus "Mod requirements") --------------------------
    if (req.method === 'POST' && route === '/api/collections/requirements') {
      const body = await readBody(req);
      return writeJson(res, 200, await requirements.collectionReport(
        body.collectionId || body.id,
        { limit: body.limit, force: body.force }
      ));
    }

    if (req.method === 'POST' && route === '/api/index/requirements') {
      const body = await readBody(req);
      return writeJson(res, 200, await requirements.forIndexRow(
        body.gameDomain || body.game_domain || '',
        body.modId || body.mod_id || '',
        { fetch: body.fetch !== false }
      ));
    }

    if (req.method === 'POST' && route === '/api/dropzone/prepare') {
      return writeJson(res, 200, await dropzone.prepare(await readBody(req)));
    }

    if (req.method === 'GET' && route === '/api/dropzone') {
      return writeJson(res, 200, dropzone.current());
    }

    if (req.method === 'POST' && route === '/api/dropzone/clean') {
      return writeJson(res, 200, dropzone.clean());
    }

    if (req.method === 'POST' && route === '/api/dropzone/open') {
      const body = await readBody(req);
      return writeJson(res, 200, dropzone.openFolder(core.text(body.collectionId || body.collection)));
    }

    if (req.method === 'GET' && route === '/api/dropzone/progress') {
      return writeJson(res, 200, dropzone.progressSnapshot());
    }

    return writeJson(res, 404, { ok: false, error: 'not found' });
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return writeJson(res, 400, { ok: false, error: message });
  }
});

// Bounded polling of specific pending files. No watcher, no full-disk scan.
const pollTimer = setInterval(async () => {
  const config = cfg.loadRouterConfig();
  if (config.paused) return;
  try {
    await indexer.pollPending();
    fileTasks.reconcile();
  } catch (_) {
    /* transient bridge/network issue: try again next tick */
  }
}, cfg.COMPLETION_POLL_MS);
pollTimer.unref();

function onListening() {
  const cleaned = dropzone.startupClean();
  const dedupe = indexer.canonicalizeIndex();
  const collectionsMerged = collections.mergeDuplicateCollections();
  const linked = collections.linkAllCollectionFiles();
  const metaGames = indexer.backfillGamesFromMeta();
  const legacyTasks = fileTasks.migrateLegacyTasks();
  const backfilled = fileTasks.backfillFromIndex();
  const reconciled = fileTasks.reconcile();
  process.stdout.write(
    'ModTrace router ' + cfg.VERSION + ' listening on http://' + cfg.HOST + ':' + cfg.PORT +
    '/ (pid ' + process.pid + ', dropzone cleaned: ' + cleaned.removed +
    ', index merged: ' + dedupe.removed +
    ', collections merged: ' + collectionsMerged.merged +
    ', links: ' + linked.linked +
    ', meta games: ' + metaGames.moved +
    ', legacy tasks: ' + legacyTasks.migrated +
    ', adopted tasks: ' + backfilled.added +
    ', reconciled: ' + reconciled.completed + ')\n'
  );
}

async function initialize() {
  const count = Number((all('SELECT COUNT(*) AS c FROM file_index')[0] || {}).c) || 0;
  if (count === 0) {
    // First run after the 0.3.2 -> 1.0.0 upgrade: adopt the existing archive
    // tree before opening the panel, so the library is not empty.
    process.stdout.write('first run: adopting local archives (bounded scan)...\n');
    await adoptLocalLibrary('first-run');
  }
  server.listen(cfg.PORT, cfg.HOST, onListening);
  if (count > 0) {
    // Later starts still adopt archives downloaded while the router was off.
    setTimeout(() => { adoptLocalLibrary('startup'); }, 1200).unref();
  }
}

server.on('error', (err) => {
  process.stderr.write('router error: ' + err.message + '\n');
  process.exit(1);
});

initialize().catch((err) => {
  process.stderr.write('router init failed: ' + err.message + '\n');
  process.exit(1);
});

server.on('error', (err) => {
  process.stderr.write('router error: ' + err.message + '\n');
  process.exit(1);
});
