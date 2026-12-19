using System.Diagnostics;
using System.Text.Json;

namespace ModTrace;

// The Node child alone inherits these handles. Never mirror its protocol frames to logs.
internal static class CoreChannel
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    internal static readonly string Prefix = "@modtrace/" + Guid.NewGuid().ToString("N") + "/";
    public static string Handle(string frame, bool test = false)
    {
        var id = 0;
        try
        {
            using var doc = JsonDocument.Parse(frame);
            var root = doc.RootElement;
            id = root.GetProperty("id").GetInt32();
            var input = root.GetProperty("input");
            object result = root.GetProperty("method").GetString() switch
            {
                "preflight" => DownloadPolicy.Preflight(input.Deserialize<Evidence[]>(Json)!),
                "library" => Library.Select(input),
                "idm" when !test => Idm.Launch(input.Deserialize<IdmRequest>(Json)!),
                "idm" when test => Idm.Prepare(input.Deserialize<IdmRequest>(Json)!).ArgumentList,
                _ => throw new InvalidOperationException()
            };
            return JsonSerializer.Serialize(new { id, result }, Json);
        }
        catch (Exception error)
        {
            return JsonSerializer.Serialize(new { id, error = error is ArgumentException ?
                "桌面核心拒绝无效参数" : "桌面操作失败，请检查 IDM 配置和本地目录" }, Json);
        }
    }

    public static async Task Serve(Process child, bool test = false)
    {
        try
        {
            while (await child.StandardOutput.ReadLineAsync() is { } line)
            {
                if (!line.StartsWith(Prefix, StringComparison.Ordinal)) continue;
                var reply = Handle(line[Prefix.Length..], test);
                await child.StandardInput.WriteLineAsync(reply);
                await child.StandardInput.FlushAsync();
            }
        }
        catch (Exception e) when (e is IOException or InvalidOperationException) { /* child stopped */ }
    }
}
