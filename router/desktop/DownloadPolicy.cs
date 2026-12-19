namespace ModTrace;

internal record Evidence(string Key, long? DiskSize, long Expected, bool Indexed, bool Active);

internal static class DownloadPolicy
{
    public static object Preflight(Evidence[] items)
    {
        var counts = new Dictionary<string, int> { ["disk"] = 0, ["index"] = 0, ["active"] = 0, ["ledger"] = 0, ["idm"] = 0 };
        var statuses = new Dictionary<string, object>();
        foreach (var item in items)
        {
            var (duplicate, detail) = item switch
            {
                { DiskSize: long size } => ("disk", item.Expected > 0 && size != item.Expected ?
                    "同名文件大小冲突，请核对后再重下" : "目标目录已存在"),
                { Indexed: true } => ("index", "本地库已确认"),
                { Active: true } => ("active", "正在处理"),
                _ => ("", "")
            };
            if (duplicate.Length > 0) counts[duplicate]++;
            statuses[item.Key] = new { duplicate, detail };
        }
        return new { counts, statuses };
    }
}
