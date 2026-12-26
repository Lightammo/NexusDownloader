# ModTrace 资源库 P1 设计草案

首版已在本地实现游戏书架、表格、文件详情抽屉、合集工作台和深色扩展弹窗。书架使用已有美术或已确认的 Mod 封面。下文保留方案草图，拟议接口尚未独立发布，当前复用索引、合集检查、导入预览和队列接口。

Edge 在 Content Patcher 页面实测显示已入库的一个文件。运行 `node tools/test-popup.cjs` 可检查新旧扩展后台、空库、已有文件与查询不可用状态。真人验证由用户自行完成。真实大型合集跨修订对比及万条记录性能仍待验证。

## 整理中心一键补齐

已有资源库可直接选择「一键补齐全库」。合集筛选仅影响列表，按钮始终处理全库。新归档尚未进入索引时，可先扫描目录。保留本地整理、缺图重试和撤销入口。

调用 `POST /api/health/run` 并传入 `{"online":true,"fill":true}`。按批次复用游戏、Mod、文件清单及封面查询。旧索引需要核对 Nexus 文件编号及精确大小，仍保留旧索引标识。无法验证时保留待核对提示。关联页面按编号生成，历史下载来源只显示已有记录。身份不完整的归档仍需人工确认候选。MD5 查询默认关闭。

撤销按批次恢复索引和媒体引用，未引用的缓存图片可能保留。不会改写归档。Nexus 缺少精确大小、简介或封面时可能仍有待处理项。

联网回归可运行 `python tools/test-assets.py <ModTrace.exe> --live-care <隔离样本目录>`。使用 Monster Hunter World 的 27523、29255 和 30108 三份原名 ZIP 副本，另生成一份编号为 27512 的大小冲突样本。测试建立临时旧库，验证迁移、补齐、冲突隔离、重试、撤销及归档 SHA-256。默认不带参数的资产测试不访问 Nexus。

## P1.1–P1.3 跨合集复用

按游戏域名、Mod ID、File ID 三者匹配。每个合集保留独立清单和引用，归档留在首次下载的位置。移动或删除原归档会导致引用它的合集缺项。不同 File ID 独立入队，不按显示名或版本字符串合并。显式重新下载仍沿用原有替换流程。

提交队列时先检查已入库文件，再通过 SQLite 唯一键合并在途请求。浏览器领取时再次检查本地归档。提交结果中的 added、merged、reused 分别为新增、合并、已在本地的数量，savedBytes 统计当次免下载的归档字节。合集检查结果中的 sharedCount 与 savedBytes 只描述当前清单与其他清单共享的可用文件，不能跨清单求和。

### Monster Hunter World 隔离实测

导入 [Worldly Improvements 修订 2](https://www.nexusmods.com/games/monsterhunterworld/collections/vmu2j4/revisions/2) 和 [Collection: QoL 修订 3](https://www.nexusmods.com/games/monsterhunterworld/collections/08dkjy/revisions/3)。先提交第一份清单，趁任务仍在队列时从第二份清单提交 17858，合并 1 项。共享文件落盘后提交第二份完整清单，新增 7 项，复用 20215 和 17858，节省 178180 字节。两个合集分别核对通过 5/5 和 9/9。

隔离库共 12 条落盘记录、12 个不同编号、12 个物理归档。Mod 1982 保留 27523 与 29255，Mod 3473 保留 27512 与 30108。再次提交第二份清单复用 9 个文件，新增为零。使用桌面接口提交真实清单，由浏览器扩展解析并交给 IDM，无需安装归档。

## 导航与界面草图

### German Textures 真实下载验收

使用空白隔离库导入 [German Textures](https://www.nexusmods.com/games/stardewvalley/collections/d0admz) 第 1 修订。三个必选文件为 196838、196843、196840，共 454560 字节。桌面补齐队列经浏览器会话解析并交给 IDM，三份 ZIP 均通过 CRC 检查。重新导入同一修订后可用 3/3，版本、大小差异均为零，三个封面接口均返回 200，整理中心无异常。没有安装或解压到游戏目录。

Nexus 的部分 uri 是内部对象路径。若没有可直接使用的归档名，桌面与扩展采用显示名、Mod 编号、文件编号及已检测的归档扩展名生成本地名称。身份仍按游戏、Mod 和文件编号核对。可用 `node tools/print-collection.js stardewvalley d0admz 1` 只读复查。此样本没有可选文件，未覆盖跨修订升级和大型合集。

保留深色侧栏。游戏书架和高密度表格是资源库的两种视图，沿用同一游戏、搜索和排序条件。下载任务、合集、整理中心、Dropzone、浏览记录、设置保留独立入口。

```
资源库     全部游戏 ▾              搜索游戏或归档       书架 | 表格
┌───────────────────────┐  ┌───────────────────────┐
│     游戏美术            │  │     已确认 Mod 封面     │
│     游戏名              │  │     游戏名              │
│  86 个文件  12.4 GB    │  │  18 个文件   3.2 GB    │
│  可用 83/86   待查 6   │  │  可用 18/18  待查 2    │
└───────────────────────┘  └───────────────────────┘
未确认身份  7 个归档                               去整理 →
```

示例数字只用于说明。可用率按逻辑文件统计，至少一份可访问且没有已知大小冲突即计入可用，未核对的数量另列。待查数字以受影响的档案去重。空间按物理文件统计，硬链接无法识别时显示“按路径合计”。未确认身份不纳入任何游戏完成度。封面优先用用户选定的游戏图，其次用已确认的 Mod，缺图显示游戏名和选择本地图入口。首次进入空库提供扫描目录和连接扩展两个操作。

```
合集工作台       已安装清单 ▾         当前修订 12    比较修订 13
合集列表               本地可用 72 / 80    缺失 5   版本差异 2   大小差异 1
  合集 A  90%          全部 | 缺失 | 版本差异 | 大小差异 | 新修订变化
  合集 B  67%          □ 归档名       本地             清单         状态
                       □ 示例归档     无               v2.1         缺失
                       已选 1 项     补齐所选         预览 Dropzone
```

新修订先加载到临时比较区，按游戏、Mod、文件编号比较新增和移除。同 Mod 的不同文件仅提示疑似换版。用户确认后保存新修订，保留旧清单快照。默认只勾选缺失项，冲突文件不覆盖。Dropzone 预览仅包含已确认、仍存在、核对无冲突且由用户选择的文件，沿用现有硬链接保护。

```
文件详情抽屉                          关闭
[封面 / 截图]   名称、作者、版本、简介
身份  游戏 / Mod / 文件编号    证据、确认时间
来源  下载页面、合集与修订、落盘时间
副本  路径、实测大小、核对时间、定位
异常  缺图或大小差异                  到整理中心
```

抽屉关闭时恢复列表滚动与键盘焦点。整理中心延续 P0 固定入口，增加游戏、问题、失败批次筛选和单项重试。弹窗只展示当前页的已入库情况、合集进度和下一步操作，配对和诊断放到高级设置。扩展只获得当前身份的聚合结果，不返回本地路径或通用健康接口权限。

## 接口约定

| 接口 | 输入和返回 |
| --- | --- |
| 现有 GET /api/index | 表格及游戏筛选，继续兼容旧字段。新增 identityState、evidence |
| 现有 GET /api/health | rows 返回档案、issues、媒体和来源。caring、done、total、failures、lastError、canUndo 描述整理任务 |
| 现有 POST /api/health/run | online 默认 false，hashes 仅手动在线时启用。重复启动返回冲突提示 |
| 现有 POST /api/health/confirm | items 含 path、stamp、gameDomain、modId、fileId，最多 200 条，同一事务确认 |
| 现有 POST /api/health/undo | 回退最近一批整理或确认，遇到后续修改整批中止 |
| 拟议 GET /api/library/shelves | games 每项含 gameDomain、name、art、logicalCount、bytes、available、unchecked、issues，另列 unidentified |
| 拟议 GET /api/library/file | 三元身份查询，返回 metadata、media、evidence、attempts、locations、collections。媒体只给本机相对地址 |
| 拟议 GET /api/collections/workspace | id、revision、compareTo、filter、cursor。返回 counts、rows、nextCursor、added、removed、changed |
| 拟议 POST /api/collections/preview | 接受修订号、选中项、操作类型，返回 eligible、conflicts、预览版本。提交时重新核对，变更则要求重新预览 |

提交仍使用原有队列、配对和端口。启动下一阶段前验证多游戏同编号、不同修订同名文件、离线图片、空库和一万条记录滚动性能。未计划新增下载协议或安装器。
