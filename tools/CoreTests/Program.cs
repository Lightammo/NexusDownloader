using ModTrace;
using System.Diagnostics;
using System.Text;

// Same inherited pipes as the desktop. The test handler never starts IDM.
var start = new ProcessStartInfo("node")
{
    UseShellExecute = false, CreateNoWindow = true,
    RedirectStandardInput = true, RedirectStandardOutput = true,
    StandardOutputEncoding = new UTF8Encoding(false), StandardInputEncoding = new UTF8Encoding(false),
    ArgumentList = { "tools/test-desktop-core.js" },
    Environment = { ["MODTRACE_CORE_CHANNEL"] = CoreChannel.Prefix }
};
if (args.Length > 0) start.ArgumentList.Add(args[0]);
var temp = Path.GetFullPath(Path.Combine("tmp", "core-" + Guid.NewGuid().ToString("N")));
Directory.CreateDirectory(temp);
var path = Path.Combine(temp, "modtrace.db");
start.Environment["MODTRACE_DB_PATH"] = path;
start.Environment["MODTRACE_DATA_DIR"] = temp;
try
{
    var native = new LibraryStore(Path.Combine(temp, "native.db"));
    if (args.Length > 0) File.Copy(Path.Combine(args[0], "modtrace.db"), Path.Combine(temp, "native.db"));
    native.Migrate();
    native.Migrate();
    _ = native.Index();
    _ = native.Queue();
    if (args.Length > 0 && Directory.GetFiles(temp, "*.bak").Length != 1)
        throw new InvalidDataException("Expected exactly one backup");
    using var child = Process.Start(start)!;
    await CoreChannel.Serve(child, new LibraryStore(path), test: true);
    await child.WaitForExitAsync();
    return child.ExitCode;
}
finally { Directory.Delete(temp, recursive: true); }
