'use strict';

/** Read modinfo.ini / cover images from the LOCAL archives already indexed.
 *  No network, no full-disk scan: only exact paths from file_index are read.
 *  Data is cached into mod_meta with source='archive' in error column. */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { all, run } = require('../db.js');
const core = require('../lib/core.js');
const zip = require('../lib/zip-read.js');
const { META_DIR } = require('./metadata.js');

const MAX_INI_BYTES = 64 * 1024;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const SEVENZIP = 'C:\\Program Files\\7-Zip\\7z.exe';
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const README_RE = /(^|\/)(readme|read ?me)[\w.-]*\.(md|txt)$/i;
const IMAGE_HINT_RE = /(cover|preview|prev|splash|banner|screenshot|thumbnail|pic)/i;

function parseIni(buffer) {
  const out = {};
  for (const line of String(buffer || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z][\w.-]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1].toLowerCase()] = m[2];
  }
  return out;
}

function pickIni(candidates) {
  // Prefer the bundle/dummy entry (top-level mod), then the first real one.
  return candidates.find((item) => {
    const ini = item.ini;
    return ini.dummymod === 'true' || !!ini.nameasbundle;
  }) || candidates[0] || null;
}

/** Parse author-supplied README fields. Only explicit "Key: value" lines. */
function parseReadme(buffer) {
  const text = String(buffer || '').replace(/^\uFEFF/, '');
  const field = (re) => {
    const m = text.match(re);
    return m ? m[1].trim().slice(0, 200) : '';
  };
  return {
    name: field(/^\s*#\s*(.+)$/im),
    game: field(/^\s*(?:game|game\s*name)\s*[:\-]\s*(.+)$/im),
    version: field(/^\s*(?:mod\s*version|version)\s*[:\-]\s*(.+)$/im),
    author: field(/^\s*author\s*[:\-]\s*(.+)$/im),
    testedGameVersion: field(/^\s*tested\s*game\s*version\s*[:\-]\s*(.+)$/im)
  };
}

/** List entries of a 7z/rar archive via 7-Zip CLI. Read-only metadata query. */
function listSevenZip(filePath) {
  if (!fs.existsSync(SEVENZIP)) return [];
  const result = spawnSync(SEVENZIP, ['l', '-slt', filePath], { encoding: 'utf8', timeout: 15000, maxBuffer: 12 * 1024 * 1024 });
  if (result.error || result.status !== 0) return [];
  const entries = [];
  let current = null;
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    let m = line.match(/^Path = (.+)$/);
    if (m) { current = { name: m[1], size: 0 }; entries.push(current); continue; }
    m = line.match(/^Size = (\d+)$/);
    if (m && current) current.size = Number(m[1]);
  }
  return entries;
}

/** Extract one entry from 7z/rar into memory (small files only). */
function readSevenZipEntry(filePath, entryName, limit) {
  if (!fs.existsSync(SEVENZIP)) return null;
  const result = spawnSync(SEVENZIP, ['e', '-y', '-so', filePath, entryName], { timeout: 15000, maxBuffer: limit + 1024 * 1024 });
  if (result.error || result.status !== 0) return null;
  const buffer = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || '');
  return buffer.length && buffer.length <= limit ? buffer : null;
}

/** Pick the best image: hinted name first, then smallest reasonable image. */
function pickImageEntry(entries) {
  const images = entries.filter((e) => IMAGE_RE.test(e.name) && e.size <= MAX_IMAGE_BYTES && e.size > 2000);
  if (!images.length) return null;
  // Photo/compressed formats are directly usable; raw BMP splash dumps are not.
  const usable = images.filter((e) => /\.(png|jpe?g|webp|gif)$/i.test(e.name));
  const pool = usable.length ? usable : images;
  const hinted = pool.find((e) => IMAGE_HINT_RE.test(e.name));
  return hinted || pool.sort((a, b) => a.size - b.size)[0];
}

function cacheImage(filePath, name, buffer) {
  const ext = (name.match(IMAGE_RE) || [])[1] || 'img';
  const file = path.join(META_DIR, 'archive_' + crypto.createHash('sha1').update(filePath + '|' + name).digest('hex').slice(0, 16) + '.' + ext.toLowerCase());
  if (!fs.existsSync(file)) fs.writeFileSync(file, buffer);
  return file;
}

/** Extract a single archive's metadata. Best effort: never throws. */
function extractOne(filePath) {
  if (!/\.(zip|7z|rar)$/i.test(filePath) || !fs.existsSync(filePath)) return null;
  try {
    const isZip = /\.zip$/i.test(filePath);
    const entries = isZip ? zip.entries(filePath) : listSevenZip(filePath);
    if (!entries.length) return null;
    const readEntry = isZip
      ? (name, limit) => zip.readEntry(filePath, entries.find((e) => e.name === name) || { name }, limit)
      : (name, limit) => readSevenZipEntry(filePath, name, limit);
    let name = '';
    let version = '';
    let versionSource = '';
    let author = '';
    let summary = '';
    let gameName = '';

    // 1) modinfo.ini — the most reliable when present.
    const candidates = [];
    for (const entry of entries) {
      if (!/(^|\/)modinfo\.ini$/i.test(entry.name)) continue;
      const data = readEntry(entry.name, MAX_INI_BYTES);
      if (!data) continue;
      candidates.push({ name: entry.name, ini: parseIni(data) });
    }
    if (candidates.length) {
      const ini = pickIni(candidates).ini;
      name = core.text(ini.nameasbundle || ini.name);
      version = core.text(ini.version);
      versionSource = version ? 'archive:modinfo' : '';
      author = core.text(ini.author);
      summary = core.text(ini.description);
    }

    // 2) README — explicit "Game: / Mod version: / Author:" lines only.
    for (const entry of entries.filter((e) => README_RE.test(e.name)).slice(0, 2)) {
      const data = readEntry(entry.name, MAX_INI_BYTES);
      if (!data) continue;
      const readme = parseReadme(data);
      name = name || readme.name;
      version = version || readme.version;
      versionSource = versionSource || (version ? 'archive:readme' : '');
      author = author || readme.author;
      gameName = readme.game || readme.testedGameVersion;
      if (gameName) break;
    }

    // 3) Image: prefer hinted name, then any small embedded picture.
    let imagePath = '';
    const imageEntry = pickImageEntry(entries);
    if (imageEntry) {
      const data = readEntry(imageEntry.name, MAX_IMAGE_BYTES);
      if (data) imagePath = cacheImage(filePath, imageEntry.name, data);
    }

    if (!name && !version && !imagePath && !gameName) return null;
    return {
      name,
      version,
      versionSource,
      author,
      summary,
      gameName,
      imagePath,
      imageName: imagePath ? path.basename(imagePath) : ''
    };
  } catch (_) {
    return null;
  }
}

/** Walk only indexed archive paths. Adds/updates mod_meta rows. */
function extractAll() {
  const rows = all("SELECT mod_id, file_id, filename, path FROM file_index WHERE path <> '' AND (path LIKE '%.zip' OR path LIKE '%.7z' OR path LIKE '%.rar')");
  let scanned = 0;
  let enriched = 0;
  let images = 0;
  const now = Date.now();
  for (const row of rows) {
    const info = extractOne(row.path);
    scanned += 1;
    if (!info || (!info.name && !info.imagePath && !info.gameName)) continue;
    const modId = core.text(row.mod_id);
    const existing = core.text(modId) ? (require('../db.js').get(
      "SELECT * FROM mod_meta WHERE mod_id = ? AND game_id = ''", [modId]
    ) || null) : null;
    if (!existing || !existing.version || existing.error !== 'archive' || (!existing.image_path && info.imagePath)) {
      run(
        `INSERT INTO mod_meta
          (mod_id, game_id, name, version, author, summary, picture_url, image_path, game_name, game_domain, fetched_at, error)
         VALUES (?, '', ?, ?, ?, ?, '', ?, ?, '', ?, 'archive')
         ON CONFLICT(mod_id, game_id) DO UPDATE SET
          name = CASE WHEN mod_meta.error = 'archive' OR mod_meta.name = '' THEN excluded.name ELSE mod_meta.name END,
          version = CASE WHEN mod_meta.version = '' THEN excluded.version ELSE mod_meta.version END,
          author = CASE WHEN mod_meta.author = '' THEN excluded.author ELSE mod_meta.author END,
          summary = CASE WHEN mod_meta.summary = '' THEN excluded.summary ELSE mod_meta.summary END,
          image_path = CASE WHEN excluded.image_path <> '' THEN excluded.image_path ELSE mod_meta.image_path END,
          game_name = CASE WHEN mod_meta.game_name = '' THEN excluded.game_name ELSE mod_meta.game_name END,
          fetched_at = excluded.fetched_at,
          error = CASE WHEN mod_meta.error = '' THEN 'archive' ELSE mod_meta.error END`,
        [modId, info.name, info.version, info.author, info.summary, info.imagePath, info.gameName, now]
      );
      enriched += 1;
      if (info.imagePath) images += 1;
    }
  }
  return { ok: true, scanned, enriched, images };
}

module.exports = { extractOne, extractAll };
