namespace ModTrace;

internal sealed partial class Router
{
    private object StartCare(bool online, bool automatic = false, bool hashes = false, bool mediaOnly = false, bool fill = false)
    {
        if (caring) throw new ArgumentException("正在整理");
        var rows = Inventory(automatic);
        if (fill) rows.RemoveAll(a=>!NeedsEnrichment(a) || !File.Exists(Text(a,"path")) || new FileInfo(Text(a,"path")).LinkTarget!=null);
        if (mediaOnly) rows.RemoveAll(a=>Cover(a)!="" && Text(a,"error")=="" && Text(a,"state")=="ready");
        caring = true;
        done = failures = 0;
        total = rows.Count;
        lastError = "";
        var batch = Guid.NewGuid().ToString("N");
        _ = Task.Run(async () =>
        {
            try
            {
                JsonObject[] history = [];
                try { if (rows.Any(a=>!Known(a))) history = History().ToArray(); }
                catch { lock (gate) lastError="无法读取 IDM 历史，继续使用其他证据"; }
                var cache=new Dictionary<string,JsonNode>();
                foreach (var a in rows)
                {
                    try { await Repair(a,batch,online,history,hashes && !automatic,cache); }
                    catch (Exception ex)
                    {
                        lock (gate)
                        {
                            failures++;
                            lastError = ex is FileNotFoundException ? "文件缺失" : "文件变化或读取失败";
                        }
                    }
                    finally
                    {
                        lock (gate)
                        {
                            done++;
                            if (automatic && db.State == System.Data.ConnectionState.Open)
                                Run("UPDATE assets SET queued=0 WHERE path=$0 AND attempt=$1",Text(a,"path"),Text(a,"attempt"));
                        }
                    }
                }
            }
            catch { lock (gate) lastError = "整理中断，请重试"; }
            finally
            {
                lock (gate)
                {
                    caring=false;
                    completedAt=Now;
                }
            }
        });
        return Ok;
    }

    private JsonObject? Suggest(JsonObject a, string text, JsonObject[] history)
    {
        var path=Text(a,"path");
        var name=Path.GetFileName(path);
        var manifest=Rows("SELECT DISTINCT game_domain,mod_id,file_id FROM collection_files WHERE filename=$0 COLLATE NOCASE AND size_bytes=$1",name,Num(a,"size"));
        var candidates=Rows("SELECT * FROM file_index WHERE filename=$0 COLLATE NOCASE AND size=$1",name,Num(a,"size")).Where(Trusted).ToList();
        var hint=manifest.Count==1 ? manifest[0] : null;
        var reason=hint!=null ? "合集清单（同名同大小）" : "";
        var confidence=70;
        if (hint==null)
        {
            var matches=history.Where(h=>Path.GetFileName(Text(h,"finalName","fileName")).Equals(name,StringComparison.OrdinalIgnoreCase))
                .Select(h=>Regex.Match(Text(h,"url"),@"nexus-cdn\.com/(\d+)/(\d+)/")).Where(m=>m.Success).ToArray();
            if (matches.Length==1)
            {
                var g=Game(One("SELECT game_domain FROM game_meta WHERE game_id=$0",matches[0].Groups[1].Value));
                hint=Obj(new {gameDomain=g,modId=matches[0].Groups[2].Value});
                reason="IDM 历史"; confidence=55;
            }
        }
        if (hint==null)
        {
            var parsed=Regex.Match(name,@"^.+?-(\d+)-.*?-\d{9,}\.\w+$");
            if (parsed.Success)
            {
                var visits=Rows("SELECT game_domain,mod_id FROM visit_log WHERE mod_id=$0",parsed.Groups[1].Value);
                if (visits.Count==1) { hint=visits[0]; reason="浏览记录与文件名"; confidence=50; }
            }
        }
        if (hint==null)
        {
            var link=Regex.Match(text,@"https://(?:www\.)?nexusmods\.com/([\w-]+)/mods/(\d+)",RegexOptions.IgnoreCase);
            if (link.Success)
            {
                hint=Obj(new {gameDomain=link.Groups[1].Value,modId=link.Groups[2].Value});
                reason="归档说明中的链接"; confidence=45;
            }
            else if (candidates.Count==1)
            {
                hint=candidates[0]; reason="同名同大小"; confidence=30;
            }
        }
        if (hint==null) return null;
        if (Game(a)!="" && Game(a)!=Game(hint) || long.TryParse(Mod(a),out _) && Mod(a)!=Mod(hint)) return null;
        return Obj(new {gameDomain=Game(hint),modId=Mod(hint),fileId=FileId(hint),reason,confidence});
    }

    private static string CacheCover(byte[] bytes)
    {
        if (bytes.Length is < 12 or > 4000000) throw new InvalidDataException();
        var ext = bytes.AsSpan().StartsWith(new byte[]{255,216,255}) ? ".jpg" :
            bytes.AsSpan().StartsWith(new byte[]{137,80,78,71,13,10,26,10}) ? ".png" :
            bytes.AsSpan().StartsWith("RIFF"u8) && bytes.AsSpan(8).StartsWith("WEBP"u8) ? ".webp" :
            throw new InvalidDataException();
        var path=ImagePath(Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes)),ext);
        if (!File.Exists(path))
        {
            using var stream=new FileStream(path,FileMode.CreateNew,FileAccess.Write);
            stream.Write(bytes);
        }
        return Path.GetFileName(path);
    }

    private async Task Repair(JsonObject a,string batch,bool online,JsonObject[] history,bool hashes,Dictionary<string,JsonNode> cache)
    {
        async Task<JsonNode> Query(string key,string query,object variables)
        {
            if (cache.TryGetValue(key,out var result)) return result;
            await Task.Delay(1000);
            return cache[key]=await Graph(query,variables);
        }
        var path=Text(a,"path");
        var file=new FileInfo(path);
        if (!file.Exists) throw new FileNotFoundException();
        var mark=Stamp(path);
        if (Text(a,"stamp")!="" && mark!=Text(a,"stamp")) throw new IOException();
        string text="", image=Cover(a), source=Text(a,"mediaSource"), error="";
        if (image!="" && source=="") source="原有缓存";
        try
        {
            var local=InspectArchive(path);
            text=local.Text;
            if (image=="" && local.Cover!=null) { image=CacheCover(local.Cover); source="归档"; }
        }
        catch { error="归档无法读取或缺少解压工具"; }
        string Field(string key)=>Regex.Match(text,@"(?im)^[ \t]*(?:"+key+@")[ \t]*[=:][ \t]*([^\r\n]+)").Groups[1].Value.Trim();
        var title=Text(a,"title","mod_name");
        var author=Text(a,"author","indexedAuthor");
        var summary=Text(a,"summary");
        if (title=="") title=Field("nameasbundle|name|mod name");
        if (title=="") title=Regex.Match(text,@"(?i)<Name>([^<]+)</Name>").Groups[1].Value;
        if (author=="") author=Field("author");
        var expected=Num(a,"expected");
        JsonObject? suggestion=null;
        string fingerprint="";
        if (!Known(a))
        {
            lock (gate)
            {
                if (db.State!=System.Data.ConnectionState.Open) return;
                suggestion=Suggest(a,text,history);
            }
            if (suggestion==null && Text(a,"decision")!="candidate" && online && hashes && file.Length is > 0 and <= 4294967296L && Archive(path))
            {
                try
                {
                    using var stream=file.OpenRead();
                    fingerprint=Text(a,"fingerprint");
                    if (fingerprint=="") fingerprint=Convert.ToHexString(await System.Security.Cryptography.MD5.HashDataAsync(stream)).ToLowerInvariant();
                    await Task.Delay(1000);
                    var data=await Graph("query($m:String!){fileHash(md5:$m){gameId modFileId modFile{modId}}}",new {m=fingerprint});
                    var hits=data["fileHash"]?.AsArray();
                    if (hits?.Count==1)
                    {
                        var hit=hits[0];
                        string game;
                        lock (gate) game=Game(One("SELECT game_domain FROM game_meta WHERE game_id=$0",Text(hit,"gameId")));
                        if (game!="" && (Game(a)=="" || Game(a)==game))
                            suggestion=Obj(new {gameDomain=game,modId=Mod(hit?["modFile"]),fileId=Text(hit,"modFileId"),reason="MD5 唯一候选",confidence=90});
                    }
                }
                catch { error="指纹查询失败"; }
            }
        }
        bool verified=false;
        if (online && Known(a) && NeedsEnrichment(a))
        {
            try
            {
                var domain=Game(a);
                var game=await Query(domain,"query($d:String!){game(domainName:$d){id}}",new {d=domain});
                var gameId=int.Parse(Text(game["game"],"id"));
                var modId=int.Parse(Mod(a));
                var data=await Query($"{domain}:{modId}","query($ids:[CompositeIdInput!]!){legacyMods(ids:$ids){nodes{modId name author summary thumbnailUrl game{id domainName}}}}",
                    new {ids=new[]{new {gameId,modId}}});
                var node=data["legacyMods"]?["nodes"]?.AsArray().FirstOrDefault();
                if (Mod(node)!=Mod(a) || Text(node?["game"],"domainName")!=domain) throw new InvalidDataException();
                error="";
                if (expected<=0 || NeedsCheck(a))
                {
                    var list=await Query($"files:{domain}:{modId}","query($g:ID!,$m:ID!){modFiles(gameId:$g,modId:$m){fileId sizeInBytes}}",new {g=gameId,m=modId});
                    var bytes=Num(list["modFiles"]?.AsArray().FirstOrDefault(f=>FileId(f)==FileId(a)),"sizeInBytes");
                    if (bytes>0) expected=bytes;
                    verified=NeedsCheck(a) && bytes>0 && bytes==file.Length && bytes==Num(a,"size")
                        && (Text(a,"official_mod_id")=="" || Text(a,"official_mod_id")==Mod(a))
                        && (Text(a,"official_file_id")=="" || Text(a,"official_file_id")==FileId(a));
                    if (NeedsCheck(a) && !verified) error="旧索引编号或大小无法核实，请人工检查";
                }
                if (error=="")
                {
                    if (Text(node,"name")!="") title=Text(node,"name");
                    if (Text(node,"author")!="") author=Text(node,"author");
                    if (Text(node,"summary")!="") summary=Text(node,"summary");
                }
                if (error=="" && (image=="" || source!="Nexus") && Uri.TryCreate(Text(node,"thumbnailUrl"),UriKind.Absolute,out var u) && u.Scheme=="https" && u.IsDefaultPort &&
                    u.UserInfo=="" && u.Host.EndsWith(".nexusmods.com",StringComparison.OrdinalIgnoreCase))
                {
                    if (!cache.TryGetValue(u.AbsoluteUri,out var cached))
                    {
                        await Task.Delay(1000);
                        using var stream=await http.GetStreamAsync(u);
                        cache[u.AbsoluteUri]=cached=JsonValue.Create(CacheCover(ReadLimited(stream,4000000)))!;
                    }
                    image=cached.ToString();
                    source="Nexus";
                }
                if (error=="" && (title=="" || author=="" || summary=="")) error="Nexus 资料不完整，已保留已有内容";
            }
            catch { error="Nexus 元数据或图片请求失败，请稍后重试"; }
        }
        if (image=="" && error=="") error=online ? "没有可用封面" : "本地无封面，可联网补齐";
        lock (gate)
        {
            if (db.State!=System.Data.ConnectionState.Open) return;
            if (Stamp(path)!=mark || Active(a,path)!=null ||
                One("SELECT 1 FROM assets WHERE path=$0 AND stamp=$1 AND attempt=$2",path,Text(a,"stamp"),Text(a,"attempt"))==null)
                throw new IOException();
            Atomic(() =>
            {
                Run("UPDATE assets SET queued=0 WHERE path=$0",path);
                Change(batch,a,() =>
                {
                    Run("UPDATE assets SET title=$1,author=$2,summary=$3,stamp=$4 WHERE path=$0",path,title,author,summary,mark);
                    if (!Known(a))
                    {
                        if (fingerprint!="") Run("UPDATE assets SET fingerprint=$1 WHERE path=$0",path,fingerprint);
                        if (suggestion!=null)
                            Run("UPDATE assets SET decision='candidate',game_domain=$1,mod_id=$2,file_id=$3,evidence=$4,confidence=$5 WHERE path=$0",
                                path,Game(suggestion),Mod(suggestion),FileId(suggestion),Text(suggestion,"reason"),Num(suggestion,"confidence"));
                    }
                    else
                    {
                        if (verified)
                            Run("UPDATE assets SET evidence=$1 WHERE path=$0",path,CheckedLegacy);
                        Run("""
                            INSERT OR IGNORE INTO collection_file_links(collection_id,game_domain,mod_id,file_id,added_at)
                            SELECT collection_id,game_domain,mod_id,file_id,$3 FROM collection_files WHERE game_domain=$0 AND mod_id=$1 AND file_id=$2
                            """,Game(a),Mod(a),FileId(a),Now);
                        if (expected>0 && Text(One("SELECT path FROM file_index WHERE "+Key,Game(a),Mod(a),FileId(a)),"path")==path)
                            Run("""
                                INSERT INTO file_size_checks VALUES($0,$1,$2,$3,$4,$5,$6)
                                ON CONFLICT(game_domain,mod_id,file_id) DO UPDATE SET nexus_bytes=$3,local_bytes=$4,verdict=$5,checked_at=$6
                                """,Game(a),Mod(a),FileId(a),expected,file.Length,file.Length==expected?"match":"mismatch",Now);
                    }
                    Run("""
                        INSERT INTO asset_media(path,image,source,state,error,updated) VALUES($0,$1,$2,$3,$4,$5)
                        ON CONFLICT(path) DO UPDATE SET image=$1,source=$2,state=$3,error=$4,updated=$5
                        """,path,image,source,image!=""?"ready":online?"failed":"queued",error,Now);
                });
                return true;
            });
            if (error!="") { failures++; lastError=error; }
        }
    }
}
