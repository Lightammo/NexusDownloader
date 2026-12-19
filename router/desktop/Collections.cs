using System.Runtime.InteropServices;
namespace ModTrace;
internal sealed partial class Router
{
    private List<JsonObject> Collections() => Rows("""
        SELECT m.*, (SELECT count(*) FROM collection_files f WHERE f.collection_id=m.id) total,'manifest' source FROM collection_meta m
        UNION ALL SELECT collection_id, '',collection_id,'','',0,'',0,0,'',max(added_at),count(*),'folder'
        FROM collection_file_links WHERE collection_id NOT IN (SELECT id FROM collection_meta) GROUP BY collection_id
        ORDER BY updated_at DESC
        """);
    private object Manifest(JsonObject b)
    {
        var meta = b["collection"] ?? b;
        var game = Game(meta);
        var id = Text(meta, "slug") != "" ? Folder(meta) : Required(Text(meta, "id", "collectionId", "name"));
        var items = b["items"] as JsonArray ?? b["files"] as JsonArray ?? throw new ArgumentException("缺少合集文件列表");
        if (items.Count == 0) throw new ArgumentException("合集文件列表为空");
        Run("""
            INSERT INTO collection_meta(id,slug,name,game_id,game_domain,revision,revision_id,mod_count,total_size,page_url,updated_at)
            VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name,revision=excluded.revision,revision_id=excluded.revision_id,
              mod_count=excluded.mod_count,total_size=excluded.total_size,updated_at=excluded.updated_at
            """, id, Text(meta, "slug"), Text(meta, "name"), Text(meta, "gameId"), game, Num(meta, "revision"), Text(meta, "revisionId"), items.Count, Num(meta, "totalSize"), Text(meta, "pageUrl"), Now);
        Run("DELETE FROM collection_files WHERE collection_id=$0", id);
        foreach (var item in items)
        {
            var mod = Required(Mod(item)); var file = Required(FileId(item));
            var domain = Game(item) == "" ? game : Game(item);
            var name = Filename(item); var size = Num(item, "exactBytes", Num(item, "sizeInBytes", Num(item, "sizeBytes", Num(item, "size"))));
            var match = One("SELECT * FROM file_index WHERE " + Key, domain, mod, file);
            if (match == null && name != "")
            {
                var candidates = Rows("SELECT * FROM file_index WHERE filename=$0 COLLATE NOCASE AND (game_domain='' OR game_domain=$1) AND ($2=0 OR size=$2)", name, domain, size);
                if (candidates.Count == 1) match = candidates[0];
            }
            Run("""
                INSERT OR REPLACE INTO collection_files(collection_id,collection_name,mod_id,file_id,filename,version,mod_name,updated_at,
                  game_id,game_domain,author,size_bytes,page_url,local_mod_id,local_file_id)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
                """, id, Text(meta, "name"), mod, file, name, Text(item, "version"), Text(item, "modName", "name"), Now, Text(meta, "gameId"), domain,
                Text(item, "author"), size, Text(item, "pageUrl"), Mod(match), FileId(match));
            Run("INSERT OR IGNORE INTO collection_file_links(collection_id,game_domain,mod_id,file_id,added_at) VALUES($0,$1,$2,$3,$4)",
                id, match == null ? domain : Game(match), match == null ? mod : Mod(match), match == null ? file : FileId(match), Now);
        }
        return new { ok = true, id, collectionId = id, name = Text(meta, "name"), total = items.Count, imported = items.Count, revision = Num(meta, "revision") };
    }
    private List<JsonObject> Members(string id)
    {
        var rows = Rows("""
            SELECT f.*,i.path,i.size localSize,i.version localVersion FROM collection_files f LEFT JOIN file_index i
            ON (i.game_domain=f.game_domain OR (i.game_domain='' AND f.local_file_id<>'')) AND
            i.mod_id=coalesce(nullif(f.local_mod_id,''),f.mod_id) AND i.file_id=coalesce(nullif(f.local_file_id,''),f.file_id)
            WHERE f.collection_id=$0 ORDER BY f.rowid
            """, id);
        return rows.Count != 0 ? rows : Rows("""
            SELECT i.*,i.version localVersion,i.size localSize FROM collection_file_links l
            JOIN file_index i USING(game_domain,mod_id,file_id) WHERE l.collection_id=$0 ORDER BY l.added_at
            """, id);
    }
    private object CheckCollection(string id)
    {
        var meta = One("SELECT * FROM collection_meta WHERE id=$0", id);
        var items = Members(id);
        var missing = new List<object>(); var versionMismatch = new List<object>(); var sizeMismatch = new List<object>(); var present = new List<object>();
        foreach (var row in items)
        {
            var expectedSize = Num(row, "size_bytes"); var expectedVersion = Text(row, "version"); var localVersion = Text(row, "localVersion");
            var path = Text(row, "path"); var localSize = File.Exists(path) ? new FileInfo(path).Length : -1;
            var result = new { modId = Mod(row), fileId = FileId(row), modName = Text(row, "mod_name"), author = Text(row, "author"), fileName = Filename(row), expectedSize, localSize, expectedVersion, localVersion };
            if (localSize < 0) missing.Add(result);
            else if (expectedSize > 0 && expectedSize != localSize) sizeMismatch.Add(result);
            else if (expectedVersion != "" && localVersion != "" && expectedVersion.TrimStart('v') != localVersion.TrimStart('v')) versionMismatch.Add(result);
            else present.Add(result);
        }
        return new
        {
            ok = true,
            name = meta == null ? id : Text(meta, "name"),
            revision = Num(meta, "revision"),
            total = items.Count,
            present,
            missing,
            versionMismatch,
            sizeMismatch,
            missingCount = missing.Count,
            versionMismatchCount = versionMismatch.Count,
            sizeMismatchCount = sizeMismatch.Count
        };
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateHardLink(string link, string existing, IntPtr security);
    private string ZoneState => Path.Combine(DataDir, "native-dropzone.json");
    private object Zone(string route, JsonObject b)
    {
        var entries = Load(ZoneState)["files"]?.AsArray().OfType<JsonObject>().ToList() ?? [];
        var id = Text(b, "collectionId");
        if (route == "POST /api/dropzone/open")
        {
            var entry = entries.FirstOrDefault(e => Text(e, "collection") == id && File.Exists(Text(e, "dest")));
            return OpenFolder(Path.GetDirectoryName(Required(Text(entry, "dest")))!);
        }
        if (route == "POST /api/dropzone/clean")
        {
            var removed = 0;
            foreach (var item in entries.ToArray())
            {
                var dest = Text(item, "dest"); var source = Text(item, "source");
                if (!File.Exists(dest)) { entries.Remove(item); continue; }
                if (!File.Exists(source) || !SafeZoneFile(dest, source) || Stamp(dest) != Text(item, "stamp") || Stamp(source) != Stamp(dest)) continue;
                File.Delete(dest); entries.Remove(item); removed++;
            }
            Save(ZoneState, new { files = entries });
            return new { ok = true, removed, files = entries };
        }
        if (route != "POST /api/dropzone/prepare") return new { ok = true, files = entries, done = entries.Count, total = entries.Count, percent = 100 };
        var files = new List<object>(); int ready = 0, missing = 0;
        foreach (var row in Members(Required(id)))
        {
            var source = Text(row, "path");
            if (!File.Exists(source)) { missing++; files.Add(new { source, filename = Filename(row), status = "missing", collection = id }); continue; }
            var dir = Path.Combine(Path.GetPathRoot(source)!, "ModTrace_Dropzone", Clean(id, 100));
            var prior = entries.FirstOrDefault(e => Text(e, "source") == source && Text(e, "collection") == id);
            var number = entries.Count(e => Text(e, "collection") == id) + 1;
            var dest = prior == null ? Path.Combine(dir, $"{number:D4} - {Path.GetFileName(source)}") : Text(prior, "dest");
            if (!SafeZoneFile(dest, source)) throw new ArgumentException("临时路径无效");
            Directory.CreateDirectory(dir);
            var existing = entries.FirstOrDefault(e => Text(e, "dest") == dest && Text(e, "source") == source);
            if (existing != null && File.Exists(dest) && Stamp(dest) == Text(existing, "stamp")) { ready++; files.Add(existing); continue; }
            if (!CreateHardLink(dest, source, IntPtr.Zero)) { files.Add(new { source, dest, status = "failed", message = "无法创建硬链接或目标已存在", collection = id }); continue; }
            var entry = Obj(new { source, dest, collection = id, method = "hardlink", status = "ready", stamp = Stamp(dest) });
            entries.Add(entry); files.Add(entry); ready++;
            Save(ZoneState, new { files = entries });
        }
        return new { ok = true, files, prepared = ready, expected = files.Count, counts = new { ready, missing }, orderHint = "仅创建临时硬链接，请勿编辑归档" };
    }
    private static bool SafeZoneFile(string dest, string source)
    {
        var root = Path.Combine(Path.GetPathRoot(source)!, "ModTrace_Dropzone");
        var parent = new DirectoryInfo(Path.GetDirectoryName(dest)!);
        return parent.Parent?.FullName == root && parent.LinkTarget == null && parent.Parent.LinkTarget == null &&
            !Path.GetFullPath(source).StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) &&
            Regex.Replace(Path.GetFileName(dest), @"^\d{4,} - ", "") == Path.GetFileName(source) && Archive(source);
    }
}
