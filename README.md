# ModTrace

把 Nexus Mods 的下载交给 Internet Download Manager（IDM），并把下载过的 Mod 整理成本地资源库。

本项目由四部分组成（其中 ModTrace 可选）：

| 组件 | 作用 | 运行位置 |
|---|---|---|
| Chrome / Edge 扩展 | 在 Nexus 页面内拦截下载、换取签名 CDN 直链、提供合集下载面板，并向 ModTrace 静默上报 | 浏览器 |
| 本地 Node 桥接 | 校验链接与目标目录，调用 IDM 命令行 | 本机 `127.0.0.1:38765` |
| ModTrace 本地资源管理器（可选） | 按游戏索引本地归档、文件级任务、Collection 标签、硬链接 Dropzone | 本机 `127.0.0.1:38766` |
| Internet Download Manager | 真正下载文件 | 本机 |

```
Chrome/Edge 扩展  ──HTTP──▶  本地 Node 桥接  ──命令行──▶  IDM  ──▶  下载目录
（页面内换直链）              127.0.0.1:38765           IDMan.exe
       │
       └── HTTP（静默登记 / 去重）──▶  ModTrace router  127.0.0.1:38766（可选）
                                          └── 只读 ──▶ 下载目录 / 桥接 / IDM 历史 / 公开 GraphQL
```

所有组件都跑在本机，不需要自建服务器或 API Key。桥接和 router 都只监听回环地址。
**下载执行始终是「扩展 → 桥接 → IDM」**；ModTrace 只读取下载目录和桥接接口，不转发、不接管下载。

> 当前版本 **v1.0.0**，面向 Windows。单文件一键下载、合集批量下载和本地 Mod 资源管理器都可用，Nexus 免费账号即可。
>
> **命名说明**：产品名是 **ModTrace**；仓库目录和 GitHub 仓库仍沿用历史名称 `NexusDownloader`。扩展 ID、端口（38765 / 38766）、`native-host\config.json`、`router\data\` 都没有变化，升级不需要迁移数据。
>
> **快速导航**：[功能](#功能) · [前置条件](#前置条件) · [安装](#安装) · [联调](#联调确认链路真的接上了) · [日常使用](#日常使用) · [配置](#配置) · [排错](#常见故障排查) · [卸载](#卸载--清理)

---

## 功能

- **文件页一键下载**：在 Mod 的 Files 页点 **Manual download**，扩展在页面内换直链后直接交给 IDM，不打开新标签页、不弹浏览器下载框。
- **合集批量下载**：打开合集页，右下角面板列出全部 mod；可多选、限速下发、按合集建目录、自动去重、断点续跑。
- **兜底接管**：浏览器自己发起的 Nexus 下载也会被取消并转交 IDM（可在扩展弹窗关闭）。
- **手动发送**：在扩展弹窗粘贴 Nexus/CDN 直链直接交给 IDM，便于排查。
- **本地 Mod 资源库（ModTrace，可选）**：按**游戏**整理已有归档（`game + mod_id + file_id` 唯一），一个文件可以挂多个 Collection 标签，也可以散装；同一个归档在多个合集目录里只算一个文件，但保留全部物理副本。提供文件级下载任务、完整性检查、浏览记录和硬链接 Dropzone。
- **升级接管旧数据**：从 0.3.2 升到 1.0.0 时，首次启动会接管 `downloads\` 与 `downloads\Collections\` 下已有归档，而不是只处理新下载；不移动、不删除、不重新下载。
- **不绕过人机验证**：遇到 Cloudflare 会暂停并提示你完成验证，不会假装成功。

---

## 前置条件

| 依赖 | 版本要求 | 用途 |
|---|---|---|
| Windows | Windows 10 / 11（实测 Windows 11） | 桥接、IDM 和 PowerShell 脚本的运行环境 |
| Chrome 或 Edge | Chromium 109+（实测 Edge 157 / Chrome 156） | 加载 MV3 扩展 |
| Node.js | 22.5+（实测 24.9.0） | 运行桥接、router 和测试脚本；router 使用内置 `node:sqlite`，低于 22.5 无法启动（只跑下载链路时 18+ 也可） |
| Internet Download Manager | 6.x（实测 6.42b63） | 实际下载 |
| PowerShell | 5.1+（Windows 自带） | 启动桥接 / router、配置 IDM |
| Nexus Mods 账号 | 免费账号即可 | 页面内换直链需要登录态；扩展不保存账号密码 |

`native-host/` 是可选的实验性 Native Messaging 宿主，**主流程不需要安装**，也不需要 Nexus API Key。按下面的步骤安装 IDM、桥接和扩展；最后一步的 ModTrace 也是可选的。

---

## 安装

按组件安装，每一步都能单独验证。以下命令都在仓库根目录执行。

### 1. 安装并配置 IDM

1. 安装 IDM，确认 `IDMan.exe` 的位置。默认是：
   `C:\Program Files (x86)\Internet Download Manager\IDMan.exe`
2. 先启动一次 IDM，让它写好注册表设置。
3. 推荐关闭 IDM 的“开始下载 / 下载完成”弹窗。否则桥接虽然把任务交给了 IDM，IDM 却会停在弹窗等你确认，看起来像“没开始下载”。

```powershell
powershell -ExecutionPolicy Bypass -File .\tools\configure-idm.ps1
```

脚本会先把原值备份到 `tools/idm-settings-backup.json`，再关闭两个确认弹窗并让命令行任务立即开始。需要还原时运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\tools\restore-idm.ps1
```

**独立验证**：确认 `IDMan.exe` 存在。

```powershell
Test-Path 'C:\Program Files (x86)\Internet Download Manager\IDMan.exe'
```

返回 `True` 即可。返回 `False` 说明路径不对，请按实际安装位置修改下一步的 `idmPath`。

### 2. 启动本地桥接

桥接是一个普通 Node 进程，默认监听 `http://127.0.0.1:38765`。

1. 创建配置：

```powershell
Copy-Item .\native-host\config.example.json .\native-host\config.json
```

如果已经有 `config.json`，跳过这一步，直接编辑现有文件。

2. 编辑 `native-host/config.json`，至少把 `downloadDir` 和 `collectionRoot` 改成你自己的实际目录（不要保留 `YourName`）：

```json
{
  "idmPath": "C:\\Program Files (x86)\\Internet Download Manager\\IDMan.exe",
  "downloadDir": "C:\\Users\\YourName\\Downloads\\Nexus",
  "collectionRoot": "C:\\Users\\YourName\\Downloads\\Nexus\\Collections",
  "allowedHosts": ["nexusmods.com", "nexus-cdn.com"]
}
```

- `idmPath`：`IDMan.exe` 的实际路径。
- `downloadDir`：单文件下载目录。
- `collectionRoot`：合集目录的根；建议显式填写，避免和单文件目录混在一起。
- `allowedHosts`：允许交给 IDM 的域名，保持默认即可。

> `config.json` 是本机文件，已被 `.gitignore` 忽略，不会提交。修改后打开扩展弹窗点“刷新状态”即可生效；如果桥接还是旧版本，先运行 `.\bridge\start.ps1 -Restart` 重启一次。

3. 启动：

```powershell
powershell -ExecutionPolicy Bypass -File .\bridge\start.ps1
```

4. **独立验证**：

```powershell
node .\tools\test-bridge.js ping
```

正常输出类似：

```json
{
  "ok": true,
  "bridge": "1.0.0",
  "idmPath": "C:\\Program Files (x86)\\Internet Download Manager\\IDMan.exe",
  "idmExists": true,
  "downloadDir": "C:\\Users\\YourName\\Downloads\\Nexus",
  "collectionRoot": "C:\\Users\\YourName\\Downloads\\Nexus\\Collections",
  "configPath": "C:\\...\\native-host\\config.json",
  "allowAnyHost": false,
  "dryRun": false,
  "silent": true
}
```

看到 `"ok": true` 和 `"idmExists": true`，说明桥接进程和 IDM 路径都没问题。

**可选：开机自动启动**

```powershell
powershell -ExecutionPolicy Bypass -File .\bridge\install-autostart.ps1
```

它会在 Windows 启动目录创建 `ModTrace Bridge.lnk`（并清理旧名 `Nexus Downloader Bridge.lnk`），然后立即启动桥接。移动仓库目录后需要重新运行。

> 如果端口上已经有一个旧版本桥接，`start.ps1` 会提示。用 `.\bridge\start.ps1 -Restart` 结束旧进程并重启。

### 3. 加载浏览器扩展

1. 打开 `chrome://extensions` 或 `edge://extensions`。
2. 打开右上角 **开发者模式**。
3. 点 **加载已解压的扩展程序**，选择仓库里的 `extension/` 目录。
4. 确认扩展 ID 是 `hmbgeaflhfjfabnbllcbnicelnbamooh`（`manifest.json` 里的 `key` 固定了它），扩展名称显示为 **ModTrace**。
5. 建议把扩展固定到工具栏，方便看状态。

**独立验证**：点扩展图标，弹窗顶部应显示：

- 本地桥接：**已连接**
- IDM：**已找到**
- 保存到 / 合集根目录：显示你在 `config.json` 里配置的路径

如果显示“未连接”，先回到第 2 步确认桥接在运行，再点弹窗底部的“刷新状态”。

> 重新加载扩展后，已经打开的 Nexus 页面不会自动注入新脚本，需要刷新页面。桥接代码改动后要重启桥接，扩展“重新加载”不会重启它。

### 4. 启动本地资源管理器 ModTrace（可选）

ModTrace 是独立的本地进程，不参与下载执行；建议桥接启动后再开。它使用 Node 内置 `node:sqlite`，所以要求 Node 22.5+。

1. 启动：

```powershell
powershell -ExecutionPolicy Bypass -File .\router\start.ps1
```

会启动隐藏的 Node router 进程和托盘图标，面板地址：`http://127.0.0.1:38766/`。

2. **独立验证**：

```powershell
Invoke-RestMethod http://127.0.0.1:38766/api/status | ConvertTo-Json -Depth 3
```

正常返回包含 `"ok": true`、`"version": "1.0.0"`、`"bridge": true`；`indexCount` / `taskCount` 是当前索引与任务数。

3. 首次启动会自动接管本地已有归档（见下一节），数据都在 `router\data\`：

| 位置 | 内容 |
|---|---|
| `router\data\modtrace.db` | SQLite：文件索引、物理副本、文件任务、Collection 标签、浏览记录、元数据 |
| `router\data\meta\` | Mod 简介图缓存 |
| `router\data\config.json` | 面板开关（浏览记录/暂停/ Dropzone 模板等） |
| `router\data\dropzone-state.json` | 已创建的临时硬链接入口，用于清理 |
| `router\data\modtrace.db.pre-v2.*.bak` | 旧版索引升级前自动备份 |

4. 停止与卸载：

```powershell
# 停止（等价于托盘“退出”）
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:38766/api/exit -Body '{}' -ContentType 'application/json'

# 卸载托盘/启动项，保留数据
powershell -ExecutionPolicy Bypass -File .\router\uninstall.ps1
```

> 目前只有桥接有开机自启安装脚本（`bridge\install-autostart.ps1`）；router 没有自启安装器，需要的话手动把 `router\start.ps1` 放进启动目录。`router\uninstall.ps1` 不会删除 `router\data\`。

### 从 0.3.2 升级到 1.0.0

1. **扩展**：在扩展管理页点“重新加载”（版本号应变成 1.0.0）；已打开的 Nexus 页面刷新一次。
2. **桥接**：运行 `.\bridge\start.ps1 -Restart`（1.0.0 的扩展会检查桥接版本）。
3. **本地资源管理器（可选）**：启动 `.\router\start.ps1`。首次启动会自动接管现有归档：
   - 有界扫描 `downloads\` 与 `downloads\Collections\`（深度 ≤4、最多 2000 个归档）；
   - 用文件名 / Collection 清单 / IDM 记录识别 mod 与游戏，识别不了就归入「未识别游戏」，**不猜**；
   - 同一归档出现在多个 Collection 目录时只算一个文件，所有物理副本和所在目录标签都会保留；
   - 索引库自动升级并留备份 `router\data\modtrace.db.pre-v2.*.bak`；
   - 首次可能要十几秒（读 IDM 历史、解析 Collection 所属游戏），之后启动只做增量扫描。
4. **去重**：升级后本地已有文件会被索引识别，扩展的重复检查会直接跳过，不会重新下载。

> 升级不会移动、重命名、删除或重新下载任何已有归档。router 未启动时，主下载链路与原有去重行为完全不变。

---

## 联调：确认链路真的接上了

这一节是从“装好了”到“能下载”的关键，建议按顺序走一遍。

### 连接关系

```
Chrome/Edge 扩展  ──HTTP──▶  本地 Node 桥接  ──命令行──▶  IDM
   页面内换直链              127.0.0.1:38765          IDMan.exe /n /d ... /p ...
        │
        └── HTTP（静默登记 / 去重）──▶  ModTrace router  127.0.0.1:38766（可选）
                                            └── 只读 ──▶  downloads\ / 桥接 / IDM 历史 / 公开 GraphQL
```

- **桥接必须先启动**，扩展才能连接。扩展不会自己拉起桥接。
- **router 是可选的旁路**：不启动只影响资源库/任务/浏览记录，不影响下载、IDM 转发和原有去重。启动后它会读取桥接的 `/ping`、`/check`、`/idmHistory`，只读扫描下载目录，并用 N 网公开 GraphQL 补全 Mod 元数据、解析目录形式的 Collection 所属游戏。
- 扩展里的桥接地址固定写死为 `http://127.0.0.1:38765`，router 地址固定写死为 `http://127.0.0.1:38766`；**没有“填写服务器地址”的设置项**，也**没有首次配对 / 授权流程**。
- 两个端口都只监听回环地址且无鉴权，不要暴露到局域网或公网。改端口需要同时改扩展并重新加载，一般不建议。
- 换直链发生在 Nexus 页面内，使用你当前浏览器的登录 Cookie；扩展不保存 Nexus 账号密码。

### 端到端自检（四层）

| 检查项 | 操作 | 正常表现 |
|---|---|---|
| 桥接进程 | `node .\tools\test-bridge.js ping` | `"ok": true`、`"idmExists": true` |
| 扩展 → 桥接 | 点扩展图标 | “已连接”“IDM 已找到” |
| 扩展 → Nexus | 登录 Nexus，打开任意 Mod 的 Files 页 | 页面正常加载，扩展图标可用 |
| router 进程（可选） | `Invoke-RestMethod http://127.0.0.1:38766/api/status` | `ok: true`、`version: 1.0.0`、`bridge: true` |
| 扩展 → router（可选） | 扩展弹窗“本地助手” | “已连接”；未启动则“本地助手未连接” |
| router → 本地库（可选） | 打开 `http://127.0.0.1:38766/` | 资源库按游戏分组；`indexCount` 是逻辑文件数，多副本只加 `copies` 不新增行 |
| 端到端（单文件） | 点一次 **Manual download** | toast 显示“已交给 IDM”，`bridge\bridge.log` 出现 `spawned`，文件落到 `downloadDir`；router 任务从“已交给 IDM”变“已落盘” |
| 端到端（router 接管） | 切换到资源库 | 升级前已有的归档也在列表里；同一文件显示“N 份副本”而不是 N 行 |

### 最小验证路径（单文件）

1. 启动桥接：`.\bridge\start.ps1`。
2. 加载或刷新扩展，点图标确认“已连接”。
3. 浏览器登录 Nexus Mods。
4. 打开一个 Mod 的 **Files** 页。
5. 点某个文件行的 **Manual download**。
6. 预期：
   - 不打开新标签页，不弹浏览器下载确认；
   - 页面右下角出现“已交给 IDM：文件名”；
   - 扩展弹窗的“最近记录”多一条；
   - 桥接日志出现新的 `spawned` 记录。

查看桥接日志：

```powershell
Get-Content .\bridge\bridge.log -Tail 5
```

应包含类似这一行（文件名和目录以你的实际值为准）：

```json
{"event":"spawned","filename":"Some Mod-1234-1-0.zip","dir":"C:\\Users\\YourName\\Downloads\\Nexus"}
```

然后确认 IDM 里有任务，文件最终出现在 `downloadDir`。

### 最小验证路径（合集）

1. 打开任意合集页：`https://www.nexusmods.com/games/<game>/collections/<slug>`。
2. 右下角应出现合集面板，列出全部 mod。
3. 先勾选 1–2 个**小文件**，点“下载选中”。
4. 面板日志应出现“已下发，等待落盘”“已落盘”之类的记录；文件出现在 `collectionRoot\<合集名 [slug]>\`。
5. 等文件落盘后点“刷新列表”：该项应标记为“磁盘已存在”并默认不勾选；它不会被自动重下。
   要真的覆盖，点该行右侧的“重下”（会先确认，再删除同名旧文件重新下载）。

合集是按固定间隔下发、限制同时在途数量的，不要一上来全选几百个来试。先用小样本确认链路，再跑大批量。

---

## 日常使用

### 文件页

登录 Nexus 后打开任意 Mod 的 **Files** 页，点文件行的 **Manual download**。扩展会当场完成换链接并交给 IDM，页面右下角出现 toast。

- **Slow download / Fast download** 也会被拦截，不会跳到浏览器的下载页。
- **Vortex / Mod manager** 按钮和 `nxm://` 链接完全放行。
- 按住 **Ctrl / Cmd / Shift / Alt** 点击时放行，保留浏览器“新标签打开”的行为。
- 如果直链解析失败，toast 会提供“打开下载页”兜底；该页面会自动再试一次，不需要手点 Slow download。

### 合集页

打开 `https://www.nexusmods.com/games/<game>/collections/<slug>`，右下角会出现面板：

- **选择**：单个勾选、全选 / 全不选 / 反选 / 仅缺。
- **下发节奏**：默认每 5 秒下发一个链接，同时最多 2 个文件处于下载中（面板可调，并发 1–5）。
  配置里不估算下载速度；网速只影响实际下载耗时。
- **去重**：磁盘已有、扩展下发过、IDM 历史有记录都算重复；默认**不勾选、也不下载**重复项。
- **同名文件默认不重复下载**：不会生成 `… (2).zip`。需要覆盖时，在重复项对话框里选“覆盖下载”，
  或在该行点“重下”；两者都会先确认，再删除同名旧文件重新下发。
- **断点续跑**：进度存在浏览器本地；刷新页面或第二天再打开会提示恢复，已完成项不重下。
- **同步状态**：交给 IDM 后，面板每 5 秒批量检查目标目录，文件出现就标完成；也可以手动点“同步状态”。
- **设置**：面板右上角 ⚙ 可调下发间隔、最大同时下载数、重复策略、验证时是否自动处理、开始前是否预热。
- **限速 / 验证**：遇到 429 会全体冷却；遇到人机验证会在后台打开验证页，非交互式会自动通过并继续，
  需要点勾选框时会在 12 秒后把页面切到前台，点一次后自动继续（30 分钟未通过才停）。

合集下载期间请保留这个标签页（不要关闭），切到后台也可以（后台会放慢节奏）。免费账号 + 限速换链接：100 个 mod 大约 8–10 分钟全部下发，实际下载完成时间看网速和 IDM 队列。

### 本地 Mod 资源管理器（ModTrace，可选）

启动方式见“安装”第 4 步，面板是 `http://127.0.0.1:38766/`。它是旁路进程：router 没启动时，页面下载、合集下发、IDM 去重都不受影响，扩展弹窗只会显示“本地助手未连接”。

**资源库**

- 左侧按**游戏**分组（Stellar Blade、Monster Hunter: World…）；没有游戏证据的归档进入「未识别游戏」，不会按文件名猜。
- 一行 = 一个逻辑文件：封面、Mod 名、归档名、版本、大小、Collection 标签、校验结果、落盘状态、下载时间。
- `(game, mod_id, file_id)` 是唯一键；同一个归档被多个 Collection 目录各放一份时，只显示一行，标签里列出所有来源，并显示「N 份副本」（悬停可看全部路径）。
- 操作：**定位**（资源管理器选中主副本）、**打开**（Mod 文件页）、**删除**（只删索引/任务/标签，不删源文件）。
- 搜索 250ms 防抖；可按「已落盘 / 等待落盘 / 缺失」筛选。

**Collection 与任务**

- Collection **不是目录归属**，只是来源标签：一个文件可以属于 0 个、1 个或多个 Collection，也可以散装。
- 「下载任务」按**文件**展示：`待下发 → 已交给 IDM → 已落盘 / 失败`。同一个文件跨多个 Collection 只有一行，不会重复下载。
- 扩展交给 IDM 后登记 `dispatched`；router 每 30 秒只检查这些指定文件，真正落盘后转 `completed`，超过 2 小时未落盘转 `failed`。全程没有文件系统 watcher，也不做全盘扫描。
- 接管旧数据时，本地已有归档会补成 `completed` 任务，所以任务页覆盖整个库，而不只是升级后的新下载。

**数据维护**

- 打开面板会做一次精确路径校验；也可在资源库点「同步状态」。
- 「导入下载目录」是增量接管：扫描 `downloadDir` + `collectionRoot`（深度 ≤4、上限 2000），已有路径会跳过。
- 「补全信息」走 N 网公开 GraphQL（每批 20 个，禁止猜 gameId）；「从归档提取」只读解析已索引 zip/7z/rar 里的 `modinfo.ini` / README / 内嵌封面。
- 所有缓存和 DB 都在 `router\data\`，不上传任何数据。

**浏览记录 / Dropzone**

- 浏览记录：Mod 页停留 5 秒或滚动到文件区后上报，10 分钟内同一 Mod 合并；已下载的不显示；面板和扩展弹窗都能关开关。
- Dropzone：选一个 Collection，按标签取本地文件，在同一磁盘创建硬链接到 `X:\ModTrace_Dropzone\<Collection>`；跨盘不复制、不生成 `.lnk`，安全软件拦截时降级复制并明确提示。清理只删除登记过的临时入口，不动源文件。

### 扩展弹窗

- 查看桥接 / IDM / 下载目录状态。
- 开关“启用接管”“点 Manual download 直接下载”“自动拦截 Nexus 下载”。
- 手动粘贴直链发送到 IDM（默认只接受 `nexusmods.com` / `nexus-cdn.com`，可在 `config.json` 的 `allowedHosts` 修改）。
- 查看最近记录；解析失败时点“复制诊断”获取页面诊断信息。

---

## 配置

### 桥接（`native-host/config.json`）

配置文件是 `native-host/config.json`，从 `native-host/config.example.json` 复制而来，已被 `.gitignore` 忽略。

| 键 | 默认值 | 说明 |
|---|---|---|
| `idmPath` | `C:\Program Files (x86)\Internet Download Manager\IDMan.exe` | IDM 可执行文件 |
| `downloadDir` | 仓库下的 `downloads\` | 单文件下载目录 |
| `collectionRoot` | 仓库下的 `downloads\Collections` | 合集根目录；建议显式配置 |
| `allowedHosts` | `["nexusmods.com", "nexus-cdn.com"]` | 允许交给 IDM 的域名（含子域名） |
| `allowAnyHost` | `false` | 允许任意 http(s) 域名，仅测试用 |
| `silent` | `true` | 给 IDM 加 `/n`，不弹主窗口 |
| `dryRun` | `false` | 只写日志，不真正启动 IDM |

修改配置后重启桥接：

1. 先结束端口上的桥接进程（命令见“卸载 / 清理”第 2 步）。
2. 再运行 `.\bridge\start.ps1`。

> `start.ps1 -Restart` 只用于把旧版本换成新版本；同一版本不会强制重启。

### ModTrace（`router/data/config.json` + 环境变量）

面板里的“上报浏览记录 / 暂停监控”开关会写进 `router\data\config.json`（首次修改前文件可能不存在）；其余键可手动编辑，router 每次请求都会重新读取，无需重启：

| 键 | 默认值 | 说明 |
|---|---|---|
| `browseTracking` | `true` | 是否接收扩展上报的浏览记录 |
| `paused` | `false` | 暂停后台轮询（不影响下载，也不影响手动操作） |
| `dropzoneTemplate` | `{drive}:\ModTrace_Dropzone` | 硬链接目标模板，`{drive}` 会替换成源文件所在盘符 |
| `visitMergeWindowMs` | `600000` | 同一 Mod 浏览记录的合并窗口（10 分钟） |

环境变量（启动 router 前设置，需重启生效）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `MODTRACE_PORT` | `38766` | 面板/API 端口；改动后扩展里的固定地址也要同步改 |
| `MODTRACE_BRIDGE_URL` | `http://127.0.0.1:38765` | 只读调用的桥接地址 |
| `MODTRACE_DATA_DIR` | `router\data` | 数据目录（测试/便携安装用） |
| `MODTRACE_DB_PATH` | `<DATA_DIR>\modtrace.db` | 单独覆盖 SQLite 路径 |
| `MODTRACE_DROPZONE_TEMPLATE` | `{drive}:\ModTrace_Dropzone` | 默认 Dropzone 模板（`config.json` 没写 `dropzoneTemplate` 时生效） |

> router 只读调用桥接的 `/ping`、`/check`、`/idmHistory`，不会调用 `/download`。面板里的「打开」只是打开 Mod 文件页；真正的重下仍由扩展触发。

完整的配置项、环境变量和接口见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) 第 6 节；router 的模型、API 与迁移见 [docs/MODTRACE.md](docs/MODTRACE.md)。

---

## 常见故障排查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 扩展弹窗显示“本地桥接：未连接” | 桥接没启动、端口被占、Node 不在 PATH | 运行 `.\bridge\start.ps1`；`node .\tools\test-bridge.js ping`；检查 38765 端口 |
| 弹窗显示“IDM：未找到” | `config.json` 里的 `idmPath` 不对 | 改成 `IDMan.exe` 的实际路径，刷新状态 |
| toast 说“已交给 IDM”，但文件不出现 | IDM 在等确认弹窗；IDM 队列慢；IDM 扩展抢了下载 | 运行 `tools\configure-idm.ps1`；在 IDM 队列里查看；暂时关闭 IDM Integration Module |
| toast 说“没有找到 file_id” | 页面结构变了，或扩展重载后没刷新页面 | 刷新 Nexus 页面；点弹窗“复制诊断”；见开发文档第 4 节 |
| toast 说“Nexus 没有返回下载链接” | 未登录、Cloudflare 验证、免费账号限速 | 登录 Nexus；完成页面验证；等一会儿再点 |
| 下载文件名是 UUID 或没有扩展名 | 旧桥接仍在强传 `/f`，或 CDN 链接本身没有文件名 | `.\bridge\start.ps1 -Restart` 重启桥接，让 IDM 按服务器返回的文件名命名 |
| 合集面板提示“桥接版本过旧” | 旧 `node bridge\server.js` 还在运行 | `.\bridge\start.ps1 -Restart`，然后刷新合集页 |
| 合集停在“限速冷却” | Nexus 返回 429 | 等冷却结束；在面板设置里把“下发间隔”调大、降低“最大同时下载数” |
| 合集停在“需要验证” | Cloudflare 人机验证 | 后台验证页会自动打开，12 秒后仍没通过会切到前台；点一次勾选框后自动继续，30 分钟未通过会停 |
| 页面按钮点了没反应 | 扩展被禁用、广告拦截插件或页面脚本报错 | 确认扩展已启用；对 Nexus 暂停广告拦截；按 F12 看 Console |
| 启动桥接报端口占用 | 38765 被其他进程占用 | 用 `Get-NetTCPConnection -LocalPort 38765 -State Listen` 查 `OwningProcess`，结束该进程后再启动（完整命令见“卸载 / 清理”） |
| 合集列表读不到 | Nexus 合集接口字段变化或网络错误 | 运行 `node .\tools\print-collection.js <game> <slug>` 定位；见开发文档第 4.8 节 |
| 扩展弹窗显示“本地助手未连接” | router 没启动，或端口不是 38766 | 启动 `.\router\start.ps1`；`Invoke-RestMethod http://127.0.0.1:38766/api/status` 检查；不影响下载 |
| router 启动报 `EADDRINUSE` / 端口 38766 被占 | 已有 router 实例（托盘或后台任务） | 托盘“退出”，或 `Invoke-RestMethod -Method Post -Uri http://127.0.0.1:38766/api/exit -Body '{}' -ContentType 'application/json'` 后再启动 |
| router 启动报 `node:sqlite` / `DatabaseSync` 不存在 | Node 低于 22.5 | 升级 Node；只跑下载链路仍可用 18+ |
| 面板资源库为空 / 数量比磁盘少 | 桥接没启动、下载目录配置不对，或只支持 zip/7z/rar | 先确认 `/api/status` 的 `bridge: true`；在面板点“导入下载目录”；检查 `downloadDir` / `collectionRoot` |
| 面板部分文件显示“未识别游戏” | 文件名、IDM 记录、Collection 都没有游戏证据 | 正常行为，不会猜；导入对应 Collection 或补全元数据后会自动归位，也可手动处理 |
| 同一文件显示“N 份副本” | 同一个归档被放在多个 Collection 目录 | 预期行为：只算一个文件、只下一次；副本和目录标签都保留 |
| 升级后想回退索引 | 需要旧版数据库 | 退出 router → 删除 `modtrace.db`/`-wal`/`-shm` → 把 `modtrace.db.pre-v2.*.bak` 改名为 `modtrace.db` → 重启 |
| 托盘菜单中文乱码 | PowerShell 5.1 读 UTF-8 脚本的已知问题 | 直接打开面板使用；或后续用编码修复/`pwsh` 启动 |

### 日志位置

| 位置 | 内容 |
|---|---|
| `bridge\bridge.log` | 桥接收到的请求（JSON lines）。只有真正发到桥接的请求才会写这里 |
| 扩展弹窗 → 最近记录 / 复制诊断 | 点击结果、失败原因、页面 DOM 诊断 |
| 合集面板 → 日志 | 换链接、下发、落盘、限速、验证，最近 200 条 |
| Nexus 页面 F12 Console | 搜 `[ModTrace]`，可看页面内解析失败详情 |
| 扩展 Service Worker | `chrome://extensions` → 扩展卡片 →“检查视图” |
| `router\data\modtrace.db` | router 的索引、任务、标签、浏览记录；面板状态栏/API 是它的运行视图 |
| `router\data\meta\` | 已缓存的 Mod 简介图 |
| `native-host\logs\host.log` | 仅在使用实验性 Native Host 时产生 |

> router 没有单独的日志文件：`start.ps1` 会把 Node 进程隐藏启动。排查时可以先退出托盘，直接在仓库根目录运行 `node .\router\server.js` 看前台输出。

---

## 卸载 / 清理

1. 在 `chrome://extensions` 或 `edge://extensions` 移除扩展。
2. 停止桥接。用端口找到进程并结束：

```powershell
$conn = Get-NetTCPConnection -LocalPort 38765 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) { Stop-Process -Id $conn.OwningProcess -Force }
```

3. 停止并卸载 router（如果启动过）。先退出进程：

```powershell
# 等价于托盘“退出”
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:38766/api/exit -Body '{}' -ContentType 'application/json'

# 移除托盘与启动项（保留 router\data\）
powershell -ExecutionPolicy Bypass -File .\router\uninstall.ps1
```

如果 API 不通，也可以按端口结束：

```powershell
$conn = Get-NetTCPConnection -LocalPort 38766 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) { Stop-Process -Id $conn.OwningProcess -Force }
```

4. 删除桥接的开机启动快捷方式：
   `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ModTrace Bridge.lnk`
   （如果还有旧名 `Nexus Downloader Bridge.lnk`，一并删除）
5. 如果运行过 `configure-idm.ps1`，还原 IDM 设置：

```powershell
powershell -ExecutionPolicy Bypass -File .\tools\restore-idm.ps1
```

6. 如果注册过实验性 Native Host：

```powershell
powershell -ExecutionPolicy Bypass -File .\native-host\uninstall.ps1
```

7. 按需删除数据：`downloads\`（已下载文件）、`bridge\bridge.log`、`native-host\logs\`、`native-host\config.json`、`tools\idm-settings-backup.json`、`router\data\`（索引、任务、标签、简介图缓存和迁移备份；**不包含**源归档）、各磁盘上的 `X:\ModTrace_Dropzone\`（先在面板点“清理临时目录”）。

> 删除 `router\data\` 只会丢失资源库记录，不会删除任何下载文件；下次启动会重新接管现有归档。

---

## 项目结构

```
extension/        Chrome/Edge MV3 扩展（页面拦截、直链解析、合集面板、弹窗、ModTrace 上报）
  lib/            纯函数：file-link / collection-utils / queue-pacing / challenge-utils / nexus-utils / modtrace
bridge/           本地 Node 桥接（HTTP API、调用 IDM、读 IDM 历史）
router/           本地 Mod 资源管理器 ModTrace（可选，127.0.0.1:38766）
  server.js       HTTP API + 静态面板 + 有界轮询 + 本地归档接管
  db.js           SQLite schema v2（游戏键、文件任务、标签、副本）与迁移
  lib/            core（纯函数）/ links / bridge-client / zip-read
  services/       indexer / file-tasks / collections / extension-sync / metadata / archive-meta / visits / dropzone
  ui/             游戏优先的网页面板（无构建、无外部资源）
  start.ps1 / tray.ps1 / uninstall.ps1
  data/           本地 DB、简介图、配置、迁移备份（gitignore）
native-host/      实验性 Native Messaging 宿主，主流程不用
tools/            IDM 配置、桥接测试、纯函数/模型单测、合集列表打印
downloads/        默认下载目录（可配置到其他盘）
docs/             DEVELOPMENT.md / COLLECTIONS.md / MODTRACE.md
```

## 开发文档

维护、二次开发、排查 Nexus 页面变化，请看：

- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)：架构、数据流、消息/桥接契约、Nexus 页面与接口细节、测试矩阵、发布清单。
- [docs/COLLECTIONS.md](docs/COLLECTIONS.md)：合集批量下载的需求、GraphQL 设计、去重策略、限速与风险记录。
- [docs/MODTRACE.md](docs/MODTRACE.md)：ModTrace 本地 Mod 资源管理器（游戏键模型、文件任务、Collection 标签、多副本、API 与升级接管）。
- [docs/MODTRACE-CLEANUP-PLAN.md](docs/MODTRACE-CLEANUP-PLAN.md)：本轮整理的历史方案与已执行/未执行项。

本地测试（都可在仓库根目录运行）：

```powershell
node tools\test-nexus-utils.js
node tools\test-collection-utils.js
node tools\test-queue-pacing.js
node tools\test-challenge-utils.js
node tools\test-idm-history.js
node tools\test-modtrace.js
node tools\test-router-model.js   # 临时 DB，不碰真实索引
```

## 使用边界

- 不绕过 Cloudflare 或人机验证，也不代替你登录 Nexus。
- 不接管 Vortex / `nxm://` 交接，不生成 Mod Organizer 2 的 `.meta`。
- 不自动解压，也不按 mod 自动建子目录。
- **不会重复下载同名文件**：目标目录已有同名文件时直接跳过，不生成 `(2)`、`(3)`。
  只有你在重复项对话框里选“覆盖下载”，或在该行点“重下”并确认后，才会删除同名旧文件再重新下载。
- 桥接和 router 都无鉴权，只监听 `127.0.0.1`，不要暴露到局域网或公网。
- ModTrace **只管理索引与应用状态**：不移动、不改名、不删除源归档，不读取 Vortex staging 目录，不做全盘扫描或文件系统 watcher，不上传任何数据。
- ModTrace 只处理 `zip / 7z / rar`；没有游戏证据的归档会留在「未识别游戏」，**不按文件名猜游戏**。
- `router` 不触发下载，也不实现下载加速；面板的「打开」只打开 Mod 文件页，真正的重下仍由扩展完成。
- 下载仍然按合集目录落盘（`collectionRoot\<合集名 [slug]>\`，扩展行为）；router 里的 Collection 只是来源标签，不是新的目录结构要求。
- 免费版只包含索引、去重提示、Collection 完整性检查、浏览记录和 Dropzone；自动归档规则、版本对比提醒、导出 CSV/JSON 尚未实现。

---

## License

本项目采用 MIT License，详见 [LICENSE](LICENSE)。

> 项目由 DeepSeek Harness 生成并迭代（MVP v1 → v0.3.2 → v1.0.0 本地资源管理器）。
