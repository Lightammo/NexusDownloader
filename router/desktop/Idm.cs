using System.Diagnostics;

namespace ModTrace;

internal record IdmRequest(string Executable, string Url, string Directory, string Filename,
    bool Silent, bool Exists, string Stage, string Id);

internal static class Idm
{
    public static ProcessStartInfo Prepare(IdmRequest request)
    {
        if (!Path.IsPathFullyQualified(request.Executable) || !Path.IsPathFullyQualified(request.Directory) ||
            !Uri.TryCreate(request.Url, UriKind.Absolute, out var url) || url.Scheme is not ("http" or "https"))
            throw new ArgumentException("无效的 IDM 下载参数");
        var name = request.Filename;
        if (request.Exists)
        {
            name = ".modtrace-" + request.Id + ".part";
            if (request.Stage != Path.Combine(request.Directory, name))
                throw new ArgumentException("覆盖下载缺少有效的暂存文件");
        }
        if (name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || name is "." or "..")
            throw new ArgumentException("下载文件名无效");

        var start = new ProcessStartInfo(request.Executable) { UseShellExecute = false, CreateNoWindow = true };
        if (request.Silent) start.ArgumentList.Add("/n");
        foreach (var arg in new[] { "/d", request.Url, "/p", request.Directory }) start.ArgumentList.Add(arg);
        if (name.Length > 0)
        {
            start.ArgumentList.Add("/f");
            start.ArgumentList.Add(name);
        }
        return start;
    }

    public static int Launch(IdmRequest request)
    {
        using var process = Process.Start(Prepare(request)) ?? throw new InvalidOperationException();
        return process.Id;
    }
}
