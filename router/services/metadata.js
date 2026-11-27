'use strict';

/**
 * Mod metadata enrichment. Reads ONLY Nexus's public GraphQL API (the same
 * endpoint the existing extension already uses) and caches the result locally.
 * Nothing about the user's library is uploaded; only public modId/gameId pairs
 * are sent as lookup keys. Download / dedupe modules are untouched.
 */

const fs = require('fs');
const path = require('path');
const cfg = require('../config.js');
const { all, get, run } = require('../db.js');
const bridge = require('../lib/bridge-client.js');
const core = require('../lib/core.js');

const GRAPHQL_URL = 'https://api-router.nexusmods.com/graphql';
const META_DIR = path.join(cfg.DATA_DIR, 'meta');
// legacyMods silently truncates larger requests (40 ids returned only 20 nodes).
const BATCH_SIZE = 20;
const FETCH_TIMEOUT_MS = 12000;
const IMAGE_TIMEOUT_MS = 10000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

const QUERY = `query ModTraceMeta($ids: [CompositeIdInput!]!) {
  legacyMods(ids: $ids) {
    nodes {
      modId name version author summary pictureUrl thumbnailUrl
      game { id name domainName }
    }
  }
}`;

fs.mkdirSync(META_DIR, { recursive: true });

function matched(modId, gameId) {
  return get('SELECT * FROM mod_meta WHERE mod_id = ? AND game_id = ?', [core.text(modId), core.text(gameId)]);
}

/** Collect (gameId, modId) pairs from the bridge's real IDM/CDN history. */
async function discoverPairs(force) {
  const history = await bridge.idmHistory(!!force);
  const records = Array.isArray(history.data && history.data.records) ? history.data.records : [];
  const pairs = new Map();
  const domains = new Set();
  // Vortex staging folders carry a game domain in the index. Those mods never
  // appear in IDM/CDN history, so they need their own (gameId, modId) pairs.
  const indexMods = new Map();
  for (const row of all("SELECT mod_id, game FROM file_index WHERE game <> '' AND mod_id GLOB '[0-9]*'")) {
    const domain = core.text(row.game).toLowerCase();
    const modId = Number(row.mod_id);
    if (!domain || !modId) continue;
    if (!indexMods.has(domain)) indexMods.set(domain, new Set());
    indexMods.get(domain).add(modId);
    domains.add(domain);
  }
  // An imported Collection revision carries an exact (gameId, modId) pair for
  // every mod. That is stronger evidence than an IDM URL and never guesses a
  // game: the pair comes straight from the Collection the user downloaded.
  for (const row of all("SELECT DISTINCT game_id, mod_id FROM collection_files WHERE game_id <> '' AND mod_id GLOB '[0-9]*'")) {
    const gameId = Number(row.game_id);
    const modId = Number(row.mod_id);
    if (!gameId || !modId) continue;
    const key = gameId + ':' + modId;
    if (!pairs.has(key)) pairs.set(key, { gameId, modId });
  }
  for (const record of records) {
    const url = String((record && record.url) || '');
    // CDN links carry numeric gameId/modId directly.
    const cdn = url.match(/nexus-cdn\.com\/(\d+)\/(\d+)\//i);
    if (cdn) {
      const key = cdn[1] + ':' + cdn[2];
      if (!pairs.has(key)) pairs.set(key, { gameId: Number(cdn[1]), modId: Number(cdn[2]) });
    }
    // Page links carry a game domain; resolve them to ids below.
    const page = url.match(/nexusmods\.com\/([a-z0-9-]+)\/mods\/(\d+)/i);
    if (page) domains.add(page[1].toLowerCase());
  }
  for (const domain of domains) {
    try {
      const response = await fetch(GRAPHQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: 'query GameByDomain($domainName: String!) { game(domainName: $domainName) { id domainName } }',
          variables: { domainName: domain }, operationName: 'GameByDomain'
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      const json = await response.json();
      const id = json.data && json.data.game && json.data.game.id;
      if (!id) continue;
      for (const record of records) {
        const m = String((record && record.url) || '').match(new RegExp('nexusmods\\.com/' + domain + '/mods/(\\d+)', 'i'));
        if (!m) continue;
        const key = id + ':' + m[1];
        if (!pairs.has(key)) pairs.set(key, { gameId: Number(id), modId: Number(m[1]) });
      }
      for (const modId of indexMods.get(domain) || []) {
        const key = id + ':' + modId;
        if (!pairs.has(key)) pairs.set(key, { gameId: Number(id), modId });
      }
    } catch (_) {
      /* domain resolution is best-effort */
    }
  }
  // Also use pairs the router already learned from a previous enrich run.
  for (const row of all("SELECT mod_id, game_id FROM mod_meta WHERE game_id <> '' AND error = ''")) {
    const key = row.game_id + ':' + row.mod_id;
    const gameId = Number(row.game_id);
    const modId = Number(row.mod_id);
    if (gameId && modId && !pairs.has(key)) pairs.set(key, { gameId, modId });
  }
  return { pairs: Array.from(pairs.values()), recordCount: records.length, connected: history.connected };
}

/** Known game ids from IDM history; used to probe indexed modIds by game. */
async function knownGameIds(historyPairs) {
  const ids = new Set(historyPairs.map((pair) => Number(pair.gameId)).filter(Boolean));
  // A few games the library clearly belongs to even if IDM history lost the URL.
  for (const domain of ['monsterhunterwilds', 'monsterhunterworld', 'monsterhunterrise', 'stellarblade']) {
    try {
      const response = await fetch(GRAPHQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: 'query GameByDomain($domainName: String!) { game(domainName: $domainName) { id } }',
          variables: { domainName: domain }, operationName: 'GameByDomain'
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      const json = await response.json();
      const id = json.data && json.data.game && json.data.game.id;
      if (id) ids.add(Number(id));
    } catch (_) {
      /* best effort */
    }
  }
  return Array.from(ids).filter((n) => Number.isInteger(n) && n > 0);
}

/** Expand candidates: every indexed numeric modId × every known game id. */
function expandForIndex(pairs, gameIds) {
  const out = new Map(pairs.map((pair) => [pair.gameId + ':' + pair.modId, pair]));
  const modIds = all("SELECT DISTINCT mod_id FROM file_index WHERE mod_id GLOB '[0-9]*'")
    .map((row) => Number(row.mod_id))
    .filter((n) => Number.isInteger(n) && n > 0);
  for (const gameId of gameIds) {
    for (const modId of modIds) {
      const key = gameId + ':' + modId;
      if (!out.has(key)) out.set(key, { gameId, modId });
    }
  }
  return Array.from(out.values());
}

async function fetchBatch(ids) {
  const response = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: QUERY, variables: { ids }, operationName: 'ModTraceMeta' }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error('graphql HTTP ' + response.status);
  const json = await response.json();
  if (json.errors && json.errors.length) throw new Error(json.errors[0].message);
  const nodes = json.data && json.data.legacyMods && json.data.legacyMods.nodes;
  return Array.isArray(nodes) ? nodes : [];
}

function safeImageName(gameId, modId, url) {
  const ext = (url.split('?')[0].match(/\.(png|jpe?g|webp|gif)$/i) || [])[1] || 'img';
  return core.text(gameId).replace(/[^\w-]/g, '') + '_' + core.text(modId).replace(/[^\w-]/g, '') + '.' + ext.toLowerCase();
}

async function cacheImage(gameId, modId, url) {
  if (!url) return '';
  const file = path.join(META_DIR, safeImageName(gameId, modId, url));
  if (fs.existsSync(file)) return file;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
    if (!response.ok) return '';
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) return '';
    fs.writeFileSync(file, buffer);
    return file;
  } catch (_) {
    return '';
  }
}

/** Enrich all (gameId, modId) pairs found in IDM history. Bounded, cached, local-only. */
async function enrich(options) {
  const opts = options || {};
  const discovered = await discoverPairs(!!opts.force);
  const now = Date.now();
  let pairs = discovered.pairs;
  // ONLY verified (gameId, modId) pairs. The official API requires both;
  // probing every game x modId attaches a real mod from the wrong game to a
  // local archive, so that path is intentionally disabled.
  if (!opts.force) {
    pairs = pairs.filter((pair) => {
      const row = matched(pair.modId, pair.gameId);
      return !row || (!row.image_path && row.picture_url) || (now - Number(row.fetched_at || 0) > REFRESH_MS);
    });
  }
  let fetched = 0;
  let images = 0;
  let errors = 0;
  const online = pairs.length > 0;
  for (let i = 0; i < pairs.length; i += BATCH_SIZE) {
    const batch = pairs.slice(i, i + BATCH_SIZE);
    let nodes = [];
    try {
      nodes = await fetchBatch(batch.map((pair) => ({ gameId: Number(pair.gameId), modId: Number(pair.modId) })));
    } catch (err) {
      errors += batch.length;
      for (const pair of batch) {
        run(`INSERT INTO mod_meta (mod_id, game_id, fetched_at, error)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(mod_id, game_id) DO UPDATE SET fetched_at = excluded.fetched_at, error = excluded.error`,
          [pair.modId, pair.gameId, now, core.text(err && err.message).slice(0, 200)]);
      }
      continue;
    }
    for (const node of nodes) {
      const modId = core.text(node.modId);
      const gameId = core.text(node.game && node.game.id);
      if (!modId || !gameId) continue;
      const imagePath = await cacheImage(gameId, modId, core.text(node.thumbnailUrl || node.pictureUrl));
      if (imagePath) images += 1;
      run(
        `INSERT INTO mod_meta
          (mod_id, game_id, name, version, author, summary, picture_url, image_path, game_name, game_domain, fetched_at, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
         ON CONFLICT(mod_id, game_id) DO UPDATE SET
          name = excluded.name, version = excluded.version, author = excluded.author,
          summary = excluded.summary, picture_url = excluded.picture_url,
          image_path = CASE WHEN excluded.image_path = '' THEN mod_meta.image_path ELSE excluded.image_path END,
          game_name = excluded.game_name, game_domain = excluded.game_domain,
          fetched_at = excluded.fetched_at, error = ''`,
        [modId, gameId, core.text(node.name), core.text(node.version), core.text(node.author),
          core.text(node.summary), core.text(node.pictureUrl), imagePath,
          core.text(node.game && node.game.name), core.text(node.game && node.game.domainName), now]
      );
      fetched += 1;
    }
  }
  return {
    ok: true,
    online,
    candidates: pairs.length,
    fetched,
    images,
    errors,
    recordCount: discovered.recordCount,
    bridgeConnected: discovered.connected
  };
}

function forIndexRow(row) {
  const modId = core.text(row && row.mod_id);
  const rows = all('SELECT * FROM mod_meta WHERE mod_id = ?', [modId]);
  if (!rows.length) return null;
  // Official GraphQL data wins; archive modinfo.ini only fills gaps.
  const official = rows.find((item) => item.game_id && !item.error);
  const archive = rows.find((item) => !item.game_id || item.error === 'archive');
  if (!official) return archive || rows[0];
  if (!archive) return official;
  return Object.assign({}, official, {
    version: official.version || archive.version,
    author: official.author || archive.author,
    summary: official.summary || archive.summary,
    image_path: official.image_path || archive.image_path,
    name: official.name || archive.name
  });
}

function list() {
  return all('SELECT * FROM mod_meta ORDER BY fetched_at DESC');
}

module.exports = { enrich, matched, forIndexRow, list, META_DIR };
