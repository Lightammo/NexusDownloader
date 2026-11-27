# ModTrace 功能整理方案（执行稿）

> **执行状态（2026-11-28）**：Phase 2 的死代码清理（Vortex 导入、猜游戏探测、无效多选、`/api/download`）
> 与 Phase 3 的核心项（文件任务状态、canonical collection id、查询性能、可测性）已随 schema v2 重构落地；
> 版本已统一到 1.0.0（extension / bridge / router），旧的 0.3.2 归档接管与多副本去重也已补上。
> 现状与 API 以 `docs/MODTRACE.md` 为准。尚未执行：浏览开关单一真源、`mod_meta.source` 列、PS1 编码、自启安装器。
>
> 状态：原方案，基线快照 `96878ae`（`feature/modtrace-1.0.0`）。
> 本文件只描述"怎么整理"，不含任何代码改动；执行完可删除或归档到 `docs/design/`。

**硬边界（沿用现状，任何阶段都不破）**

- 不改 `bridge/server.js`、`bridge/idm-history.js`、`extension/lib/collection-utils.js`。
- 不读 Vortex、不做全盘扫描 / 文件系统 watcher、不上传任何数据。
- 不改扩展 Collection 面板的表格/样式/交互。
- 不为"付费占位"实现支付。

---

## 1. 整理目标

把现在的「两个产品、三份版本号、四份重叠文档、五处半成品」收敛为：

1. **一个产品叙事**：Nexus Downloader（扩展 + 桥接 + IDM）+ 可选的本地助手 ModTrace，边界与启动方式各写一次。
2. **一份事实文档**：`docs/MODTRACE.md` 与代码逐条对得上；设计稿单独放 `docs/design/` 并标明未实现。
3. **一套状态语义**：浏览开关只有一个真源；任务状态与 `file_index` 落盘状态一致；Collection 身份只用 canonical id。
4. **一条可回归的提交序列**：每个阶段独立提交，能单独回滚、能跑测试。

---

## 2. 现状基线（代码事实，非文档描述）

### 2.1 功能矩阵

| 能力 | 入口 | 数据/实现 | 真实状态 |
|---|---|---|---|
| 单文件一键下载 → IDM | 扩展 content → bridge 38765 | 既有链路，未改 | 可用 |
| 合集面板批量下载 | 扩展 collection 面板 | 既有链路，未改 | 可用 |
| 桥接 / IDM / 三源去重 | `bridge/` | 既有，未改 | 可用 |
| 文件索引 + 精确路径校验 | `/api/index`、`/api/index/verify` | `file_index` 326 行 | 可用 |
| 快速去重查询 | `/api/check-duplicate` | `file_index` + `file_aliases` 253 行 | 可用 |
| 下载目录导入 / 别名归一 | `/api/index/import-local`、`/api/index/canonicalize` | `indexer.js` | 可用 |
| 官方元数据补全 + 图片缓存 | `/api/meta/enrich`、`/api/meta/image/*` | `mod_meta` 290 行 | 可用 |
| 归档内 modinfo/README/封面 | `/api/meta/from-archives` | `archive-meta.js` + `zip-read.js` | 可用 |
| Collection 导入（链接 / JSON） | `/api/collections/import-url`、`/import` | `collection_meta` 1 行、`collection_files` 314 行 | 可用 |
| Collection 完整性检查 | `/api/collections/check` | `collections.js` | 可用 |
| 浏览记录"看过但没下" | `/api/visits` + content 上报 | `visit_log` **0 行** | 代码可用，实际未产生数据 |
| 下载任务 | `/api/tasks` | `tasks` **0 行** | **半成品**，状态语义与索引两套 |
| 硬链接 Dropzone | `/api/dropzone/*` | `dropzone.js` + 状态文件 | 可用 |
| 本地面板 UI | `router/ui/` 6 个标签页 | 无构建、无外部资源 | 可用，含无效控件 |
| 托盘 / 退出 / 卸载 | `router/tray.ps1`、`uninstall.ps1` | PowerShell | 部分可用（编码、自启声明） |
| 文件任务主键模型 | 仅设计稿 | 无 `file_tasks` 表 | **未实现（0 行）** |

### 2.2 数据与验证事实

- `router/data/modtrace.db`：`file_index` 326 / `file_aliases` 253 / `collection_files` 314 / `collection_meta` 1 / `mod_meta` 290（官方 279、归档 8、扩展 3）/ `tasks` 0 / `visit_log` 0。
- 索引里 17 行 `game` 为空：4 行是 `local:` 哈希兜底，13 行只有文件名推测的 id；其中 12 行已挂在已导入 Collection 上（`game` 可从 `collection_files.game_domain` 回填，无需猜测）；309 行有官方 id。
- 测试：全库 75 项通过（7+17+22+11+10+8）；37 个 JS 文件 `node --check` 通过。
- router 实测可启动，`/api/status|tasks|collections|dropzone|meta` 正常返回。

---

## 3. 问题清单

### P0（会直接误导开发/验收）

| ID | 现象 | 证据 | 处理阶段 |
|---|---|---|---|
| P0-1 | 全部新功能未提交，分支无提交 | 已用基线 commit `96878ae` 解决 | 已完成 |
| P0-2 | 三份版本号 + tag 冲突：README/manifest `0.3.2`、popup `v0.3.1`、router/UI `1.0.0`；tag `v1.0.0` 指向最早 MVP | `README.md:20`、`extension/manifest.json:4`、`extension/popup.html:15`、`router/config.js:16`、`router/ui/index.html:11` | Phase 0 |
| P0-3 | 设计稿与交付文档混放，无"未实现"标记 | `docs/MODTRACE-TASK-MODEL-REFACTOR.md`（无 `file_tasks` 表） | Phase 0 |
| P0-4 | 文档称 UI「重下」走 `/api/download` 转 bridge；实际只是打开 Mod 页 | `router/ui/app.js:210`；`docs/MODTRACE.md:101`；`docs/MODTRACE-TASK-MODEL-REFACTOR.md:18,24` | Phase 1/2 |

### P1（功能层面的"乱"与真实缺陷）

| ID | 现象 | 证据 | 处理阶段 |
|---|---|---|---|
| P1-1 | Vortex 导入死代码 157 行，与"不读 Vortex"边界冲突 | `router/services/indexer.js:453-609`、`767-768` | Phase 2 |
| P1-2 | 元数据"猜游戏"探测函数已停用但仍留着 | `router/services/metadata.js:119,144`（无调用、未导出） | Phase 2 |
| P1-3 | 索引页复选框 + 全选/全不选/反选/仅缺失 + "已选 N" 无任何动作消费 | `router/ui/index.html:27-30`、`router/ui/app.js:65,124-130,220-236` | Phase 2 |
| P1-4 | 「上报浏览记录」多真源：扩展 storage / router config / popup 开关 / 面板开关，互不同步 | `extension/background.js:33`、`router/config.js:44`、`router/server.js:146`、`router/ui/index.html:112`、`extension/popup.html:96` | Phase 3 |
| P1-5 | 任务状态语义错位：扩展"交给 IDM"即报 `done`，失败也报 `done`；router 落盘后只改 `file_index`，不回写 `tasks` | `extension/content.js:935`、`extension/collection.js:1486`、`router/services/indexer.js:152` | Phase 3 |
| P1-6 | 任务 `collection_id` 用扩展传来的 slug，与 canonical id（`DEGEN_ … [ftoobp]`）不一致 | `extension/collection.js:678`、`router/services/extension-sync.js:167` | Phase 3 |
| P1-7 | `mod_meta.error` 兼职"数据来源"标记（`''/archive/extension`），语义被重载 | `router/services/metadata.js:266`、`extension-sync.js:110` | Phase 3 |
| P1-8 | 搜索每次按键都 `/api/index` → 每次 `verifyAll()` 全量 stat 326 个文件 | `router/ui/app.js:265`、`router/server.js:166` | Phase 3 |
| P1-9 | `.ps1` 为 UTF-8 无 BOM，`start.ps1` 用 `powershell.exe`(5.1) 启动 → 托盘中文乱码（实测 5.1 读该文件得 `鎵撳紑闈㈡澘`） | `router/start.ps1:14`、`router/tray.ps1`、`router/uninstall.ps1` | Phase 4 |
| P1-10 | 卸载脚本删除 `ModTrace Router.lnk`，但仓库**没有任何脚本创建它**；文档却写有自启 | `router/uninstall.ps1:18`、`docs/MODTRACE.md:50` | Phase 4 |
| P1-11 | `/api/index/note-dispatched` 收下了扩展传来的签名直链 `url`，但 `normalizeInput` 只认 `modPage`，直链被静默丢弃 | `extension/background.js:742`、`router/server.js:230-234`、`router/services/indexer.js:35` | Phase 3 |

### P2（可延后，但记录在案）

| ID | 现象 | 证据 |
|---|---|---|
| P2-1 | `GAME_HINT_RE` 硬编码 10 个游戏域名，新游戏一律识别不到 | `router/services/indexer.js:279,405` |
| P2-2 | `/api/events` 空占位、`/api/index/upsert` 无调用方、`bridge-client.download/openFolder` 无用 | `router/server.js:160,202,279`、`router/lib/bridge-client.js:35` |
| P2-3 | `core.compareManifest` 只有测试用；生产 `collections.check` 另写一套 `integrityOf` | `router/lib/core.js:120`、`router/services/collections.js:434` |
| P2-4 | `.workbuddy/` 未忽略；`.idea/` 规则被塞进 ModTrace 段 | `.gitignore:21-23` |
| P2-5 | `file_index` 主键无 `game_domain` 维度，跨游戏同 modId 会撞键（当前单游戏数据未暴露） | `router/db.js:34` |
| P2-6 | 「付费版占位」三张卡片无路线图，容易被当成未完成功能 | `router/ui/index.html:114-119` |
| P2-7 | router 无集成测试；`DATA_DIR` 不可注入，测试无法隔离 DB | `router/config.js:10-14` |
| P2-8 | 文档目录树缺 `metadata.js`/`archive-meta.js`/`zip-read.js`/`extension-sync.js`；"新增 7 张表"只列 5 张；测试数写 68+6 | `docs/MODTRACE.md:16-41,108-158,236` |
| P2-9 | `metadata` 注释仍以 Vortex staging 为来源解释索引 game | `router/services/metadata.js:47-49` |

---

## 4. 执行阶段

每个阶段独立成 commit，前四阶段不改变下载/去重行为。

### Phase 0 — 仓库与产品叙事（约 0.5 天）

1. `.gitignore`：加 `.workbuddy/`；把 `.idea/` 移到普通"编辑器"段。
2. **版本单一真源**：
   - 扩展版本只认 `extension/manifest.json`；`popup.html` 的硬编码 `v0.3.1` 改为由 `popup.js` 读 `chrome.runtime.getManifest().version` 渲染。
   - 面板副标题改为从 `/api/status` 读 `version`（删掉 `index.html:11` 的硬编码）。
   - README 只保留一处"当前版本"；在 README 注明 tag 含义（`v1.0.0` = 历史 MVP，不复用为产品版本）。
   - 推荐统一到 **0.4.0**（下一个发布号），ModTrace 作为能力名而不是并列版本号（见决策 D5）。
3. `docs/MODTRACE-TASK-MODEL-REFACTOR.md` → `docs/design/`，标题下加横幅：**设计稿，未实现，见 Phase 5**。
4. README 新增「本地助手 ModTrace（可选）」小节：启动/停止、面板地址、数据位置、与主链路的关系、离线静默降级。
5. `docs/DEVELOPMENT.md` 的代码地图补 `router/` 一行。

**验收**：popup 不再硬编码版本；面板副标题与 README 的版本号来自 manifest/`config.js`；README 可独立完成安装与启动。

### Phase 1 — 文档事实对齐（约 0.5 天）

1. `docs/MODTRACE.md` 按代码重写事实部分：
   - 7 张表全部列出（补 `mod_meta`、`collection_meta` 及新增列）；
   - 目录树补全 `metadata.js`、`archive-meta.js`、`lib/zip-read.js`、`services/extension-sync.js`；
   - API 表与 `server.js` 路由逐条对齐（含 `/api/download` 的最终处置）；
   - 测试数字改为"75 项，其中 ModTrace 7 项"，去掉写死的一次性统计（287/8 张图）；
   - 每个能力标注 `已实现 / 半成品 / 占位（付费）`；
   - 明确写：**「重下」= 打开 Mod 文件页，由扩展/用户点击完成**（若按 D1 删端点）。
2. 删除或改写与实现不符的句子（尤其 §2.2 复用表里的 `/api/download` 用途、§5 的任务粒度描述）。

**验收**：文档中出现的每条 API 都能在 `server.js` 找到；每个文件都在目录树里；抽查 3 条描述与代码一致。

### Phase 2 — 死代码与无效 UI（约 1 天，行为不变）

1. 删 `indexer.js` 的 `importVortexRoots` / `importVortexInstalled` 及 exports、相关注释（157 行）。
2. 删 `metadata.js` 的 `knownGameIds` / `expandForIndex`；同步修掉 Vortex staging 遗留注释。
3. 按决策 D1 处理 `/api/download`：
   - 推荐：删除端点 + `bridge-client.download`（router 未持久化直链，端点无法工作），文档改为"打开文件页"；
   - 若要保留，则加注释 `reserved, no caller` 并从文档 API 表移除。
4. 按决策 D2 处理索引页多选：推荐先删复选框/四个按钮/"已选"计数/选择状态约 40 行，等做导出功能时再加回。
5. 按决策 D3 处理 `compareManifest`：推荐让 `collections.check` 复用 `core.compareManifest`，删掉重复的 `integrityOf` 分支逻辑（保持输出字段不变）。
6. `/api/events`：保留但在文档标 `reserved`，或一并删除。

**验收**：`node --check` 37 文件全过；75 项测试全过（若删 `compareManifest` 则同步删其测试并更新计数）；router 启动 + `/api/index`、`/api/check-duplicate`、`/api/collections/check`、`/api/dropzone` 冒烟通过；UI 无 JS 报错。

### Phase 3 — 运行时语义统一（约 1.5–2 天）

1. **浏览开关单一真源**：以 router `config.json` 为准。
   - popup 打开时读 `/api/status.browseTracking` 显示，切换时写 `/api/settings`；
   - 扩展 storage 仅作 router 离线时的本地兜底；
   - 面板开关变更后，popup 下次打开自然同步（不做推送）。
2. **任务状态与落盘对齐**：
   - 扩展上报改用 `dispatched`（单文件在交给 IDM 时；合集在每次下发后）；
   - router `pollPending` 在 `pending → present` 后回写 `tasks.status='completed'`，超时回写 `failed` + `last_error`；
   - 合集结束按成功数给 `completed` / `partial`，不再"失败也算 done"。
3. **Collection 身份统一**：`recordTask` 入口把 `collectionId` / `collection.slug` 统一经 `collections.canonicalId()` 解析，与 `/api/meta/sync` 一致。
4. **查询性能**：
   - `GET /api/index` 默认不再 `verifyAll()`；UI 打开时显式调一次 `/api/index/verify`；
   - 搜索框加 250ms 防抖；
   - `metadata.forIndexRow` 批量化（一次查 `mod_meta` 建 Map），避免每行一次查询。
5. **可测性**：`config.js` 支持 `MODTRACE_DATA_DIR`（或 `MODTRACE_DB_PATH`）覆盖；新增 `tools/test-router.js`：
   - 临时目录建库 → 起 server（随机端口）→ 覆盖 status、settings 门槛、check-duplicate、tasks 状态流转、collectionId 归一、索引筛选。
6. `mod_meta.error` 兼职来源标记：新增 `source` 列（`official|archive|extension`），保留 `error` 只存错误；迁移时按现有值回填。
7. `note-dispatched` 的 `url` 死字段：若 D1 选真重下，则加 `source_url` 列保存直链与派发时间（含过期判断）；否则从扩展 payload、`normalizeInput` 与文档中移除。
8. 索引 `game` 回填：对 `game = ''` 且 `collection <> ''` 的行，用对应 Collection manifest 的 `game_domain` 补齐；仅当 Collection 里该文件确实存在时回填，不按 modId 猜。

**验收**：新集成测试全过；UI 连续输入 20 字符只触发 1–2 次 `/api/index`；任务页状态与索引页一致；同一 Collection 在任务与下拉中的 id 相同。

### Phase 4 — 脚本健壮性（约 0.5 天）

1. `.ps1` 统一加 UTF-8 BOM（或 `start.ps1` 改用 `pwsh` 并检测 5.1），实测托盘菜单中文正常。
2. 按决策 D4 处理自启：
   - 推荐新增 `router/install-autostart.ps1`，创建 `ModTrace Router.lnk`（启动 `start.ps1`），与 `uninstall.ps1` 的删除逻辑闭环；
   - 或删掉 uninstall 的启动项段并改文案，不再声称有自启。
3. `start.ps1` 增加"端口被占用时提示已有实例"，避免重复起两个 router。

**验收**：Windows PowerShell 5.1 下打开托盘无乱码；安装→卸载往返后启动目录/进程干净；重复启动不产生双实例。

### Phase 5 — 文件任务模型（可选，3–5 天，动 DB）

仅在决策 D6 选择"做"时执行。按 `docs/design/MODTRACE-TASK-MODEL-REFACTOR.md` 三阶段：

1. **5.0 备份与开关**：`modtrace.db` 冷备份；迁移函数幂等；提供"只读启动"用于校验。
2. **5.1 建表与回填**：`file_tasks`、`collection_file_links`、`ensureFileTask`/`gameMatch`/`markFileTaskDispatched`/`onFileLanded`；旧 `tasks` 继续写；`migrateLegacyTasks()` 幂等回填。
3. **5.2 索引主键升三元**：`file_index` PK 加 `game_domain`；`indexer.find/upsert/checkDuplicate` 加 game 维度；跨游戏撞键按设计稿分离并记日志。
4. **5.3 失败隔离与重试**：单文件 `failed`、`retries`、UI「重下」走透传（需先解决 D1 的直链问题，否则只做状态与手动重试）。

**验收**：迁移前后行数/抽查记录一致；同一文件挂两个 Collection 只建一行任务；同 modId 不同游戏互不覆盖；全套测试 + 新集成测试通过。

---

## 5. 需要拍板的决策（含推荐）

| ID | 决策 | 推荐 |
|---|---|---|
| D1 | 「重下」最终形态 | **维持"打开 Mod 文件页"+ 删除死端点**；真重下需要持久化派发时的签名直链（现在是收下即丢，见 P1-11），且链接会过期，属于新功能 |
| D2 | 索引页多选 | **先删除**，等导出 CSV/JSON 时随功能一起加回 |
| D3 | `compareManifest` | **复用它**，删生产侧重复实现，保证单一判定逻辑 |
| D4 | 自启 | **新增安装器**（0.3.2 的 bridge 已有 `install-autostart.ps1` 先例） |
| D5 | 版本号 | **统一 0.4.0**；ModTrace 不再单独占一个主版本号 |
| D6 | 文件任务模型 | **先归档设计稿**，作为独立项目排期（DB 主键迁移不可逆，风险最高） |

---

## 6. 建议提交序列

```text
docs: align ModTrace docs with implemented behavior
chore: single source of version, repo hygiene, .workbuddy ignore
refactor(router): drop dead Vortex import and metadata probing
refactor(router-ui): remove unused index selection controls
fix(router): unify browse setting, task status and collection id
perf(router): debounce search, stop full verify on every index read
test(router): add temp-DB HTTP integration tests
fix(router): UTF-8 BOM for PowerShell scripts + autostart installer
feat(router): file task model phase 1        (可选)
```

每个 commit 前跑：

```powershell
node tools\test-modtrace.js
node tools\test-nexus-utils.js
node tools\test-collection-utils.js
node tools\test-queue-pacing.js
node tools\test-challenge-utils.js
node tools\test-idm-history.js
```

并抽查 `router/start.ps1` 启动 + 面板 6 个标签页。

---

## 7. 明确不做

- 不重写桥接、不新增第二套去重规则。
- 不做下载加速 / 绕过限制 / Vortex 静默导入。
- 不做全盘扫描或文件系统 watcher。
- 不改扩展 Collection 面板 UI/表格。
- 不在本次整理中实现任何付费功能。

---

## 8. 风险与回滚

| 风险 | 触发阶段 | 回滚 |
|---|---|---|
| 删死代码后仍有隐藏调用 | Phase 2 | 单 commit revert；先 `git grep` 全仓确认 |
| 任务状态改造影响扩展上报 | Phase 3 | 兼容旧字段：router 同时接受 `done`/`dispatched` |
| `file_index` 主键迁移失败 | Phase 5 | 冷备份 + WAL checkpoint；回滚到备份库 |
| 托盘编码改动导致脚本不执行 | Phase 4 | BOM 对 5.1/7 都兼容；保留原文件于 commit 对比 |
