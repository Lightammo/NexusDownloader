# ModTrace 2.0 Windows x64 体验包

先从托盘退出旧版本，保留原有数据库、配置和下载目录。需要 Windows 10/11、WebView2 Runtime，实际下载还需要 IDM 和浏览器扩展。包内包含 .NET 和过渡期 Node 运行时，无需安装 SDK。

- 便携使用时，将 ZIP 解压到独立的可写目录，运行版本目录中的 ModTrace.exe。数据保存在与版本目录并列的 ModTraceData。移动时连同数据目录一起移动。
- 安装到当前用户时，在解压目录运行 `powershell.exe -NoProfile -File .\Install.ps1`。默认安装到用户 LocalAppData 下的 ModTrace，添加开始菜单入口。安装不会自动导入源码版的数据库或归档。
- 浏览器加载版本目录下的 extension，桌面设置中生成配对码。修改下载位置前核对 ModTraceData 下的 bridge.json。
- 升级前退出应用，备份整个数据目录。新版本目录与旧版本并存。要回退，退出后运行旧包的 Install.ps1。跨数据库版本时，保留新数据并在独立目录用对应版本备份恢复。不要覆盖下载目录。
- 运行 `powershell.exe -NoProfile -File .\Install.ps1 -Unlink` 移除开始菜单入口。退出后可移除不再使用的版本目录，保留 ModTraceData 及所有外部下载目录。
- 此体验包未签名。配对、下载、清单和索引功能仍在迁移中。
