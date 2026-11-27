# ModTrace Router 1.0.1（本地 Mod 资源管理器）

面向 Windows 的本地 Mod 资源管理器。分支：`feature/modtrace-1.0.0`。

**核心组织方式**

- 资源**按游戏**组织：`(game_domain, mod_id, file_id)` 是全局唯一键。Nexus 的 modId 是按游戏分配的，不同游戏的 mod 永远不互通。
- Collection **不再是归属**，只是一组「来源标签」：一个文件可以挂 0 个、1 个或多个 Collection，也可以是完全散装下载。
- 下载任务的主键是**文件任务**，不是 Collection。去重在文件任务层完成，跨 Collection 自然生效。

**边界（硬性）**

- `bridge/server.js`、`bridge/idm-history.js`、`extension/lib/collection-utils.js`：只读调用，未修改。
- 不实现下载加速 / 绕过限制 / Vortex 静默导入；不读 Vortex 目录；不做全盘扫描或文件系统 watcher；不上传任何数据。
- Router 只监听 `127.0.0.1:38766`，数据写入 `router/data/modtrace.db`（SQLite）。

---

## 1. 启动与数据

```powershell
powershell -ExecutionPolicy Bypass -File .\router\start.ps1
# 面板 http://127.0.0.1:38766/
```

- 数据目录：`router/data/`（DB、配置、Dropzone 状态、简介图缓存），已 gitignore。
- 停用：托盘右键「退出」；卸载：托盘「卸载」（只移除启动项与托盘，保留数据）。
- **v1→v2 迁移**：首次启动会把旧库自动升级为游戏键模型，并在同目录留 `modtrace.db.pre-v2.<时间>.bak`。
  回滚：退出 router → 删除 `modtrace.db`（含 `-wal/-shm`）→ 把备份改名为 `modtrace.db` → 重新启动。
- 迁移只改索引/任务/标签，**不动任何源归档文件**。

### 1.1 从 0.3.2 升级：本地已有数据怎么接管

1.0.0 的 router 不假设「只有新下载的数据」。启动时（首次同步执行，之后增量）会：

1. 有界扫描桥接的 `downloadDir` 与 `collectionRoot`（深度 ≤4、最多 2000 个归档）。
2. 按「Collection 清单 → IDM 记录 URL → 文件名 → 本地哈希」的顺序识别身份；游戏只接受
   「旧索引/清单/官方 Collection 游戏」三种证据，识别不了就保留 `game_domain=''`（未识别游戏）。
3. 同一归档出现在多个 Collection 目录时**只建一条 `file_index`**，每个物理路径进 `file_locations`，
   两个目录都成为 `collection_file_links` 标签；不会因为副本多出来一条「新文件」。
4. 对只有目录标签的 Collection，用官方公开 GraphQL 按 slug 解析所属游戏，把该目录下仍未知游戏的行
   移动到正确游戏；下载/IDM 链路不参与。
5. 所有已落盘的本地文件补成 `completed` 文件任务，任务页看到的是完整库，而不只是升级后的新下载。
6. 目录中没有可识别证据的散装文件保留「未识别游戏」，**不按文件名猜游戏**。

本机实测（329 个归档 / 326 个逻辑文件）：309 Stellar Blade + 12 Monster Hunter: World + 4 未识别；
3 组跨目录副本，`file_locations` 329 行，Collection 标签 323 行。

> 首次接管可能耗时十几秒（IDM 历史 + Collection 游戏解析）；之后启动若无新路径，会跳过 IDM 读取，接近即时。

---

## 2. 数据模型（schema v2）

| 表 | 主键 | 作用 |
|---|---|---|
| `file_index` | `(game_domain, mod_id, file_id)` | 本地归档索引：文件名/大小/路径/版本/下载时间/`present|pending|missing` |
| `file_locations` | `(game_domain, mod_id, file_id, path)` | 同一逻辑文件的全部物理副本；`file_index.path` 是主副本 |
| `file_aliases` | `(game_domain, mod_id, file_id)` | 文件名推测 ID → 官方 ID；同一归档只显示一行 |
| `file_tasks` | `(game_domain, mod_id, file_id)` | 文件任务：`queued → dispatched → completed / failed`、重试、错误 |
| `collection_file_links` | `(collection_id, game_domain, mod_id, file_id)` | Collection ↔ 文件的多对多标签 |
| `collection_files` | `(collection_id, mod_id, file_id)` | Collection 官方清单（GraphQL/扩展同步写入，只读源） |
| `collection_meta` | `id`（由 `(game, slug)` 派生） | Collection 元数据（名称/游戏/版本/页数） |
| `mod_meta` | `(mod_id, game_id)` | 官方简介、作者、版本、简介图缓存；`error` 仍兼职来源标记（历史遗留） |
| `game_meta` | `game_domain` | 游戏域名 ↔ 数字 id ↔ 显示名（首次接管时由 Collection 解析得到） |
| `visit_log` | `(mod_id, game_domain)` | 浏览记录（短窗口合并） |
| `tasks` | `id` | 旧版聚合任务，保留写入以兼容旧扩展；UI 不再读取 |

关键点：

- `file_index.collection` 单值列**已删除**，Collection 只从 `collection_file_links` 读。
- 一个逻辑文件可以有多个物理副本（`file_locations`）：删除某个副本不会丢掉其他路径；UI 显示「N 份副本」。
- `file_tasks` 与 `file_index` 职责不同：前者是「要不要下/下到哪一步」，后者是「磁盘上有什么」。`reconcile()` 用索引状态回写任务完成/超时失败。
- 游戏未知的旧行保留 `game_domain = ''`，在 UI 中归入「未识别游戏」；**不猜游戏**。迁移时只接受「旧 game 列」和「Collection 清单里同名文件的 game_domain」两种证据。

---

## 3. 文件任务生命周期

```
扩展找到直链 → bridge /download → IDM
   │
   ├─ background 同时 POST /api/index/note-dispatched
   │     → file_index 记 pending
   │     → file_tasks 记 dispatched（已 complete 的不降级）
   │
   └─ router 每 30s pollPending()
         → 归档落盘：file_index present，file_tasks completed
         → 超过 2 小时仍未落盘：file_index missing，file_tasks failed（超时未落盘）
```

- 完成确认是「有界轮询指定文件」，不是 watcher，也不是全盘扫描。
- 扩展上报：`kind='collection'` 只在批次开始时带完整 `items[]`，进度更新不重复注册任务；单文件 `kind='mod'` 在交给 IDM 时报 `dispatched`。
- 集合结束时的 `done` 只更新旧 `tasks` 行的聚合状态；任务页的真实状态来自 `file_tasks`。

去重顺序（全部只读复用现有逻辑，不写第二套规则）：

1. 同一 `(game, mod_id, file_id)` 已有任务 → 复用；
2. 本地索引已 `present`（含 `file_aliases` 别名解析，要求游戏匹配）→ 直接建 `completed` 任务；
3. 其余建 `queued`，由下载链路原有的磁盘/IDM 去重决定是否真的下载。

---

## 4. HTTP API（127.0.0.1:38766）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` `/ui/*` | 本地静态面板 |
| GET | `/api/status` | `ok, product, version, port, pid, paused, browseTracking, bridge, panel, adopting, adoption, indexCount, taskCount` |
| GET | `/api/events` | WebSocket 预留（不建连接） |
| POST | `/api/pause` | `paused?: boolean` |
| POST | `/api/settings` | `browseTracking?: boolean` |
| POST | `/api/exit` | 退出进程 |
| GET | `/api/index` | `?q=&game=&status=&collection=`；返回 `files[], games[], collections[]`。`game=_none_` 表示未识别游戏。每行含 `copies`，多副本时含 `paths[]`。**不再在每次读取时全量 stat** |
| GET | `/api/games` | 按游戏聚合：`gameDomain, gameName, total, present, pending, missing` |
| GET | `/api/tasks` | 文件任务列表；`?game=&status=`，每行含 `collections[]` 标签 |
| POST | `/api/tasks` | 扩展上报（单文件/整批），内部拆成 `file_tasks` + links |
| GET | `/api/tasks/stats` | 按游戏统计任务状态 |
| POST | `/api/index/note-dispatched` | 标记 pending + 文件任务 dispatched（扩展 fire-and-forget） |
| POST | `/api/index/verify` | 精确路径 stat 校验（打开面板时调用一次；循环内按 40ms 时间片让出事件循环，避免卡住其他请求） |
| POST | `/api/index/identify` | 识别单条归档：`modFiles(modId, gameId)` 按字节大小/名称/版本比对，必要时算 MD5 走 `fileHash(md5)`；只写 `official_mod_id/official_file_id`，不改本地主键 |
| POST | `/api/index/idm-backfill` | 从 IDM/CDN URL（`/<gameId>/<modId>/<归档名>`）回填 modId 与游戏，再用文件列表补 fileId |
| POST | `/api/index/identify-loose` | 批量识别 `local:*` 行（默认 5 条；每轮最多 6 个文件计算 MD5） |
| POST | `/api/index/check-size` | 用 `modFiles` 的 `sizeInBytes` 与磁盘字节数逐条核对；结果存 `file_size_checks`（match / mismatch / unknown） |
| POST | `/api/index/lookup` | 批量存在性查询（扩展合集预检用）：`items[{key,filename}]`，`key=gameId:modId:fileId`，返回每项的 `present/path/modName` |
| POST | `/api/index/upsert` | 直接写索引行（兼容用） |
| DELETE | `/api/index` | 删除索引记录（可带 `gameDomain`），只删记录不删文件 |
| POST | `/api/index/import-local` | 接管本地已有归档：桥接 `downloadDir` + `collectionRoot`（深度 ≤4、上限 2000）；识别不到的用 `local:<hash>`，副本进 `file_locations` |
| POST | `/api/index/sync` | 用 IDM 历史回填已有索引行 |
| POST | `/api/index/canonicalize` | 合并同一归档的猜测 ID/官方 ID，旧 ID 记入 `file_aliases` |
| POST | `/api/index/open-folder` | 仅在已知下载目录内 `explorer /select,` |
| POST | `/api/meta/enrich` | 官方 GraphQL 补全（每批 20，禁止猜 gameId），图片缓存到本地 |
| GET | `/api/meta` | 本地元数据列表 |
| POST | `/api/meta/from-archives` | 只读解析已索引 zip/7z/rar 的 modinfo/README/内嵌图 |
| POST | `/api/meta/sync` | 扩展同步 Collection 清单（身份只认 `(game, slug)`） |
| POST | `/api/check-duplicate` | 跨 Collection 去重查询：索引命中且文件存在时零网络；否则复用 bridge `/check` + `/idmHistory` |
| GET | `/api/collections` | 集合列表（含仅存在于标签表的目录标签，`source: folder`） |
| POST | `/api/collections/import` | 导入 JSON manifest |
| POST | `/api/collections/import-url` | 用 N 网公开 GraphQL 读取指定 revision，回填本地索引并按文件名重建标签 |
| GET | `/api/collections/check` | 完整性检查（缺失/版本不符/大小不符） |
| POST | `/api/collections/requirements` | 前置检查：`{collectionId, limit?, force?}`，返回 `entries[]`（in-collection / in-library / missing / external）、`counts`、`pending` |
| POST | `/api/index/requirements` | 单个 Mod 的前置（资源库详情用）：`{gameDomain, modId, fetch?}` |
| POST | `/api/dropzone/prepare` | 按 Collection 的标签取本地文件，建同盘硬链接；返回 `counts/prepared/expected/complete`，清单里没有本地文件的列 `not-local` |
| POST | `/api/dropzone/open` | 在资源管理器中打开该 Collection 的导出目录（只允许 Dropzone 根目录内的路径） |
| GET | `/api/dropzone/progress` | 建链进度：`running/total/done/percent/finishedAt/summary`，面板每 300ms 轮询 |
| GET | `/api/dropzone` | 当前 Dropzone 清单 |
| POST | `/api/dropzone/clean` | 只删登记入口，不动源文件 |
| POST/GET/DELETE | `/api/visits` | 浏览记录（按游戏隔离，已下载的 Mod 不出现） |

`POST /api/download` **已删除**：面板的「打开」只是打开 Mod 文件页，真正的重下需要持久化会过期的签名直链，属于未实现的新功能。

---

## 5. 面板（游戏优先）

- 左侧游戏栏：`全部游戏` + 每个游戏的文件数与缺失数；没有游戏证据的行进入「未识别游戏」。
- 资源库：顶部四个指标（文件数 / 已落盘 / 待处理 / 占用空间）；表格只保留 封面 / Mod（标题 + 归档名 + 游戏标签） / 版本 / 大小 / 来源（最多 2 个 Collection 标签） / 状态 + 相对时间；点击整行展开详情（N 网标识、作者、完整性、路径、简介、全部标签、复制/打开/移除）。
- 来源筛选：游戏维度下按 Collection 过滤（选项带文件数，另有「散装（无合集）」）；切换游戏时选项按该游戏重建，选中项失效则回到「全部来源」，指标与状态计数都跟着筛选走。
- 详情里的「识别来源」与右上角「更多 → 用 IDM 记录回填编号 / 识别散装条目」走 §5.1 的识别链。
- 详情里的「N 网大小」显示与官方记录的核对结果；不一致时行内大小旁出现红色标记，详情里给出「重新下载」。
- 下载任务：按文件展示 `待下发 / 已交给 IDM / 已落盘 / 失败`，同一文件跨 Collection 只有一行。
- 浏览记录、Collection（导入/完整性）、Dropzone、设置各自独立。
- 搜索与状态筛选都在前端完成（数据已按游戏一次性取回），输入即过滤，不再每次敲键都往返服务器；`/` 聚焦搜索，`Esc` 清空。

### 5.1 散装归档的身份识别（fileId 从哪来）

优先级：**文件名 → Collection 清单 → IDM 下载 URL → N 网文件列表（大小/名称/版本）→ MD5**。

- Nexus 归档内容里没有 `file_id`：`modinfo.ini` 只有名称/版本/作者，`fomod/info.xml` 也没有编号，所以只能反查。
- `modFiles(modId, gameId)` 是公开 GraphQL，免费账号可用；`sizeInBytes` 精确命中即采纳，名称/版本只用于消歧；证据不足返回 `null`，不猜。
- `fileHash(md5)` 是唯一能"从文件本身"识别的方式（前提：该文件在 N 网有哈希记录）。单文件上限 4GB；批量入口只对 ≤1.5GB 的文件计算，每轮最多 6 个。
- 命中后写入 `official_mod_id/official_file_id`（保留 `local:<hash>` 主键，避免与已有副本撞键），游戏为空时用 `indexer.assignGame` 归位，再在后台 `metadata.enrich` 补名称/封面。
- 同一 MD5 命中多个文件时，用归档名里的 modId 与字节大小消歧；仍不唯一就放弃（宁可留着"未识别"，也不挂错 mod）。

### 5.2 与 N 网核对文件大小

- 「更多 → 与 N 网核对文件大小」按 `(game, modId)` 分组调用 `modFiles`，只比对**已识别且有本地字节数**的行；一个 mod 只发一次请求（10 分钟内存缓存）。
- 判定只看字节数：`sizeInBytes == 本地 stat 大小` 为一致；不一致写 `mismatch`；N 网没有该文件或大小为 0 记 `unknown`，不误报。
- 结果落在 `file_size_checks`，随 `/api/index` 一起返回，所以重开面板不用重新联网就能看到上次的结论。
- 首次全量核对约 1–2 分钟（本机 283 个 mod / 318 个文件），之后有缓存会快很多；请求里用 `maxMods` 控制单次上限（默认 40，最大 500）。
- 不一致时行内大小旁出现红色 `!`，详情显示「不一致，N 网记录 x.x GB」，并给出「重新下载」——它只打开该文件的 N 网页面（由扩展接管下载），不会在没有签名直链的情况下假装能自动重下。

### 5.3 Dropzone（导出目录）

- 硬链接不是副本：`fs.linkSync` 在 NTFS 上只增加一个目录项，**数据块不复制**，所以导出 300 个文件也不占额外空间（本机实测 9 个文件前后可用空间 `370586.6 MB → 370586.6 MB`，`ino` 相同、`nlink=2`）。只有硬链接被安全软件拦下时才会退化成复制，并给出警告；跨盘只提示不复制。
- 注意：硬链接与源文件是同一份数据——删掉 Dropzone 里的文件不会释放空间，源文件仍在；改其中一个等于改两个，归档是只读的所以无所谓。
- 按合集标签从 `file_index` 取文件，**不管文件原本在哪个合集目录**：源文件在 A 目录、合集是 B，也会硬链接进 B 的导出目录。
- 编号宽度随数量自适应（>99 个用三位），避免 `100_` 排在 `11_` 前面；顺序按下载时间倒序，重跑时**复用已建立的链接**，不会因为新增一个文件就整体重排、重复建链。
- 合集清单里有、但本地没有下载的行会以 `not-local` 列在结果里，`counts.notLocal` + `complete` 明确告诉你这份导出是否完整；`cross-drive` 仍然只提示不复制。
- 目标存在的判断改成"逐个数到空位"，同名文件不会被误报成"已存在"而漏掉。
- 建链过程会按 20 个让出一次事件循环并更新进度，面板轮询 `/api/dropzone/progress` 显示 `done/total`；**进度到 100% 之前「打开目录」是禁用的**，完成后才可打开（新建了链接才自动弹 Explorer）。
- 一个任务同一时间只允许一个：重复点「准备硬链接」会返回"上一个任务还在进行中"。

### 5.4 跨合集的重复下载

合集面板下发前的预检现在有四个来源：目标目录磁盘、扩展下发台账（同目录）、IDM 历史（按原始归档名）、**ModTrace 索引**（`/api/index/lookup`，按 `(gameId, modId, fileId)`，跨目录且不受 IDM 清空影响）。命中任一条即标记为重复、默认不勾选；索引命中显示「本地已有」。router 离线时这一路静默跳过，不影响原有行为。

### 5.5 前置依赖（Nexus "Mod requirements"）

- 数据源：`mod(gameId, modId) { modRequirements { nexusRequirements { nodes { modId modName notes } } } }`，免费账号可用；结果按 7 天缓存进 `mod_requirements` + `mod_req_checks`。
- 合集面板「前置检查」按合集内每个 Mod 读取前置，分四类：**合集内**（不用管）/ **本地已有但不在合集** / **缺失**（两边都没有）/ **站外**（作者指向非 Nexus 页面）。
- 资源库：行的标题旁出现「缺前置 N」标记；详情抽屉里有「前置」一行和依赖 chips（绿=已有、红=缺、橙=站外），未查过的行提供「查前置」按钮按单个 Mod 拉取。
- 限制：前置由作者在 N 网手动勾选，可能漏填或过时；`legacyModRequirementsEnabled` 关闭的老 Mod 查不到；N 网接口对个别 Mod 返回错误时只计入「读取失败」，不影响其余结果。
- 成本：一个 274 个 Mod 的合集首轮约 60 秒（每轮最多 200 个，面板会自动续查），之后走缓存秒开。

---

## 6. 扩展侧改动（最小）

- `lib/modtrace.js`：content 侧轻量封装，所有调用经 background，router 离线时静默返回。
- `background.js`：新增 `/api/index/note-dispatched`（页面一键下载与合集下发成功后都调用，**不再受浏览记录开关影响**）和 ModTrace 消息转发。
- `content.js`：点击下载前并行做本地去重提示；Mod 页停留/滚动上报浏览记录；单文件任务报 `dispatched`。
- `collection.js`：仅后台联动（读取 revision 后同步、批次开始时登记文件任务、下发成功后由 background 记 pending），**面板 UI/表格未改**；预检新增「本地库已有」标签（第四来源，见 §5.4），合计重复数一并计入横幅。
- `popup`：新增「本地助手」状态与「上报浏览记录」开关。

---

## 7. 测试

```powershell
node tools\test-modtrace.js        # 10 项纯函数
node tools\test-router-model.js    # 16 项模型/集成（临时 DB）
node tools\test-identity.js        # 身份识别：文件匹配 / MD5 消歧 / IDM URL 解析
node tools\test-nexus-utils.js
node tools\test-collection-utils.js
node tools\test-queue-pacing.js
node tools\test-challenge-utils.js
node tools\test-idm-history.js
```

当前共 94 项通过；37 个 JS 文件 `node --check` 通过。

覆盖点：游戏键隔离（同 modId/fileId 跨游戏不合并）、同一文件跨两个 Collection 只建一个任务、
manifest→标签、queued→dispatched→completed、散装无标签、旧聚合任务迁移、跨目录副本合并、
目录标签解析所属游戏、缓存元数据补全未知游戏。

---

## 8. 已知限制

- 本机原有的散装归档可用「更多 → 识别散装条目」按 §5.1 反查；N 网上没有哈希记录的归档（例如别人打的整合包）仍会留在「未识别游戏」，
  这是有意的：宁可空着也不挂错 mod。
- 目录标签的 Collection 只有在文件夹名带 `[slug]` 时才能自动解析游戏；没有 slug 的目录保持未知。
- `mod_meta.error` 仍兼职来源标记（`''/archive/extension`），语义待拆成独立 `source` 列。
- 旧 `tasks` 表继续写入但 UI 不读；确认无回滚需求后可删除。
- 付费占位（自动归档规则 / 版本对比提醒 / 导出）未实现，UI 中不再展示卡片。
