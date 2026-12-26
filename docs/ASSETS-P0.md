# 可信入库 P0 交付记录

P0 源码及本地启动流程已分别保存到本地提交 `0c1527e` 和 `f122183`。无关工作区改动保留，未推送。

## 操作

打开整理中心，扫描配置的下载目录，再选本地整理全部。未确认归档可查看路径、大小、证据和候选编号，勾选后预览并批量确认。不要凭同名自动合并。需要联网时可单独重试缺图与失败项。没有候选时的 MD5 查询默认关闭，启用后将文件指纹发给 Nexus，单文件上限 4 GiB。

整理或确认后可按批次撤销。撤销恢复索引、关联和缓存引用，保留缓存文件。后续修改导致记录不一致时整个批次停止回退。目录扫描记录的是文件事实，扫描、下发、原有独立菜单操作不在撤销范围内。文件缺失、大小不符和重复副本只报告，不替换、移动或清理磁盘文件。

正常下载使用原有下发记录，启动 IDM 前保存来源、目标、身份、预计字节数和修订。未知大小的文件额外检查两次文件状态及占用。仅明确的三元身份可成为正式记录。普通导入和候选保留在整理中心，置信分表示证据排序，不是概率。旧库的 local- 编号保留以兼容历史数据，标为待核实。旧版用户主动选择的替换流程未改，本轮未执行该流程。

## 变更清单

| 文件 | 用途 |
| --- | --- |
| extension/background.js、collection.js、content.js、popup.js | 提取来源页、合集、修订与编号，手动粘贴仅保留上下文，提示登录 |
| router/desktop/Migration.cs、LibraryStore.cs、Router.cs | C# 桌面库 v6、升级备份和事务、后台触发 |
| router/desktop/Scheduler.cs、Downloads.cs | 等待验证、保留下发意图、稳定性检查和落盘入库 |
| router/desktop/Assets.cs、Care.cs | 新增资产档案、健康统计、证据候选、本地与在线整理、影像缓存和撤销 |
| router/desktop/Catalog.cs、Collections.cs、Archives.cs、LocalMetadata.cs | 接口、索引投影、清单精确关联、本地归档和 FOMOD 信息 |
| router/desktop/Endpoints.cs、Program.cs | 图片私有缓存、状态统计和窗口测试导航 |
| router/frontend/App.vue、Health.vue、Library.vue、store.ts | 固定入口、完成摘要、问题类别、批量确认预览、撤销 |
| tools/test-native.ps1、test-assets.py、test-page-context.cjs | 隔离回归和扩展上下文验证 |
| docs/ASSETS-P0.md、LIBRARY-P1.md | 验收记录及后续设计 |

升级由桌面 Migration.cs 实施。v6 新增 assets、asset_media、repair_log 并扩展 download_attempts。已有库迁移前由 SQLite 备份到同目录，文件名含 pre-v6。旧二进制不应直接打开新库。回退请先停程序，在独立目录验证备份，保留新库及其 WAL、SHM，不要把不同版本的文件混在一起。

## 隔离验证

在仓库根目录执行以下命令，测试程序使用单独配置、数据目录和非默认端口。

```powershell
npm.cmd run typecheck
npm.cmd run build:ui
dotnet build router/desktop/ModTrace.csproj -c Release -o tmp/p0-check --no-restore
node tools/test-page-context.cjs
powershell -NoProfile -ExecutionPolicy Bypass -File tools/test-native.ps1 -Exe tmp/p0-check/ModTrace.exe -Port 49542
python tools/test-assets.py tmp/p0-check/ModTrace.exe
powershell -NoProfile -ExecutionPolicy Bypass -File tools/test-window.ps1
```

- 原生接口测试覆盖验证状态、零重试、继续和新租约、演练下发、配对、ZIP 与 7z、单项和整批确认撤销。
- 资产测试使用临时 SQLite 与无传输能力的系统程序代替 IDM，测试程序自行生成和改变隔离样本。检查下发意图、隐私、已知和未知落盘、缓存恢复、重复副本、大小冲突、文件缺失、候选、并发修改回退保护、v5 升级备份与失败回滚。
- 扩展测试检查域名、重复参数、标签页来源冲突和合集修订。窗口冒烟测试检查 WebView2 页面切换、暂停队列和详情展开。

## 边界与剩余风险

未启动真实用户库。限流与 MD5 命中仍需实测。在线任务串行，单次请求之间至少间隔一秒。下载完成会自动尝试联网补齐已知身份，暂停监控或演练时只做本地处理。未确认的活动标签页信息不能证明下载归属。历史数字编号不能完全证明来源，旧库需要复核。未做大库压力测试，健康列表按路径读取文件状态，断开的磁盘可能拖慢请求。缓存及撤销记录暂未设容量清理策略。游戏和合集美术仅支持已有本地缓存，未实现自动获取游戏海报、截图图库、弹窗重做或修订比较。后续见 [P1 草案](LIBRARY-P1.md)。

## 小规模实机验收

已使用 Edge 的 Nexus 会话、仓库扩展、默认端口和本机 IDM 下载 [Content Patcher 2.9.1](https://www.nexusmods.com/stardewvalley/mods/1915?tab=files)，独立配置、数据库、WebView2 和下载目录。文件编号 160463。下载前没有精确字节数，落盘后在线核对为 389967 字节，ZIP 两个条目 CRC 均通过。记录为 landed / present / confirmed，作者 Pathoschild，官方封面接口 HTTP 200，缓存 private, max-age=3600。健康检查无问题，数据库完整性检查通过。没有执行归档中的程序。验收后释放了两个默认端口。

从仓库 tmp 直接运行时，IDM 子进程可返回 0 却没有传输。相同构建部署到启动脚本规定的本地应用目录后，本机探针和真实下载均成功。使用 ModTrace.cmd 启动，不能单凭进程退出码判定接收成功。重新加载已解压扩展并重新打开文件页，以免旧工作进程漏传编号。没有变更 IDM 接口、配对凭据和用户下载配置。
