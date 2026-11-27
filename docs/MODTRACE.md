# ModTrace Router 1.0.0（本地 Mod 资源管理器）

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
| POST | `/api/index/verify` | 精确路径 stat 校验（打开面板时调用一次） |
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
| POST | `/api/dropzone/prepare` | 按 Collection 的标签取本地文件，建同盘硬链接 |
| GET | `/api/dropzone` | 当前 Dropzone 清单 |
| POST | `/api/dropzone/clean` | 只删登记入口，不动源文件 |
| POST/GET/DELETE | `/api/visits` | 浏览记录（按游戏隔离，已下载的 Mod 不出现） |

`POST /api/download` **已删除**：面板的「打开」只是打开 Mod 文件页，真正的重下需要持久化会过期的签名直链，属于未实现的新功能。

---

## 5. 面板（游戏优先）

- 左侧游戏栏：`全部游戏` + 每个游戏的文件数与缺失数；没有游戏证据的行进入「未识别游戏」。
- 资源库：封面 / Mod 与归档 / 版本 / 大小 / **Collection 标签** / 落盘状态 / 下载时间 / 操作（定位、打开、删除记录）。
- 下载任务：按文件展示 `待下发 / 已交给 IDM / 已落盘 / 失败`，同一文件跨 Collection 只有一行。
- 浏览记录、Collection（导入/完整性）、Dropzone、设置各自独立。
- 搜索 250ms 防抖；状态筛选走后端；淘汰了没有动作的多选控件。

---

## 6. 扩展侧改动（最小）

- `lib/modtrace.js`：content 侧轻量封装，所有调用经 background，router 离线时静默返回。
- `background.js`：新增 `/api/index/note-dispatched`（页面一键下载与合集下发成功后都调用，**不再受浏览记录开关影响**）和 ModTrace 消息转发。
- `content.js`：点击下载前并行做本地去重提示；Mod 页停留/滚动上报浏览记录；单文件任务报 `dispatched`。
- `collection.js`：仅后台联动（读取 revision 后同步、批次开始时登记文件任务、下发成功后由 background 记 pending），**面板 UI/表格未改**。
- `popup`：新增「本地助手」状态与「上报浏览记录」开关。

---

## 7. 测试

```powershell
node tools\test-modtrace.js        # 10 项纯函数
node tools\test-router-model.js    # 16 项模型/集成（临时 DB）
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

- 本机仍有 4 个散装归档没有游戏证据（`ReleaseVersion.zip`、`PBZ Bell Rest…`、`Bunny Medic CNS.zip`、`XXTB-Overhaul…`），
  在 UI 中归入「未识别游戏」。补全需要官方 GraphQL 的 `(gameId, modId)` 验证或人工指定，不在接管流程里猜。
- 目录标签的 Collection 只有在文件夹名带 `[slug]` 时才能自动解析游戏；没有 slug 的目录保持未知。
- `mod_meta.error` 仍兼职来源标记（`''/archive/extension`），语义待拆成独立 `source` 列。
- 旧 `tasks` 表继续写入但 UI 不读；确认无回滚需求后可删除。
- 付费占位（自动归档规则 / 版本对比提醒 / 导出）未实现，UI 中不再展示卡片。
