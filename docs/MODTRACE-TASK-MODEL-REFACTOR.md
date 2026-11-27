# ModTrace 文件任务模型改造方案

> **状态：已实施（schema v2）**。实现以 `docs/MODTRACE.md` 为准；本文件保留设计推导。
> 与原文的偏差：`file_index.collection` 单值列已删除（标签只存 `collection_file_links`）；
> 旧 `tasks` 表仍写入但 UI 不再读取；`collection_file_links` 由 Collection 清单同步建立，而不仅由下载任务建立。

把 router 下载任务组织从「Collection 主键」改为「文件任务主键」，Collection 降级为任务上的标签/引用关系。

分支：`feature/modtrace-1.0.0`。本方案只改 router 内部，不触碰下载执行链路。

---

## 0. 边界确认（先对齐，再谈改造）

下载链路实际归属，全部按现有代码核对：

| 层 | 文件 | 职责 | 改造态度 |
|---|---|---|---|
| **下载执行（触发 IDM）** | `extension/background.js` | `chrome.downloads.onCreated` → `handleCreated()` 取消浏览器下载 → `callBridge('/download')`；Collection 面板 `nd:collectionSend` → `collectionSend()` → `callBridge('/download')` | **只读，不删不改**。文件任务管道不重新实现下载触发 |
| **下载转发到 IDM** | `bridge/server.js`（38765） | `/download` 调 `IDMan.exe /n /d`；`/check` 查磁盘；`/idmHistory` 读 IDM 记录 | **只读调用，未修改** |
| **IDM 去重判定核心** | `bridge` + `extension/lib/collection-utils.js` `matchIdmRecord` | 文件名 + subdir 磁盘检查 + IDM 历史匹配 | **只读调用，未修改** |
| router 透传 | `router/lib/bridge-client.js` + `router/server.js /api/download` | router UI「重新下载」时 `bridge.download()` + `indexer.upsert({status:'pending'})` | **保留，文件任务管道复用它，不改实现** |
| **任务记录 / 索引 / 去重查询 / UI** | `router/`（38766） | `tasks` 表、`file_index`、`/api/tasks`、`/api/check-duplicate`、`/api/index/note-dispatched`、本地面板 | **本次改造范围** |
| 扩展 → router 同步 | `extension/collection.js` `syncTaskToRouter` → `ModTrace.syncTask` → `nd:modtraceTask` → `/api/tasks` | 扩展 fire-and-forget 上报任务进度 | **入口不变**，router 内部解释方式改变 |

**关键结论**：下载是扩展触发并直接交给 bridge/IDM 的；router 从不主动触发主流程下载。router 的文件任务管道「调用现有下载逻辑」指的是：
- 对扩展已派发的下载：router 只调用现有的 `/api/index/note-dispatched`（标记 pending）与 `/api/tasks`（记录任务）——这两个端点已存在，不改。
- 对 router UI 发起的重下：router 调用现有的 `/api/download` 透传（→ `bridge.download()`）——已存在，不改。
- 去重：router 调用现有的 `indexer.checkDuplicate()` / `indexer.find()` / `bridge.check()` / `bridge.idmHistory()` / `matchIdmRecord`——全部只读复用，不写第二套规则。

---

## 1. 改造前后任务模型对比

### 1.1 现状（Collection 主键）

`db.js` 的 `tasks` 表（`extension-sync.recordTask` 写入）：

```sql
CREATE TABLE tasks (
  id              TEXT PRIMARY KEY,        -- 'collection:<slug>:<rev>:<ts>' 或 'mod:<modId>:<fileId>:<ts>'
  kind            TEXT NOT NULL DEFAULT 'mod',  -- 'mod' | 'collection'
  status          TEXT NOT NULL DEFAULT 'queued',
  collection_id   TEXT NOT NULL DEFAULT '',
  collection_name TEXT NOT NULL DEFAULT '',
  game_domain     TEXT NOT NULL DEFAULT '',
  total           INTEGER NOT NULL DEFAULT 0,   -- kind='collection' 时=文件数
  done            INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL DEFAULT 0,
  payload         TEXT NOT NULL '{}'           -- items[] / item / collection
);
```

问题：
- 一个 `kind='collection'` 任务行绑死一个 collection，里面 N 个文件的状态被聚合成 `done/total`，单文件失败被淹没。
- 同一文件被两个 Collection 引用时，是两条不同的 `tasks` 行（各自 `collection_id` 不同），router 侧无法跨 Collection 去重。
- `file_index.collection` 是单值 TEXT 列（一文件→一 collection 字符串），物理绑定，无法多对多。

### 1.2 改造后（文件任务主键）

新增 `file_tasks` 表 + `collection_file_links` 关联表；`tasks` 表保留为「兼容入口」（扩展上报仍走 `/api/tasks`，router 内部把它拆成文件任务）。

```sql
-- 文件任务：主键 (game_domain, mod_id, file_id)。
-- Nexus 的 mod_id 是按游戏分配的（nexusmods.com/{game}/mods/{modId}），
-- Skyrim 的 mod #1234 与 Fallout 4 的 mod #1234 是完全不同的 mod，
-- 所以 game_domain 必须进主键，不同游戏的 mod 天然隔离管理。
CREATE TABLE file_tasks (
  game_domain   TEXT NOT NULL,               -- 游戏域名（如 skyrimspecialedition），主键维度
  mod_id        TEXT NOT NULL,
  file_id       TEXT NOT NULL,
  filename      TEXT NOT NULL DEFAULT '',
  size          INTEGER NOT NULL DEFAULT 0,
  source_url    TEXT NOT NULL DEFAULT '',     -- 派发时用的直链（来自扩展 resolveByFileId）
  mod_name      TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'queued',  -- queued | downloading | completed | failed
  retries       INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT NOT NULL DEFAULT '',
  dispatched_at INTEGER NOT NULL DEFAULT 0,    -- 扩展 collectionSend/handleCreated 成功时刻
  completed_at  INTEGER NOT NULL DEFAULT 0,    -- 落盘转 present 时刻
  created_at    INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL DEFAULT 0,
  -- 与 file_index 对齐：官方身份，去重时别名也指向同一行
  official_mod_id  TEXT NOT NULL DEFAULT '',
  official_file_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (game_domain, mod_id, file_id)
);
CREATE INDEX idx_file_tasks_status ON file_tasks(status);
CREATE INDEX idx_file_tasks_recent ON file_tasks(created_at DESC);
CREATE INDEX idx_file_tasks_game ON file_tasks(game_domain);

-- Collection ↔ 文件任务 多对多关联（替代 file_index.collection 单值列）
-- collection_id 已由 (gameDomain, slug) 派生，隐含游戏维度；
-- game_domain 冗余列方便按游戏聚合查询，不必每次 JOIN collection_meta
CREATE TABLE collection_file_links (
  collection_id      TEXT NOT NULL,           -- 对齐 collection_meta.id（目录名派生）
  game_domain        TEXT NOT NULL DEFAULT '',-- 冗余：= collection_meta.game_domain，便于按游戏筛选
  mod_id             TEXT NOT NULL,
  file_id            TEXT NOT NULL,
  revision_required  TEXT NOT NULL DEFAULT '',-- manifest 里要求的版本
  manifest_version   TEXT NOT NULL DEFAULT '',-- manifest 里登记的文件版本
  added_at           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection_id, mod_id, file_id)
);
CREATE INDEX idx_links_collection ON collection_file_links(collection_id);
CREATE INDEX idx_links_file ON collection_file_links(game_domain, mod_id, file_id);
```

> **为什么 game_domain 进主键**：Nexus 的 mod_id 是 per-game 分配的，URL `nexusmods.com/{game}/mods/{modId}` 里同一个数字在不同游戏指向不同 mod。仅凭 `(mod_id, file_id)` 无法全局唯一标识一个文件，跨游戏会撞键。带上 `game_domain` 后，Skyrim 和 Fallout 4 的同名 mod_id 自然落成两行，互不干扰，也方便「按游戏分组管理」的 UI 与查询。

### 1.3 对比表

| 维度 | 改造前 | 改造后 |
|---|---|---|
| 任务主键 | `tasks.id`（字符串，按 collection 批或单 mod 生成） | `file_tasks.(game_domain, mod_id, file_id)` |
| 游戏隔离 | 无（mod_id 被当作全局，跨游戏有撞键风险） | game_domain 进主键，不同游戏的 mod 天然分行管理 |
| 组织方式 | Collection → 一批文件 | 文件任务 → 0..N 个 Collection 标签 |
| 同文件跨 Collection | 两条 tasks 行，互不可见 | 一行 file_tasks，`collection_file_links` 多挂 |
| 散装下载 | `kind='mod'` 单独一条 tasks 行 | 同一张 file_tasks 表，links 为空 |
| 去重位置 | Collection 内 `check()` 走 manifest | 文件任务创建时查 `file_index`/`file_aliases` + 现有 `checkDuplicate`，按 `(game_domain, mod_id, file_id)` 去重 |
| 状态粒度 | `done/total` 聚合 | 每行 file_tasks 独立 status |
| 失败影响 | 整个 collection 任务标失败 | 单文件 failed，其他不受影响 |
| Collection 视图 | `file_index.collection` 单列物理过滤 | `collection_file_links` JOIN 查询视图 |

---

## 2. 流程伪代码：Collection manifest → 文件任务 → 去重 → 调用现有下载逻辑

两个入口，共用同一条文件任务管道。标注 `[现有]` = 调用已有函数不改实现；`[新增]` = 本次新写。

### 2.1 入口 A：扩展 Collection 面板「下载选中」（主流程，扩展触发下载）

扩展侧不变（`collection.js` 仍逐文件 `nd:collectionSend` → `collectionSend` → bridge/IDM；`syncTaskToRouter('collection', plan, ...)` 仍上报）。router 侧把上报解释成文件任务：

```
function onExtensionTaskReport(payload):                       [新增] router /api/tasks 新解释
  if payload.kind == 'collection':
    collectionId = derive(payload.collection)                  [现有] collections.canonicalId
    gameDomain = payload.collection.gameDomain                 [现有] core.text
    for item in payload.items:
      ensureFileTask(item, gameDomain, sourceCollection=collectionId)  [新增] 见 2.3
      upsertLink(collectionId, gameDomain, item.modId, item.fileId,   [新增] 写 collection_file_links
                  revision_required=item.version)
    # 不在 router 触发下载：扩展已经 collectionSend 过了
    return
  if payload.kind == 'mod':
    ensureFileTask(payload.item, payload.gameDomain,           [新增] 散装，见 2.4
                   sourceCollection='')
    return

function onNoteDispatched(gameDomain, modId, fileId, url):     [现有] /api/index/note-dispatched 端点
  indexer.upsert({modId, fileId, game:gameDomain, status:'pending', ...})  [现有] indexer.upsert，不改
  markFileTaskDispatched(gameDomain, modId, fileId, url)       [新增] 更新 file_tasks.dispatched_at + status='downloading'
```

### 2.2 入口 B：router UI「重新下载」（router 透传触发）

```
function routerUiRedownload(gameDomain, modId, fileId):        [新增] UI 按钮调用新内部函数
  task = ensureFileTask({modId, fileId}, gameDomain,            [新增] 见 2.3（含去重）
                        sourceCollection='')
  if task.status == 'completed' and not userForce: return       [新增] 已完成默认跳过
  result = bridge.download({url, filename, onExisting:'skip'})  [现有] bridge-client.download，不改
  if result.ok:
    indexer.upsert({modId, fileId, game:gameDomain, status:'pending', ...})  [现有] indexer.upsert，不改
    markFileTaskDispatched(gameDomain, modId, fileId, url)      [新增]
  else:
    markFileTaskFailed(gameDomain, modId, fileId, result.error) [新增]
```

### 2.3 核心：ensureFileTask（去重位置上移到这里，按 (game_domain, mod_id, file_id) 去重）

```
function ensureFileTask(item, gameDomain, sourceCollection):
  modId, fileId = item.modId, item.fileId                       [现有] core.text
  # —— 去重：先按 (game_domain, mod_id, file_id) 查现有任务 ——
  existing = fileTasksFind(gameDomain, modId, fileId)           [新增] SELECT file_tasks WHERE game_domain/mod_id/file_id
  if existing:
    if sourceCollection: upsertLink(sourceCollection, gameDomain, modId, fileId, item.version)  [新增]
    return existing                                            # 复用，不重复创建、不重复下载
  # —— 再查本地索引。现有 indexer.find 是 2 参数 (modId,fileId)，
  #     返回行带 game 列；若 game 不匹配则视为不同游戏的文件，不算命中 ——
  indexed = indexer.find(modId, fileId)                        [现有] indexer.find（含 file_aliases 别名解析），不改
  if indexed and gameMatch(indexed.game, gameDomain):           [新增] gameMatch: 双方非空且相等；任一为空放行（兼容历史无 game 行）
    if indexed.status == 'present':
      ft = createFileTask(item, gameDomain, status='completed', [新增] 已落盘，直接建为 completed
                          completedAt=indexed.downloaded_at)
      if sourceCollection: upsertLink(...)                      [新增]
      return ft                                                # 不派发
  dup = await indexer.checkDuplicate({modId, fileId,           [现有] indexer.checkDuplicate，不改
                                       game:gameDomain, filename:item.uri, version:item.version})
  # checkDuplicate 已接收 game 字段（扩展一直传），Phase 2 会让它用 game 过滤；
  # Phase 1 在 ensureFileTask 侧对 dup 结果同样做 gameMatch 兜底
  if dup.exists and not dup.stale and gameMatch(dup.game, gameDomain):  [新增] gameMatch 兜底
    ft = createFileTask(item, gameDomain, status='completed')   [新增] 现有去重判存在
    if sourceCollection: upsertLink(...)                        [新增]
    return ft
  # —— 确实需要下载：建 queued 任务 ——
  ft = createFileTask(item, gameDomain, status='queued')        [新增]
  if sourceCollection: upsertLink(...)                          [新增]
  return ft
  # 注意：这里不主动触发下载。是否派发取决于入口：
  #   入口 A（扩展）：扩展自己 collectionSend 过了，router 只记录
  #   入口 B（router UI）：调用方接着走 bridge.download()
```

> `gameMatch(indexedGame, requestedGame)`：双方都非空时必须相等；任一方为空时放行（兼容早期索引行/IDM 记录里 game 缺失的情况，不误杀）。这避免 Phase 1 改 indexer.find 签名，只在文件任务层加游戏过滤。


### 2.4 散装下载复用同一管道

```
# 扩展文件页一键下载：background.js handleCreated 拦截浏览器下载 → bridge/IDM（现有，不改）
# 同时扩展经 nd:modtraceTask 上报 kind='mod' → /api/tasks（现有端点，新解释）
# 上报体含 gameDomain（扩展一直从页面 path 解析），router 据此建带游戏维度的文件任务
ensureFileTask({modId, fileId, uri:filename}, gameDomain, sourceCollection='')  [新增] 同 2.3，links 为空
# → file_tasks 一行（game_domain, mod_id, file_id），collection_file_links 无记录
#   去重、状态、重试与 Collection 文件完全一致；不同游戏的散装下载落成不同行
```

### 2.5 完成确认（复用现有有界轮询）

```
# router 启动时已设的 setInterval → indexer.pollPending()            [现有] 不改
# pollPending 把 file_index.status pending→present 后，追加一步：
function onFileLanded(gameDomain, modId, fileId):               [新增] pollPending 成功后回调
  run("UPDATE file_tasks SET status='completed', completed_at=? \
        WHERE game_domain=? AND mod_id=? AND file_id=?")
```

---

## 3. 文件索引表与 Collection 关联表结构 + 迁移

### 3.1 表结构总览（改造后）

| 表 | 主键 | 角色 | 改造 |
|---|---|---|---|
| `file_index` | 第一阶段 `(mod_id, file_id)`（现状）→ **第二阶段 `(game_domain, mod_id, file_id)`** | 本地归档索引（文件名/大小/路径/下载时间/status） | 第一阶段不动结构；第二阶段把 `game_domain` 提进主键并补 `game` 列缺失行，`collection` 列降级为派生缓存 |
| `file_aliases` | `(mod_id, file_id)` | 推测 ID → 官方 ID 别名 | 不动；Phase 2 视需要追加 `game_domain` 列以便按游戏解析别名 |
| `file_tasks` | `(game_domain, mod_id, file_id)` | **新增**：文件任务主键，状态/重试/派发时间 | 新增（第一阶段即带 game_domain） |
| `collection_file_links` | `(collection_id, mod_id, file_id)`（`game_domain` 冗余列） | **新增**：Collection↔文件任务 多对多 | 新增 |
| `collection_files` | `(collection_id, mod_id, file_id)` | manifest 源数据（官方清单） | 不动；作为 `collection_file_links` 的数据源 |
| `collection_meta` | `id` | Collection 元数据 | 不动 |
| `tasks`（旧） | `id` | 兼容入口 | 保留写入（扩展上报不变），router 内部读改为从 `file_tasks` 聚合 |

### 3.2 `file_index` 与 `file_tasks` 的关系

两者职责不同但主键维度对齐（改造后都是 `(game_domain, mod_id, file_id)`）：
- `file_index` = 「这个归档在磁盘上是什么」（已落盘事实，由 `importLocal`/`verifyAll`/`syncFromIdmHistory` 维护）。
- `file_tasks` = 「这个文件要不要下/下到哪一步了」（任务生命周期，由派发与轮询维护）。

一个文件可能：在 `file_tasks` 里是 `completed` 且在 `file_index` 里 `present`（正常）；或 `file_tasks` 里 `queued` 但 `file_index` 里还没有行（待下载）。`ensureFileTask` 用 `indexer.find` 把两者打通：索引已 present → 任务直接 completed。

> **第一阶段过渡期的键差异**：`file_tasks` 一开始就是 `(game_domain, mod_id, file_id)` 三元主键，而 `file_index` 暂时仍是 `(mod_id, file_id)` 二元主键。`ensureFileTask` 用 `gameMatch(indexed.game, gameDomain)` 在文件任务层兜底过滤，避免误把别游戏的索引行当成命中。第二阶段把 `file_index` 主键也改成三元后，这层兜底即可移除，`indexer.find(modId, fileId, gameDomain)` 直接按三元查。

### 3.3 迁移：已有按 Collection 记录的数据怎么处理

启动时一次性迁移（幂等，可重复运行）：

```sql
-- 1) 从旧 tasks 表回填 file_tasks（只处理 kind='mod' 与 kind='collection' 的 items）
--    在 JS 里遍历 tasks.payload.items，对每个 (gameDomain, modId, fileId) 调 ensureFileTask
--    gameDomain 取 payload.collection.gameDomain 或 payload.gameDomain；缺则留空，gameMatch 放行
--    kind='collection' 的 items 同时写 collection_file_links
--    （见 migrateLegacyTasks()，[新增]）

-- 2) 从 collection_files（manifest）补建 collection_file_links
--    game_domain 冗余列取 collection_files.game_domain（缺失则 JOIN collection_meta.game_domain 补）
INSERT OR IGNORE INTO collection_file_links
  (collection_id, game_domain, mod_id, file_id, revision_required, manifest_version, added_at)
  SELECT cf.collection_id,
         COALESCE(NULLIF(cf.game_domain,''), cm.game_domain, '') AS game_domain,
         cf.mod_id, cf.file_id, cf.version, cf.version, cf.updated_at
    FROM collection_files cf
    LEFT JOIN collection_meta cm ON cm.id = cf.collection_id;

-- 3) file_index.collection 单列 → links（只迁移非空且 collection_meta 里存在的）
INSERT OR IGNORE INTO collection_file_links
  (collection_id, game_domain, mod_id, file_id, revision_required, manifest_version, added_at)
  SELECT f.collection,
         COALESCE(NULLIF(f.game,''), cm.game_domain, '') AS game_domain,
         f.mod_id, f.file_id, f.version, f.version, f.updated_at
    FROM file_index f
    LEFT JOIN collection_meta cm ON cm.id = f.collection
   WHERE f.collection <> '';

-- 4) file_index 里已 present 的行，在 file_tasks 里补 completed（若还没有）
INSERT OR IGNORE INTO file_tasks
  (game_domain, mod_id, file_id, filename, size, source_url, mod_name,
   status, completed_at, created_at, updated_at, official_mod_id, official_file_id)
  SELECT COALESCE(NULLIF(game,''), '') AS game_domain,
         mod_id, file_id, filename, size, mod_page, mod_name,
         'completed', downloaded_at, downloaded_at, updated_at, official_mod_id, official_file_id
    FROM file_index
   WHERE status = 'present';
```

迁移后 `file_index.collection` 列不再被新代码写入（保留只读，避免破坏旧查询）；UI 的「按 Collection 查看」改读 `collection_file_links`。

**第二阶段 `file_index` 主键升级时的撞键处理**：把 `(mod_id, file_id)` 升为 `(game_domain, mod_id, file_id)` 时，若存在同一 `(mod_id, file_id)` 但 `game` 不同的多行（历史跨游戏撞键），需要先分离：
- 以 `path`/`filename` 物理身份为主，`core.indexIdentity` + `canonicalizeIndex` 已能合并同一归档；
- 真正分属不同游戏的同名 mod_id 行，迁移时为次行追加 `game_domain` 后缀避免主键冲突，并在日志里标记待人工确认；
- `game` 列为空的旧行，迁移时尽量从 `collection_files.game_domain` 或 IDM 历史 URL 回填；实在回填不了的，`game_domain` 暂留空，`gameMatch` 放行不误杀。

### 3.4 为什么不直接复用 `collection_files` 当关联表

`collection_files` 的语义是「manifest 清单」（官方说这个 Collection 该有哪些文件），它由 GraphQL/扩展同步写入，是**只读源**。`collection_file_links` 的语义是「文件任务实际挂靠在哪些 Collection 上」，会因散装下载、重试、手动解挂而变动。两者分开后：manifest 永远是事实来源，links 是任务侧的活关系，不会互相污染。如果未来想把它们合并成一张表，可在第二阶段稳定后再做，不影响主键改造。

---

## 4. 散装下载如何复用同一管道

散装下载（用户单独下一个 mod，不属任何 Collection）走与 Collection 文件**完全相同**的 `file_tasks` 表，只是 `collection_file_links` 里没有对应行：

- 触发：扩展 `background.js` `handleCreated` 拦截浏览器下载 → bridge/IDM（现有，不改）。
- 记录：扩展 `syncTaskToRouter('mod', [key], ...)` → `/api/tasks` kind='mod'（现有端点，router 新解释）。
- router 新解释：`ensureFileTask({modId, fileId}, gameDomain, sourceCollection='')` → 写一行 `file_tasks (game_domain, mod_id, file_id)`，不写 `collection_file_links`。
- 去重：同样先 `indexer.find` + `indexer.checkDuplicate`，已存在且 `gameMatch` 命中则复用，不重复派发。
- 状态/重试：与 Collection 文件同一套 `status`/`retries`/`last_error`。
- UI：文件任务列表里 `source_collection` 为空的就是散装下载，可单独筛选；不同游戏的散装下载因 `game_domain` 主键天然分行。

结果：散装与 Collection 文件在去重、状态、重试上完全对等，Collection 只是「多了一个标签」；游戏维度天然隔离，Skyrim 散装和 Fallout 4 散装互不干扰。

---

## 5. 状态与重试粒度

- 每行 `file_tasks`（按 `(game_domain, mod_id, file_id)`）独立维护 `status`（queued/downloading/completed/failed）、`retries`、`last_error`。
- 单文件失败只改自己一行，同 Collection 其他文件状态不受影响。
- UI「按 Collection 查看」聚合显示：`该 Collection 下 N 个文件完成 / M 个失败 / K 个待下载`（一条 SQL GROUP BY 出来）。
- UI「按游戏查看」：`file_tasks` 直接 `GROUP BY game_domain` 即可，无需 JOIN。
- 重试：UI 对单条 failed 文件任务提供「重下」按钮 → 走入口 B（router UI 透传 `bridge.download`），`retries++`，成功转 downloading→completed。

---

## 6. 兼容性

- **扩展 Collection 面板 UI/表格不动**（工作记忆已明确）。`collection.js` 的 `syncTaskToRouter`、`nd:collectionSend`、面板交互全部保持。
- **扩展 → router 上报端点不变**：`/api/tasks`、`/api/index/note-dispatched`、`/api/meta/sync` 路径与请求体不变，router 内部解释方式改变。扩展上报体里已含 `gameDomain`（`collection.js` 一直从页面 path 解析并随 `syncTask` 传出），router 直接消费，无需扩展改动。
- **下载转发与 IDM 去重行为对外不变**：`bridge.download`/`bridge.check`/`bridge.idmHistory`/`matchIdmRecord` 一行未改；第一阶段 `indexer.checkDuplicate`/`indexer.find`/`indexer.upsert` 签名与行为不变，只是被文件任务管道调用（`ensureFileTask` 侧用 `gameMatch` 兜底游戏维度）。第二阶段才升级 `indexer.find`/`checkDuplicate` 签名加 `gameDomain`。
- **现有 `/api/index`、`/api/collections`、`/api/collections/check` 响应结构保持向后兼容**，新增字段（`sourceCollections`、`game_domain`）追加不删旧字段。
- 旧 `tasks` 表保留，扩展上报仍写入；router 的「下载任务」标签页改为从 `file_tasks` 聚合渲染，旧表仅供迁移与回滚。

---

## 7. 分阶段实现计划

### 第一阶段：任务模型与去重位置上移（核心，最小风险）

目标：建立文件任务主键 `(game_domain, mod_id, file_id)`，去重在文件任务创建时执行，扩展上报路径不变。

- [ ] `db.js` 新增 `file_tasks`（PK 含 `game_domain`）、`collection_file_links`（带 `game_domain` 冗余列）两表（`CREATE TABLE IF NOT EXISTS`，不删旧表）。
- [ ] 新建 `router/services/file-tasks.js`：`ensureFileTask(item, gameDomain, sourceCollection)`、`createFileTask`、`markFileTaskDispatched`、`markFileTaskFailed`、`onFileLanded`、`fileTasksFind(gameDomain, modId, fileId)`、`upsertLink`、`gameMatch(indexedGame, requestedGame)`。
  - `ensureFileTask` 内部调用现有 `indexer.find(modId, fileId)` + `indexer.checkDuplicate({modId, fileId, game, ...})`（只读复用，不改签名），用 `gameMatch` 兜底过滤跨游戏命中。
- [ ] 改 `services/extension-sync.js` `recordTask`：kind='collection' 时遍历 `items` 调 `ensureFileTask(item, gameDomain, collectionId)` + `upsertLink`；kind='mod' 时调 `ensureFileTask(item, gameDomain, '')`。旧 `tasks` 表仍写（兼容），同时写 `file_tasks`。
- [ ] 改 `server.js` `/api/index/note-dispatched`：现有 `indexer.upsert` 之后追加 `markFileTaskDispatched(gameDomain, modId, fileId, url)`。
- [ ] `indexer.pollPending` 成功落盘后追加 `onFileLanded(gameDomain, modId, fileId)`（改 `indexer.js`，在 `pending→present` 的 `run` 之后加一行回调，不改判定逻辑；`gameDomain` 从行 `game` 列取）。
- [ ] 迁移函数 `migrateLegacyTasks()`：启动时跑一次（幂等），按 §3.3 回填，`game_domain` 缺失行留空（`gameMatch` 放行）。
- [ ] 测试：`tools/test-modtrace.js` 加用例——
  - 同一 `(gameDomain, modId, fileId)` 两次 `ensureFileTask` 只建一行；
  - 跨两个 Collection 上报同一文件只挂 links 不重建任务；
  - **同一 (modId, fileId) 但不同 gameDomain 视为两个不同文件任务**，互不去重、互不覆盖。

**交付物**：文件任务主键（含游戏维度）生效，跨 Collection 与跨游戏去重自然成立；UI 暂时仍读旧表，行为不变。

### 第二阶段：索引/关联表解耦与 UI 视图调整

目标：UI「按 Collection 查看」从 `file_index.collection` 单列物理过滤改为 `collection_file_links` 关联查询；`file_index` 主键升级为三元，与 `file_tasks` 对齐。

- [ ] `services/indexer.js`：
  - `file_index` 主键升级 `(mod_id, file_id)` → `(game_domain, mod_id, file_id)`；`find(modId, fileId)` → `find(modId, fileId, gameDomain)`；`checkDuplicate` 用 `gameDomain` 过滤索引查询；`upsert`/`canonicalizeIndex`/`importLocal`/`syncFromIdmHistory` 等查询补 `game_domain` 条件。
  - 撞键迁移：按 §3.3 末段分离同名 mod_id 跨游戏行，回填空 `game` 列。
  - `list(query, collection, gameDomain)`：`collection` 参数改为 JOIN `collection_file_links` 过滤，不再读 `file_index.collection` 列；新增按 `game_domain` 筛选。`collectionNames()` 改读 `collection_meta` + links。
- [ ] `services/collections.js`：
  - `list()` 不变；新增 `filesOf(collectionId)`：`SELECT file_tasks.* FROM file_tasks JOIN collection_file_links USING(game_domain, mod_id, file_id) WHERE collection_id=?`。
  - `check()`（完整性检查）改为基于 `collection_file_links` JOIN `file_index`/`file_tasks`，不再独走 manifest 匹配（复用 `indexer.find` 结果）。
  - `integrityMap()` 改为按 link 表聚合，输出「该 Collection N 完成 / M 失败」。
- [ ] `server.js` `/api/index`：响应里每行追加 `sourceCollections: [...]`、`game_domain`（从 links/行查），`collection` 旧字段保留供回滚；支持 `?game=` 按游戏筛选。
- [ ] UI `app.js`：
  - 文件索引表加「来源 Collection」列（多标签 chip）与「游戏」列。
  - Collection 过滤下拉改为基于 `collection_file_links` 的聚合视图；新增「按游戏」筛选。
  - 「下载任务」标签页改为按 `file_tasks` 渲染：单文件状态、游戏、来源 Collection、重试按钮。
  - Collection 视图聚合「N 完成 / M 失败 / K 待下载」。
- [ ] 测试：Collection 视图聚合计数正确；同一文件挂两个 Collection 时两处都显示且状态一致；按游戏筛选只返回该游戏的文件任务。

**交付物**：Collection 从物理分组变为查询视图；`file_index` 与 `file_tasks` 主键维度对齐；UI 按文件展示状态、按游戏分组、Collection 视图聚合。

### 第三阶段：状态粒度与重试

目标：单文件失败隔离 + 重试入口。

- [ ] `file-tasks.js`：`markFileTaskFailed(gameDomain, modId, fileId, error)`、`retryFileTask(gameDomain, modId, fileId)`（走入口 B 透传 `bridge.download`，`retries++`）。
- [ ] `server.js` 新增 `POST /api/file-tasks/retry` `{gameDomain, modId, fileId}` → `retryFileTask`。
- [ ] `indexer.pollPending`：超时未落盘的 pending 行，除 `file_index.status='missing'` 外，同步把 `file_tasks.status='failed'` + `last_error='超时未落盘'`（按 `(game_domain, mod_id, file_id)` 定位）。
- [ ] UI：failed 行显示错误与「重下」按钮；Collection 视图 failed 计数可点击展开看具体文件；按游戏视图下同样可重试。
- [ ] 测试：单文件失败不影响同 Collection 其他文件；重试成功后状态正确流转；跨游戏重试互不串。

**交付物**：状态粒度到单文件，重试可用。

---

## 8. 明确不做的事

- 不删、不改 `extension/background.js` 的 `handleCreated`/`collectionSend`、`bridge/server.js`、`extension/lib/collection-utils.js` 的 `matchIdmRecord`。
- 不改扩展 Collection 面板前端 UI/表格。
- 不实现下载加速 / 绕过 N 网限制 / Vortex 静默导入。
- 不做全盘文件监控 / watcher。
- 不上传任何用户数据到远程服务器。
- 不写第二套去重规则：`file_aliases` + `indexer.checkDuplicate` + `matchIdmRecord` 仍是唯一去重链路，文件任务管道只调用它们。
