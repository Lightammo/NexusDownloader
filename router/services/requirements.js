'use strict';

/**
 * Nexus "Mod requirements" (prerequisites) for the local library.
 *
 * The public GraphQL API exposes them per mod:
 *   mod(gameId, modId) { modRequirements { nexusRequirements { nodes { … } } } }
 *
 * Results are cached in mod_requirements / mod_req_checks for a week, because a
 * collection check otherwise means one request per mod (hundreds of them).
 *
 * A prerequisite is classified against two sets:
 *   - in-collection: the collection being checked already contains it
 *   - in-library:    it exists somewhere in the local index
 *   - missing:       neither, the user has to fetch it
 *   - external:      the author pointed at a non-Nexus page, we cannot resolve it
 */

const { all, get, run } = require('../db.js');
const core = require('../lib/core.js');
const identity = require('./identity.js');

const GQL_URL = 'https://api-router.nexusmods.com/graphql';
const TIMEOUT_MS = 15000;
const CACHE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 60;

const QUERY = `query ModReqs($gameId: ID!, $modId: ID!) {
  mod(gameId: $gameId, modId: $modId) {
    modId
    name
    modRequirements {
      nexusRequirements {
        nodes { modId gameId modName notes externalRequirement }
      }
    }
  }
}`;

async function gql(query, variables) {
  const response = await fetch(GQL_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!response.ok) throw new Error('graphql HTTP ' + response.status);
  const json = await response.json();
  if (json.errors && json.errors.length) throw new Error(json.errors[0].message);
  return json.data || {};
}

/** gameId that a collection's mods belong to (local cache first). */
function localGameId(gameDomain) {
  const domain = core.text(gameDomain).toLowerCase();
  if (!domain) return '';
  const hit = get("SELECT game_id FROM collection_meta WHERE game_domain = ? AND game_id <> '' LIMIT 1", [domain]) ||
    get("SELECT game_id FROM collection_files WHERE game_domain = ? AND game_id <> '' LIMIT 1", [domain]) ||
    get("SELECT game_id FROM mod_meta WHERE game_domain = ? AND game_id <> '' LIMIT 1", [domain]);
  return core.text(hit && hit.game_id);
}

function checkedInfo(gameDomain, modId) {
  return get('SELECT * FROM mod_req_checks WHERE game_domain = ? AND mod_id = ?', [
    core.text(gameDomain).toLowerCase(), core.text(modId)
  ]);
}

function isFresh(row, force) {
  if (!row) return false;
  if (force) return false;
  return Date.now() - Number(row.fetched_at || 0) < CACHE_MS;
}

function store(gameDomain, modId, gameId, requirements, now) {
  const domain = core.text(gameDomain).toLowerCase();
  run('DELETE FROM mod_requirements WHERE game_domain = ? AND mod_id = ?', [domain, modId]);
  for (const item of requirements) {
    run(
      `INSERT OR REPLACE INTO mod_requirements
         (game_domain, mod_id, req_game_domain, req_mod_id, req_name, notes, external, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [domain, modId, item.gameDomain, item.reqModId, item.reqName, item.notes, item.external ? 1 : 0, now]
    );
  }
  run(
    `INSERT INTO mod_req_checks (game_domain, mod_id, game_id, req_count, fetched_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(game_domain, mod_id) DO UPDATE SET
       game_id = excluded.game_id, req_count = excluded.req_count, fetched_at = excluded.fetched_at`,
    [domain, modId, core.text(gameId), requirements.length, now]
  );
}

/** Domain for a requirement's numeric gameId, using cached mappings only. */
function domainForGameId(gameId) {
  const id = core.text(gameId);
  if (!id) return '';
  const hit = get("SELECT game_domain FROM game_meta WHERE game_id = ? AND game_domain <> '' LIMIT 1", [id]) ||
    get("SELECT game_domain FROM collection_files WHERE game_id = ? AND game_domain <> '' LIMIT 1", [id]) ||
    get("SELECT game_domain FROM mod_meta WHERE game_id = ? AND game_domain <> '' LIMIT 1", [id]);
  return core.text(hit && hit.game_domain).toLowerCase();
}

async function fetchOne(gameDomain, gameId, modId) {
  const data = await gql(QUERY, { gameId: String(gameId), modId: String(modId) });
  const mod = data && data.mod;
  if (!mod) return null;
  const nodes = (mod.modRequirements && mod.modRequirements.nexusRequirements &&
    mod.modRequirements.nexusRequirements.nodes) || [];
  return nodes
    .filter((node) => node && node.modId && !node.externalRequirement)
    .map((node) => ({
      reqModId: core.text(node.modId),
      reqName: core.text(node.modName),
      notes: core.text(node.notes),
      external: !!node.externalRequirement,
      gameDomain: domainForGameId(node.gameId) || gameDomain
    }));
}

/**
 * Refresh cached requirements for a list of {gameDomain, modId, gameId}.
 * Bounded: only `limit` mods are fetched per call; the rest stay pending.
 */
async function refresh(mods, options) {
  const opts = options || {};
  const limit = Math.max(1, Math.min(Number(opts.limit) || DEFAULT_LIMIT, 200));
  const force = !!opts.force;
  const seen = new Set();
  let checked = 0;
  let skipped = 0;
  let errors = 0;
  let pending = 0;
  const now = Date.now();

  for (const item of mods || []) {
    const gameDomain = core.text(item.gameDomain).toLowerCase();
    const modId = core.text(item.modId);
    if (!gameDomain || !modId || !/^\d+$/.test(modId)) { skipped += 1; continue; }
    const key = gameDomain + '|' + modId;
    if (seen.has(key)) { skipped += 1; continue; }
    seen.add(key);
    if (isFresh(checkedInfo(gameDomain, modId), force)) { skipped += 1; continue; }
    if (checked >= limit) { pending += 1; continue; }
    const gameId = core.text(item.gameId) || localGameId(gameDomain) || await identity.gameIdFor(gameDomain);
    if (!gameId) { errors += 1; continue; }
    try {
      const requirements = await fetchOne(gameDomain, gameId, modId);
      store(gameDomain, modId, gameId, requirements || [], now);
      checked += 1;
    } catch (_) {
      errors += 1;
    }
  }
  return { checked, skipped, errors, pending };
}

/** Cached requirements for one mod, with library presence resolved. */
function cachedFor(gameDomain, modId) {
  const domain = core.text(gameDomain).toLowerCase();
  const info = checkedInfo(domain, core.text(modId));
  if (!info) return { checked: false, fetchedAt: 0, requirements: [] };
  const rows = all('SELECT * FROM mod_requirements WHERE game_domain = ? AND mod_id = ?', [domain, core.text(modId)]);
  return {
    checked: true,
    fetchedAt: Number(info.fetched_at) || 0,
    requirements: rows.map((row) => ({
      gameDomain: core.text(row.req_game_domain),
      modId: core.text(row.req_mod_id),
      name: core.text(row.req_name),
      notes: core.text(row.notes),
      external: !!row.external
    }))
  };
}

/** Sets used to classify requirements without touching the network. */
function presenceSets() {
  const library = new Set();
  for (const row of all("SELECT game_domain, mod_id FROM file_index")) {
    library.add(core.text(row.game_domain).toLowerCase() + '|' + core.text(row.mod_id));
  }
  return { library };
}

function classify(requirement, context) {
  if (requirement.external) return 'external';
  if (!requirement.gameDomain || !requirement.modId) return 'unknown';
  const key = requirement.gameDomain + '|' + requirement.modId;
  if (context.collection && context.collection.has(key)) return 'in-collection';
  if (context.library && context.library.has(key)) return 'in-library';
  return 'missing';
}

/**
 * Prerequisite report for a collection.
 * @param {string} collectionId
 * @param {{limit?:number, force?:boolean}} [options]
 */
async function collectionReport(collectionId, options) {
  const id = core.text(collectionId);
  const meta = get('SELECT * FROM collection_meta WHERE id = ?', [id]);
  const files = all('SELECT * FROM collection_files WHERE collection_id = ?', [id]);
  const links = all('SELECT * FROM collection_file_links WHERE collection_id = ?', [id]);

  const mods = new Map();
  const collection = new Set();
  const addMod = (gameDomain, modId, gameId, name) => {
    const domain = core.text(gameDomain).toLowerCase();
    const mod = core.text(modId);
    if (!mod) return;
    collection.add(domain + '|' + mod);
    const key = domain + '|' + mod;
    if (!mods.has(key)) mods.set(key, { gameDomain: domain, modId: mod, gameId: core.text(gameId), name: core.text(name) });
  };
  for (const item of files) addMod(item.game_domain, item.mod_id, item.game_id, item.mod_name);
  for (const item of links) addMod(item.game_domain, item.mod_id, '', '');

  const list = Array.from(mods.values());
  const refreshed = await refresh(list, options);
  const presence = presenceSets();

  const entries = [];
  const counts = { 'in-collection': 0, 'in-library': 0, missing: 0, external: 0, unknown: 0 };
  for (const mod of list) {
    const cached = cachedFor(mod.gameDomain, mod.modId);
    if (!cached.checked) continue;
    for (const requirement of cached.requirements) {
      const status = classify(requirement, { collection, library: presence.library });
      counts[status] = (counts[status] || 0) + 1;
      entries.push({
        gameDomain: mod.gameDomain,
        modId: mod.modId,
        modName: mod.name,
        reqGameDomain: requirement.gameDomain,
        reqModId: requirement.modId,
        reqName: requirement.name,
        notes: requirement.notes,
        status
      });
    }
  }

  return {
    ok: true,
    collection: id,
    name: core.text(meta && meta.name) || id,
    mods: list.length,
    checked: list.filter((mod) => cachedFor(mod.gameDomain, mod.modId).checked).length,
    pending: refreshed.pending,
    fetched: refreshed.checked,
    errors: refreshed.errors,
    entries,
    counts,
    missing: entries.filter((entry) => entry.status === 'missing'),
    inLibraryOnly: entries.filter((entry) => entry.status === 'in-library')
  };
}

/** Requirements for a single indexed mod, for the library detail panel. */
async function forIndexRow(gameDomain, modId, options) {
  const opts = options || {};
  const domain = core.text(gameDomain).toLowerCase();
  const id = core.text(modId);
  if (!domain || !id || !/^\d+$/.test(id)) return { checked: false, requirements: [], missing: 0 };
  const cached = cachedFor(domain, id);
  if (!cached.checked && opts.fetch) {
    await refresh([{ gameDomain: domain, modId: id }], { limit: 1 });
  }
  const fresh = cachedFor(domain, id);
  const presence = presenceSets();
  const requirements = fresh.requirements.map((requirement) => Object.assign({}, requirement, {
    status: classify(requirement, { library: presence.library })
  }));
  return {
    checked: fresh.checked,
    fetchedAt: fresh.fetchedAt,
    requirements,
    total: requirements.length,
    missing: requirements.filter((item) => item.status === 'missing').length
  };
}

module.exports = {
  refresh,
  cachedFor,
  collectionReport,
  forIndexRow,
  classify,
  domainForGameId,
  CACHE_MS
};
