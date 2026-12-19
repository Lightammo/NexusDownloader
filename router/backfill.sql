INSERT OR IGNORE INTO file_locations
      (game_domain, mod_id, file_id, path, size, mtime, added_at, updated_at)
    SELECT game_domain, mod_id, file_id, path, size, 0,
           COALESCE(downloaded_at, 0), COALESCE(updated_at, 0)
      FROM file_index
     WHERE path <> '';
INSERT INTO game_meta (game_domain, game_id, name, updated_at)
    SELECT game_domain, COALESCE(MAX(NULLIF(game_id, '')), ''),
           COALESCE(MAX(NULLIF(game_name, '')), ''), COALESCE(MAX(fetched_at), 0)
      FROM mod_meta
     WHERE game_domain <> ''
     GROUP BY game_domain
    ON CONFLICT(game_domain) DO UPDATE SET
      game_id = CASE WHEN excluded.game_id <> '' THEN excluded.game_id ELSE game_meta.game_id END,
      name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE game_meta.name END,
      updated_at = MAX(game_meta.updated_at, excluded.updated_at);
