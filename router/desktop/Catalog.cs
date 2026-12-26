using Microsoft.AspNetCore.Http;
namespace ModTrace;

internal sealed partial class Router
{
    private static string Identity(JsonNode item) => Game(item) + "|" + Mod(item) + ":" + FileId(item);
    private static string NexusPage(JsonObject row)
    {
        var game = Game(row);
        var mod = Text(row,"official_mod_id","mod_id");
        if (!Regex.IsMatch(game, "^[a-z0-9_-]{2,64}$") || !Regex.IsMatch(mod, "^[1-9][0-9]{0,15}$"))
            return Page(row);
        return $"https://www.nexusmods.com/{game}/mods/{mod}?tab=files";
    }
    private object Upsert(JsonObject item, string state)
    {
        if (!Trusted(item)) throw new ArgumentException("需要明确的 Nexus 身份");
        var game = Game(item); var mod = Required(Mod(item)); var file = Required(FileId(item));
        var path = Text(item, "path");
        var size = Num(item, "size", Num(item, "exactBytes"));
        Run("""
            INSERT INTO file_index(game_domain,mod_id,file_id,filename,size,mod_page,mod_name,author,version,downloaded_at,path,status,updated_at)
            VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
            ON CONFLICT(game_domain,mod_id,file_id) DO UPDATE SET
            filename=coalesce(nullif(excluded.filename,''),filename),size=coalesce(nullif(excluded.size,0),size),
            mod_page=coalesce(nullif(excluded.mod_page,''),mod_page),mod_name=coalesce(nullif(excluded.mod_name,''),mod_name),
            author=coalesce(nullif(excluded.author,''),author),version=coalesce(nullif(excluded.version,''),version),
            path=coalesce(nullif(excluded.path,''),path),status=excluded.status,updated_at=excluded.updated_at
            """, game, mod, file, Filename(item), size, Page(item), Text(item, "modName", "mod_name"),
            Text(item, "author"), Text(item, "version"), Num(item, "downloadedAt", Now), path, state, Now);
        if (path != "" && state == "present") Run("""
            INSERT INTO file_locations(game_domain,mod_id,file_id,path,size,added_at,updated_at)
            VALUES($0,$1,$2,$3,$4,$5,$5) ON CONFLICT(game_domain,mod_id,file_id,path)
            DO UPDATE SET size=excluded.size,updated_at=excluded.updated_at
            """, game, mod, file, path, size, Now);
        TaskRow(item, game, state == "present" ? "completed" : "dispatched");
        return new { ok = true, file = One("SELECT * FROM file_index WHERE " + Key, game, mod, file) };
    }
    private object Index(string? game, IQueryCollection q)
    {
        var assets = Rows("""
            SELECT a.*,m.image,m.state,d.page,d.collection_id,d.revision,d.source
            FROM assets a LEFT JOIN asset_media m USING(path) LEFT JOIN download_attempts d ON d.id=a.attempt
            """).ToDictionary(x=>Text(x,"path"),StringComparer.OrdinalIgnoreCase);
        var files = JsonSerializer.SerializeToNode(store.Index())!.AsArray().OfType<JsonObject>().ToList();
        var names = Rows("SELECT game_domain,name FROM game_meta").ToDictionary(Game, x => Text(x, "name"));
        string Name(string g) => names.GetValueOrDefault(g) is { Length: > 0 } n ? n : g == "" ? "未识别游戏" : g;
        var games = files.GroupBy(Game).Select(g => new
        {
            gameDomain = g.Key,
            gameName = Name(g.Key),
            total = g.Count(),
            present = g.Count(x => Text(x, "status") == "present"),
            missing = g.Count(x => Text(x, "status") == "missing"),
            pending = g.Count(x => Text(x, "status") == "pending"),
            lastDownloadedAt = g.Max(x => Num(x, "downloaded_at"))
        }).OrderByDescending(g => g.total).ToArray();
        var tags = Rows("SELECT l.*,coalesce(nullif(m.name,''),l.collection_id) name FROM collection_file_links l LEFT JOIN collection_meta m ON m.id=l.collection_id WHERE m.id IS NULL OR EXISTS(SELECT 1 FROM collection_files f WHERE (f.collection_id,f.game_domain,f.mod_id,f.file_id)=(l.collection_id,l.game_domain,l.mod_id,l.file_id)) ORDER BY added_at DESC").ToLookup(Identity);
        var historical=Rows("""
            SELECT h.collection_id,m.name,h.revision,json_extract(j.value,'$.gameDomain') game_domain,
              json_extract(j.value,'$.modId') mod_id,json_extract(j.value,'$.fileId') file_id
            FROM revision_history h JOIN collection_meta m ON m.id=h.collection_id,
              json_each(h.manifest,'$.items') j WHERE m.revision<>h.revision
            """).ToLookup(Identity);
        var refs=Rows("SELECT f.*,m.name,m.revision FROM collection_files f JOIN collection_meta m ON m.id=f.collection_id").ToLookup(Identity);
        var locations = Rows("SELECT * FROM file_locations").ToLookup(Identity);
        var meta = Rows("SELECT * FROM mod_meta ORDER BY fetched_at DESC").ToLookup(x => (Game(x), Mod(x)));
        var checks = Rows("SELECT * FROM file_size_checks").ToLookup(Identity);
        var search = q["q"].ToString();
        files.RemoveAll(row => game != null && Game(row) != game || q["status"].Count > 0 && Text(row, "status") != q["status"].ToString() ||
            q["collection"].Count > 0 && !tags[Identity(row)].Any(t => Text(t, "collection_id") == q["collection"].ToString()) ||
            search != "" && !new[] { "mod_name", "filename", "game_domain", "path", "mod_id" }.Any(k => Text(row, k).Contains(search, StringComparison.OrdinalIgnoreCase)));
        foreach (var row in files)
        {
            var id = Identity(row);
            var info = meta[(Game(row), Text(row, "official_mod_id", "mod_id"))].FirstOrDefault();
            row["gameDomain"] = Game(row); row["gameName"] = Name(Game(row));
            row["sourceCollections"] = JsonSerializer.SerializeToNode(tags[id].Select(t => new { id = Text(t, "collection_id"), name = Text(t, "name") }));
            var paths = locations[id].Select(x => Text(x, "path")).ToArray();
            row["copies"] = Math.Max(paths.Length, Text(row, "path") == "" ? 0 : 1);
            if (paths.Length > 1) row["paths"] = JsonSerializer.SerializeToNode(paths);
            row["sizeCheck"] = checks[id].FirstOrDefault()?.DeepClone();
            row["integrity"] = Obj(new { kind = "unchecked", label = "未核对" });
            var asset = assets.GetValueOrDefault(Text(row,"path"));
            row["identityState"] = Text(asset,"decision");
            var verified = asset!=null && Known(asset) && Identity(asset)==id &&
                (Text(asset,"decision")=="confirmed" || !NeedsCheck(asset)) && Indexed(row);
            row["referenceState"]=!verified ? "review" : refs[id].Any() ? "linked" : "unreferenced";
            row["historicalReferences"]=JsonSerializer.SerializeToNode(historical[id].Select(t=>new {id=Text(t,"collection_id"),name=Text(t,"name"),revision=Num(t,"revision")}));
            row["currentReferences"]=JsonSerializer.SerializeToNode(refs[id].Select(t=>new {id=Text(t,"collection_id"),name=Text(t,"name"),revision=Num(t,"revision")}));
            row["sourcePage"] = asset == null ? "" : Page(asset);
            row["mod_page"] = Page(row);
            row["nexusPage"] = NexusPage(row);
            row["sourceRevision"] = Num(asset,"revision");
            row["sourceKind"] = Text(asset,"source");
            row["occupied"] = locations[id].Any() ? locations[id].Sum(l => Num(l,"size")) : Num(row,"size");
            row["gameArt"] = "/api/meta/image/game-" + Game(row) + ".jpg";
            if (!Regex.IsMatch(Game(row),"^[a-z0-9_-]{2,64}$") || !File.Exists(Path.Combine(DataDir,"meta","game-"+Game(row)+".jpg")))
                row.Remove("gameArt");
            row["evidence"] = Text(asset,"evidence");
            if (Text(asset,"author") != "") row["author"] = Text(asset,"author");
            if (Text(asset,"title") != "") row["mod_name"] = Text(asset,"title");
            if (Text(asset,"summary") != "") row["summary"] = Text(asset,"summary");
            if (asset != null && Cover(asset) != "") row["image"] = "/api/meta/image/" + Text(asset,"image");
            if (asset!=null && Text(row,"image")=="" && info==null && Artwork(asset) is {Length:>0} art)
                row["image"]="/api/meta/image/"+art;
            if (Text(asset,"decision") is "unknown" or "candidate") row["sourceCollections"]=new JsonArray();
            if (Text(asset,"title")!="") row["metadata"]=true;
            if (info == null || Text(asset,"decision") is "unknown" or "candidate") continue;
            row["metadata"] = true;
            if (Text(info, "name") != "" && Text(asset,"title")=="") row["mod_name"] = Text(info, "name");
            foreach (var k in new[] { "author", "summary", "game_name", "version" }) if (Text(info, k) != "" && Text(row, k) == "") row[k] = Text(info, k);
            row["mod_version"] = Text(info, "version");
            if (Text(row,"image")=="" && File.Exists(Text(info, "image_path"))) row["image"] = "/api/meta/image/" + Path.GetFileName(Text(info, "image_path"));
        }
        return new { ok = true, games, files, collections = Collections() };
    }
    private static bool Archive(string path) => Regex.IsMatch(path, @"\.(zip|rar|7z|fomod)$", RegexOptions.IgnoreCase);
    private object Import()
    {

        var scanned = 0; var added = 0; var updated = 0; var duplicates = 0;
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var root in new[] { downloads, collections }.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (!Directory.Exists(root)) continue;
            foreach (var path in Directory.EnumerateFiles(root, "*", new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, MaxRecursionDepth = 5, AttributesToSkip = FileAttributes.ReparsePoint }))
            {
                if (!Archive(path) || !seen.Add(path) || scanned >= 50000) continue;
                var file = new FileInfo(path);
                if (file.Length == 0) continue;
                scanned++;
                if (Active(new JsonObject(), path) != null) continue;
                var previous = One("SELECT * FROM assets WHERE path=$0",path);
                if (previous != null && Text(previous,"stamp") == Stamp(path)) continue;
                if (previous != null && Num(previous,"size")==file.Length && Text(previous,"stamp")=="")
                {
                    Run("UPDATE assets SET stamp=$1 WHERE path=$0",path,Stamp(path));
                    continue;
                }
                Observe(path);
                if (previous == null) added++; else updated++;
            }
        }
        return new { ok = true, scanned, added, updated, duplicates, unchanged = added + updated + duplicates == 0 };
    }
    private object Verify()
    {
        Reconcile();
        int missing = 0, present = 0;
        foreach (var row in Rows("SELECT * FROM file_index WHERE status<>'pending'"))
        {
            var path = Text(row, "path");
            if (!File.Exists(path)) path = Rows("SELECT path FROM file_locations WHERE " + Key, Game(row), Mod(row), FileId(row)).Select(x => Text(x, "path")).FirstOrDefault(File.Exists) ?? "";
            var found = path != "";
            if (found) present++; else missing++;
            if (Text(row, "status") == (found ? "present" : "missing") && (!found || Text(row, "path") == path)) continue;
            Run("UPDATE file_index SET status=$3,path=coalesce(nullif($4,''),path) WHERE " + Key, Game(row), Mod(row), FileId(row), found ? "present" : "missing", path);
        }
        return new { ok = true, missing, present };
    }
    private object LibraryAction(string route, JsonObject b, IQueryCollection q, string? game)
    {
        switch (route)
        {
            case "GET /api/index": case "GET /api/games": return Index(game, q);
            case "POST /api/index/upsert": return Atomic(() =>
            {
                var present = Text(b,"status")!="pending";
                var result = Upsert(b,present ? "present" : "pending");
                var localPath = Text(b,"path");
                if (present && File.Exists(localPath))
                {
                    Observe(localPath,b);
                    Run("UPDATE assets SET queued=0,evidence='显式入库' WHERE path=$0",localPath);
                }
                return result;
            });
            case "POST /api/index/note-dispatched": return Trusted(b) ? Atomic(() => Upsert(b, "pending")) : new { ok = true, recorded = false };
            case "POST /api/index/verify": return Verify();
            case "GET /api/health": return Health();
            case "GET /api/health/progress": return Progress();
            case "POST /api/health/retry-media": return StartCare(true,mediaOnly:true);
            case "POST /api/health/run": return StartCare(Flag(b,"online"), hashes:Flag(b,"hashes"), fill:Flag(b,"fill"));
            case "POST /api/health/undo": return Undo();
            case "POST /api/health/confirm": return Confirm(b);
            case "POST /api/index/import-local": return Atomic(Import);
            case "POST /api/index/open-folder":
                var path = Text(b, "path");
                if (One("SELECT 1 FROM file_locations WHERE path=$0 UNION SELECT 1 FROM file_index WHERE path=$0", path) == null) throw new ArgumentException("未知路径");
                return OpenFolder(Path.GetDirectoryName(path)!);
            case "DELETE /api/index":
                return Atomic(() =>
                {
                    if (Active(b, "") != null) throw new ArgumentException("请等待下发完成");
                    Run("DELETE FROM asset_media WHERE path IN (SELECT path FROM assets WHERE "+Key+")", Game(b), Mod(b), FileId(b));
                    Run("DELETE FROM assets WHERE "+Key, Game(b), Mod(b), FileId(b));
                    foreach (var table in new[] { "file_index", "file_locations", "file_tasks", "file_size_checks", "collection_file_links" })
                        Run("DELETE FROM " + table + " WHERE " + Key, Game(b), Mod(b), FileId(b));
                    return Ok;
                });
            case "POST /api/check-duplicate":
                var local = One("SELECT * FROM file_index WHERE " + Key, Game(b), Mod(b), FileId(b));
                var found = Indexed(b);
                var disk = Path.Combine(downloads, Clean(Filename(b)));
                return new
                {
                    ok = true,
                    exists = found || (Filename(b)!="" && File.Exists(disk)),
                    libraryCount = FileId(b)=="" && Game(b)!="" && Mod(b)!="" ?
                        Rows("SELECT * FROM file_index WHERE game_domain=$0 AND mod_id=$1 AND status='present'", Game(b), Mod(b)).Count(Indexed) : 0,
                    path = found ? Text(local, "path") : disk,
                    version = Text(local, "version"),
                    gameDomain = Game(b),
                    source = found ? "index" : "disk",
                    versionMismatch = found && Text(b, "version") != "" && Text(local, "version") != "" && Text(b, "version") != Text(local, "version")
                };
            case "POST /api/index/lookup":
                var hits = new Dictionary<string, object>();
                foreach (var item in (b["items"]?.AsArray() ?? []).OfType<JsonObject>().Take(500))
                {
                    var parts = Text(item, "key").Split(':');
                    if (parts.Length == 3)
                    {
                        item["gameDomain"] = Text(One("SELECT game_domain FROM game_meta WHERE game_id=$0", parts[0]), "game_domain");
                        item["modId"] = parts[1]; item["fileId"] = parts[2];
                    }
                    if (Indexed(item)) hits[Text(item, "key")] = true;
                }
                return new { ok = true, found = hits };
            case "POST /api/visits":
                if (!Flag(settings, "browseTracking", true)) return new { ok = true, ignored = true };
                Run("""
                    INSERT INTO visit_log(mod_id,game_domain,name,author,version,url,first_seen_at,last_seen_at)
                    VALUES($0,$1,$2,$3,$4,$5,$6,$6) ON CONFLICT(mod_id,game_domain)
                    DO UPDATE SET name=excluded.name,author=excluded.author,version=excluded.version,url=excluded.url,
                    count=count+1,last_seen_at=excluded.last_seen_at
                    """, Required(Mod(b)), Game(b), Text(b, "name"), Text(b, "author"), Text(b, "version"), Text(b, "url").Split('?')[0], Num(b, "visitAt", Now));
                return Ok;
            case "DELETE /api/visits": return new { ok = true, deleted = Run("DELETE FROM visit_log WHERE last_seen_at BETWEEN $0 AND $1", Num(b, "from"), Num(b, "to", Now)) };
            case "GET /api/meta": return new { ok = true, items = Rows("SELECT * FROM mod_meta") };
            case "GET /api/collections": return new { ok = true, collections = Collections() };
            case "POST /api/meta/sync": return Atomic(() => Manifest(b,true));
            case "POST /api/collections/import": return Atomic(() => Manifest(b));
            case "POST /api/collections/history": return new {ok=true,manifest=Historical(b)};
            case "POST /api/collections/restore": return Atomic(()=>RestoreRevision(b));
            case "POST /api/collections/fill": return Route("POST /api/queue/submit",MissingBatch(b),q);
            case "GET /api/collections/check": return CheckCollection(q["id"].ToString());
            default: return ArchiveAction(route, b);
        }
    }
}
