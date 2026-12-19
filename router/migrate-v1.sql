INSERT INTO file_index
      (game_domain, mod_id, file_id, filename, size, mod_page, mod_name, author, version,
       downloaded_at, path, status, updated_at, official_mod_id, official_file_id)
      SELECT COALESCE(NULLIF(game, ''), (SELECT cf.game_domain FROM collection_files cf
           WHERE cf.game_domain <> '' AND lower(cf.filename) = lower(file_index_v1.filename)
           LIMIT 1), ''), mod_id, file_id, filename, size, mod_page, mod_name, author, version,
             downloaded_at, path, status, updated_at, official_mod_id, official_file_id
        FROM file_index_v1;
INSERT INTO file_aliases
      (game_domain, mod_id, file_id, canonical_game_domain, canonical_mod_id, canonical_file_id)
      SELECT COALESCE(fi.game_domain, ''), a.mod_id, a.file_id, COALESCE(fi.game_domain, ''),
             a.canonical_mod_id, a.canonical_file_id
        FROM file_aliases_v1 a
        LEFT JOIN file_index fi ON fi.mod_id = a.canonical_mod_id AND fi.file_id = a.canonical_file_id;
INSERT OR IGNORE INTO collection_file_links
      (collection_id, game_domain, mod_id, file_id, added_at)
      SELECT v.collection, fi.game_domain, fi.mod_id, fi.file_id, COALESCE(v.updated_at, 0)
        FROM file_index_v1 v
        JOIN file_index fi ON fi.mod_id = v.mod_id AND fi.file_id = v.file_id
       WHERE v.collection <> '';
INSERT OR IGNORE INTO file_tasks
      (game_domain, mod_id, file_id, filename, size, mod_name, version, status,
       completed_at, created_at, updated_at, official_mod_id, official_file_id)
      SELECT game_domain, mod_id, file_id, filename, size, mod_name, version,
             CASE WHEN status = 'present' THEN 'completed' ELSE 'queued' END,
             CASE WHEN status = 'present' THEN downloaded_at ELSE 0 END,
             downloaded_at, updated_at, official_mod_id, official_file_id
        FROM file_index;
