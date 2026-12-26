using Microsoft.Data.Sqlite;
using System.Text.Json;

namespace ModTrace;

// Fixed queries only. The path comes from the desktop profile, never from an IPC request.
internal sealed partial class LibraryStore(string path)
{
    static LibraryStore() => SQLitePCL.raw.SetProvider(new SQLitePCL.SQLite3Provider_winsqlite3());

    private SqliteConnection Open()
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path, Mode = SqliteOpenMode.ReadOnly, Pooling = false, DefaultTimeout = 3
        }.ToString());
        try
        {
            connection.Open();
            using var version = connection.CreateCommand();
            version.CommandText = "PRAGMA user_version";
            var schema = Convert.ToInt32(version.ExecuteScalar());
            if (schema is < 2 or > 7) throw new InvalidDataException();
            return connection;
        }
        catch { connection.Dispose(); throw; }
    }

    private static List<Dictionary<string, object?>> Read(SqliteCommand command)
    {
        using var reader = command.ExecuteReader();
        var columns = Enumerable.Range(0, reader.FieldCount).Select(reader.GetName).ToArray();
        var rows = new List<Dictionary<string, object?>>();
        while (reader.Read())
        {
            var row = new Dictionary<string, object?>(columns.Length);
            for (int i = 0; i < columns.Length; i++)
                row[columns[i]] = reader.IsDBNull(i) ? null : reader.GetValue(i);
            rows.Add(row);
        }
        return rows;
    }

    public object Index()
    {
        using var db = Open();
        using var command = db.CreateCommand();
        command.CommandText = "SELECT * FROM file_index";
        var rows = Read(command);
        return Library.Select(JsonSerializer.SerializeToElement(rows)).Select(i => rows[i]).ToArray();
    }

    public object Visits(long from, long to)
    {
        using var db = Open();
        using var command = db.CreateCommand();
        command.CommandText = """
            SELECT v.id, v.mod_id, v.game_domain AS game, v.game_domain, v.name, v.author,
                   v.version, v.url, v.first_seen_at, v.last_seen_at, v.count, v.downloaded
              FROM visit_log v LEFT JOIN file_index f
                ON f.mod_id = v.mod_id AND f.game_domain = v.game_domain
             WHERE f.mod_id IS NULL AND v.last_seen_at BETWEEN $from AND $to
             ORDER BY v.last_seen_at DESC
            """;
        command.Parameters.AddWithValue("$from", from);
        command.Parameters.AddWithValue("$to", to);
        return Read(command);
    }

    public object Queue()
    {
        using var db = Open();
        using var transaction = db.BeginTransaction(deferred: true);
        using var command = db.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT cooldown FROM queue_clock";
        var cooldown = Convert.ToInt64(command.ExecuteScalar());
        command.CommandText = """
            SELECT id,state,until_ms,reason,retries,payload FROM queue_jobs
            ORDER BY state IN ('completed','skipped','cancelled'), id
            """;
        var jobs = Read(command);
        transaction.Commit();
        foreach (var job in jobs)
        {
            using var payload = JsonDocument.Parse((string)job["payload"]!);
            job.Remove("payload");
            foreach (var key in new[] { "filename", "subdir", "referrer" })
                if (payload.RootElement.TryGetProperty(key, out var value)) job[key] = value.GetString();
        }
        return new { ok = true, jobs, cooldown };
    }

    public object Stats()
    {
        using var db = Open();
        using var command = db.CreateCommand();
        command.CommandText = """
            SELECT trim(game_domain) AS gameDomain, count(*) AS total,
                   sum(status='completed') AS completed, sum(status='dispatched') AS dispatched,
                   sum(status='queued') AS queued, sum(status='failed') AS failed
            FROM file_tasks GROUP BY game_domain
            """;
        return Read(command);
    }

    public object Tasks(JsonElement filter)
    {
        using var db = Open();
        using var transaction = db.BeginTransaction(deferred: true);
        using var command = db.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = """
            SELECT l.game_domain, l.mod_id, l.file_id, l.collection_id AS id,
                   coalesce(nullif(cm.name, ''), l.collection_id) AS name
            FROM collection_file_links l LEFT JOIN collection_meta cm ON cm.id = l.collection_id
            WHERE cm.id IS NULL OR EXISTS(SELECT 1 FROM collection_files f WHERE
                (f.collection_id,f.game_domain,f.mod_id,f.file_id)=(l.collection_id,l.game_domain,l.mod_id,l.file_id))
            ORDER BY l.added_at DESC
            """;
        var tags = Read(command).ToLookup(
            row => (row["game_domain"], row["mod_id"], row["file_id"]),
            row => new { id = row["id"], name = row["name"] });
        command.CommandText = """
            SELECT lower(trim(t.game_domain)) AS gameDomain,
                   coalesce(nullif(trim(g.name), ''), nullif(trim(m.name), ''),
                            nullif(lower(trim(t.game_domain)), ''), '未识别游戏') AS gameName,
                   t.mod_id AS modId, t.file_id AS fileId, t.filename, t.size, t.mod_name AS modName,
                   t.version, t.status, t.retries, t.last_error AS lastError,
                   t.dispatched_at AS dispatchedAt, t.completed_at AS completedAt,
                   t.created_at AS createdAt, t.updated_at AS updatedAt, q.id AS managed
            FROM file_tasks t
            LEFT JOIN game_meta g ON g.game_domain = t.game_domain
            LEFT JOIN (SELECT game_domain, max(game_name) AS name FROM mod_meta
                       WHERE game_domain <> '' GROUP BY game_domain) m ON m.game_domain = t.game_domain
            LEFT JOIN queue_jobs q ON q.game_domain=t.game_domain AND q.mod_id=t.mod_id
                AND q.file_id=t.file_id AND q.state NOT IN ('completed','skipped')
            WHERE ($game IS NULL OR t.game_domain=$game) AND ($status IS NULL OR t.status=$status)
            ORDER BY t.updated_at DESC LIMIT 1000
            """;
        foreach (var key in new[] { "game", "status" })
        {
            object value = filter.TryGetProperty(key, out var property) && property.ValueKind == JsonValueKind.String
                ? property.GetString()! : DBNull.Value;
            command.Parameters.AddWithValue("$" + key, value);
        }
        var tasks = Read(command);
        foreach (var task in tasks)
        {
            task["managed"] = task["managed"] != null;
            task["collections"] = tags[(task["gameDomain"], task["modId"], task["fileId"])].ToArray();
        }
        transaction.Commit();
        return tasks;
    }
}
