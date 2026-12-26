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
    private JsonObject Snapshot(JsonObject meta)
    {
        var id=Text(meta,"id");
        return Obj(new {
            id, name=Text(meta,"name"),slug=Text(meta,"slug"),gameDomain=Game(meta),gameId=Text(meta,"game_id"),
            revision=Num(meta,"revision"),revisionId=Text(meta,"revision_id"),totalSize=Num(meta,"total_size"),pageUrl=Page(Obj(new {page=Text(meta,"page_url")})),
            items=Rows("SELECT * FROM collection_files WHERE collection_id=$0 ORDER BY rowid",id).Select(f=>new {
                gameDomain=Game(f),modId=Mod(f),fileId=FileId(f),uri=Filename(f),modName=Text(f,"mod_name"),
                version=Text(f,"version"),author=Text(f,"author"),sizeBytes=Num(f,"size_bytes"),optional=Num(f,"optional")==1
            })
        });
    }
    private void SaveRevision(JsonObject? meta)
    {
        if (meta==null || Num(meta,"revision")<=0) return;
        Run("INSERT OR IGNORE INTO revision_history VALUES($0,$1,$2)",Text(meta,"id"),Num(meta,"revision"),Snapshot(meta).ToJsonString());
    }
    private JsonObject Historical(JsonObject b)
    {
        var row=One("SELECT manifest FROM revision_history WHERE collection_id=$0 AND revision=$1",Required(Text(b,"collectionId")),Num(b,"revision"));
        if(row==null) throw new ArgumentException("未找到历史修订");
        return JsonNode.Parse(Text(row,"manifest"))!.AsObject();
    }
    private object RestoreRevision(JsonObject b)
    {
        var manifest=Historical(b);
        manifest["previousUpdate"]=Num(b,"previousUpdate",-1);
        return Manifest(manifest);
    }
    private object Manifest(JsonObject b,bool background=false)
    {
        var meta = b["collection"] ?? b;
        var game = Game(meta);
        var id = Text(meta, "slug") != "" ? Folder(meta) : Required(Text(meta, "id", "collectionId", "name"));
        if(Text(meta,"slug")!="")
        {
            var prior=One("SELECT id FROM collection_meta WHERE slug=$0 AND game_domain=$1",Text(meta,"slug"),game);
            if(prior!=null) id=Text(prior,"id");
        }
        var old=One("SELECT * FROM collection_meta WHERE id=$0",id);
        if(old!=null && Game(old)!="" && Game(old)!=game) throw new ArgumentException("合集游戏不一致");
        if(old!=null && Num(old,"revision")>0 && (background || !b.ContainsKey("previousUpdate")))
        {
            if(background || Num(old,"revision")==Num(meta,"revision"))
                return new {ok=true,id,collectionId=id,total=Num(old,"mod_count"),revision=Num(old,"revision"),unchanged=true};
            throw new ArgumentException("已有其他修订，请先在工作台比较并确认切换");
        }
        var items = b["items"] as JsonArray ?? b["files"] as JsonArray ?? throw new ArgumentException("缺少合集文件列表");
        if (b.ContainsKey("previousUpdate") && Num(One("SELECT updated_at FROM collection_meta WHERE id=$0",id),"updated_at")!=Num(b,"previousUpdate"))
            throw new ArgumentException("本地合集已更新，请重新比较");
        if (items.Count == 0 || items.Any(x=>x is not JsonObject)) throw new ArgumentException("合集文件列表为空或不完整");
        if (old!=null && Num(old,"revision")>0 && Num(meta,"revision")<=0)
            throw new ArgumentException("需要明确的修订编号");
        if (old!=null && Num(old,"revision")!=Num(meta,"revision") &&
            One("""
                SELECT 1 FROM queue_jobs WHERE state NOT IN ('completed','cancelled','skipped','failed')
                AND json_extract(payload,'$.collectionId')=$0 LIMIT 1
                """,id)!=null)
            throw new ArgumentException("此合集仍有下载任务，请完成或取消后再切换修订");
        SaveRevision(old);
        var stamp=Math.Max(Now,Num(old,"updated_at")+1);
        if (game!="" && Text(meta,"gameName")!="" && Text(meta,"gameId")!="")
            Run("""
                INSERT INTO game_meta(game_domain,game_id,name,updated_at) VALUES($0,$1,$2,$3)
                ON CONFLICT(game_domain) DO UPDATE SET name=excluded.name,game_id=excluded.game_id,updated_at=excluded.updated_at
                WHERE game_meta.name IN ('',game_meta.game_domain) AND game_meta.game_id IN ('',excluded.game_id)
                """,game,Text(meta,"gameId"),Text(meta,"gameName"),Now);
        Run("""
            INSERT INTO collection_meta(id,slug,name,game_id,game_domain,revision,revision_id,mod_count,total_size,page_url,updated_at)
            VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name,revision=excluded.revision,revision_id=excluded.revision_id,
              mod_count=excluded.mod_count,total_size=excluded.total_size,updated_at=excluded.updated_at,page_url=excluded.page_url
            """, id, Text(meta, "slug"), Text(meta, "name"), Text(meta, "gameId"), game, Num(meta, "revision"), Text(meta, "revisionId"), items.Count, Num(meta, "totalSize"), Page(Obj(new {page=Text(meta,"pageUrl")})), stamp);
        Run("DELETE FROM collection_files WHERE collection_id=$0", id);
        foreach (var item in items)
        {
            var mod = Required(Mod(item)); var file = Required(FileId(item));
            var domain = Game(item) == "" ? game : Game(item);
            var name = Filename(item); var size = Num(item, "exactBytes", Num(item, "sizeInBytes", Num(item, "sizeBytes", Num(item, "size"))));
            var match = One("SELECT * FROM file_index WHERE " + Key, domain, mod, file);
            Run("""
                INSERT OR REPLACE INTO collection_files(collection_id,collection_name,mod_id,file_id,filename,version,mod_name,updated_at,
                  game_id,game_domain,author,size_bytes,page_url,local_mod_id,local_file_id,optional)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
                """, id, Text(meta, "name"), mod, file, name, Text(item, "version"), Text(item, "modName", "name"), Now, Text(meta, "gameId"), domain,
                Text(item, "author"), size, Text(item, "pageUrl"), Mod(match), FileId(match),Flag(item,"optional")?1:0);
            Run("INSERT OR IGNORE INTO collection_file_links(collection_id,game_domain,mod_id,file_id,added_at) VALUES($0,$1,$2,$3,$4)",
                id, match == null ? domain : Game(match), match == null ? mod : Mod(match), match == null ? file : FileId(match), Now);
        }
        SaveRevision(One("SELECT * FROM collection_meta WHERE id=$0",id));
        return new { ok = true, id, collectionId = id, name = Text(meta, "name"), total = items.Count, imported = items.Count, revision = Num(meta, "revision") };
    }
    private List<JsonObject> Members(string id)
    {
        var rows = Rows("""
            SELECT f.*,i.path,i.size localSize,i.version localVersion FROM collection_files f LEFT JOIN file_index i
            ON i.game_domain=f.game_domain AND i.mod_id=f.mod_id AND i.file_id=f.file_id
            AND NOT EXISTS(SELECT 1 FROM assets a WHERE a.path=i.path AND
              (a.decision IN ('unknown','candidate') OR (a.game_domain,a.mod_id,a.file_id)<>(i.game_domain,i.mod_id,i.file_id)))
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
        var shared = Rows("""
            SELECT game_domain,mod_id,file_id FROM collection_files
            WHERE collection_id<>$0 AND (game_domain,mod_id,file_id) IN
              (SELECT game_domain,mod_id,file_id FROM collection_files WHERE collection_id=$0)
            """,id).Select(Identity).ToHashSet();
        var active = Rows("SELECT game_domain,mod_id,file_id FROM queue_jobs WHERE state NOT IN ('completed','failed','skipped','cancelled')").Select(Identity).ToHashSet();
        long savedBytes=0;
        int sharedCount=0, pendingCount=0;
        var missing = new List<object>(); var versionMismatch = new List<object>(); var sizeMismatch = new List<object>(); var present = new List<object>();
        foreach (var row in items)
        {
            var expectedSize = Num(row, "size_bytes"); var expectedVersion = Text(row, "version"); var localVersion = Text(row, "localVersion");
            var path = Text(row, "path"); var localSize = File.Exists(path) ? new FileInfo(path).Length : -1;
            var inQueue = localSize<0 && active.Contains(Identity(row));
            if (inQueue) pendingCount++;
            var linked = shared.Contains(Identity(row));
            var result = new { key = Identity(row), optional=Num(row,"optional")==1, inQueue, linked, gameDomain = Game(row), modId = Mod(row), fileId = FileId(row), modName = Text(row, "mod_name"), author = Text(row, "author"), fileName = Filename(row), expectedSize, localSize, expectedVersion, localVersion };
            if (localSize < 0) missing.Add(result);
            else if (expectedSize > 0 && expectedSize != localSize) sizeMismatch.Add(result);
            else if (expectedVersion != "" && localVersion != "" && expectedVersion.TrimStart('v') != localVersion.TrimStart('v')) versionMismatch.Add(result);
            else if (!Indexed(row)) missing.Add(result);
            else {
                present.Add(result);
                if(linked){sharedCount++;savedBytes+=localSize;}
            }
        }
        return new
        {
            ok = true,
            name = meta == null ? id : Text(meta, "name"),
            revision = Num(meta, "revision"),
            history=Rows("SELECT revision FROM revision_history WHERE collection_id=$0 AND revision<>$1 ORDER BY revision DESC",id,Num(meta,"revision")).Select(x=>Num(x,"revision")),
            updatedAt = Num(meta,"updated_at"),
            total = items.Count,
            sharedCount,savedBytes,pendingCount,
            present,
            missing,
            versionMismatch,
            sizeMismatch,
            missingCount = missing.Count,
            versionMismatchCount = versionMismatch.Count,
            sizeMismatchCount = sizeMismatch.Count
        };
    }
    private List<JsonObject> Selection(JsonObject b, string section)
    {
        var id = Required(Text(b,"collectionId"));
        var check = Obj(CheckCollection(id));
        var keys = b["keys"]?.AsArray().Select(x=>x!.ToString()).ToHashSet() ?? [];
        var eligible = check[section]!.AsArray().OfType<JsonObject>()
            .Where(x=>keys.Contains(Text(x,"key"))).ToList();
        if (keys.Count==0 || eligible.Count!=keys.Count || Num(b,"updatedAt",-1)!=Num(check,"updatedAt"))
            throw new ArgumentException("清单或文件状态已变化，请刷新后重新选择");
        return eligible;
    }

    private JsonObject MissingBatch(JsonObject b)
    {
        var meta = One("SELECT * FROM collection_meta WHERE id=$0", Text(b,"collectionId"))
            ?? throw new ArgumentException("请先导入 Nexus 合集清单");
        var items = Selection(b,"missing");
        if (items.Any(x=>!Trusted(x) || Game(x)!=Game(meta) || !Archive(Filename(x))))
            throw new ArgumentException("有缺项缺少可靠文件名、编号或游戏不一致，请在 Nexus 核对");
        return Obj(new {
            name=Text(meta,"name"),slug=Text(meta,"slug"),revision=Num(meta,"revision"),
            gameId=Text(meta,"game_id"),gameDomain=Game(meta),
            items=items.Select(x=>new {modId=Mod(x),fileId=FileId(x),filename=Filename(x),
                modName=Text(x,"modName"),version=Text(x,"expectedVersion"),exactBytes=Num(x,"expectedSize")})
        });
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
        var selected = b.ContainsKey("keys") ? Selection(b,"present").Select(x=>Text(x,"key")).ToHashSet() : null;
        foreach (var row in Members(Required(id)).Where(x=>selected==null || selected.Contains(Identity(x))))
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
