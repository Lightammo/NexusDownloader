global using System.Text.Json.Nodes;
global using System.Text.Json;
global using System.Text.RegularExpressions;
global using Microsoft.Data.Sqlite;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Hosting;
using System.Net;
using System.Net.Http.Json;

namespace ModTrace;

internal sealed partial class Router(int port) : IDisposable
{
    public static readonly bool Packaged = File.Exists(Path.Combine(AppContext.BaseDirectory, "portable.flag"));
#if UI_SMOKE
    public static readonly string Root = Path.GetFullPath("router");
#else
    public static readonly string Root = Packaged ? AppContext.BaseDirectory :
        Environment.GetEnvironmentVariable("MODTRACE_DEV_ROOT") ?? Path.GetFullPath("../../../../", AppContext.BaseDirectory);
#endif
    public static readonly string DataDir = Path.GetFullPath(Environment.GetEnvironmentVariable("MODTRACE_DATA_DIR") ??
        (Packaged ? Path.Combine(Root, "..", "ModTraceData") : Path.Combine(Root, "data")));
    private static readonly string Database = Path.GetFullPath(Environment.GetEnvironmentVariable("MODTRACE_DB_PATH") ?? Path.Combine(DataDir, "modtrace.db"));
    private readonly int bridge = int.Parse(Environment.GetEnvironmentVariable("NEXUS_BRIDGE_PORT") ?? "38765");
    public Uri Origin { get; } = new($"http://127.0.0.1:{port}/");
    private readonly HttpClient http = new(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false });
    public record Status(string Product, int Pid, bool Paused);
    private readonly LibraryStore store = new(Database);
    private readonly object gate = new();
    private WebApplication? app;
    private SqliteConnection db = null!;
    private FileStream? ownership;
    private System.Threading.Timer? timer;
    private long nextCheck = Now + 30000;
    public event Action? Exit;
    private JsonObject settings = new();
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private static readonly object Ok = new { ok = true };
    private static JsonObject Load(string path) => File.Exists(path) ? JsonNode.Parse(File.ReadAllText(path))!.AsObject() : new();
    private static void Save(string path, object value)
    {
        var tmp = path + "." + Guid.NewGuid().ToString("N");
        File.WriteAllText(tmp, JsonSerializer.Serialize(value));
        File.Move(tmp, path, true);
    }
    private static string Text(JsonNode? n, params string[] fields) =>
        fields.Select(key => n?[key]?.ToString().Trim()).FirstOrDefault(v => !string.IsNullOrEmpty(v)) ?? "";
    private static long Num(JsonNode? n, string field, long fallback = 0) => long.TryParse(Text(n, field), out var v) ? v : fallback;
    private static bool Flag(JsonNode? n, string key, bool fallback = false) => bool.TryParse(Text(n, key), out var v) ? v : fallback;
    private static string Required(string s) => s.Length > 0 ? s : throw new ArgumentException("缺少必要字段");
    private static JsonObject Obj(object value) => JsonSerializer.SerializeToNode(value)!.AsObject();
    private SqliteCommand Command(string sql, params object?[] values)
    {
        var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        for (var i = 0; i < values.Length; i++) cmd.Parameters.AddWithValue("$" + i, values[i] ?? DBNull.Value);
        return cmd;
    }
    private int Run(string sql, params object?[] values) { using var cmd = Command(sql, values); return cmd.ExecuteNonQuery(); }
    private List<JsonObject> Rows(string sql, params object?[] values)
    {
        using var cmd = Command(sql, values);
        using var r = cmd.ExecuteReader();
        var rows = new List<JsonObject>();
        while (r.Read())
        {
            var row = new JsonObject();
            for (int i = 0; i < r.FieldCount; i++) row[r.GetName(i)] = r.IsDBNull(i) ? null : JsonSerializer.SerializeToNode(r.GetValue(i));
            rows.Add(row);
        }
        return rows;
    }
    private JsonObject? One(string sql, params object?[] values) => Rows(sql, values).FirstOrDefault();
    private T Atomic<T>(Func<T> work)
    {
        Run("BEGIN IMMEDIATE");
        try { var value = work(); Run("COMMIT"); return value; }
        catch { Run("ROLLBACK"); throw; }
    }

    public async Task Connect()
    {
        if (port == bridge) throw new InvalidOperationException("两个服务端口必须不同");
        Directory.CreateDirectory(DataDir);
        Directory.CreateDirectory(Path.GetDirectoryName(Database)!);
        ownership = new FileStream(Database + ".owner", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        await Task.Run(() =>
        {
            store.Migrate();
            db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Database, Pooling = false }.ToString());
            db.Open();
            if (Num(One("PRAGMA user_version"), "user_version") != 7) throw new InvalidDataException("无法识别数据库版本");
            Run("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000");
            settings = Load(Path.Combine(DataDir, "config.json"));
            Reload();
        });
        var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions { Args = [], ContentRootPath = AppContext.BaseDirectory });
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(k =>
        {
            k.Listen(IPAddress.Loopback, port);
            k.Listen(IPAddress.Loopback, bridge);
            k.Limits.MaxRequestBodySize = 2 * 1024 * 1024;
        });
        app = builder.Build();
        app.UseWebSockets();
        app.Run(Handle);
        await app.StartAsync();
        timer = new System.Threading.Timer(_ =>
        {
            lock (gate)
            {
                if (db.State != System.Data.ConnectionState.Open) return;
                try
                {
                    Reconcile();
                    if (!caring && One("SELECT 1 FROM assets WHERE queued=1 LIMIT 1") != null)
                        StartCare(!dry && !Flag(settings,"paused") && Environment.GetEnvironmentVariable("MODTRACE_TEST") != "1", true);
                    if (!Flag(settings, "paused") && Now >= nextCheck)
                    {
                        nextCheck = Now + 30000;
                        Verify();
                    }
                }
                catch (Exception ex) { System.Diagnostics.Debug.WriteLine(ex); }
            }
        }, null, 500, 5000);
    }
    public Task<Status?> ReadStatus() => http.GetFromJsonAsync<Status>(new Uri(Origin, "api/status"));
    public async Task Post(string action, object data)
    {
        using var response = await http.PostAsJsonAsync(new Uri(Origin, "api/" + action), data);
        response.EnsureSuccessStatusCode();
    }
    public void Dispose()
    {
        timer?.Dispose();
        lock (gate) foreach (var socket in listeners.ToArray()) socket.Abort();
        if (app != null) Task.Run(async () => { await app.StopAsync(TimeSpan.FromSeconds(2)); await app.DisposeAsync(); }).GetAwaiter().GetResult();
        lock (gate) db?.Dispose();
        ownership?.Dispose();
        http.Dispose();
    }
}
