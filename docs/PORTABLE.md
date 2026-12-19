# ModTrace 2.0 · Windows x64

先退出旧版托盘、独立 Router 和 Bridge。包内自带 .NET 桌面和 ASP.NET Core 运行时，无需 Node、npm 或开发 SDK。需要 WebView2 Runtime，实际下载还需要 IDM 与已登录的 Nexus 浏览器扩展。预览包未签名。

## 便携版

把 ZIP 解压到独立的可写目录，运行版本目录内的 ModTrace.exe。数据保存在与版本目录并列的 ModTraceData。移动时连同数据目录一起移动。不要在压缩包预览窗口中运行。

## 当前用户安装与升级

在解压目录运行下列 PowerShell 命令。安装器校验包内清单，将每个版本放到独立目录，在开始菜单创建 ModTrace 入口。默认根目录为 %LOCALAPPDATA%\ModTrace。升级前请退出并备份 ModTraceData，然后从新包运行同一命令。

```powershell
.\Install.ps1
```

在浏览器加载当前版本目录下的 extension，从桌面设置生成配对码。升级后同步更新浏览器扩展。默认下载位置在 ModTraceData\downloads。修改位置请编辑 ModTraceData\bridge.json。安装器不自动迁入源码版数据库或归档。

## 回退和移除

退出后在新包解压目录执行 `.\Install.ps1 -Rollback` 切回上一已安装版本。此操作切换程序，不倒退数据库。此处验证的两个版本均使用 schema v5。遇到不同数据库版本时请保留新版数据，在另一目录恢复与旧版兼容的备份。

`.\Install.ps1 -Uninstall` 只移除本安装创建的快捷方式。程序版本、历史和用户数据均保留。可另行移除不再使用的程序版本目录，保留 ModTraceData 及所有外部归档。
