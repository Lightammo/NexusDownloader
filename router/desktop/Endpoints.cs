using Microsoft.AspNetCore.Http;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;

namespace ModTrace;

internal sealed partial class Router
{
    private const string Extension = "chrome-extension://hmbgeaflhfjfabnbllcbnicelnbamooh";
    private static readonly HashSet<string> ExtensionPaths = new(["/api/check-duplicate","/api/index/lookup","/api/index/note-dispatched",
        "/api/visits","/api/meta/sync","/api/tasks","/api/settings","/api/status","/api/queue/submit","/api/queue/claim","/api/queue/result",
        "/api/pair/exchange","/api/events/ws","/ping","/download","/check","/preflight","/idmHistory","/openFolder","/openConfig"]);
    private string? code;
    private long expires;
    private int attempts;
    private string PairFile => Path.Combine(DataDir, "pairing.json");
    private readonly HashSet<WebSocket> listeners = [];
    private static string Digest(string token) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token))).ToLowerInvariant();
    private bool Valid(string token)
    {
        var state = Load(PairFile);
        return token.Length == 64 && Num(state, "until") > Now && Text(state, "hash") == Digest(token);
    }
    private object Pair(string op, JsonObject body)
    {
        var info = Load(PairFile);
        if (op == "status") return new { ok = true, legacy = !File.Exists(PairFile), paired = Num(info, "until") > Now, until = Num(info, "until") };
        if (op == "issue")
        {
            code = RandomNumberGenerator.GetInt32(10000000, 100000000).ToString();
            expires = Now + 120000; attempts = 5;
            return new { ok = true, code, until = expires };
        }
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        var until = Now + 2592000000L;
        if (op == "exchange")
        {
            if (code == null || expires <= Now || attempts-- <= 0 || code != Text(body, "code")) throw new ArgumentException("配对码无效或已过期");
            Save(PairFile, new { hash = Digest(token), until });
        }
        else Save(PairFile, new { });
        code = null;
        foreach (var socket in listeners) socket.Abort();
        listeners.Clear();
        return op == "exchange" ? new { ok = true, token, until } : Ok;
    }
    private async Task Subscribe(HttpContext ctx)
    {
        using var socket = await ctx.WebSockets.AcceptWebSocketAsync();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(4));
        var data = new byte[128];
        try
        {
            var first = await socket.ReceiveAsync(new ArraySegment<byte>(data), deadline.Token);
            var token = Encoding.UTF8.GetString(data, 0, first.Count);
            if (!first.EndOfMessage || first.MessageType != WebSocketMessageType.Text || !Valid(token)) return;
            await socket.SendAsync("ready"u8.ToArray(), WebSocketMessageType.Text, true, deadline.Token);
            lock (gate) { if (!Valid(token)) return; listeners.Add(socket); }
            using var lifetime = new CancellationTokenSource(TimeSpan.FromMilliseconds(Math.Max(1, Num(Load(PairFile), "until") - Now)));
            await socket.ReceiveAsync(new ArraySegment<byte>(data), lifetime.Token);
        }
        catch (Exception e) when (e is WebSocketException or OperationCanceledException) { }
        finally { lock (gate) listeners.Remove(socket); }
    }
    private async Task Handle(HttpContext ctx)
    {
        var req = ctx.Request;
        var res = ctx.Response;
        var path = req.Path.Value ?? "";
        var origin = req.Headers.Origin.ToString();
        var host = "127.0.0.1:" + ctx.Connection.LocalPort;
        bool desktop = ctx.Connection.LocalPort == port;
        bool extension = origin == Extension || req.Headers.ContainsKey("X-ModTrace-Version");
        res.Headers.CacheControl = "no-store";
        async Task Reject(int status, string error)
        {
            res.StatusCode = status; await res.WriteAsJsonAsync(new { ok = false, error });
        }
        try
        {
            if (req.Host.Value != host || desktop != path.StartsWith("/api/", StringComparison.Ordinal) ||
               (origin != "" && origin != Extension && !(desktop && origin == "http://" + host)) ||
               (!extension && req.Headers["Sec-Fetch-Site"].ToString() is "cross-site" or "same-site") ||
               (extension && (!ExtensionPaths.Contains(path) || req.Method == "DELETE")))
            {
                await Reject(403, "来源或操作未获允许"); return;
            }
            if (origin == Extension)
            {
                res.Headers.AccessControlAllowOrigin = origin;
                res.Headers.AccessControlAllowHeaders = "Content-Type, X-ModTrace-Version, X-ModTrace-Token";
                res.Headers.AccessControlAllowMethods = "GET, POST, OPTIONS";
                res.Headers["Access-Control-Allow-Private-Network"] = "true";
            }
            if (req.Method == "OPTIONS") { res.StatusCode = 204; return; }
            if (path == "/api/events/ws" && origin == Extension && ctx.WebSockets.IsWebSocketRequest) { await Subscribe(ctx); return; }
            if (path == "/api/pair/exchange")
            {
                if (origin != Extension) { await Reject(403, "请从扩展配对"); return; }
            }
            else if (extension && File.Exists(PairFile) && !Valid(req.Headers["X-ModTrace-Token"].ToString()))
            {
                await Reject(401, "请重新配对扩展"); return;
            }
            var body = new JsonObject();
            if (req.Method is "POST" or "DELETE" && req.ContentLength != 0)
            {
                if (!req.HasJsonContentType()) { await Reject(415, "需要 JSON 请求"); return; }
                body = await req.ReadFromJsonAsync<JsonObject>() ?? new();
            }
            if (req.Method == "GET" && path.StartsWith("/api/meta/image/"))
            {
                var file = Path.GetFileName(path);
                if (!Regex.IsMatch(file, @"^[\w-]+\.(jpg|png|webp|jpeg)$")) { await Reject(404, "无图片"); return; }
                var cached = new FileInfo(Path.Combine(DataDir, "meta", file));
                if (!cached.Exists || cached.LinkTarget != null) { await Reject(404, "无图片"); return; }
                res.Headers.CacheControl = "private, max-age=3600";
                res.Headers.XContentTypeOptions = "nosniff";
                res.ContentType = "image/" + Path.GetExtension(file)[1..].Replace("jpg", "jpeg");
                await res.SendFileAsync(Path.Combine(DataDir, "meta", file)); return;
            }
            object result;
            if (req.Method=="POST" && path=="/api/index/compare-local")
                result=await CompareLocal(body,ctx.RequestAborted);
            else if (req.Method == "POST" && path is "/api/collections/import-url" or "/api/index/identify" or "/api/index/identify-loose" or "/api/index/check-size" or "/api/meta/enrich")
                result = await Online(path, body);
            else lock (gate) result = Route(req.Method + " " + path, body, req.Query);
            await res.WriteAsJsonAsync(result);
            if (path == "/api/exit" && req.Method == "POST")
            {
                await res.CompleteAsync();
                Exit?.Invoke();
            }
        }
        catch (Exception e) when (!res.HasStarted)
        {
            if (Environment.GetEnvironmentVariable("MODTRACE_TEST") == "1")
                File.AppendAllText(Path.Combine(DataDir, "test-error.log"), path + " " + e.GetType() + " " + e.StackTrace + Environment.NewLine);
            await Reject(e is KeyNotFoundException ? 404 : 400, e is ArgumentException or InvalidOperationException ? e.Message : "操作失败，请检查参数、目录或数据库");
        }
    }
    private object Route(string route, JsonObject b, IQueryCollection q)
    {
        string? game = q.ContainsKey("game") ? q["game"].ToString() switch { "_none_" => "", var g => g.ToLowerInvariant() } : null;
        var status = q["status"].ToString();
        switch (route)
        {
            case "GET /api/status":
                return new
                {
                    ok = true,
                    product = "ModTrace",
                    version = Packaged ? ("2.0.0-" + File.ReadAllText(Path.Combine(Root, "portable.flag"))) : "2.0.0-dev",
                    pid = Environment.ProcessId,
                    desktopCore = true,
                    bridgeMode = "integrated",
                    bridge = true,
                    paused = Flag(settings, "paused"),
                    browseTracking = Flag(settings, "browseTracking", true),
                    issues = Num(One("SELECT count(*) n FROM assets WHERE decision IN ('unknown','candidate')"), "n"),
                    indexCount = Num(One("SELECT count(*) n FROM file_index"), "n"),
                    taskCount = Num(One("SELECT count(*) n FROM file_tasks"), "n")
                };
            case "POST /api/pause":
            case "POST /api/settings":
                var key = route.EndsWith("pause") ? "paused" : "browseTracking";
                settings[key] = Flag(b, key); Save(Path.Combine(DataDir, "config.json"), settings); return Ok;
            case "POST /api/exit": return Ok;
            case "GET /api/events": return new { ok = true, events = Array.Empty<object>() };
            case "GET /api/pair/status":
            case "POST /api/pair/issue":
            case "POST /api/pair/exchange":
            case "POST /api/pair/revoke":
                return Pair(route.Split('/')[^1], b);
            case "GET /api/tasks": return new { ok = true, tasks = store.Tasks(JsonSerializer.SerializeToElement(new { game, status = status == "" ? null : status })) };
            case "GET /api/tasks/stats": return new { ok = true, games = store.Stats() };
            case "GET /api/queue": return store.Queue();
            case "POST /api/queue/submit":
            case "POST /api/queue/control":
                var result = Atomic(() => QueueAction(route, b));
                foreach (var socket in listeners.ToArray())
                {
                    try { socket.SendAsync("queue"u8.ToArray(), WebSocketMessageType.Text, true, CancellationToken.None).Wait(200); }
                    catch { socket.Abort(); listeners.Remove(socket); }
                }
                return result;
            case "POST /api/queue/claim": return Atomic(Claim);
            case "POST /api/queue/result": return Resolve(b);
            case "POST /api/tasks/control": case "POST /api/tasks": return Atomic(() => TaskAction(route, b));
            case "POST /download": return Dispatch(b);
            case "GET /ping":
            case "POST /check":
            case "POST /preflight":
            case "POST /openFolder":
            case "POST /openConfig":
            case "POST /idmHistory":
                return Bridge(route, b);
            case "GET /api/visits": return new { ok = true, visits = store.Visits(long.TryParse(q["from"], out var from) ? from : 0, long.TryParse(q["to"], out var to) ? to : Now + 60000) };
            default: return LibraryAction(route, b, q, game);
        }
    }
}
