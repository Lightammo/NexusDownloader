using System.IO.Compression;
using System.Net.Http.Json;
using System.Security.Cryptography;

namespace ModTrace;
internal sealed partial class Router
{
    // Read-only evidence for legacy file numbers. Only compare paths already in the index.
    private async Task<object> CompareLocal(JsonObject body,CancellationToken token)
    {
        JsonObject original;
        List<JsonObject> candidates;
        lock(gate)
        {
            original=One("SELECT * FROM file_index WHERE "+Key,Game(body),Mod(body),FileId(body))
                ?? throw new ArgumentException("索引已变化");
            if(!Indexed(original) || !Archive(Text(original,"path"))) throw new ArgumentException("请先核对本地文件状态");
            candidates=Rows("""
                SELECT i.* FROM file_index i JOIN assets a ON a.path=i.path
                WHERE i.game_domain=$0 AND i.mod_id=$1 AND i.file_id<>$2 AND i.size=$3
                  AND a.decision='confirmed' AND i.status='present'
                """,Game(body),Mod(body),FileId(body),Num(original,"size")).Where(Indexed).ToList();
        }
        var matches=new List<string>();
        if(candidates.Count>0)
        {
            using var file=File.OpenRead(Text(original,"path"));
            var hash=await SHA256.HashDataAsync(file,token);
            foreach(var candidate in candidates)
            {
                using var other=File.OpenRead(Text(candidate,"path"));
                if(file.Length==other.Length && hash.SequenceEqual(await SHA256.HashDataAsync(other,token)))
                    matches.Add(FileId(candidate));
            }
        }
        return new {ok=true,matches};
    }
    private object ArchiveAction(string route, JsonObject b)
    {
        if (route.Contains("/api/dropzone/") || route == "GET /api/dropzone") return Zone(route, b);
        if (route == "POST /api/index/canonicalize")
        {
            var updated = Run("""
                INSERT OR IGNORE INTO file_locations(game_domain,mod_id,file_id,path,size,added_at,updated_at)
                SELECT game_domain,mod_id,file_id,path,size,downloaded_at,updated_at FROM file_index WHERE path<>''
                """);
            return new { ok = true, updated };
        }
        if (route is "POST /api/index/idm-backfill" or "POST /api/index/sync")
        {
            var records = History().ToArray();
            int matched = 0, updated = 0;
            foreach (var entry in records)
            {
                var match = Regex.Match(Text(entry, "url"), @"nexus-cdn\.com/(\d+)/(\d+)/");
                if (!match.Success) continue;
                var name = Path.GetFileName(Text(entry, "finalName", "fileName"));
                var rows = Rows("SELECT * FROM file_index WHERE filename=$0 COLLATE NOCASE", name);
                if (rows.Count != 1) continue;
                matched++;
                var game = Text(One("SELECT game_domain FROM game_meta WHERE game_id=$0", match.Groups[1].Value), "game_domain");
                if (game != "" && Game(rows[0]) != "" && Game(rows[0]) != game) continue;
                updated += Run("UPDATE assets SET decision='candidate',game_domain=$1,mod_id=$2,evidence='IDM 历史',confidence=55 WHERE path=$0 AND decision='unknown'",
                    Text(rows[0],"path"),game,match.Groups[2].Value);
            }
            return new { ok = true, records = records.Length, matched, updated };
        }
        if (route == "POST /api/meta/from-archives")
        {
            int scanned = 0, enriched = 0, images = 0;
            foreach (var row in Rows("SELECT * FROM file_index WHERE status='present' AND (path LIKE '%.zip' OR path LIKE '%.rar' OR path LIKE '%.7z')"))
            {
                try
                {
                    scanned++;
                    var (text, _, cover) = InspectArchive(Text(row, "path"));
                    if (text == "" && cover == null) continue;
                    string Field(string key) => Regex.Match(text, @"(?im)^[ \t]*(?:" + key + @")[ \t]*[=:][ \t]*([^\r\n]+)").Groups[1].Value.Trim();
                    enriched += Run("""
                        UPDATE file_index SET mod_name=coalesce(nullif($3,''),mod_name),author=coalesce(nullif($4,''),author),
                        version=coalesce(nullif($5,''),version) WHERE game_domain=$0 AND mod_id=$1 AND file_id=$2
                        """, Game(row), Mod(row), FileId(row), Field("nameasbundle|name|mod name"), Field("author"), Field("version|mod version"));
                    if (cover != null)
                    {
                        var image = CacheCover(cover);
                        images += Run("""
                            INSERT INTO asset_media(path,image,source,state,updated) VALUES($0,$1,'归档','ready',$2)
                            ON CONFLICT(path) DO UPDATE SET image=$1,source='归档',state='ready',error='',updated=$2
                            WHERE source<>'Nexus'
                            """, Text(row,"path"), image, Now);
                    }
                }
                catch (Exception ex) when (ex is IOException or InvalidDataException or UnauthorizedAccessException) { }
            }
            return new { ok = true, scanned, enriched, images };
        }
        throw new KeyNotFoundException();
    }
    private static string ImagePath(string key, string ext)
    {
        var dir = Path.Combine(DataDir, "meta"); Directory.CreateDirectory(dir);
        return Path.Combine(dir, Digest(key) + ext);
    }
    private async Task<JsonNode> Graph(string query, object variables, bool collection = false)
    {
        using var response = await http.PostAsJsonAsync(collection ? "https://api.nexusmods.com/v2/graphql" : "https://api-router.nexusmods.com/graphql", new { query, variables });
        response.EnsureSuccessStatusCode();
        var data = await response.Content.ReadFromJsonAsync<JsonObject>();
        return data?["data"] ?? throw new ArgumentException("Nexus 未返回有效数据");
    }
    private static string CollectionArchive(JsonObject file)
    {
        var uri = Text(file,"uri");
        if (Archive(uri) && Clean(uri)==uri) return uri;
        var ext = Text(file,"detectedFileExtension").TrimStart('.').ToLowerInvariant();
        if (ext is not ("zip" or "7z" or "rar" or "fomod")) return "";
        var title = Clean(Text(file,"name"),130);
        if (Archive(title)) title = Path.GetFileNameWithoutExtension(title);
        return Clean($"{title}-{Mod(file)}-{FileId(file)}.{ext}");
    }

    private async Task<object> ImportUrl(JsonObject body)
    {
        var url = Text(body, "url");
        var match = Regex.Match(url, @"^https://(?:www\.)?nexusmods\.com/(?:games/)?([\w-]+)/collections/([\w-]+)(?:/revisions/(\d+))?");
        if (!match.Success) throw new ArgumentException("请填写 Nexus 合集网址");
        string domain = match.Groups[1].Value, slug = match.Groups[2].Value;
        var data = await Graph("""
            query($slug:String!,$domainName:String,$revision:Int){
              collection(slug:$slug,domainName:$domainName){name game{id domainName name}}
              collectionRevision(slug:$slug,domainName:$domainName,revision:$revision){
                id revisionNumber totalSize modFiles{optional file{fileId modId name category detectedFileExtension version sizeInBytes uri mod{name author}}}
              }
            }
            """, new { slug, domainName = domain, revision = int.TryParse(match.Groups[3].Value, out var n) ? n : (int?)null }, true);
        var rev = data["collectionRevision"] ?? throw new ArgumentException("无法读取合集修订");
        var items = new JsonArray();
        foreach (var entry in rev["modFiles"]!.AsArray())
        {
            if (entry?["file"] is not JsonObject file || Text(file,"category")=="REMOVED")
                throw new ArgumentException("合集包含无法读取的文件，已保留原清单。请在 Nexus 检查下架项。");
            items.Add(Obj(new
            {
                modId = Mod(file),
                fileId = FileId(file),
                uri = CollectionArchive(file), optional=Flag(entry!,"optional"),
                modName = Text(file["mod"], "name"),
                author = Text(file["mod"], "author"),
                version = Text(file, "version"),
                sizeBytes = Num(file, "sizeInBytes")
            }));
        }
        var input = Obj(new
        {
            slug,
            gameDomain = domain,
            gameId = Text(data["collection"]?["game"], "id"),
            gameName = Text(data["collection"]?["game"], "name"),
            pageUrl = match.Value,
            name = Text(data["collection"], "name"),
            revision = Num(rev, "revisionNumber"),
            revisionId = Text(rev, "id"),
            totalSize = Num(rev, "totalSize"),
            items
        });
        if (Flag(body,"preview")) return new {ok=true, manifest=input};
        lock (gate) return Atomic(() => Manifest(input));
    }
    private async Task<object> Online(string path, JsonObject body)
    {
        if (path == "/api/collections/import-url") return await ImportUrl(body);
        List<JsonObject> rows;
        lock (gate) rows = path == "/api/index/identify" || (path=="/api/meta/enrich" && body.ContainsKey("fileId")) ? Rows("SELECT * FROM file_index WHERE " + Key, Game(body), Mod(body), FileId(body)) :
            Rows("SELECT * FROM file_index WHERE status='present' ORDER BY updated_at DESC");
        if (path == "/api/index/identify-loose") rows = rows.Where(x => Text(x, "official_file_id") == "").Take((int)Math.Clamp(Num(body, "limit", 5), 1, 50)).ToList();
        int identified = 0, errors = 0, match = 0, mismatch = 0, unknown = 0, fetched = 0, images = 0;
        var games = new Dictionary<string, string>(); var seen = new Dictionary<string, JsonArray>();
        foreach (var row in rows)
        {
            var domain = Game(row); var mod = Text(row, "official_mod_id", "mod_id");
            try
            {
                if (!games.TryGetValue(domain, out var gameId))
                {
                    lock (gate) gameId = Text(One("SELECT game_id FROM game_meta WHERE game_domain=$0", domain), "game_id");
                    if (gameId == "" && domain != "") gameId = Text((await Graph("query($d:String!){game(domainName:$d){id}}", new { d = domain }))["game"], "id");
                    games[domain] = gameId;
                }
                if (path == "/api/meta/enrich")
                {
                    if (!int.TryParse(gameId, out var gameNumber) || !int.TryParse(mod, out var modNumber) || seen.ContainsKey(domain + ":" + mod)) continue;
                    seen[domain + ":" + mod] = [];
                    var data = await Graph("query($ids:[CompositeIdInput!]!){legacyMods(ids:$ids){nodes{modId name version author summary thumbnailUrl game{id name domainName}}}}", new { ids = new[] { new { gameId = gameNumber, modId = modNumber } } });
                    var node = data["legacyMods"]?["nodes"]?.AsArray().FirstOrDefault();
                    if (node == null || Mod(node)!=mod || Text(node["game"],"domainName")!=domain) continue;
                    var image = "";
                    if (Uri.TryCreate(Text(node, "thumbnailUrl"), UriKind.Absolute, out var uri) && uri.Scheme == "https" && uri.Host.EndsWith(".nexusmods.com", StringComparison.OrdinalIgnoreCase))
                    {
                        var bytes = await http.GetByteArrayAsync(uri);
                        if (bytes.Length < 4000000) { image = ImagePath(domain + mod, ".jpg"); await File.WriteAllBytesAsync(image, bytes); images++; }
                    }
                    lock (gate)
                    {
                        Run("INSERT OR REPLACE INTO game_meta(game_domain,game_id,name,updated_at) VALUES($0,$1,$2,$3)", domain, gameId, Text(node["game"], "name"), Now);
                        Run("""
                            INSERT OR REPLACE INTO mod_meta(mod_id,game_id,name,version,author,summary,image_path,game_name,game_domain,fetched_at)
                            VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9)
                            """, mod, gameId, Text(node, "name"), Text(node, "version"), Text(node, "author"), Text(node, "summary"), image, Text(node["game"], "name"), domain, Now);
                    }
                    fetched++; continue;
                }
                JsonNode? candidate = null;
                if (gameId != "" && int.TryParse(mod, out _))
                {
                    var key = gameId + ":" + mod;
                    if (!seen.TryGetValue(key, out var list))
                    {
                        var data = await Graph("query($g:ID!,$m:ID!){modFiles(gameId:$g,modId:$m){fileId name version sizeInBytes}}", new { g = gameId, m = mod });
                        list = data["modFiles"]?.AsArray() ?? []; seen[key] = list;
                    }
                    candidate = list.FirstOrDefault(x => FileId(x) == Text(row, "official_file_id", "file_id"));
                }
                if (path == "/api/index/check-size")
                {
                    var expected = Num(candidate, "sizeInBytes");
                    if (expected <= 0) { unknown++; continue; }
                    var actual = new FileInfo(Text(row, "path")).Length;
                    if (expected == actual) match++; else mismatch++;
                    lock (gate) Run("INSERT OR REPLACE INTO file_size_checks VALUES($0,$1,$2,$3,$4,$5,$6)", domain, Mod(row), FileId(row), expected, actual, expected == actual ? "match" : "mismatch", Now);
                    continue;
                }
                var source = "fileId"; var fileId = FileId(candidate);
                if (candidate == null)
                {
                    var local = new FileInfo(Text(row, "path"));
                    if (!local.Exists || local.Length > 4294967296L || !Archive(local.Name)) continue;
                    using var stream = local.OpenRead();
                    var hash = Convert.ToHexString(await MD5.HashDataAsync(stream)).ToLowerInvariant();
                    var hashes = (await Graph("query($m:String!){fileHash(md5:$m){gameId modFileId modFile{modId name version}}}", new { m = hash }))["fileHash"]?.AsArray().Where(h => gameId == "" || Text(h, "gameId") == gameId).ToList();
                    if (hashes?.Count != 1) continue;
                    source = "md5"; candidate = hashes[0]?["modFile"]; mod = Mod(candidate); fileId = Text(hashes[0], "modFileId");
                }
                if (fileId == "" || mod == "") continue;
                lock (gate) Run("UPDATE file_index SET official_mod_id=$3,official_file_id=$4 WHERE " + Key, domain, Mod(row), FileId(row), mod, fileId);
                identified++;
                if (path == "/api/index/identify") return new { ok = true, source, match = new { modId = mod, fileId, name = Text(candidate, "name") } };
            }
            catch (Exception e) when (e is HttpRequestException or IOException or TaskCanceledException or ArgumentException) { errors++; if (errors >= 3) break; }
        }
        return new { ok = errors == 0 || identified + fetched + match + mismatch > 0, error = errors > 0 ? "Nexus 请求未完成" : "", scanned = rows.Count, @checked = path.EndsWith("check-size") ? match + mismatch : rows.Count, identified, errors, match, mismatch, unknown, fetched, images, candidates = rows.Count };
    }
}
