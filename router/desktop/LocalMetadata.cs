using System.Diagnostics;
using System.IO.Compression;
using System.Text;

namespace ModTrace;

internal sealed partial class Router
{
    private static byte[] ReadLimited(Stream input, int max)
    {
        using var data = new MemoryStream();
        var buffer = new byte[16384];
        int read;
        while ((read = input.Read(buffer)) > 0)
        {
            if (data.Length + read > max) throw new InvalidDataException("Entry too large");
            data.Write(buffer, 0, read);
        }
        return data.ToArray();
    }

    private static byte[] SevenZip(string archive, string? entry, int limit)
    {
        var exe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "7-Zip", "7z.exe");
        if (!File.Exists(exe)) throw new FileNotFoundException("未找到 7-Zip");
        var start = new ProcessStartInfo(exe)
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            ArgumentList = { entry == null ? "l" : "x", "-sccUTF-8", "-spd", "-y", "-p-", "-bse0" }
        };
        if (entry == null) { start.ArgumentList.Add("-slt"); start.ArgumentList.Add("-ba"); }
        else start.ArgumentList.Add("-so");
        start.ArgumentList.Add("--");
        start.ArgumentList.Add(archive);
        if (entry != null) start.ArgumentList.Add(entry);
        using var process = Process.Start(start) ?? throw new IOException("7-Zip 启动失败");
        process.StandardInput.Close();
        process.BeginErrorReadLine();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        void Stop() { try { if (!process.HasExited) process.Kill(); } catch (InvalidOperationException) { } }
        using var registration = timeout.Token.Register(Stop);
        try
        {
            var bytes = ReadLimited(process.StandardOutput.BaseStream, limit);
            process.WaitForExit();
            if (process.ExitCode != 0) throw new InvalidDataException("无法读取压缩包");
            return bytes;
        }
        finally { Stop(); }
    }

    private static (string Text, string Ext, byte[]? Cover) InspectArchive(string path)
    {
        using var zip = Path.GetExtension(path).Equals(".zip", StringComparison.OrdinalIgnoreCase) ? ZipFile.OpenRead(path) : null;
        var entries = new Dictionary<string,long>();
        if (zip != null)
        {
            foreach (var e in zip.Entries) entries.TryAdd(e.FullName, e.Length);
        }
        else
        {
            var listing = Encoding.UTF8.GetString(SevenZip(path, null, 8 * 1024 * 1024));
            foreach (var part in Regex.Split(listing, @"\r?\n\r?\n"))
            {
                var name = Regex.Match(part, @"(?m)^Path = ([^\r\n]+)").Groups[1].Value;
                var size = Regex.Match(part, @"(?m)^Size = (\d+)").Groups[1].Value;
                if (name != "" && long.TryParse(size, out var bytes)) entries.TryAdd(name, bytes);
            }
        }
        byte[] Read(string name, int max)
        {
            if (zip == null) return SevenZip(path, name, max);
            using var stream = zip.GetEntry(name)!.Open();
            return ReadLimited(stream, max);
        }
        var candidates = entries.Where(e => e.Value is > 0 and <= 262144)
            .Where(e => Regex.IsMatch(Path.GetFileName(e.Key), @"^(modinfo\.ini|info\.xml|readme[^.]*\.(md|txt))$", RegexOptions.IgnoreCase))
            .OrderBy(e => !e.Key.EndsWith(".ini", StringComparison.OrdinalIgnoreCase)).ThenBy(e => e.Key.Length).Take(3);
        var text = new StringBuilder();
        foreach (var item in candidates)
        {
            using var reader = new StreamReader(new MemoryStream(Read(item.Key, 262144)), Encoding.UTF8, true);
            text.AppendLine(reader.ReadToEnd());
        }
        var cover = entries.Where(e => e.Value is > 0 and <= 4000000 && Regex.IsMatch(e.Key, @"\.(png|jpe?g|webp)$", RegexOptions.IgnoreCase))
            .OrderByDescending(e => Regex.IsMatch(e.Key, "cover|preview|splash|thumbnail|banner|screenshot|pic", RegexOptions.IgnoreCase))
            .ThenByDescending(e => e.Value).FirstOrDefault();
        return cover.Key == null ? (text.ToString(), "", null) :
            (text.ToString(), Path.GetExtension(cover.Key).ToLowerInvariant(), Read(cover.Key, 4000000));
    }

    private static string ReadHistoryFile(string path, int max)
    {
        try
        {
            using var input = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            var bytes = new byte[Math.Min(input.Length, max)];
            var n = input.ReadAtLeast(bytes, bytes.Length, false);
            using var reader = new StreamReader(new MemoryStream(bytes, 0, n), Encoding.UTF8, true);
            return reader.ReadToEnd();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return ""; }
    }

    private static IEnumerable<JsonObject> History()
    {
        var test = Environment.GetEnvironmentVariable("MODTRACE_TEST") == "1";
        var root = test ? Path.Combine(DataDir, "fixture-idm") :
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "IDM");
        var seen = new HashSet<string>();
        if (!test) foreach (var record in RegistryHistory())
            if (seen.Add(Text(record, "url"))) yield return record;
        var logs = Path.Combine(root, "DwnlData");
        var files = Directory.Exists(logs) ? Directory.EnumerateFiles(logs, "*.log", new EnumerationOptions
        {
            MaxRecursionDepth = 2, RecurseSubdirectories = true, IgnoreInaccessible = true,
            AttributesToSkip = FileAttributes.ReparsePoint
        }).Take(400) : Enumerable.Empty<string>();
        foreach (var file in files.Append(Path.Combine(root, "UrlHistory.txt")))
        {
            bool log = file.EndsWith(".log", StringComparison.OrdinalIgnoreCase);
            var text = ReadHistoryFile(file, log ? 16384 : 524288);
            var finalName = Regex.Match(text, @"(?im)Content-Disposition:[^\r\n]*?filename\s*=\s*""([^""]+)""").Groups[1].Value;
            foreach (var raw in log ? new[] { Regex.Match(text, @"(?im)^Url\s+(\S+)").Groups[1].Value } : text.Split('\n'))
            {
                if (!Uri.TryCreate(raw.Trim(), UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https") ||
                    uri.UserInfo != "" || !(uri.Host.EndsWith(".nexusmods.com") || uri.Host.EndsWith(".nexus-cdn.com"))) continue;
                var url = uri.GetLeftPart(UriPartial.Path);
                if (seen.Add(url)) yield return Obj(new { url, finalName, fileName = Path.GetFileName(uri.LocalPath), source = log ? "log" : "urlhistory" });
            }
        }
    }
}
