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
using var child = Process.Start(start)!;
await CoreChannel.Serve(child, test: true);
await child.WaitForExitAsync();
return child.ExitCode;
