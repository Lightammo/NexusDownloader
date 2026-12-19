# ModTrace

在 Windows 上，把 Nexus Mods 的单文件和合集下载交给 **Internet Download Manager（IDM）**，再用独立桌面窗口按游戏管理本地归档。

| 你想做什么 | 需要运行什么 | 从哪里开始 |
| --- | --- | --- |
| 下载一个 Mod 或批量下载合集 | 浏览器扩展、桌面程序（或独立 Bridge）、IDM | [首次下载](#首次下载) |
| 浏览已有索引、查看任务和浏览记录 | ModTrace 桌面程序（自动连接或启动 Router） | [打开桌面资源库](#打开桌面资源库) |
| 把磁盘上的旧归档纳入资源库 | 桌面程序 | [导入已有归档](#导入已有归档) |
| 对照合集查缺、为手动安装准备文件 | 桌面程序和已建立的索引 | [合集与 Dropzone](#合集与-dropzone) |

**桌面窗口不需要打开浏览器。** 在 Nexus 登录、获取下载链接和运行合集队列仍需要浏览器扩展。仅下载时可以不开桌面程序。

## 首次下载

以下命令都在仓库根目录的 PowerShell 中执行。建议使用 Windows 10/11、PowerShell 5.1+、Node.js 24、Chrome 或 Edge（Chromium 109+）以及已安装的 IDM。扩展使用浏览器里的 Nexus 登录会话，无需填写 API Key。

### 1. 指定 IDM 和下载目录

先运行一次 IDM。下面的命令只在配置文件不存在时复制示例，保留已有设置。

```powershell
node --version
if (-not (Test-Path .\native-host\config.json)) {
    Copy-Item .\native-host\config.example.json .\native-host\config.json
}
notepad.exe .\native-host\config.json
```

把示例中的 `YourName` 改成真实路径。建议明确填写下面三个字段，JSON 中的反斜杠要写成 `\\`。

```json
{
  "idmPath": "C:\\Program Files (x86)\\Internet Download Manager\\IDMan.exe",
  "downloadDir": "D:\\Mods\\Downloads",
  "collectionRoot": "D:\\Mods\\Collections",
  "allowedHosts": ["nexusmods.com", "nexus-cdn.com"],
  "allowAnyHost": false,
  "silent": true,
  "dryRun": false
}
```

- `downloadDir` 存放普通下载。`collectionRoot` 存放合集，每个合集默认使用 `合集名 [slug]` 子目录。两项独立配置，只改前者不会自动修改后者的默认值。
- 配置缺失或 JSON 解析失败时，Bridge 会记录 `config-error` 并使用默认值。默认目录为仓库下的 `downloads\` 和 `downloads\Collections\`。请核对下一步返回的实际路径。
- `native-host\` 保留了早期 Native Messaging 实现。当前扩展通过 HTTP 联系 Bridge，只复用这里的配置文件，无需运行 `native-host\install.ps1`。

### 2. 启动 ModTrace

[Windows x64 体验包使用说明](docs/PORTABLE.md) · 构建包时在仓库根目录先运行 `npm ci`，再运行 `.\tools\package.ps1`，输出位于 `tmp`。

推荐双击 [ModTrace.cmd](ModTrace.cmd)，等待桌面窗口就绪。首次构建依赖见[打开桌面资源库](#打开桌面资源库)。默认一个 Node 进程同时提供下载与资源库接口。仅在**不使用桌面程序**时，才需要单独执行下面的第一条命令。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\bridge\start.ps1
Invoke-RestMethod http://127.0.0.1:38765/ping
```

确认 `ok` 和 `idmExists` 都为 `True`、`dryRun` 为 `False`，并检查两个目录。`ok` 只说明 Bridge 能响应请求。`idmExists` 才表示配置的程序路径存在。

修改配置后，在扩展里点 **刷新状态** 或再次调用 `/ping`，Bridge 会重新读取配置。集成模式更新源码后退出托盘并重新启动。独立模式更新 Bridge 源码后运行 `.\bridge\start.ps1 -Restart`。

### 3. 加载扩展并试下一个文件

1. 在 Chrome 打开 `chrome://extensions`，或在 Edge 打开 `edge://extensions`。开启开发者模式，选择「加载已解压的扩展程序」，指定仓库下的 **`extension\`**。
2. 打开扩展弹窗，核对「本地桥接」「IDM」和目标目录。暂时没有启动桌面程序时，「本地助手」显示未连接是正常的。
3. 登录 Nexus Mods，刷新已打开的 Mod 页面。在 **Files** 里选择一个目标目录中还没有的小文件，点击 **Manual download**。如果提示无法获取链接，按页面指引打开下载页，完成必要的登录或验证。
4. 查看 IDM 中的任务，再检查 `downloadDir` 里的文件。**「已交给 IDM」不代表下载完成。** 新扩展会单独提示同名跳过、任务正在处理和演练模式。最终以磁盘文件和 IDM 状态为准。

扩展默认同时开启两条路径。「Manual download 直接下载」处理页面按钮，「自动拦截 Nexus 下载」处理浏览器已经创建的下载。后者会先取消浏览器任务，再联系 Bridge。Bridge 离线时请先关闭自动拦截，恢复后重新发起下载。弹窗也可手动发送有效的 CDN 直链。

## 批量下载合集

1. 打开 Nexus Collection 页面，等待扩展读取当前修订版的文件清单。先核对面板显示的目录，再勾选文件，点击「下载选中」。
2. **集成模式会把队列交给桌面程序。** 可以关闭原合集页。保留任一启用了扩展的 www.nexusmods.com 页面，桌面会按需请求直链。没有页面时保留任务，重新打开 Nexus 后继续。独立 Bridge 或旧扩展仍需保留合集页。
3. 在桌面「下载任务」查看合集队列、暂停、取消或重试。验证任务请先打开 Nexus 完成验证，再点「继续」。限流冷却、待处理文件与下发记录会跨重启保留。默认间隔 5 秒、并发 2 个。
4. 到 `collectionRoot\<合集名 [slug]>\` 检查归档。暂停队列会暂停后续下发，已经交给 IDM 的任务在 IDM 中管理。

**为什么有些项目会被跳过？** 新版统一检查目标目录、已确认的同游戏本地副本、相同身份或目标的活跃任务。只有历史记录或扩展台账时允许重试。旧版 Bridge 仍使用兼容检查逻辑。

默认跳过重复项。新版 Bridge 要求重下时提供精确字节数，先下载到同目录独立暂存文件。大小符合且稳定、原文件未变时，先建立旧文件的硬链接备份，再替换。缺少精确大小或不支持硬链接时保留原文件。1.x 的旧 Bridge 不具备此保护。

## 打开桌面资源库

双击 [ModTrace.cmd](ModTrace.cmd)，或运行下面的命令。首次构建需要 .NET 8 SDK 和 NuGet 网络访问，运行需要 .NET 8 桌面运行时、WebView2 Runtime 和支持 `node:sqlite` 的 Node.js。源码首次启动还需要 npm，启动器自动安装锁定的前端依赖。手动构建先运行 `npm ci` 和 `npm run build:ui`。

在桌面「设置 → 生成配对码」取得 8 位数字，两分钟内在扩展弹窗「配对桌面应用」中输入。首次配对前兼容原扩展，配对后只接受已配对扩展的浏览器请求。每次配对替换原连接，30 天后失效。撤销后需重新配对。升级时请同时退出旧版独立 Bridge、更新桌面和重新加载扩展。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\router\start.ps1
```

- 启动器构建或复用 `ModTrace.exe`。窗口用 WinForms 和 WebView2 加载本地界面文件。`38766` 只提供 API，直接访问根网址不会显示面板。
- 桌面程序会连接同端口的现有 Router，找不到时自行启动。新启动的核心一并提供 Bridge 功能，若已有独立 Bridge 则复用。IDM 在下发时才被调用。升级前先退出旧托盘进程。
- 关闭窗口会收起到托盘。左键点击托盘图标或再次启动可恢复窗口。托盘「退出」会停止由桌面程序拉起的 Router，单独运行的 Router 会继续工作。
- 只有主动打开 Nexus 外部链接时，桌面程序才会调用默认浏览器。桌面里的任务列表用于查看状态，重新获取链接仍在 Nexus 页面进行。

### 导入已有归档

首次启动且索引为空时，Router 会先尝试导入，归档多时窗口需要等待。已有索引时，启动后会在后台检查目录变化。也可以在「资源库 → 更多操作」选择「导入下载目录」。

扫描范围来自 Bridge 返回的 `downloadDir` 和 `collectionRoot`。仅识别 `.zip`、`.7z`、`.rar`，根目录算第 0 层，最多向下 4 层，一次合计最多收集 2,000 个归档。重复导入不会自动翻到下一批。资源库不会遍历整块磁盘或持续监听目录变化。

| 在资源库里看到的现象 | 原因和操作 |
| --- | --- |
| 两个目录都有同一文件，列表只有一行 | 已识别的逻辑文件按游戏域、Mod ID、File ID 区分，多个物理路径记为副本。一个文件可以关联多个合集 |
| 文件归到「未识别游戏」 | 现有信息不足。可导入对应合集、同步 IDM 记录或从 Nexus 补全信息，再核对结果 |
| IDM 已经接收，资源库仍显示等待 | Router 默认每 30 秒检查待落盘文件，超过 2 小时仍未确认会标为缺失。可手动同步状态，必要时重新导入目录 |
| 移除索引后文件又出现 | 移除索引保留磁盘归档，后续扫描可能重新收录 |
| 桌面里没有某次下载任务 | 页面直下和合集会尝试同步，自动拦截和手动发送不走相同的登记流程。Router 离线时也可能没有即时记录 |

「暂停监控」只暂停后台轮询。浏览记录默认开启，可从扩展弹窗关闭上报。桌面设置还可以停止接收，已保存的记录可按范围清除。

### 合集与 Dropzone

在桌面导入 Collection 链接或清单，可以对照本地文件检查缺项，并给文件关联来源标签。**导入清单不会启动批量下载。** 如需补齐文件，请回到浏览器的合集页面。

Dropzone 为手动导入 Mod 管理器准备临时目录。默认在源文件所在盘的 `X:\ModTrace_Dropzone\` 创建带编号的硬链接。跨盘会跳过，同盘硬链接失败时可能退回复制并占用额外空间。

硬链接与源文件共享内容，请勿在临时目录直接修改归档。使用后点「清理临时目录」。Router 下次启动也会尝试清理它记录的临时入口。项目不负责解压、自动安装或接管 `nxm://`。

## 组件如何协作

[2.0 路线与阶段验收](docs/ARCHITECTURE-2.0.md)｜过渡期保留两个 1.x 端口。查看接口状态中的 `bridgeMode`，`integrated` 表示进程内调用，`external` 表示使用独立 Bridge。

```text
Nexus 页面 → 浏览器扩展 ── POST /download ──→ Bridge (38765) → IDM → 磁盘归档
                │                              ↑
                │ 查重、登记、浏览记录          │ 查询目录、文件和 IDM 历史
                ↓                              │
桌面窗口 ←→ Router (38766) ─────────────────────┘
                │
                └─ SQLite 索引、文件任务、合集关联、浏览记录
```

| 组件 | 代码入口 | 负责的工作 |
| --- | --- | --- |
| 浏览器扩展 | [content.js](extension/content.js) · [collection.js](extension/collection.js) · [background.js](extension/background.js) | 识别按钮、解析链接、调度合集、拦截下载、与本机服务通信 |
| Bridge | [server.js](bridge/server.js) · [idm-history.js](bridge/idm-history.js) | 校验下载域名与目录、处理同名文件、调用 `IDMan.exe`、读取 IDM 历史 |
| Router | [server.js](router/server.js) · [services](router/services/) · [db.js](router/db.js) | 提供资源库 API、索引归档、核对任务状态、维护 SQLite 数据。[适配器](router/lib/bridge-client.js) 默认直接调用 [下载服务](bridge/service.js)，外部模式走 HTTP |
| 桌面程序 | [desktop](router/desktop/) · [ui](router/ui/) | 管理窗口、托盘、单实例唤起和 Router 生命周期，加载本地 HTML、CSS 和 JavaScript |

在集成模式，桌面核心按同一目标路径或完整的游戏域、Mod ID、File ID 合并活跃下发请求。没有 Nexus 身份的手动直链仅记录下发尝试。重启后下发结果不确定时，先等待文件出现或两小时超时。升级后请重新加载扩展并刷新已打开的 Nexus 页面。

扩展默认使用固定的 `127.0.0.1:38765` 和 `127.0.0.1:38766`。如果只修改服务端口，扩展不会自动发现新地址。两个接口目前均无鉴权，请保持仅本机访问，不要转发到局域网或公网。保留域名白名单和 `allowAnyHost: false`，日常使用请关闭扩展里的「拦截所有站内下载」调试选项。

## 排查问题

先分别检查两个进程。只使用下载功能时，第二条命令可以跳过。

```powershell
Invoke-RestMethod http://127.0.0.1:38765/ping
Invoke-RestMethod http://127.0.0.1:38766/api/status
```

| 现象 | 先检查什么 |
| --- | --- |
| Bridge 未连接或提示版本过旧 | 检查 `node --version`、`bridge\bridge.log` 和 38765 端口。集成模式重启桌面程序，独立模式更新代码后用启动脚本的 `-Restart` 参数重启 |
| 页面点击无反应 | 确认扩展已启用，检查「Manual download 直接下载」。重新加载扩展后刷新 Nexus 页面 |
| 提示成功但 IDM 没有任务 | 检查 `idmExists`、`dryRun`、目标目录同名文件，查看 Bridge 日志中的 `skip-existing`、`dry-run`、`spawned` 或 `spawn-error` |
| IDM 等待确认 | `silent: true` 会传递 `/n`。仍有弹窗时可手动调整 IDM 设置，或使用下方可选脚本 |
| 桌面无法启动 | 在 PowerShell 中运行 `router\start.ps1` 查看构建输出。检查 `dotnet --list-sdks`、NuGet 和 WebView2。窗口初始化异常会尝试写入 `router\data\startup.log`，注意核对时间 |
| 本地助手在线但资源库为空 | `/api/status` 的 `bridge` 表示 Router 能否连到 Bridge。再检查 `/ping` 的目录、归档格式和扫描限制，执行「导入下载目录」 |
| 排查 Router 自身问题 | 退出托盘后运行 `node .\router\server.js` 查看前台输出。此命令只启动 API 服务，按 Ctrl+C 停止 |

### 数据、日志与隐私

| 位置 | 内容 |
| --- | --- |
| 浏览器扩展的本地存储 | 开关、最近事件、合集进度和下发记录。可在弹窗复制诊断 |
| `native-host\config.json`、`bridge\bridge.log` | Bridge 配置、进程启动和下载请求记录 |
| `router\data\modtrace.db` | SQLite 索引、任务、浏览记录及合集关联。升级前建议退出 Router 并备份整个数据目录 |
| `router\data\config.json`、`dropzone-state.json` | 桌面设置和临时入口清单，均位于 `router\data\` |
| `router\data\meta\`、`router\data\WebView2\` | 图片缓存和嵌入式界面运行数据 |

扩展会请求 Nexus 接口。Router 在解析合集、识别文件或补全元数据时也可能联网查询 Nexus 并缓存图片。Bridge 日志和扩展事件可能包含带签名的下载链接及本地路径，分享前请脱敏。

### 自启、停止与卸载

- **登录时启动 Bridge**　运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\bridge\install-autostart.ps1`。取消自启时在 `shell:startup` 删除 `ModTrace Bridge.lnk`。此快捷方式只启动 Bridge。
- **可选的 IDM 设置**　`tools\configure-idm.ps1` 会修改当前用户的 IDM 注册表设置，关闭开始和完成弹窗并启用立即开始。首次执行会备份到 `tools\idm-settings-backup.json`，用 `tools\restore-idm.ps1` 还原。
- **停止 Bridge**　查看 `bridge\bridge.log` 最近一次 `bridge-start` 的 PID，在任务管理器中核对命令行指向本仓库的 `bridge\server.js` 后结束该进程。避免误停其他 Node 程序。
- **停用桌面程序**　先清理 Dropzone，再从托盘退出。`router\uninstall.ps1` 可停止本地服务并移除旧启动项，保留资源库数据和下载文件。
- **移除扩展**　在浏览器扩展管理页卸载。若准备删除仓库，先检查 `downloads\` 是否有要保留的归档，并备份配置和 `router\data\`。

## 开发与测试

用 Node 24 执行 `node tools/backup-modtrace.js` 保存数据库和当前配置，用 `node tools/test-snapshot.js <快照目录>` 演练副本恢复。不会备份 Mod 归档。

下面的检查覆盖链接解析、合集、队列、验证处理、IDM 历史解析、文件识别和资源库模型。它们不能代替真实 Nexus 登录、IDM 下载或桌面窗口测试。

```powershell
foreach ($test in 'nexus-utils','collection-utils','queue-pacing','challenge-utils','idm-history','identity','modtrace','router-model','integrated','dispatch','extension-dispatch','queue') {
    node ".\tools\test-$test.js"
    if ($LASTEXITCODE -ne 0) { throw "Failed: $test" }
}
```

- [开发说明](docs/DEVELOPMENT.md) 介绍扩展消息、Bridge 接口及调试方式。
- [合集设计](docs/COLLECTIONS.md) 记录合集解析、去重与队列策略。
- [资源库说明](docs/MODTRACE.md) 介绍数据模型、API 和旧版迁移。
- [文件任务重构记录](docs/MODTRACE-TASK-MODEL-REFACTOR.md) 解释任务和合集的关系。

[MIT License](LICENSE)
