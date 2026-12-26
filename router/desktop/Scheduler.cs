namespace ModTrace;

internal sealed partial class Router
{
    private static string Game(JsonNode? b) => Text(b, "gameDomain", "game_domain", "game").ToLowerInvariant();
    private static string Mod(JsonNode? b) => Text(b, "modId", "mod_id");
    private static string FileId(JsonNode? b) => Text(b, "fileId", "file_id");
    private static string Filename(JsonNode? b) => Text(b, "filename", "uri", "fileName");
    private const string Key = "game_domain=$0 AND mod_id=$1 AND file_id=$2";
    private static string Folder(JsonNode meta, bool suffix = true)
    {
        var slug = Clean(Text(meta, "slug"), 32);
        return Clean(Clean(Text(meta, "name"), 100) + (suffix && slug != "_" ? " [" + slug + "]" : ""), 120);
    }
    private void TaskRow(JsonNode item, string game, string state = "queued", string tag = "")
    {
        if (Mod(item) == "" || FileId(item) == "") return;
        Run("""
            INSERT INTO file_tasks(game_domain,mod_id,file_id,filename,mod_name,version,size,status,created_at,updated_at,dispatched_at,completed_at)
            VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10)
            ON CONFLICT(game_domain,mod_id,file_id) DO UPDATE SET
             filename=coalesce(nullif(excluded.filename,''),filename),mod_name=coalesce(nullif(excluded.mod_name,''),mod_name),
             version=coalesce(nullif(excluded.version,''),version),updated_at=excluded.updated_at,
             size=max(size,excluded.size),
             status=CASE WHEN excluded.status IN ('completed','dispatched') THEN excluded.status ELSE status END,
             dispatched_at=max(dispatched_at,excluded.dispatched_at),completed_at=max(completed_at,excluded.completed_at)
            """, game, Mod(item), FileId(item), Filename(item), Text(item, "modName", "mod_name"), Text(item, "exactVersion", "version"), Num(item, "exactBytes", Num(item, "size")), state, Now, state == "dispatched" ? Now : 0, state == "completed" ? Now : 0);
        if (tag != "") Run("INSERT OR IGNORE INTO collection_file_links(collection_id,game_domain,mod_id,file_id,added_at) VALUES($0,$1,$2,$3,$4)", tag, game, Mod(item), FileId(item), Now);
    }
    private static string Transition(string state, string action) => (state, action) switch
    {
        ("queued" or "resolving" or "retry", "pause") => "paused",
        ("paused" or "queued" or "resolving" or "retry" or "verification" or "failed", "cancel") => "cancelled",
        ("paused" or "cancelled" or "failed" or "verification", "resume") => "queued",
        _ => throw new ArgumentException("当前状态不允许此操作")
    };
    private object TaskAction(string route, JsonObject b)
    {
        if (route.EndsWith("control"))
        {
            var row = One("SELECT * FROM file_tasks WHERE " + Key, Game(b), Mod(b), FileId(b));
            var state = Transition(Text(row, "status"), Text(b, "action"));
            Run("UPDATE file_tasks SET status=$3,updated_at=$4 WHERE " + Key, Game(b), Mod(b), FileId(b), state, Now);
        }
        else
        {
            var tag = b["collection"] is JsonObject c && Text(c, "name") != "" ? Folder(c) : Text(b, "collectionId");
            foreach (var item in b["items"] as JsonArray ?? new JsonArray((b["item"] ?? b).DeepClone()))
                if (item != null) TaskRow(item, Game(b) == "" ? Game(item) : Game(b), "queued", tag);
        }
        return Ok;
    }
    private void SetJob(long id, string state, string reason = "", long until = 0)
    {
        Run("UPDATE queue_jobs SET state=$1,lease='',reason=$2,until_ms=$3 WHERE id=$0", id, state, reason, until);
        if (state is "queued" or "paused" or "cancelled" or "failed" or "skipped")
            Run("""
                UPDATE file_tasks SET status=$1,last_error=$2,updated_at=$3,dispatched_at=0
                WHERE status<>'completed' AND (game_domain,mod_id,file_id) IN
                  (SELECT game_domain,mod_id,file_id FROM queue_jobs WHERE id=$0)
                """, id, state, reason, Now);
    }
    private object QueueAction(string route, JsonObject b)
    {
        if (route.EndsWith("control"))
        {
            var id = Num(b, "id");
            var next = Transition(Text(One("SELECT state FROM queue_jobs WHERE id=$0", id), "state"), Text(b, "action"));
            SetJob(id, next);
            if (next == "queued") Run("UPDATE queue_jobs SET retries=0,attempt_id='' WHERE id=$0", id);
            return Ok;
        }
        if (b["items"] is not JsonArray items || items.Count is 0 or > 5000 || !Regex.IsMatch(Game(b), "^[a-z0-9_-]{2,64}$")) throw new ArgumentException("无效的合集");
        var gameDomain = Game(b);
        var gameId = Text(b, "gameId");
        var subdir = Folder(b, Flag(b, "suffix", true));
        ResolveDir(subdir);
        var added = 0;
        var reused = 0;
        long savedBytes = 0;
        foreach (var item in items.OfType<JsonObject>())
        {
            var modId = Mod(item); var fileId = FileId(item);
            if (new[] { modId, fileId, gameId }.Any(x => !Regex.IsMatch(x, "^[1-9][0-9]{0,15}$"))) throw new ArgumentException("无效的文件编号");
            var payload = Obj(new
            {
                gameDomain,
                gameId,
                modId,
                fileId,
                filename = Clean(Required(Filename(item))),
                subdir,
                collectionId = Folder(b),
                revision = Num(b, "revision"),
                source = "queue",
                gap = Math.Clamp(Num(b, "gapSeconds", 5), 2, 600) * 1000,
                limit = Math.Clamp(Num(b, "limit", 2), 1, 5),
                modName = Text(item, "modName"),
                version = Text(item, "version"),
                exactBytes = Num(item, "exactBytes"),
                onExisting = Flag(item, "replace") ? "replace" : "skip",
                referrer = $"https://www.nexusmods.com/{gameDomain}/mods/{modId}?tab=files&file_id={fileId}"
            });
            if (!Flag(item,"replace") && Indexed(payload))
            {
                TaskRow(payload, gameDomain, "completed", Folder(b));
                reused++;
                savedBytes += Num(One("SELECT size FROM file_index WHERE "+Key,gameDomain,modId,fileId),"size");
                continue;
            }
            TaskRow(payload, gameDomain, "queued", Folder(b));
            var changed = Run("""
                INSERT INTO queue_jobs(game_domain,mod_id,file_id,payload) VALUES($0,$1,$2,$3)
                ON CONFLICT(game_domain,mod_id,file_id) DO UPDATE SET payload=excluded.payload,state='queued',
                reason='',until_ms=0,lease='',retries=0,attempt_id='' WHERE queue_jobs.state IN ('completed','skipped','cancelled','failed')
                """, gameDomain, modId, fileId, payload.ToJsonString());
            if (changed > 0) Run("UPDATE file_tasks SET status='queued',last_error='' WHERE " + Key + " AND status IN ('cancelled','failed','skipped')", gameDomain, modId, fileId);
            added += changed;
        }
        return new { ok = true, added, merged = items.Count - added - reused, reused, savedBytes };
    }
    private object Claim()
    {
        Run("UPDATE queue_jobs SET state='queued',lease='',until_ms=0 WHERE state='resolving' AND until_ms<=$0", Now);
        var wait = Num(One("SELECT max(next_at,cooldown) n FROM queue_clock"), "n") - Now;
        if (wait > 0) return new { ok = true, wait };
        var row = One("SELECT * FROM queue_jobs WHERE state IN ('queued','retry') AND until_ms<=$0 ORDER BY id LIMIT 1", Now);
        if (row == null) return new { ok = true, idle = One("SELECT 1 FROM queue_jobs WHERE state IN ('sent','retry','resolving') LIMIT 1") == null };
        var item = JsonNode.Parse(Text(row, "payload"))!;
        if (Text(item,"onExisting")!="replace" && Indexed(item))
        {
            TaskRow(item,Game(item),"completed",Text(item,"collectionId"));
            SetJob(Num(row,"id"),"completed","复用本地归档");
            return new {ok=true,wait=2000};
        }
        if (Num(One("SELECT count(*) n FROM queue_jobs WHERE state IN ('sent','resolving')"), "n") >= Num(item, "limit", 2)) return new { ok = true, wait = 2000 };
        var id = Num(row, "id"); var lease = Guid.NewGuid().ToString("N");
        Run("UPDATE queue_jobs SET state='resolving',lease=$1,until_ms=$2 WHERE id=$0", id, lease, Now + 120000);
        Run("UPDATE queue_clock SET next_at=$0", Now + Num(item, "gap"));
        return new { ok = true, job = new { id, lease, modId = Mod(item), fileId = FileId(item), gameDomain = Game(item), gameId = Text(item, "gameId") } };
    }
    private object Resolve(JsonObject b)
    {
        var id = Num(b, "id");
        var row = One("SELECT * FROM queue_jobs WHERE id=$0 AND lease=$1 AND state='resolving' AND until_ms>$2", id, Text(b, "lease"), Now);
        if (row == null) return new { ok = false, stale = true, error = "任务已暂停、取消或租约过期" };
        var item = JsonNode.Parse(Text(row, "payload"))!.AsObject();
        if (Text(b, "url") == "" || Text(b, "code") is "requires_login" or "login" or "challenge")
        {
            switch (Text(b, "code"))
            {
                case "offline": SetJob(id, "queued", "等待浏览器连接", Now + 2000); break;
                case "challenge": case "login": case "requires_login": SetJob(id, "verification", "请在 Nexus 完成验证"); break;
                case "rate_limited":
                    var strike = Math.Min(6, Num(One("SELECT strike FROM queue_clock"), "strike") + 1);
                    var until = Now + Math.Clamp(Num(b, "retryAfterSeconds"), 30L << (int)(strike - 1), 3600) * 1000;
                    Run("UPDATE queue_clock SET strike=$0,cooldown=max(cooldown,$1)", strike, until);
                    SetJob(id, "retry", "Nexus 限流", until); break;
                default:
                    var retries = Num(row, "retries") + 1;
                    Run("UPDATE queue_jobs SET retries=$1 WHERE id=$0", id, retries);
                    if (retries >= 3) SetJob(id, "failed", "无法解析下载链接");
                    else SetJob(id, "retry", "稍后重新解析", Now + 1500 * retries);
                    break;
            }
            return Ok;
        }
        item["url"] = Text(b, "url");
        try
        {
            var result = Obj(Dispatch(item, id));
            if (Text(result, "skipped") == "active") Run("UPDATE queue_jobs SET state='sent',lease='',attempt_id=$1 WHERE id=$0", id, Text(result, "id"));
            else if (Text(result, "skipped") != "" || Flag(result, "dryRun")) SetJob(id, "skipped", Flag(result, "dryRun") ? "演练模式" : "已跳过");
            Run("UPDATE queue_clock SET strike=0,next_at=max(next_at,$0)", Now + Num(item, "gap"));
            return Ok;
        }
        catch
        {
            if (One("SELECT 1 FROM queue_jobs WHERE id=$0 AND state='resolving'", id) != null) SetJob(id, "failed", "下发失败");
            throw;
        }
    }
}
