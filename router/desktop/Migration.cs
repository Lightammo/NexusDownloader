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
        if (version > 5) throw new InvalidDataException("数据库版本过高，已停止启动。");
        if (version == 5) return;
        bool legacy = false;
        if (Scalar("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='file_index'") > 0)
        {
            legacy = Scalar("SELECT count(*) FROM pragma_table_info('file_index') WHERE name='game_domain'") == 0;
            var backup = path + ".pre-v5." + Guid.NewGuid().ToString("N") + ".bak";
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
        Execute(Script("backfill.sql"));
        Execute("PRAGMA user_version=5");
        tx.Commit();
    }
}
