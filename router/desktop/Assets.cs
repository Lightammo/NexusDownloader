namespace ModTrace;

internal sealed partial class Router
{
    private static bool Trusted(JsonNode row) =>
        Regex.IsMatch(Game(row), "^[a-z0-9_-]{2,64}$") &&
        new[] { Mod(row), FileId(row) }.All(x => Regex.IsMatch(x, "^[1-9][0-9]{0,15}$"));

    private static string Page(JsonNode row)
    {
        if (!Uri.TryCreate(Text(row,"modPage","referrer","mod_page","page"), UriKind.Absolute, out var u)
            || u.Scheme != "https" || u.Host is not ("www.nexusmods.com" or "nexusmods.com")
            || !Regex.IsMatch(u.AbsolutePath, @"^/(games/)?[\w-]+/(mods/\d+|collections/[\w-]+(/revisions/\d+)?)/?$")) return "";
        return "https://www.nexusmods.com" + u.AbsolutePath;
    }

    private static string CleanTag(JsonNode row)
    {
        var tag = Text(row,"collectionId");
        return tag.Length <= 120 && !tag.Contains('?') && Clean(tag)==tag ? tag : "";
    }

    private void Observe(string path, JsonObject? attempt = null)
    {
        var confirmed = attempt != null && Trusted(attempt);
        Run("""
            INSERT OR REPLACE INTO assets(path,size,stamp,game_domain,mod_id,file_id,decision,evidence,confidence,attempt,queued)
            VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            """,path,new FileInfo(path).Length,Stamp(path),Game(attempt),Mod(attempt),FileId(attempt),
            confirmed ? "confirmed" : "unknown", confirmed ? "下载记录" : attempt == null ? "本地扫描" : "下载上下文不完整",
            confirmed ? 100 : 0,Text(attempt,"id"),attempt == null ? 0 : 1);
        Run("INSERT OR REPLACE INTO asset_media(path) VALUES($0)",path);
    }

    private bool caring;
    private long completedAt;
    private int done, total, failures;
    private string lastError = "";

    private List<JsonObject> Inventory(bool queued = false) => Rows("""
        SELECT a.*, m.image,m.state,m.error,m.source mediaSource,
          d.page,d.collection_id,d.revision,d.source,
          coalesce(nullif(d.expected,0),nullif(c.nexus_bytes,0),
            (SELECT max(size_bytes) FROM collection_files f WHERE f.game_domain=a.game_domain AND f.mod_id=a.mod_id AND f.file_id=a.file_id),0) expected,
          (SELECT image_path FROM mod_meta t WHERE t.game_domain=a.game_domain AND t.mod_id=a.mod_id
             ORDER BY game_id LIKE 'local-%',fetched_at DESC LIMIT 1) cached,
          i.mod_name,i.author indexedAuthor,i.mod_page,i.official_mod_id,i.official_file_id
        FROM assets a LEFT JOIN asset_media m USING(path)
          LEFT JOIN download_attempts d ON d.id=a.attempt
          LEFT JOIN file_size_checks c ON (a.game_domain,a.mod_id,a.file_id)=(c.game_domain,c.mod_id,c.file_id)
          LEFT JOIN file_index i ON (a.game_domain,a.mod_id,a.file_id)=(i.game_domain,i.mod_id,i.file_id)
        WHERE $0=0 OR a.queued=1 ORDER BY a.path
        """,queued ? 1 : 0);

    private static bool Known(JsonObject a) => Trusted(a) && Text(a,"decision") is "confirmed" or "legacy";
    private const string CheckedLegacy = "旧索引 · Nexus 文件编号与大小一致";
    private static bool NeedsCheck(JsonObject a) => Text(a,"decision")=="legacy" &&
        Text(a,"evidence")!=CheckedLegacy;
    private bool NeedsEnrichment(JsonObject a) => !Known(a) || NeedsCheck(a) ||
        Text(a,"title","mod_name")=="" || Text(a,"author","indexedAuthor")=="" ||
        Text(a,"summary")=="" || Cover(a)=="" || Text(a,"mediaSource")!="Nexus" ||
        Text(a,"error")!="" || Num(a,"expected")<=0;
    private static string Cover(JsonObject a)
    {
        var dir = Path.Combine(DataDir,"meta");
        foreach (var name in new[]{Text(a,"image"),Known(a) ? Path.GetFileName(Text(a,"cached")) : ""})
            if (Regex.IsMatch(name,@"^[\w-]+\.(png|jpe?g|webp)$") && File.Exists(Path.Combine(dir,name))) return name;
        return "";
    }

    private static string Artwork(JsonObject a)
    {
        if (!Known(a)) return "";
        var names = new List<string>();
        if (Text(a,"collection_id")!="") names.Add("collection-"+Digest(Text(a,"collection_id")));
        names.Add("game-"+Game(a));
        foreach (var name in names)
            foreach (var ext in new[]{".jpg",".png",".webp"})
                if (File.Exists(Path.Combine(DataDir,"meta",name+ext))) return name+ext;
        return "";
    }

    private object Progress() => new {ok=true,completedAt,caring,done,total,failures,lastError};

    private object Health()
    {
        var rows = Inventory();
        var copies = rows.Where(a=>Known(a) && File.Exists(Text(a,"path"))).ToLookup(Identity);
        foreach (var a in rows)
        {
            var file = new FileInfo(Text(a,"path"));
            var issues = new List<string>();
            if (file.Exists && Text(a,"stamp")!="" && (file.LinkTarget!=null || Stamp(file.FullName)!=Text(a,"stamp"))) issues.Add("文件已变化");
            if (!Known(a)) issues.Add("身份未确认");
            else if (NeedsCheck(a)) issues.Add("旧身份待核对");
            a["nexusPage"]=Known(a) ? NexusPage(a) : "";
            a["needsEnrichment"]=file.Exists && file.LinkTarget==null && !issues.Contains("文件已变化") && NeedsEnrichment(a);
            a["author"]=Text(a,"author","indexedAuthor");
            if (Cover(a)=="") issues.Add("缺少封面");
            if (Text(a,"title","mod_name")=="" || Text(a,"author","indexedAuthor")=="" || Text(a,"summary")=="") issues.Add("元数据不全");
            if (!file.Exists) issues.Add("文件缺失");
            else
            {
                a["actual"] = file.Length;
                if (file.Length!=Num(a,"size") || Num(a,"expected")>0 && file.Length!=Num(a,"expected")) issues.Add("大小不符");
                if (Known(a) && copies[Identity(a)].Count()>1) issues.Add("重复副本");
            }
            a["filename"]=file.Name;
            a["issues"]=JsonSerializer.SerializeToNode(issues);
            var image=Cover(a);
            a["image"]=image!="" ? image : Artwork(a);
            a.Remove("cached");
        }
        return new {ok=true,rows,caring,done,total,failures,lastError,canUndo=One("SELECT 1 FROM repair_log LIMIT 1")!=null};
    }

    // Capture only rows touched by the operation. A later edit invalidates the entire undo.
    private static readonly string[] JournalTables = ["assets","asset_media","file_index","file_locations","file_tasks","collection_file_links","file_size_checks"];
    private void Change(string batch, JsonObject a, Action work)
    {
        Dictionary<(string,long),JsonObject> Read()
        {
            var result = new Dictionary<(string,long),JsonObject>();
            foreach (var table in JournalTables)
            {
                var sql = $"SELECT rowid rid,* FROM {table} WHERE ";
                var rows = table is "assets" or "asset_media" ? Rows(sql+"path=$0",Text(a,"path")) :
                    Rows(sql+Key,Game(a),Mod(a),FileId(a));
                foreach (var row in rows) result[(table,Num(row,"rid"))]=row;
            }
            return result;
        }
        var before = Read();
        work();
        foreach (var (key,row) in Read())
        {
            var old = before.GetValueOrDefault(key);
            if (!JsonNode.DeepEquals(old,row))
                Run("INSERT INTO repair_log(batch,entity,row_id,prior,applied) VALUES($0,$1,$2,$3,$4)",
                    batch,key.Item1,key.Item2,old?.ToJsonString(),row.ToJsonString());
        }
    }

    private object Undo()
    {
        if (caring) throw new ArgumentException("请等待整理完成");
        return Atomic(() =>
        {
            var batch = Text(One("SELECT batch FROM repair_log ORDER BY seq DESC LIMIT 1"),"batch");
            foreach (var entry in Rows("SELECT * FROM repair_log WHERE batch=$0 ORDER BY seq DESC",batch))
            {
                var table = Text(entry,"entity");
                if (!JournalTables.Contains(table)) throw new ArgumentException("撤销记录异常");
                var id = Num(entry,"row_id");
                var current = One($"SELECT rowid rid,* FROM {table} WHERE rowid=$0",id);
                if (!JsonNode.DeepEquals(current,JsonNode.Parse(Text(entry,"applied"))))
                    throw new ArgumentException("整理后记录已变化，已停止撤销");
                if (entry["prior"] == null) Run($"DELETE FROM {table} WHERE rowid=$0",id);
                else
                {
                    var assignments = Rows($"PRAGMA table_info({table})").Select(x=>Text(x,"name"))
                        .Select(col=>$"\"{col}\"=json_extract($1,'$.{col}')");
                    Run($"UPDATE {table} SET {string.Join(",",assignments)} WHERE rowid=$0",id,Text(entry,"prior"));
                }
            }
            Run("DELETE FROM repair_log WHERE batch=$0",batch);
            return Ok;
        });
    }

    private object Confirm(JsonObject b)
    {
        if (caring) throw new ArgumentException("请等待整理完成");
        var items = b["items"] is JsonArray list ? list.OfType<JsonObject>().ToList() : [b];
        if (items.Count is 0 or > 200) throw new ArgumentException("每批可确认 1 至 200 个文件");
        var batch = Guid.NewGuid().ToString("N");
        return Atomic(() =>
        {
            foreach (var item in items)
            {
                var path = Text(item,"path");
                var a = One("SELECT * FROM assets WHERE path=$0",path);
                if (a==null || !Trusted(item) || Known(a) || Text(a,"stamp")!=Stamp(path) || Active(item,path)!=null ||
                    Text(item,"stamp")!="" && Text(item,"stamp")!=Text(a,"stamp"))
                    throw new ArgumentException("无法确认，请重新整理后检查文件");
                if (Num(a,"size")!=new FileInfo(path).Length) throw new ArgumentException("文件大小变化，请重新扫描");
                var record = Obj(new {path,filename=Path.GetFileName(path),size=Num(a,"size"),
                    gameDomain=Game(item),modId=Mod(item),fileId=FileId(item),modName=Text(a,"title"),author=Text(a,"author")});
                Change(batch,record,() =>
                {
                    Run("UPDATE assets SET game_domain=$1,mod_id=$2,file_id=$3,decision='confirmed',confidence=100,evidence='人工确认' WHERE path=$0",
                        path,Game(item),Mod(item),FileId(item));
                    Upsert(record,"present");
                    Run("""
                        INSERT OR IGNORE INTO collection_file_links(collection_id,game_domain,mod_id,file_id,added_at)
                        SELECT collection_id,game_domain,mod_id,file_id,$3 FROM collection_files WHERE game_domain=$0 AND mod_id=$1 AND file_id=$2
                        """,Game(item),Mod(item),FileId(item),Now);
                });
            }
            return Ok;
        });
    }
}
