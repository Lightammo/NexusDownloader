'use strict';

/**
 * ModTrace router v1.0.0 - local HTTP API + local web UI + tray control.
 * This process only *calls* the existing bridge (bridge/server.js untouched).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const cfg = require('./config.js');
const { run } = require('./db.js');
const bridge = require('./lib/bridge-client.js');
const core = require('./lib/core.js');
const indexer = require('./services/indexer.js');
const visits = require('./services/visits.js');
const collections = require('./services/collections.js');
const dropzone = require('./services/dropzone.js');
const metadata = require('./services/metadata.js');
const archiveMeta = require('./services/archive-meta.js');
const extensionSync = require('./services/extension-sync.js');

const MAX_BODY = 2 * 1024 * 1024;
const startTime = Date.now();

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
        panel: 'http://' + cfg.HOST + ':' + cfg.PORT + '/'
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
      await indexer.verifyAll();
      const declared = collections.list();
      const known = new Set(declared.map((item) => item.id));
      const derived = indexer.collectionNames().filter((item) => !known.has(item.id));
      const integrity = collections.integrityMap();
      const files = indexer.list(url.searchParams.get('q'), url.searchParams.get('collection')).map((row) => {
        const metaId = core.text(row.official_mod_id) || row.mod_id;
        const meta = metadata.forIndexRow({ mod_id: metaId });
        const enriched = meta ? {
          mod_name: meta.name || row.mod_name,
          // A Collection pins a specific file version, which is more precise
          // than the mod's current version from the public metadata endpoint.
          version: (row.official_mod_id && row.version) ? row.version : (meta.version || row.version),
          mod_version: meta.version || '',
          game: meta.game_name || row.game,
          game_domain: meta.game_domain || '',
          author: meta.author || row.author,
          summary: meta.summary || '',
          image: meta.image_path ? '/api/meta/image/' + path.basename(meta.image_path) : '',
          metadata: true
        } : {};
        return Object.assign({}, row, enriched, {
          integrity: integrity.get(core.fileKey(row.mod_id, row.file_id)) || { kind: 'unchecked', label: '未核对' }
        });
      });
      return writeJson(res, 200, {
        ok: true,
        files,
        collections: declared.concat(derived)
      });
    }

    if (req.method === 'POST' && route === '/api/check-duplicate') {
      return writeJson(res, 200, await indexer.checkDuplicate(await readBody(req)));
    }

    if (req.method === 'POST' && route === '/api/index/upsert') {
      return writeJson(res, 200, { ok: true, file: indexer.upsert(await readBody(req)) });
    }

    if (req.method === 'DELETE' && route === '/api/index') {
      const body = await readBody(req);
      const result = run('DELETE FROM file_index WHERE mod_id = ? AND file_id = ?', [
        String(body.modId || ''), String(body.fileId || '')
      ]);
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
      const child = spawn('explorer.exe', ['/select,', target], { detached: true, stdio: 'ignore', windowsHide: true });
      child.on('error', () => {});
      child.unref();
      return writeJson(res, 200, { ok: true, path: target });
    }

    if (req.method === 'POST' && route === '/api/index/note-dispatched') {
      const body = await readBody(req);
      const file = indexer.upsert(Object.assign({}, body, { status: 'pending', downloadedAt: Date.now() }));
      return writeJson(res, 200, { ok: true, file });
    }

    if (req.method === 'POST' && route === '/api/index/sync') {
      return writeJson(res, 200, await indexer.syncFromIdmHistory((await readBody(req)).force));
    }

    if (req.method === 'POST' && route === '/api/index/import-local') {
      const result = await indexer.importLocal();
      result.pruned = indexer.pruneStaleRows();
      return writeJson(res, 200, result);
    }

    if (req.method === 'POST' && route === '/api/index/canonicalize') {
      return writeJson(res, 200, indexer.canonicalizeIndex());
    }

    if (req.method === 'POST' && route === '/api/meta/enrich') {
      const body = await readBody(req);
      return writeJson(res, 200, await metadata.enrich({ force: !!body.force }));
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
      return writeJson(res, 200, { ok: true, tasks: extensionSync.listTasks() });
    }

    if (req.method === 'POST' && route === '/api/tasks') {
      return writeJson(res, 200, extensionSync.recordTask(await readBody(req)));
    }

    if (req.method === 'POST' && route === '/api/index/verify') {
      return writeJson(res, 200, await indexer.verifyAll());
    }

    if (req.method === 'POST' && route === '/api/download') {
      const body = await readBody(req);
      const result = await bridge.download({
        url: body.url,
        filename: body.filename,
        source: 'modtrace-ui',
        onExisting: body.onExisting || 'skip'
      });
      if (result.ok && body.modId && body.fileId) {
        indexer.upsert(Object.assign({}, body, { status: 'pending', downloadedAt: Date.now() }));
      }
      return writeJson(res, 200, Object.assign({ ok: !!result.ok }, result.data));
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

    if (req.method === 'POST' && route === '/api/dropzone/prepare') {
      return writeJson(res, 200, await dropzone.prepare(await readBody(req)));
    }

    if (req.method === 'GET' && route === '/api/dropzone') {
      return writeJson(res, 200, dropzone.current());
    }

    if (req.method === 'POST' && route === '/api/dropzone/clean') {
      return writeJson(res, 200, dropzone.clean());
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
  } catch (_) {
    /* transient bridge/network issue: try again next tick */
  }
}, cfg.COMPLETION_POLL_MS);
pollTimer.unref();

server.listen(cfg.PORT, cfg.HOST, () => {
  const cleaned = dropzone.startupClean();
  const dedupe = indexer.canonicalizeIndex();
  const collectionsMerged = collections.mergeDuplicateCollections();
  process.stdout.write(
    'ModTrace router ' + cfg.VERSION + ' listening on http://' + cfg.HOST + ':' + cfg.PORT +
    '/ (pid ' + process.pid + ', dropzone cleaned: ' + cleaned.removed +
    ', index merged: ' + dedupe.removed +
    ', collections merged: ' + collectionsMerged.merged + ')\n'
  );
});

server.on('error', (err) => {
  process.stderr.write('router error: ' + err.message + '\n');
  process.exit(1);
});
