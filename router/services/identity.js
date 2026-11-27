'use strict';

/**
 * Nexus identity resolution for locally indexed archives.
 *
 * Everything here uses the public GraphQL endpoint the metadata service already
 * leans on, so a free (non-premium) account works. Two questions are answered:
 *
 *   1. "Which file of mod X is this archive?"  -> modFiles(modId, gameId) and a
 *      score over file name / byte size / version.
 *   2. "This archive has no ids in its name at all — what is it?" -> md5 +
 *      fileHash(md5), which is the only way to identify a file from its
 *      content alone.
 *
 * Results are written to file_index.official_* (never re-keying the row), which
 * is exactly where the rest of the app already looks for the official ids.
 */

const crypto = require('crypto');
const fs = require('fs');

const { all, get, run } = require('../db.js');
const core = require('../lib/core.js');
const bridge = require('../lib/bridge-client.js');

const GQL_URL = 'https://api-router.nexusmods.com/graphql';
const TIMEOUT_MS = 15000;
const CACHE_MS = 10 * 60 * 1000;
const MAX_HASH_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_LOOSE_HASH_BYTES = 1500 * 1024 * 1024;

const gameCache = new Map();
const filesCache = new Map();

// ---------------------------------------------------------------------------
// GraphQL plumbing
// ---------------------------------------------------------------------------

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

/** Numeric game id for a Nexus domain ("stellarblade" -> 7804). */
async function gameIdFor(domain) {
  const key = core.text(domain).toLowerCase();
  if (!key) return 0;
  const hit = gameCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.id;
  const data = await gql('query($d:String!){ game(domainName:$d){ id domainName } }', { d: key });
  const id = Number(data && data.game && data.game.id) || 0;
  if (id) gameCache.set(key, { id, at: Date.now() });
  return id;
}

/** Domain for a numeric game id from a CDN URL ("7804" -> "stellarblade"). */
async function gameDomainForId(gameId) {
  const id = Number(gameId) || 0;
  if (!id) return '';
  const key = 'id:' + id;
  const hit = gameCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.domain;
  try {
    const data = await gql('query($id:ID!){ game(id:$id){ id domainName } }', { id: String(id) });
    const domain = core.text(data && data.game && data.game.domainName).toLowerCase();
    if (domain) gameCache.set(key, { domain, at: Date.now() });
    return domain;
  } catch (_) {
    return '';
  }
}

/** Every file of one mod, cached briefly: the listing rarely changes. */
async function modFiles(gameId, modId) {
  const key = gameId + ':' + modId;
  const hit = filesCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.files;
  const data = await gql(
    'query($g:ID!,$m:ID!){ modFiles(gameId:$g, modId:$m){ fileId name version size sizeInBytes date categoryId } }',
    { g: String(gameId), m: String(modId) }
  );
  const files = (Array.isArray(data.modFiles) ? data.modFiles : []).map((file) => ({
    fileId: core.text(file.fileId),
    name: core.text(file.name),
    version: core.text(file.version),
    bytes: Number(file.sizeInBytes) || 0,
    uploadedAt: Number(file.date) || 0
  }));
  filesCache.set(key, { files, at: Date.now() });
  return files;
}

/** md5 -> the mod file Nexus has on record (list: one hash can repeat). */
async function filesByHash(md5) {
  const data = await gql(
    'query($m:String!){ fileHash(md5:$m){ md5 fileName fileSize gameId modFileId modFile { modId name version } } }',
    { m: String(md5).toLowerCase() }
  );
  const list = Array.isArray(data.fileHash) ? data.fileHash : [];
  return list.map((item) => ({
    md5: core.text(item.md5),
    fileName: core.text(item.fileName),
    bytes: Number(item.fileSize) || 0,
    gameId: Number(item.gameId) || 0,
    fileId: core.text(item.modFileId),
    modId: core.text(item.modFile && item.modFile.modId),
    modName: core.text(item.modFile && item.modFile.name),
    version: core.text(item.modFile && item.modFile.version)
  }));
}

// ---------------------------------------------------------------------------
// matching
// ---------------------------------------------------------------------------

/** Lower-case, drop the archive extension, collapse punctuation runs. */
function normalize(value) {
  return core.text(value)
    .toLowerCase()
    .replace(/\.(zip|7z|rar|exe|7zip)$/i, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .trim();
}

function tokens(value) {
  return new Set(normalize(value).split(' ').filter((part) => part.length > 1));
}

/** Drop the "-<modId>-<fileId>-<version>-<timestamp>" tail Nexus appends. */
function stripSuffixNumbers(value) {
  const parts = String(value || '').split(' ').filter(Boolean);
  while (parts.length && /^(v?\d+|\d+[a-z]?)$/i.test(parts[parts.length - 1])) parts.pop();
  return parts.join(' ');
}

function nameScore(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 60;
  if (a.includes(b) || b.includes(a)) return 35;
  const left = tokens(a);
  const right = tokens(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return Math.round((shared / Math.max(left.size, right.size)) * 30);
}

/**
 * Pick the file of a mod that an archive came from.
 * Byte size is the strongest signal; the archive title (with its numeric tail
 * removed) plus version break the remaining ties. Returns null rather than
 * guessing when the evidence is thin or two files fit equally well.
 */
function matchFile(files, input) {
  const rawName = normalize(input && input.filename);
  const title = stripSuffixNumbers(rawName);
  const bytes = Number(input && input.size) || 0;
  const version = normalize(input && input.version);
  const scored = [];
  for (const file of files || []) {
    const fileTitle = stripSuffixNumbers(normalize(file.name));
    const exactSize = bytes > 0 && file.bytes === bytes;
    const scoreName = nameScore(title, fileTitle);
    let score = scoreName;
    if (exactSize) score += 100;
    if (version && normalize(file.version) === version) score += 20;
    scored.push({ file, score, exactSize, scoreName });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  const second = scored[1];
  if (second && second.score === best.score && best.score > 0) return null;
  const confident = best.exactSize || (best.scoreName >= 60 && best.score >= 80);
  if (!confident) return null;
  return {
    fileId: best.file.fileId,
    name: best.file.name,
    version: best.file.version,
    bytes: best.file.bytes,
    score: best.score,
    evidence: best.exactSize ? 'size' : 'name+version'
  };
}

/** Accept only an unambiguous hash hit (or one that fits name/size exactly). */
function matchHash(candidates, input) {
  if (!candidates.length) return null;
  const filename = normalize(input && input.filename);
  const bytes = Number(input && input.size) || 0;
  if (candidates.length === 1) return candidates[0];
  const sameName = candidates.filter((item) => normalize(item.fileName) === filename);
  if (sameName.length === 1) return sameName[0];
  const pool = sameName.length ? sameName : candidates;
  // The archive name usually still carries "<modId>-<fileId>-<version>"; use it.
  const numbers = new Set(String((input && input.filename) || '').match(/\d+/g) || []);
  const byMod = pool.filter((item) => numbers.has(String(item.modId)));
  if (byMod.length === 1) return byMod[0];
  const bySize = pool.filter((item) => bytes > 0 && item.bytes === bytes);
  if (bySize.length === 1) return bySize[0];
  return null;
}

// ---------------------------------------------------------------------------
// url parsing
// ---------------------------------------------------------------------------

/** Pull ids out of an IDM/CDN record URL. Missing pieces come back as ''. */
function parseNexusUrl(url) {
  const text = String(url || '');
  const page = text.match(/nexusmods\.com\/([a-z0-9-]+)\/mods\/(\d+)/i);
  const cdn = text.match(/nexus-cdn\.com\/(\d+)\/(\d+)\//i);
  const fileParam = text.match(/[?&]file_id=(\d+)/i);
  return {
    gameDomain: page ? page[1].toLowerCase() : '',
    modId: page ? page[2] : (cdn ? cdn[2] : ''),
    gameId: cdn ? cdn[1] : '',
    fileId: fileParam ? fileParam[1] : ''
  };
}

// ---------------------------------------------------------------------------
// hashing
// ---------------------------------------------------------------------------

function md5File(filePath, maxBytes) {
  return new Promise((resolve) => {
    let size = 0;
    try {
      size = fs.statSync(filePath).size;
    } catch (_) {
      return resolve({ ok: false, reason: 'missing' });
    }
    const limit = Number(maxBytes) || MAX_HASH_BYTES;
    if (!size) return resolve({ ok: false, reason: 'empty' });
    if (size > limit) return resolve({ ok: false, reason: 'too-large', bytes: size });
    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => resolve({ ok: false, reason: String(err && err.message) }));
    stream.on('end', () => resolve({ ok: true, md5: hash.digest('hex'), bytes: size }));
  });
}

// ---------------------------------------------------------------------------
// persistence
// ---------------------------------------------------------------------------

function modPageFor(gameDomain, modId, fileId) {
  if (!gameDomain || !modId) return '';
  return 'https://www.nexusmods.com/' + encodeURIComponent(gameDomain) +
    '/mods/' + encodeURIComponent(modId) +
    (fileId ? '?tab=files&file_id=' + encodeURIComponent(fileId) : '');
}

/**
 * Store the resolved official ids. The row keeps its local key on purpose:
 * re-keying would collide with an already indexed copy of the same file, and
 * the rest of the app already prefers official_* when they exist.
 */
function applyIdentity(row, match) {
  const gameDomain = core.text(match.gameDomain || row.game_domain).toLowerCase();
  const modId = core.text(match.modId);
  const fileId = core.text(match.fileId);
  if (!modId) return false;
  const now = Date.now();
  run(
    `UPDATE file_index SET official_mod_id = ?, official_file_id = ?, mod_page = ?, updated_at = ?
      WHERE game_domain = ? AND mod_id = ? AND file_id = ?`,
    [modId, fileId, modPageFor(gameDomain, modId, fileId), now, row.game_domain, row.mod_id, row.file_id]
  );
  if (!core.text(row.game_domain) && gameDomain) {
    // Lazy require: indexer pulls in the whole library, keep this module light.
    require('./indexer.js').assignGame(gameDomain, row.mod_id, row.file_id, '');
  }
  return true;
}

function findRow(gameDomain, modId, fileId) {
  return get('SELECT * FROM file_index WHERE game_domain = ? AND mod_id = ? AND file_id = ?', [
    core.text(gameDomain).toLowerCase(), core.text(modId), core.text(fileId)
  ]);
}

// ---------------------------------------------------------------------------
// public operations
// ---------------------------------------------------------------------------

/**
 * Identify one indexed archive.
 * @param {{gameDomain,modId,fileId,useHash?:boolean}} input
 */
async function identifyRow(input) {
  const row = findRow(input.gameDomain, input.modId, input.fileId);
  if (!row) return { ok: false, error: '记录不存在' };

  const gameDomain = core.text(row.game_domain);
  const modId = core.text(row.official_mod_id) || core.text(row.mod_id);
  const steps = [];

  // 1) numeric mod id + game domain -> compare against the published file list.
  if (/^\d+$/.test(modId) && gameDomain) {
    try {
      const gameId = await gameIdFor(gameDomain);
      if (gameId) {
        const files = await modFiles(gameId, modId);
        const match = matchFile(files, {
          filename: row.filename,
          size: row.size,
          version: row.version
        });
        steps.push({ step: 'modFiles', files: files.length, matched: !!match, evidence: match && match.evidence });
        if (match) {
          applyIdentity(row, { gameDomain, modId, fileId: match.fileId });
          return {
            ok: true,
            source: 'modFiles',
            evidence: match.evidence,
            match: { gameDomain, modId, fileId: match.fileId, name: match.name, version: match.version },
            steps
          };
        }
      } else {
        steps.push({ step: 'gameId', matched: false, error: '未解析到游戏 id' });
      }
    } catch (err) {
      steps.push({ step: 'modFiles', error: String(err && err.message) });
    }
  }

  // 2) content hash -> the only content-level identity Nexus exposes.
  if (input.useHash) {
    if (!row.path) {
      steps.push({ step: 'md5', skipped: '文件路径缺失' });
    } else {
      const hashed = await md5File(row.path, MAX_HASH_BYTES);
      if (!hashed.ok) {
        steps.push({ step: 'md5', skipped: hashed.reason });
      } else {
        try {
          const candidates = await filesByHash(hashed.md5);
          const match = matchHash(candidates, { filename: row.filename, size: row.size });
          steps.push({ step: 'md5', candidates: candidates.length, matched: !!match });
          if (match) {
            // A hash hit carries gameId even when the row had no game at all.
            let domain = gameDomain;
            if (!domain && match.gameId) domain = await gameDomainForId(match.gameId);
            applyIdentity(row, { gameDomain: domain, modId: match.modId, fileId: match.fileId });
            return {
              ok: true,
              source: 'md5',
              evidence: 'hash',
              match: {
                gameDomain: domain,
                modId: match.modId,
                fileId: match.fileId,
                name: match.modName,
                version: match.version,
                gameId: match.gameId
              },
              steps
            };
          }
        } catch (err) {
          steps.push({ step: 'md5', error: String(err && err.message) });
        }
      }
    }
  }

  return { ok: true, source: '', match: null, steps };
}

// ---------------------------------------------------------------------------
// IDM backfill
// ---------------------------------------------------------------------------

/** Decoded archive name inside a CDN URL: ".../7804/98/Bunny%20Medic.zip" */
function cdnName(url) {
  const last = String(url || '').split('?')[0].split('/').pop() || '';
  try { return decodeURIComponent(last); } catch (_) { return last; }
}

/**
 * Pure matcher: which indexed rows can IDM history pin to a Nexus mod?
 *
 * The CDN URL only carries <gameId>/<modId>/<archive name>; the file id is NOT
 * in the URL, and the name's numeric tail may be "version-timestamp" without a
 * file id at all. So this step only resolves the mod, never the file: the file
 * is then matched against the published file list (size/name) by identifyRow.
 *
 * Exact archive names win; otherwise a title that maps to exactly one mod is
 * accepted.
 */
function planIdmBackfill(rows, records) {
  const candidates = [];
  for (const record of records || []) {
    const parsed = parseNexusUrl(record && record.url);
    if (!parsed.modId) continue;
    const name = cdnName(record.url) || core.text(record.fileName) || core.text(record.finalName);
    candidates.push({
      gameId: parsed.gameId,
      gameDomain: parsed.gameDomain,
      modId: parsed.modId,
      name: core.text(name),
      title: stripSuffixNumbers(normalize(name))
    });
  }

  const byTitle = new Map();
  for (const candidate of candidates) {
    if (!candidate.title) continue;
    if (!byTitle.has(candidate.title)) byTitle.set(candidate.title, new Set());
    byTitle.get(candidate.title).add(candidate.modId + '|' + candidate.gameId);
  }

  const plan = [];
  for (const row of rows || []) {
    const filename = core.text(row.filename);
    let hit = candidates.find((candidate) => candidate.name.toLowerCase() === filename.toLowerCase());
    let reason = 'name';
    if (!hit) {
      const title = stripSuffixNumbers(normalize(filename));
      const keys = byTitle.get(title);
      // Only trust a title that points at a single mod.
      if (keys && keys.size === 1) {
        const key = Array.from(keys)[0];
        hit = candidates.find((candidate) => (candidate.modId + '|' + candidate.gameId) === key);
        reason = 'title';
      }
    }
    if (!hit) continue;
    plan.push({
      row,
      modId: hit.modId,
      fileId: '',
      gameDomain: core.text(row.game_domain) || hit.gameDomain,
      gameId: hit.gameId,
      reason
    });
  }
  return { plan, candidates: candidates.length };
}

/**
 * Use IDM's download history to attach ids to archives whose name has no
 * numbers. Reads the CDN URL, which carries <gameId>/<modId>/<archive name>.
 * @param {Array} [records] test hook: skip the bridge read.
 */
async function backfillFromIdm(records) {
  let list = Array.isArray(records) ? records : null;
  if (!list) {
    const history = await bridge.idmHistory(false);
    list = Array.isArray(history.data && history.data.records) ? history.data.records : [];
  }
  const rows = all("SELECT * FROM file_index WHERE official_mod_id = '' OR official_file_id = ''");
  const planned = planIdmBackfill(rows, list);
  let updated = 0;
  const examples = [];
  for (const item of planned.plan) {
    let gameDomain = item.gameDomain;
    if (!gameDomain && item.gameId) gameDomain = await gameDomainForId(item.gameId);
    if (!applyIdentity(item.row, { gameDomain, modId: item.modId, fileId: item.fileId })) continue;
    updated += 1;
    // The URL never carries the file id, so resolve it from the file list now.
    let fileId = '';
    try {
      const fresh = get('SELECT * FROM file_index WHERE mod_id = ? AND file_id = ? LIMIT 1',
        [item.row.mod_id, item.row.file_id]);
      if (fresh) {
        const result = await identifyRow({
          gameDomain: fresh.game_domain,
          modId: fresh.mod_id,
          fileId: fresh.file_id,
          useHash: false
        });
        fileId = (result && result.match && result.match.fileId) || '';
      }
    } catch (_) { /* mod/file id is still a win without the file id */ }
    if (examples.length < 5) {
      examples.push({ filename: item.row.filename, modId: item.modId, fileId, reason: item.reason });
    }
  }
  return {
    ok: true,
    records: list.length,
    candidates: planned.candidates,
    matched: planned.plan.length,
    updated,
    examples
  };
}

/**
 * Try to identify the archives that still have no Nexus identity. Hashing is
 * expensive, so it only runs for small files and a bounded number per call.
 */
async function identifyLoose(options) {
  const opts = options || {};
  const limit = Math.max(1, Math.min(Number(opts.limit) || 5, 20));
  const rows = all("SELECT * FROM file_index WHERE official_mod_id = '' AND (mod_id GLOB 'local:*' OR mod_id = '')");
  const results = [];
  let hashed = 0;
  let identified = 0;
  for (const row of rows) {
    if (results.length >= limit) break;
    let result = null;
    try {
      result = await identifyRow({
        gameDomain: row.game_domain,
        modId: row.mod_id,
        fileId: row.file_id,
        useHash: hashed < 6 && Number(row.size) <= MAX_LOOSE_HASH_BYTES
      });
    } catch (err) {
      results.push({ filename: row.filename, ok: false, error: String(err && err.message) });
      continue;
    }
    const changed = !!(result && result.match);
    if (result && result.source === 'md5') hashed += 1;
    if (changed) identified += 1;
    results.push({
      filename: row.filename,
      ok: !!(result && result.match),
      source: result && result.source,
      match: result && result.match,
      steps: result && result.steps
    });
  }
  return { ok: true, scanned: rows.length, checked: results.length, identified, results };
}

// ---------------------------------------------------------------------------
// byte-size verification
// ---------------------------------------------------------------------------

/** Compare the archive on disk with the size Nexus currently lists. */
function sizeVerdict(nexusBytes, localBytes) {
  const nexus = Number(nexusBytes) || 0;
  const local = Number(localBytes) || 0;
  if (!nexus || !local) return 'unknown';
  return nexus === local ? 'match' : 'mismatch';
}

/**
 * Compare indexed archives against the published file sizes.
 * One modFiles call per mod; results are cached in file_size_checks so the UI
 * can show the outcome on later loads without hitting the network again.
 */
async function checkSizes(options) {
  const opts = options || {};
  const maxMods = Math.max(1, Math.min(Number(opts.maxMods) || 40, 500));
  const rows = all("SELECT * FROM file_index WHERE status = 'present' AND size > 0");
  const groups = new Map();
  for (const row of rows) {
    const gameDomain = core.text(row.game_domain).toLowerCase();
    const modId = core.text(row.official_mod_id) || core.text(row.mod_id);
    if (!gameDomain || !/^\d+$/.test(modId)) continue;
    const key = gameDomain + ':' + modId;
    if (!groups.has(key)) groups.set(key, { gameDomain, modId, rows: [] });
    groups.get(key).rows.push(row);
  }

  const keys = Array.from(groups.keys());
  let checked = 0;
  let match = 0;
  let mismatch = 0;
  let unknown = 0;
  let errors = 0;
  const problems = [];
  const now = Date.now();

  for (const key of keys.slice(0, maxMods)) {
    const group = groups.get(key);
    let files = [];
    try {
      const gameId = await gameIdFor(group.gameDomain);
      if (!gameId) { errors += group.rows.length; continue; }
      files = await modFiles(gameId, group.modId);
    } catch (_) {
      errors += group.rows.length;
      continue;
    }
    for (const row of group.rows) {
      const wantedId = core.text(row.official_file_id) || core.text(row.file_id);
      let entry = files.find((file) => file.fileId === wantedId) || null;
      if (!entry) {
        // Without an official file id, fall back to the same name/size match.
        const guess = matchFile(files, { filename: row.filename, size: row.size, version: row.version });
        if (guess) entry = files.find((file) => file.fileId === guess.fileId) || null;
      }
      if (!entry || !entry.bytes) {
        unknown += 1;
        run(`INSERT INTO file_size_checks (game_domain, mod_id, file_id, nexus_bytes, local_bytes, verdict, checked_at)
             VALUES (?, ?, ?, 0, ?, 'unknown', ?)
             ON CONFLICT(game_domain, mod_id, file_id) DO UPDATE SET
               nexus_bytes = 0, local_bytes = excluded.local_bytes,
               verdict = 'unknown', checked_at = excluded.checked_at`,
          [row.game_domain, row.mod_id, row.file_id, Number(row.size) || 0, now]);
        continue;
      }
      const verdict = sizeVerdict(entry.bytes, row.size);
      checked += 1;
      if (verdict === 'match') match += 1;
      else mismatch += 1;
      run(`INSERT INTO file_size_checks (game_domain, mod_id, file_id, nexus_bytes, local_bytes, verdict, checked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(game_domain, mod_id, file_id) DO UPDATE SET
             nexus_bytes = excluded.nexus_bytes, local_bytes = excluded.local_bytes,
             verdict = excluded.verdict, checked_at = excluded.checked_at`,
        [row.game_domain, row.mod_id, row.file_id, entry.bytes, Number(row.size) || 0, verdict, now]);
      if (verdict === 'mismatch' && problems.length < 20) {
        problems.push({
          filename: row.filename,
          gameDomain: row.game_domain,
          modId: core.text(row.official_mod_id) || core.text(row.mod_id),
          fileId: entry.fileId,
          localBytes: Number(row.size) || 0,
          nexusBytes: entry.bytes
        });
      }
    }
  }

  return {
    ok: true,
    mods: keys.length,
    modsChecked: Math.min(maxMods, keys.length),
    modsRemaining: Math.max(0, keys.length - maxMods),
    checked,
    match,
    mismatch,
    unknown,
    errors,
    problems
  };
}

module.exports = {
  gameIdFor,
  gameDomainForId,
  modFiles,
  filesByHash,
  matchFile,
  matchHash,
  normalize,
  nameScore,
  stripSuffixNumbers,
  cdnName,
  planIdmBackfill,
  parseNexusUrl,
  md5File,
  modPageFor,
  sizeVerdict,
  checkSizes,
  identifyRow,
  backfillFromIdm,
  identifyLoose
};
