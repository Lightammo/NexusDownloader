'use strict';

/**
 * Collection membership as a tag, never as an ownership column.
 * One local file can belong to zero, one or many collections.
 */

const { all, run } = require('../db.js');
const core = require('./core.js');

function upsertLink(input) {
  const collectionId = core.text(input && input.collectionId);
  const modId = core.text(input && input.modId);
  const fileId = core.text(input && input.fileId);
  if (!collectionId || !modId || !fileId) return null;
  const now = Date.now();
  run(
    `INSERT INTO collection_file_links
      (collection_id, game_domain, mod_id, file_id, revision_required, manifest_version, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(collection_id, game_domain, mod_id, file_id) DO UPDATE SET
       revision_required = CASE WHEN excluded.revision_required <> '' THEN excluded.revision_required ELSE collection_file_links.revision_required END,
       manifest_version = CASE WHEN excluded.manifest_version <> '' THEN excluded.manifest_version ELSE collection_file_links.manifest_version END,
       added_at = CASE WHEN collection_file_links.added_at > 0 THEN collection_file_links.added_at ELSE excluded.added_at END`,
    [
      collectionId,
      core.text(input && input.gameDomain).toLowerCase(),
      modId,
      fileId,
      core.text(input && input.revisionRequired),
      core.text(input && input.manifestVersion),
      now
    ]
  );
  return { collectionId, modId, fileId };
}

function removeLink(collectionId, gameDomain, modId, fileId) {
  return run(
    'DELETE FROM collection_file_links WHERE collection_id = ? AND game_domain = ? AND mod_id = ? AND file_id = ?',
    [core.text(collectionId), core.text(gameDomain), core.text(modId), core.text(fileId)]
  );
}

function renameCollection(fromId, toId) {
  return run(
    'UPDATE OR IGNORE collection_file_links SET collection_id = ? WHERE collection_id = ?',
    [core.text(toId), core.text(fromId)]
  );
}

function allLinks() {
  return all(
    `SELECT l.*, COALESCE(NULLIF(cm.name, ''), l.collection_id) AS collection_name,
            COALESCE(cm.game_domain, l.game_domain) AS collection_game
       FROM collection_file_links l
       LEFT JOIN collection_meta cm ON cm.id = l.collection_id
      ORDER BY l.added_at DESC`
  );
}

/** Map: core.resourceKey -> [{id, name}] (deduped, stable order). */
function tagsByFile() {
  const map = new Map();
  for (const link of allLinks()) {
    const key = core.resourceKey(link.game_domain, link.mod_id, link.file_id);
    if (!map.has(key)) map.set(key, []);
    const tags = map.get(key);
    if (!tags.some((tag) => tag.id === link.collection_id)) {
      tags.push({ id: link.collection_id, name: link.collection_name });
    }
  }
  return map;
}

function tagsForFile(gameDomain, modId, fileId) {
  return allLinks()
    .filter((link) => core.resourceKey(link.game_domain, link.mod_id, link.file_id) ===
      core.resourceKey(gameDomain, modId, fileId))
    .map((link) => ({ id: link.collection_id, name: link.collection_name }));
}

function linksOfCollection(collectionId) {
  return allLinks().filter((link) => link.collection_id === core.text(collectionId));
}

/** Distinct collection ids present in the link table, with names + counts. */
function collectionGroups() {
  const map = new Map();
  for (const link of allLinks()) {
    const current = map.get(link.collection_id) || {
      id: link.collection_id,
      name: link.collection_name,
      gameDomain: link.collection_game,
      total: 0
    };
    current.total += 1;
    map.set(link.collection_id, current);
  }
  return Array.from(map.values());
}

module.exports = {
  upsertLink,
  removeLink,
  renameCollection,
  allLinks,
  tagsByFile,
  tagsForFile,
  linksOfCollection,
  collectionGroups
};
