using Microsoft.Data.Sqlite;

namespace ModTrace;

internal sealed partial class LibraryStore
{
    private static string Script(string name)
    {
        using var reader = new StreamReader(typeof(LibraryStore).Assembly.GetManifestResourceStream(name)!);
        return reader.ReadToEnd();
    }

    // Runs before the compatibility process starts. Leave pre-game-key stores to its v1 importer.
    public void Migrate()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path, Pooling = false, DefaultTimeout = 3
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
        if (Scalar("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='file_index'") > 0)
        {
            if (Scalar("SELECT count(*) FROM pragma_table_info('file_index') WHERE name='game_domain'") == 0) return;
            var backup = path + ".pre-v5." + Guid.NewGuid().ToString("N") + ".bak";
            using var target = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = backup, Pooling = false }.ToString());
            target.Open();
            db.BackupDatabase(target);
        }
        using var tx = db.BeginTransaction();
        command.Transaction = tx;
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
        Execute(Script("backfill.sql"));
        Execute("PRAGMA user_version=5");
        tx.Commit();
    }
}
