param([int]$Port = 38766)

$ErrorActionPreference = 'SilentlyContinue'
$base = "http://127.0.0.1:$Port"

# Stop only our own router process. Data files are intentionally kept.
try {
  $status = Invoke-RestMethod -Uri ($base + '/api/status') -Method Get -TimeoutSec 2
  if ($status.product -eq 'ModTrace' -and $status.pid) {
    Invoke-RestMethod -Uri ($base + '/api/exit') -Method Post -Body '{}' -ContentType 'application/json' -TimeoutSec 2
  }
} catch { # Router already stopped.
}

Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
  Where-Object { $_.CommandLine -like '*router\tray.ps1*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\ModTrace Router.lnk'
if (Test-Path $startup) { Remove-Item -LiteralPath $startup -Force }

Write-Host 'ModTrace 托盘与启动项已移除。'
Write-Host '本地数据保留：router\data\（索引、浏览记录、配置）。Dropzone 文件请从面板点“清理临时目录”。'
