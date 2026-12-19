using System.Diagnostics;
using System.Net.Http.Json;

namespace ModTrace;

internal sealed class Router(int port) : IDisposable
{
    public static readonly bool Packaged = File.Exists(Path.Combine(AppContext.BaseDirectory, "runtime", "node.exe"));
#if UI_SMOKE
    public static readonly string Root = Path.GetFullPath("router");
#else
    public static readonly string Root = Packaged ? Path.Combine(AppContext.BaseDirectory, "router") : Path.GetFullPath("../../../../", AppContext.BaseDirectory);
#endif
    public static readonly string DataDir = Environment.GetEnvironmentVariable("MODTRACE_DATA_DIR") ?? (Packaged ? Path.GetFullPath("..", AppContext.BaseDirectory) + Path.DirectorySeparatorChar + "ModTraceData" : Path.Combine(Root, "data"));
    public Uri Origin { get; } = new($"http://127.0.0.1:{port}/");
    private readonly HttpClient http = new(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
    {
        Timeout = TimeSpan.FromSeconds(5)
    };
    private Process? child;
    private readonly List<string> errors = [];
    public record Status(string Product, int Pid, bool Paused);

    public async Task<Status> ReadStatus()
    {
        var status = await http.GetFromJsonAsync<Status>(new Uri(Origin, "api/status"));
        if (status?.Product != "ModTrace" || status.Pid <= 0)
            throw new InvalidOperationException($"端口 {port} 已被其他程序使用。");
        return status;
    }

    public async Task<Process> Connect()
    {
        try { return Process.GetProcessById((await ReadStatus()).Pid); }
        catch (HttpRequestException ex) when (ex.HttpRequestError == HttpRequestError.ConnectionError) { }


        var start = new ProcessStartInfo(Packaged ? Path.Combine(AppContext.BaseDirectory, "runtime", "node.exe") : "node")
        {
            WorkingDirectory = Root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardError = true,
            RedirectStandardOutput = true,
            StandardOutputEncoding = new System.Text.UTF8Encoding(false),
            StandardInputEncoding = new System.Text.UTF8Encoding(false),
            ArgumentList = { Path.Combine(Root, "server.js"), "--desktop" },
            Environment = { ["MODTRACE_PORT"] = port.ToString(), ["NODE_NO_WARNINGS"] = "1", ["MODTRACE_CORE_CHANNEL"] = CoreChannel.Prefix }
        };
        var database = Path.GetFullPath(Environment.GetEnvironmentVariable("MODTRACE_DB_PATH")
            ?? Path.Combine(DataDir, "modtrace.db"));
        start.Environment["MODTRACE_DATA_DIR"] = Path.GetFullPath(DataDir);
        start.Environment["MODTRACE_DB_PATH"] = database;
        if (Packaged)
        {
            Directory.CreateDirectory(DataDir);
            var config = Path.Combine(DataDir, "bridge.json");
            var downloads = Path.Combine(DataDir, "downloads");
            Directory.CreateDirectory(downloads);
            if (!File.Exists(config))
                File.WriteAllText(config, System.Text.Json.JsonSerializer.Serialize(new {
                    downloadDir = downloads, collectionRoot = Path.Combine(downloads, "Collections")
                }));
            start.Environment["NEXUS_BRIDGE_CONFIG"] = config;
            start.Environment["NEXUS_BRIDGE_LOG"] = Path.Combine(DataDir, "bridge.log");
            start.Environment.Remove("NEXUS_BRIDGE_COLLECTION_ROOT");
        }
        var store = new LibraryStore(database);
        await Task.Run(store.Migrate);
        child = Process.Start(start) ?? throw new InvalidOperationException("无法启动 Node.js。");
        child.ErrorDataReceived += (_, e) => {
            if (e.Data != null) lock (errors) { if (errors.Count < 12) errors.Add(e.Data); }
        };
        child.BeginErrorReadLine();
        _ = Task.Run(() => CoreChannel.Serve(child, store));
        while (!child.HasExited)
        {
            await Task.Delay(200);
            try
            {
                if ((await ReadStatus()).Pid != child.Id)
                    throw new InvalidOperationException($"端口 {port} 与其他实例冲突。");
                return child;
            }
            catch (HttpRequestException ex) when (ex.HttpRequestError == HttpRequestError.ConnectionError) { }
        }
        await child.WaitForExitAsync();
        throw new InvalidOperationException("本地服务启动失败。\n" + string.Join("\n", errors));
    }

    public async Task Post(string action, object data)
    {
        using var response = await http.PostAsJsonAsync(new Uri(Origin, "api/" + action), data);
        response.EnsureSuccessStatusCode();
    }

    public void Dispose()
    {
        child?.StandardInput.Close();
        child?.Dispose();
        http.Dispose();
    }
}
