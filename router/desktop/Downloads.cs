using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace ModTrace;

internal sealed partial class Router
{
    private readonly string configPath = Environment.GetEnvironmentVariable("NEXUS_BRIDGE_CONFIG") ??
        (Packaged ? Path.Combine(DataDir, "bridge.json") : Path.GetFullPath("../native-host/config.json", Root));
    private string downloads = "", collections = "", idm = "";
    private bool dry, silent;
    private string[] hosts = [];
    private void Reload()
    {
        var defaults = Packaged ? Path.Combine(DataDir, "downloads") : Path.GetFullPath("../downloads", Root);
        if (!File.Exists(configPath))
        {
            Directory.CreateDirectory(Path.GetDirectoryName(configPath)!);
            Save(configPath, new { downloadDir = defaults, collectionRoot = Path.Combine(defaults, "Collections") });
        }
        var config = Load(configPath);
        string Option(string field, string fallback) => Text(config, field) is { Length: > 0 } value ? value : fallback;
        downloads = Path.GetFullPath(Option("downloadDir", defaults));
        collections = Path.GetFullPath(Environment.GetEnvironmentVariable("NEXUS_BRIDGE_COLLECTION_ROOT") is { Length: > 0 } root ? root : Option("collectionRoot", Path.Combine(downloads, "Collections")));
        idm = Option("idmPath", Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Internet Download Manager", "IDMan.exe"));
        dry = Flag(config, "dryRun") || Environment.GetEnvironmentVariable("NEXUS_BRIDGE_DRY_RUN") == "1";
        silent = Flag(config, "silent", true);
        hosts = config["allowedHosts"]?.Deserialize<string[]>() ?? ["nexusmods.com", "nexus-cdn.com"];
    }
    private static string Clean(string raw, int max = 180)
    {
        var name = Regex.Replace(Regex.Replace(raw, @"[\x00-\x1f<>:""/\\|?*]", "_"), @"\s+", " ").Trim(' ', '.');
        if (Regex.IsMatch(name, @"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)", RegexOptions.IgnoreCase)) name = "_" + name;
        if (name.Length > max)
        {
            var ext = Path.GetExtension(name);
            if (ext.Length > 10 || ext.Length >= max) ext = "";
            name = name[..(max - ext.Length)].TrimEnd(' ', '.') + ext;
        }
        return name.Length == 0 ? "_" : name;
    }
    private string ResolveDir(string subdir)
    {
        if (subdir == "") return downloads;
        var parts = subdir.Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length is 0 or > 3 || Path.IsPathRooted(subdir) || subdir.Contains("..") || subdir.Length > 220 || parts.Any(x => Clean(x, 120) != x)) throw new ArgumentException("无效的合集目录");
        var dir = collections;
        foreach (var part in parts)
        {
            dir = Path.Combine(dir, part);
            if (new DirectoryInfo(dir).LinkTarget != null) throw new ArgumentException("合集路径不能指向目录链接");
        }
        return dir;
    }
    private static object OpenFolder(string dir)
    {
        if (!Directory.Exists(dir)) throw new ArgumentException("目录不存在");
        Process.Start(new ProcessStartInfo("explorer.exe") { UseShellExecute = false, ArgumentList = { dir } })?.Dispose();
        return new { ok = true, dir };
    }
    private static IEnumerable<JsonObject> RegistryHistory()
    {
        using var root = Registry.CurrentUser.OpenSubKey(@"Software\DownloadManager");
        if (root == null) yield break;
        foreach (var id in root.GetSubKeyNames().Where(s => long.TryParse(s, out _)))
        {
            using var entry = root.OpenSubKey(id);
            string Get(string key) => entry?.GetValue(key)?.ToString()?.Trim() ?? "";
            if (!Uri.TryCreate(Get("Url0"), UriKind.Absolute, out var uri) || uri.UserInfo != "" || !uri.Host.EndsWith(".nexusmods.com") && !uri.Host.EndsWith(".nexus-cdn.com")) continue;
            yield return Obj(new
            {
                id,
                url = uri.GetLeftPart(UriPartial.Path),
                host = uri.Host,
                path = Get("Path"),
                fileName = Get("FileName").Split('?')[0],
                finalName = Get("FR_FNCD"),
                status = Get("Status"),
                dateAdded = Get("dateAdded"),
                source = "registry"
            });
        }
    }
    private JsonObject? Active(JsonNode item, string target) => One("""
        SELECT id FROM download_attempts WHERE status IN ('starting','dispatched') AND
        ((target=$3 COLLATE NOCASE AND $3<>'') OR ($0<>'' AND $1<>'' AND $2<>'' AND game_domain=$0 AND mod_id=$1 AND file_id=$2)) LIMIT 1
        """, Game(item), Mod(item), FileId(item), target);
    private bool Indexed(JsonNode b)
    {
        if (Game(b) == "" || Mod(b) == "" || FileId(b) == "") return false;
        var row = One("SELECT path FROM file_index WHERE " + Key + " AND status='present'", Game(b), Mod(b), FileId(b));
        var file = Text(row, "path");
        var asset = One("SELECT * FROM assets WHERE path=$0",file);
        if (asset != null && (!Known(asset) || Identity(asset)!=Identity(b) ||
            Text(asset,"stamp")!="" && (!File.Exists(file) || new FileInfo(file).LinkTarget!=null || Stamp(file)!=Text(asset,"stamp")))) return false;
        return File.Exists(file) && new FileInfo(file).Length is var size && size > 0 && (Num(b, "exactBytes") == 0 || size == Num(b, "exactBytes"));
    }
    private object Bridge(string route, JsonObject b)
    {
        if (route == "GET /ping")
        {
            Reload();
            return new
            {
                ok = true,
                bridge = "2.0.0-preview",
                integrated = true,
                desktopQueue = true,
                pid = Environment.ProcessId,
                idmPath = idm,
                idmExists = File.Exists(idm),
                downloadDir = downloads,
                collectionRoot = collections,
                configPath,
                dryRun = dry,
                silent,
                allowAnyHost = false
            };
        }
        if (route == "POST /idmHistory") return new { ok = true, records = History().ToArray() };
        if (route == "POST /openConfig")
        {
            Process.Start(new ProcessStartInfo("notepad.exe") { UseShellExecute = false, ArgumentList = { configPath } })?.Dispose();
            return Ok;
        }
        var dir = ResolveDir(Text(b, "subdir"));
        if (route == "POST /openFolder") { Directory.CreateDirectory(dir); return OpenFolder(dir); }
        if (route == "POST /check")
        {
            var files = new Dictionary<string, object>();
            foreach (var name in (b["names"]?.AsArray() ?? []).Take(5000))
            {
                var key = Clean(name!.ToString());
                var file = new FileInfo(Path.Combine(dir, key));
                var pending = One("SELECT 1 FROM download_attempts WHERE target=$0 COLLATE NOCASE AND stage<>'' AND status IN ('starting','dispatched')", file.FullName) != null;
                files[key] = file.Exists && !pending ? new { exists = true, size = file.Length, mtimeMs = new DateTimeOffset(file.LastWriteTimeUtc).ToUnixTimeMilliseconds() } : new { exists = false, pending };
            }
            return new { ok = true, files, dir, exists = Directory.Exists(dir) };
        }
        var evidence = (b["items"]?.AsArray() ?? []).OfType<JsonObject>().Take(5000).Select(item =>
        {
            var file = new FileInfo(Path.Combine(dir, Clean(Filename(item))));
            return new Evidence(Text(item, "key"), file.Exists ? file.Length : null, Num(item, "exactBytes"), Indexed(item), Active(item, file.FullName) != null);
        });
        var result = Obj(DownloadPolicy.Preflight(evidence.ToArray()));
        result["ok"] = true; result["dir"] = dir; return result;
    }
    private static string Stamp(string path)
    {
        var f = new FileInfo(path);
        if (!f.Exists || f.LinkTarget != null) throw new ArgumentException("文件状态异常");
        return $"{f.Length}:{f.CreationTimeUtc.Ticks}:{f.LastWriteTimeUtc.Ticks}";
    }
    private object Dispatch(JsonObject item, long job = 0)
    {
        var url = Text(item, "url");
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme is not ("https" or "http") || uri.UserInfo != "" ||
           !hosts.Any(h => h.Length > 0 && (uri.IdnHost == h || uri.IdnHost.EndsWith("." + h, StringComparison.OrdinalIgnoreCase)))) throw new ArgumentException("无效下载来源");
        var filename = Filename(item);
        if (filename == "") filename = Uri.UnescapeDataString(Path.GetFileName(uri.AbsolutePath));
        filename = Clean(Required(filename));
        item["filename"] = filename;
        var dir = ResolveDir(Text(item, "subdir"));
        var target = Path.Combine(dir, filename);
        var id = "dl_" + Guid.NewGuid().ToString("N");
        var expected = Num(item, "exactBytes");
        var exists = File.Exists(target);
        var replace = Text(item, "onExisting") == "replace";
        var game = Game(item); var mod = Mod(item); var file = FileId(item);
        // Keep incomplete identities as hints, never persist arbitrary URL-like values.
        if (!Regex.IsMatch(game,"^[a-z0-9_-]{2,64}$")) game="";
        if (!Regex.IsMatch(mod,"^[1-9][0-9]{0,15}$")) mod="";
        if (!Regex.IsMatch(file,"^[1-9][0-9]{0,15}$")) file="";
        if (exists && !replace)
        {
            if (expected > 0 && new FileInfo(target).Length != expected) throw new ArgumentException("同名文件大小冲突，已保留原文件");
            return new { ok = true, id, filename, dir, skipped = "disk" };
        }
        if (dry) return new { ok = true, id, filename, dir, dryRun = true };
        if (exists && expected <= 0) throw new ArgumentException("覆盖需要精确字节数");
        if (!replace && Indexed(item)) return new { ok = true, filename, dir, skipped = "index" };
        var state = Text(One("SELECT status FROM file_tasks WHERE " + Key, game, mod, file), "status");
        if (state is "paused" or "cancelled") return new { ok = true, filename, dir, skipped = state };
        if (Active(item, target) is { } active) return new { ok = true, id = Text(active, "id"), filename, dir, skipped = "active" };
        if (!File.Exists(idm)) throw new ArgumentException("未找到 IDM");
        Directory.CreateDirectory(dir);
        var stage = exists ? Path.Combine(dir, ".modtrace-" + id + ".part") : "";
        var original = exists ? Stamp(target) : "";
        Atomic(() =>
        {
            Run("""
                INSERT INTO download_attempts(id,game_domain,mod_id,file_id,target,status,created_at,updated_at,stage,original,expected)
                VALUES($0,$1,$2,$3,$4,'starting',$5,$5,$6,$7,$8)
                """, id, game, mod, file, target, Now, stage, original, expected);
            Run("UPDATE download_attempts SET source=$1,page=$2,collection_id=$3,revision=$4,decision=$5 WHERE id=$0",
                id, Text(item,"source") is "queue" or "collection" or "browser" or "extension" or "manual" or "page-click" ? Text(item,"source") : "bridge",
                Page(item), CleanTag(item), Num(item,"revision"), Trusted(item) ? "confirmed" : "unknown");
            if (job != 0 && Run("UPDATE queue_jobs SET state='sent',lease='',attempt_id=$1 WHERE id=$0 AND state='resolving'", job, id) != 1) throw new ArgumentException("租约过期");
            return true;
        });
        int pid;
        try { pid = Idm.Launch(new(idm, url, dir, filename, silent, exists, stage, id)); }
        catch { Finish(id, "failed", "无法启动 IDM"); throw; }
        var recorded = Trusted(item);
        Atomic(() =>
        {
            Run("UPDATE download_attempts SET status='dispatched',updated_at=$1 WHERE id=$0", id, Now);
            if (recorded) Upsert(item, "pending");
            return true;
        });
        return new { ok = true, id, pid, filename, dir, recorded, staged = exists };
    }
    private void Finish(string id, string status, string error = "")
    {
        if (status is "failed" or "expired")
        {
            var row = One("SELECT * FROM download_attempts WHERE id=$0", id);
            Run("UPDATE file_tasks SET status='failed',last_error=$3,updated_at=$4 WHERE " + Key + " AND status<>'completed'", Game(row), Mod(row), FileId(row), error, Now);
            Run("UPDATE file_index SET status=$3 WHERE " + Key + " AND status='pending'", Game(row), Mod(row), FileId(row), Text(row, "stage") != "" && File.Exists(Text(row, "target")) ? "present" : "missing");
        }
        Run("UPDATE download_attempts SET status=$1,error=$2,updated_at=$3 WHERE id=$0", id, status, error, Now);
        foreach (var j in Rows("SELECT id FROM queue_jobs WHERE attempt_id=$0 AND state='sent'", id))
            SetJob(Num(j, "id"), status == "landed" ? "completed" : "failed", error);
    }
    private void Reconcile()
    {
        foreach (var row in Rows("SELECT * FROM download_attempts WHERE status IN ('starting','dispatched')"))
        {
            var target = Text(row, "target"); var stage = Text(row, "stage"); var id = Text(row, "id");
            var expected = Num(row, "expected");
            if (target == "")
            {
                if (Now - Num(row, "created_at") > 7200000) Finish(id, "expired", "缺少目标路径");
                continue;
            }
            var file = new FileInfo(stage == "" ? target : stage);
            try
            {
                if (!file.Exists || file.Length == 0 || file.Length < expected)
                {
                    if (Now - Num(row, "created_at") > 7200000) Finish(id, "expired", "超时未落盘");
                    continue;
                }
                if (file.LinkTarget != null || expected > 0 && file.Length != expected) throw new ArgumentException("文件大小或类型异常");
                if (stage == "" && expected <= 0)
                {
                    var mark = Stamp(target);
                    if (mark != Text(row,"probe")) { Run("UPDATE download_attempts SET probe=$1,probed_at=$2 WHERE id=$0",id,mark,Now); continue; }
                    if (Now - Num(row,"probed_at") < 2000) continue;
                    using var check = File.Open(target, FileMode.Open, FileAccess.Read, FileShare.Read);
                }
                if (stage != "")
                {
                    if (stage != Path.Combine(Path.GetDirectoryName(target)!, ".modtrace-" + id + ".part") || expected <= 0 || Stamp(target) != Text(row, "original")) throw new ArgumentException("原文件已变化，已保留暂存文件");
                    var probe = Stamp(stage);
                    if (probe != Text(row, "probe")) { Run("UPDATE download_attempts SET probe=$1,probed_at=$2 WHERE id=$0", id, probe, Now); continue; }
                    if (Now - Num(row, "probed_at") < 2000) continue;
                    var backup = target + "." + id + ".bak";
                    if (File.Exists(backup)) throw new ArgumentException("备份已存在");
                    if (Stamp(stage) != probe || Stamp(target) != Text(row, "original")) throw new ArgumentException("文件状态已变化");
                    File.Replace(stage, target, backup);
                }
                Atomic(() =>
                {
                    row["filename"] = Path.GetFileName(target); row["path"] = target; row["size"] = file.Length;
                    row["modPage"] = Text(row,"page");
                    Observe(target, row);
                    if (Trusted(row))
                    {
                        Upsert(row, "present");
                        var tag = Text(row,"collection_id");
                        if (tag != "") TaskRow(row, Game(row), "completed", tag);
                    }
                    Finish(id, "landed"); return true;
                });
            }
            catch (ArgumentException ex) { Finish(id, "failed", ex.Message); }
            catch (IOException) { if (Now - Num(row, "created_at") > 7200000) Finish(id, "failed", "文件访问失败"); }
        }
    }
}
