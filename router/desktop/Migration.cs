using Microsoft.Data.Sqlite;

namespace ModTrace;

internal sealed partial class LibraryStore
{
    private static string Script(string name)
    {
        using var reader = new StreamReader(typeof(LibraryStore).Assembly.GetManifestResourceStream(name)!);
        return reader.ReadToEnd();
    }

    // Backup precedes every upgrade. DDL and backfills share a transaction.
    public void Migrate()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Pooling = false,
            DefaultTimeout = 3
        }.ToString());
        db.Open();
        using var command = db.CreateCommand();
        long Scalar(string sql)
        {
            command.CommandText = sql;
            return Convert.ToInt64(command.ExecuteScalar());
        }
        void Execute(string sql)
        {
            command.CommandText = sql;
            command.ExecuteNonQuery();
        }
        var version = Scalar("PRAGMA user_version");
        if (version > 7) throw new InvalidDataException("数据库版本过高，已停止启动。");
        if (version == 7) return;
        bool legacy = false;
        if (Scalar("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='file_index'") > 0)
        {
            legacy = Scalar("SELECT count(*) FROM pragma_table_info('file_index') WHERE name='game_domain'") == 0;
            var backup = path + (version==6 ? ".pre-v7." : ".pre-v6.") + Guid.NewGuid().ToString("N") + ".bak";
            using var target = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = backup, Pooling = false }.ToString());
            target.Open();
            db.BackupDatabase(target);
        }
        using var tx = db.BeginTransaction();
        command.Transaction = tx;
        if (legacy)
        {
            Execute("DROP INDEX IF EXISTS idx_file_index_recent; DROP INDEX IF EXISTS idx_file_index_collection; DROP INDEX IF EXISTS idx_visit_mod");
            Execute("ALTER TABLE file_index RENAME TO file_index_v1; ALTER TABLE file_aliases RENAME TO file_aliases_v1");
            if (Scalar("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='visit_log'") > 0)
                Execute("ALTER TABLE visit_log RENAME TO visit_log_v1");
        }
        Execute(Script("schema.sql"));
        void Add(string table, string columns, string definition = "TEXT NOT NULL DEFAULT ''")
        {
            foreach (var column in columns.Split(' '))
                if (Scalar($"SELECT count(*) FROM pragma_table_info('{table}') WHERE name='{column}'") == 0)
                    Execute($"ALTER TABLE {table} ADD COLUMN {column} {definition}");
        }
        Add("download_attempts", "stage original probe error");
        Add("download_attempts", "expected probed_at", "INTEGER NOT NULL DEFAULT 0");
        Add("file_aliases", "canonical_game_domain");
        Add("file_index", "official_mod_id official_file_id");
        Add("collection_files", "game_id game_domain author page_url local_mod_id local_file_id");
        Add("collection_files", "size_bytes", "INTEGER NOT NULL DEFAULT 0");
        if (legacy)
        {
            Execute(Script("migrate-v1.sql"));
            if (Scalar("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='visit_log_v1'") > 0)
            {
                Execute("INSERT INTO visit_log(mod_id,game_domain,name,author,version,url,first_seen_at,last_seen_at,count,downloaded) SELECT mod_id,game,name,author,version,url,first_seen_at,last_seen_at,count,downloaded FROM visit_log_v1");
                Execute("DROP TABLE visit_log_v1");
            }
            Execute("DROP TABLE file_index_v1; DROP TABLE file_aliases_v1");
        }
        if (version < 5) Execute(Script("backfill.sql"));
        Add("download_attempts", "source page collection_id decision");
        Add("download_attempts", "revision", "INTEGER NOT NULL DEFAULT 0");
        if(version<6) Execute("""
            CREATE TABLE assets(
              path TEXT PRIMARY KEY COLLATE NOCASE, size INTEGER NOT NULL, stamp TEXT DEFAULT '',
              game_domain TEXT DEFAULT '', mod_id TEXT DEFAULT '', file_id TEXT DEFAULT '',
              decision TEXT NOT NULL, evidence TEXT DEFAULT '', confidence INTEGER DEFAULT 0,
              attempt TEXT DEFAULT '', title TEXT DEFAULT '', author TEXT DEFAULT '', summary TEXT DEFAULT '',
              fingerprint TEXT DEFAULT '', queued INTEGER DEFAULT 0);
            CREATE INDEX idx_asset_queue ON assets(queued);
            CREATE INDEX idx_manifest_name ON collection_files(filename COLLATE NOCASE,size_bytes);
            CREATE INDEX idx_manifest_identity ON collection_files(game_domain,mod_id,file_id);
            CREATE TABLE asset_media(path TEXT PRIMARY KEY COLLATE NOCASE, kind TEXT DEFAULT 'cover',
              image TEXT DEFAULT '', source TEXT DEFAULT '', state TEXT DEFAULT 'queued', error TEXT DEFAULT '', updated INTEGER);
            CREATE TABLE repair_log(seq INTEGER PRIMARY KEY, batch TEXT, entity TEXT, row_id INTEGER, prior TEXT, applied TEXT);
            INSERT OR IGNORE INTO assets(path,size,game_domain,mod_id,file_id,decision,evidence)
              SELECT path,size,game_domain,mod_id,file_id,
                CASE WHEN game_domain='' OR file_id LIKE 'local-%' OR mod_id LIKE 'local-%' THEN 'unknown' ELSE 'legacy' END,
                '旧索引' FROM file_locations WHERE path<>'';
            INSERT OR IGNORE INTO assets(path,size,game_domain,mod_id,file_id,decision,evidence)
              SELECT path,size,game_domain,mod_id,file_id,
                CASE WHEN game_domain='' OR file_id LIKE 'local-%' OR mod_id LIKE 'local-%' THEN 'unknown' ELSE 'legacy' END,
                '旧索引' FROM file_index WHERE path<>'' AND status<>'pending';
            UPDATE assets SET decision='unknown' WHERE path IN
              (SELECT path FROM file_locations GROUP BY path COLLATE NOCASE HAVING count(*)>1);
            INSERT INTO asset_media(path) SELECT path FROM assets;
            """);
        Add("collection_files","optional","INTEGER NOT NULL DEFAULT 0");
        Execute("CREATE TABLE revision_history(collection_id TEXT,revision INTEGER,manifest TEXT NOT NULL,PRIMARY KEY(collection_id,revision))");
        Execute("PRAGMA user_version=7");
        tx.Commit();
    }
}
