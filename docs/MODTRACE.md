# ModTrace Router 1.0.0

面向 Windows 的本地资源管理与去重面板。分支：`feature/modtrace-1.0.0`。

**边界（硬性）**

- `bridge/server.js`、`bridge/idm-history.js`、`extension/lib/collection-utils.js` 中的下载转发与 IDM 去重逻辑：**只读调用，未修改**。
- 不实现任何下载加速 / 绕过限制 / Vortex 静默导入；不做全盘扫描或文件系统 watcher；不上传任何数据。
- Router 只监听 `127.0.0.1:38766`，数据写入 `router/data/modtrace.db`（SQLite）。

---

## 1. 目录结构

```
router/                              [新增] ModTrace router 主体
  server.js                          [新增] HTTP API + 静态 UI + 定时轮询 + 托盘控制端点
  config.js                          [新增] 端口/路径/开关配置
  db.js                              [新增] SQLite 初始化（仅 3 张新表）
  lib/
    core.js                          [新增] 纯函数：同盘判定/合并/去重/清单比对
    bridge-client.js                 [新增] 对现有 bridge 的只读 HTTP 调用封装
  services/
    indexer.js                       [新增] 索引写入、精确路径校验、复用式去重查询
    visits.js                        [新增] 浏览记录合并与查询
    collections.js                   [新增] manifest 导入与完整性检查
    dropzone.js                      [新增] 硬链接准备 / 失败降级复制 / 安全清理
  ui/{index.html,app.js,style.css}   [新增] 本地网页 UI（无外部资源）
  start.ps1 / tray.ps1 / uninstall.ps1 [新增] 启动、托盘、卸载
  data/                              [新增, gitignore] 本地 DB/配置/临时状态

bridge/server.js                     [只读调用] /ping /check /idmHistory /download /openFolder
bridge/idm-history.js                [只读调用] 经 /idmHistory 间接使用
extension/lib/collection-utils.js    [只读调用] sanitizeFilename / sanitizeSegment / matchIdmRecord
extension/content.js                 [最小改动] 去重查询 + 浏览上报 + 静默降级
extension/background.js              [最小改动] 4 条新消息 + 路由调用 + 派发登记
extension/lib/modtrace.js            [新增] content 侧轻量封装
extension/popup.{html,js}            [最小改动] 记录开关 + “本地助手未连接”
extension/manifest.json              [最小改动] 加载 lib/modtrace.js + 38766 host 权限
tools/test-modtrace.js               [新增] 纯函数单测
```

启动：

```powershell
powershell -ExecutionPolicy Bypass -File .\router\start.ps1
# 面板 http://127.0.0.1:38766/
```

路由器会在启动时清理上次的 Dropzone 临时入口；托盘右键含「打开面板 / 暂停监控 / 退出 / 卸载」。「卸载」只移除启动项与托盘进程，**保留 DB 与浏览记录**，并提示用户手动清理 Dropzone。

---

## 2. HTTP API 清单

### 2.1 新增（router，端口 38766）

| 方法 | 路径 | 请求字段 | 响应字段 |
|---|---|---|---|
| GET | `/` `/ui/*` | — | 本地静态页面 |
| GET | `/api/status` | — | `ok, product, version, port, pid, paused, browseTracking, bridge, panel` |
| GET | `/api/events` | — | `ok, websocket:false, plannedPath:"/ws", events:[]`（WebSocket 预留，不建连接） |
| POST | `/api/pause` | `paused?: boolean` | `ok, paused` |
| POST | `/api/settings` | `browseTracking?: boolean` | `ok, browseTracking, paused` |
| POST | `/api/exit` | — | `ok, exiting` |
| GET | `/api/index` | `?q=&collection=` | `ok, files[{mod_id,file_id,official_mod_id,official_file_id,filename,size,mod_name,game,author,version,image,summary,integrity:{kind,label},collection,path,status,downloaded_at}], collections[]`。`integrity` 由已导入的 Collection 清单逐项比对得出：`已核对 / 大小不符 / 版本不符 / 缺失 / 未核对` |
| POST | `/api/index/upsert` | `modId,fileId,filename?,size?,modPage?,modName?,game?,author?,version?,path?,collection?,downloadedAt?` | `ok, file` |
| POST | `/api/index/note-dispatched` | 同上 + `url?` | `ok, file`（`status:'pending'`，由有界轮询确认落盘） |
| POST | `/api/index/verify` | — | `ok, checked, missing, bridgeConnected`（打开 UI 时自动调用一次） |
| POST | `/api/index/sync` | `force?: boolean` | `ok, updated, recordCount, bridgeConnected`。只更新**已有索引行**，不新增 |
| POST | `/api/index/import-local` | — | `ok, scanned, added, updated, linkedToIdm, collisionAvoided, dedupe, pruned, recordCount, dir, truncated`。只扫桥接配置里的 `downloadDir`（含 `Collections\` 子目录），深度 ≤4、上限 2000 个归档；优先用已导入 Collection 的官方 `(modId,fileId)`，其次文件名/IDM，解析不到时用文件名哈希 `local:*`。同 mod 的多个文件若解析成同一个伪 fileId，会追加哈希后缀避免互相覆盖；路径与文件名明显不符且已有正确行的旧记录会被清理（**只删索引行，不动源文件**）；首次打开 UI 且索引为空时自动调用一次 |
| POST | `/api/index/canonicalize` | — | `ok, groups, removed, aliases, renamed`。把“文件名推测 fileId”与“官方 fileId”指向同一归档的索引行合并为一行；旧 ID 写入 `file_aliases` 仍可用于去重查询；不删源文件。Router 启动/导入本地/导入 Collection 时自动执行 |
| POST | `/api/meta/from-archives` | — | `ok, scanned, enriched, images`。只读取 file_index 中已登记的本地 `zip/7z/rar`（7z/rar 经本机 7-Zip 只读列出），解析 `modinfo.ini`、README 的 `Game:/Mod version:/Author:` 显式字段、内嵌图片（优先 jpg/png/webp、hint 名），不扫描磁盘。本次 287 个归档实际补全 8 条元数据、7 张图片 |
| POST | `/api/meta/sync` | `collection{id,slug,name,gameId,gameDomain,revision,...}, items[{modId,fileId,modName,author,uri,version,sizeBytes,pageUrl}]` | `ok, id, items, modMeta, dedupe, source:'extension'`。扩展在 Collection 页面读到官方 revision 后主动同步，写入 `collection_meta/collection_files/mod_meta`；只补空字段，不覆盖官方简介图/简介与官方精确大小，也不猜测 gameId。**集合身份只认 `(gameDomain, slug)`**：请求里的 `collection.id`（Nexus 数字 id）不会成为主键，id 统一由 `collectionFolderName({name,slug})` 派生 |
| GET | `/api/tasks` | — | `ok, tasks[]`，按更新时间倒序，最多 200 条 |
| POST | `/api/tasks` | `id?, kind:'mod'|'collection', status?, collection?, item?, items?, total?, done?, payload?` | `ok, task`。单个 Mod 任务必须提供 `modId/fileId`，整个 Collection 任务提供 slug/name；同一 id 重复上报会更新进度，不新增任务 |
| POST | `/api/meta/enrich` | `force?: boolean` | `ok, candidates, fetched, images, errors, recordCount, bridgeConnected`。从 IDM 历史**或已导入 Collection revision**中**可验证**的 `(gameId,modId)` 配对，用 N 网官方公开 GraphQL 获取简介图/游戏/版本/作者/简介并缓存到本地；每批 20 个 id（接口对更大批次会静默截断）；**不会猜测 gameId**（同一 modId 属于多个游戏，猜会贴错图/版本）。没有可验证配对的历史归档仍留空 |
| GET | `/api/meta` | — | `ok, meta[]`（本地缓存的全部 mod 元数据） |
| GET | `/api/meta/image/{file}` | — | 本地缓存的简介图（文件名白名单） |
| POST | `/api/index/open-folder` | `path` | `ok, path`（仅允许已知下载目录，`explorer /select,`） |
| DELETE | `/api/index` | `modId,fileId` | `ok, deleted`（只删记录，不删源文件） |
| GET | `/api/collections` | — | `ok, collections[{id,name,total,revision,gameDomain,pageUrl,source,updatedAt}]`。同一 `(gameDomain, slug)` 只返回一条；Router 启动、导入链接、扩展同步时都会执行 `mergeDuplicateCollections()`，把历史上按 Nexus 数字 id 写入的重复行合并到目录名派生的主键，`collection_files` 一并改挂并去重，`file_index.collection` 同步改写；`list()` 另有按 slug 的去重兜底 |
| POST | `/api/collections/import` | `id/slug, name?, items[{modId,fileId,filename?,version?,modName?,author?,gameId?,gameDomain?,sizeBytes?,pageUrl?}]` | `ok, id, name, imported` |
| POST | `/api/collections/import-url` | `url`（或 `gameDomain+slug`）, `revision?,force?,enrich?,scanLocal?` | `ok, id, meta, imported, matchedLocal, missingLocal, localScan, rebind, enrichment`。从 N 网 v2 公开 GraphQL 读取指定 revision 的完整清单（复用扩展的 `collection-utils.normalizeCollectionRevision`），写入 `collection_files/collection_meta`，按文件名把官方 modId/作者/版本/大小/页面回填到已存在的本地索引行；`scanLocal !== false` 时再扫描下载目录恢复因伪 fileId 冲突被覆盖的归档，并重新绑定；`enrich !== false` 时顺带补全官方简介图 |
| GET | `/api/collections/check` | `?id=`（slug 或目录名均可） | `ok, total, missingCount, versionMismatchCount, sizeMismatchCount, missing[], versionMismatch[], sizeMismatch[], present[]`。按官方 URI/官方 fileId/本地键匹配本地文件，版本和归档字节大小分别核对 |
| POST | `/api/dropzone/prepare` | `collectionId` | `ok, root, files[{source,dest,collection,status,method,warning}], orderHint` |
| GET | `/api/dropzone` | — | `ok, files[], orderHint` |
| POST | `/api/dropzone/clean` | — | `ok, removed, kept` |
| **POST** | **`/api/check-duplicate`** | `modId,fileId,filename?,game?,version?` | **`ok, exists, path, version, source, stale, downloadedAt`** |
| POST | `/api/visits` | `modId,name?,game?,author?,version?,url?,visitAt?` | `ok, merged` |
| GET | `/api/visits` | `?from=&to=` | `ok, visits[]`（已过滤掉已下载 Mod） |
| DELETE | `/api/visits` | `from?,to?` | `ok, deleted`（不传范围则全清） |

### 2.2 复用现有（bridge，端口 38765，一行未改）

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/ping` | 取下载目录、合集目录、IDM 路径，用于精确路径定位 |
| POST | `/check` | **现有去重核心**：按文件名 + subdir 检查磁盘文件 |
| POST | `/idmHistory` | **现有去重核心**：读取 IDM 下载记录 |
| POST | `/download` | UI「重新下载」时转发，保持原命令行为与 `onExisting` 语义 |
| POST | `/openFolder` | 保留给现有扩展使用；UI 的“在文件夹中显示”走新增 `/api/index/open-folder` |

`POST /api/check-duplicate` 的判定顺序：索引主键或 `file_aliases` 别名命中且文件仍存在 → **毫秒级直接返回，零网络调用**；否则调用现有 `/check` + `/idmHistory`，并用 `collection-utils.matchIdmRecord` 得出 `source: index|bridge|idm|stale-index|none`。没有第二套去重规则：别名只是把同一个归档的两个 ID 指向同一行，不会改变下载转发或 IDM 判定。

---

## 3. 数据库表（新增 7 张，不改现有下载记录表）

```sql
CREATE TABLE file_index (
  mod_id TEXT NOT NULL, file_id TEXT NOT NULL,     -- 联合主键
  filename TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0,
  mod_page TEXT NOT NULL DEFAULT '', mod_name TEXT NOT NULL DEFAULT '',
  game TEXT NOT NULL DEFAULT '', author TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '', downloaded_at INTEGER NOT NULL DEFAULT 0,
  path TEXT NOT NULL DEFAULT '', collection TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'present',          -- present | pending | missing
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (mod_id, file_id)
);
CREATE INDEX idx_file_index_recent ON file_index(downloaded_at DESC);
CREATE INDEX idx_file_index_collection ON file_index(collection);

-- 推测 ID / 旧 ID -> 官方 ID，保证同一归档只显示一条记录
CREATE TABLE file_aliases (
  mod_id TEXT NOT NULL, file_id TEXT NOT NULL,
  canonical_mod_id TEXT NOT NULL, canonical_file_id TEXT NOT NULL,
  PRIMARY KEY (mod_id, file_id)
);

CREATE TABLE visit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mod_id TEXT NOT NULL, game TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '', author TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '',
  first_seen_at INTEGER NOT NULL DEFAULT 0, last_seen_at INTEGER NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 1, downloaded INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX idx_visit_mod ON visit_log(mod_id, game); -- 短窗口内合并，只更新次数/最近时间

CREATE TABLE collection_files (
  collection_id TEXT NOT NULL, collection_name TEXT NOT NULL DEFAULT '',
  mod_id TEXT NOT NULL, file_id TEXT NOT NULL,
  filename TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '',
  mod_name TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection_id, mod_id, file_id)
);

-- 下载任务：kind='mod' 单个文件，kind='collection' 整个 revision
CREATE TABLE tasks (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
  collection_id TEXT NOT NULL DEFAULT '', collection_name TEXT NOT NULL DEFAULT '',
  game_domain TEXT NOT NULL DEFAULT '', total INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL DEFAULT '{}'
);
```

写入时机：下载派发成功后扩展 fire-and-forget 调用 `/api/index/note-dispatched` → `pending`，router 每 30 秒对**这些具体文件**做有界轮询（上限 2 小时），落盘后转 `present`；打开 UI 时 `verifyAll()` 做精确路径 `stat` 校验；扩展查询前再做一次快速确认。全程无全盘扫描。

---

## 4. 硬链接 Dropzone 核心片段

```js
const root = config.dropzoneRootFor(sourcePath);   // X:\ModTrace_Dropzone，X = 源文件盘符
if (!root || !core.sameDrive(source, path.join(root, 'probe'))) {
  return { status: 'cross-drive', message: '跨盘，不做复制，需手动处理' };
}
const destDir = path.join(root, collectionName);   // sanitizeSegment 后
fs.mkdirSync(destDir, { recursive: true });
const dest = path.join(destDir, String(i + 1).padStart(2, '0') + '_' + filename);

try {
  fs.linkSync(source, dest);                       // Windows: CreateHardLinkW
} catch (err) {
  if (err.code === 'EXDEV') return { status: 'cross-drive', message: '跨盘，不做复制' };
  fs.copyFileSync(source, dest);                   // 安全软件拦截时的降级
  return { status: 'copied', method: 'copy',
           warning: '因安全软件拦截使用了复制，会占用额外空间' };
}
```

- 只处理 `zip/7z/rar`，不创建 `.lnk`（Vortex Dropzone 不解析快捷方式）。
- `01_`、`02_` 前缀暗示顺序，UI 明确提示「拖入后请在 Vortex 中确认安装顺序」。
- 清理只删除 `router/data/dropzone-state.json` 中登记且位于 Dropzone 根目录内的文件入口，**不删除源文件**；启动时自动执行同样清理。
- 实测：`fs.statSync(src).ino === fs.statSync(dest).ino`（真硬链接）；模拟 `EPERM` 后得到 `method:'copy'` 与上述警告。

---

## 5. 扩展侧新增逻辑

`content.js` 在点击下载后、链接解析同时发起查询（不阻塞、不阻断下载）：

```js
const dupPromise = MT && fileId
  ? MT.checkDuplicate({ modId, fileId, game: gameDomain, version: snapshot.version })
  : Promise.resolve(null);
const [result, duplicate] = await Promise.all([resolveDownloadUrl(...), dupPromise]);
// 成功 toast 前缀：duplicate.exists ? '本地已有/本地已有旧版本 · ' : ''
```

浏览记录：Mod 页停留 5 秒或滚动到文件列表区域时，`lib/modtrace.js` 采集 `mod_id / 名称 / 游戏 / 作者 / 版本快照 / 时间`，通过 `nd:modtraceVisit` 发给 router，每页只上报一次。

Collection 元数据同步：`collection.js` 在 `loadCollection()` 成功后把 `normalizeCollectionRevision()` 得到的 meta/items 交给 `ModTrace.syncCollection()`，经 `nd:modtraceCollectionSync` → `/api/meta/sync` 写入 router。只在扩展面板后台调用，不改变现有 Collection 面板表格/按钮/交互。router 侧忽略扩展传来的数字 id，统一用 `(gameDomain, slug)` 派生主键，因此从链接导入和从扩展同步不会产生同名两条集合。

任务粒度：`ModTrace.syncTask()` 通过 `nd:modtraceTask` → `/api/tasks` 上报两类任务：
- `kind:'mod'`：文件页一键下载、Collection 面板行内“重下”，`total=1`；
- `kind:'collection'`：一次“下载选中”下发，`items[]` 为该批文件，进度按已落盘数更新。
router 的“下载任务”标签页分别显示类型、标题、游戏、状态和进度。

静默降级：`lib/modtrace.js` 与 background 的 `callRouter()` 对连接失败返回 `{ok:false, offline:true}`，**不写事件、不弹 toast、不改变 IDM 交接**；仅 popup 状态栏显示「本地助手未连接」。popup 的「上报浏览记录」开关同时写入扩展设置与 router 设置。

---

## 6. 分阶段实现记录

| 阶段 | 内容 | 状态 |
|---|---|---|
| 一 | SQLite 三表、索引写入/校验、`/api/check-duplicate` 复用现有去重 | 完成 |
| 二 | 本地 UI（索引/搜索/操作）、浏览记录与短时合并、popup 开关、托盘菜单 | 完成 |
| 三 | Collection manifest 导入与完整性检查、硬链接 Dropzone 与失败降级 | 完成 |

## 7. 测试

```powershell
node tools\test-modtrace.js       # 纯函数（同盘/合并/去重/清单比对）
node tools\test-nexus-utils.js
node tools\test-collection-utils.js
node tools\test-queue-pacing.js
node tools\test-challenge-utils.js
node tools\test-idm-history.js
```

已验证：5 组原有测试 68 项 + 新增 6 项全过；`node --check` 全部新增 JS 通过；API 冒烟（索引/去重/浏览/合集/Dropzone/设置/删除）通过；UI 可从 `http://127.0.0.1:38766/` 打开。

## 8. 免费 / 付费边界

- 免费：文件索引、基础去重提示、Collection 完整性检查。
- 付费占位（UI 中禁用卡片，未实现支付）：自动归档规则、版本对比提醒、导出 CSV/JSON。
