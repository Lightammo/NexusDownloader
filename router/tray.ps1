param([int]$Port = 38766)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$base = "http://127.0.0.1:$Port"

function Get-Router([string]$path) {
  try { return Invoke-RestMethod -Uri ($base + $path) -Method Get -TimeoutSec 2 } catch { return $null }
}
function Post-Router([string]$path, $body) {
  try {
    return Invoke-RestMethod -Uri ($base + $path) -Method Post -Body ($body | ConvertTo-Json -Compress) -ContentType 'application/json' -TimeoutSec 3
  } catch { return $null }
}

$iconPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'extension\icons\icon128.png'
$icon = $null
if (Test-Path $iconPath) {
  $bitmap = [System.Drawing.Bitmap]::FromFile($iconPath)
  $icon = [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
} else {
  $icon = [System.Drawing.SystemIcons]::Application
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $icon
$notify.Text = 'ModTrace · N 网 Mod 本地资源管理'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$openItem = $menu.Items.Add('打开面板')
$openItem.Add_Click({
  Start-Process ("http://127.0.0.1:$Port/")
})

$pauseItem = $menu.Items.Add('暂停监控')
$pauseItem.CheckOnClick = $true
$status = Get-Router '/api/status'
if ($status -and $status.paused) { $pauseItem.Checked = $true }
$pauseItem.Add_Click({
  $null = Post-Router '/api/pause' @{ paused = [bool]$this.Checked }
  if ($this.Checked) { $notify.Text = 'ModTrace · 监控已暂停' } else { $notify.Text = 'ModTrace · N 网 Mod 本地资源管理' }
})

$menu.Items.Add('-') | Out-Null

$exitItem = $menu.Items.Add('退出')
$exitItem.Add_Click({
  $null = Post-Router '/api/exit' @{}
  $notify.Visible = $false
  [System.Windows.Forms.Application]::ExitThread()
})

$uninstallItem = $menu.Items.Add('卸载')
$uninstallItem.Add_Click({
  $answer = [System.Windows.Forms.MessageBox]::Show(
    '卸载只会移除 ModTrace 的启动项和托盘程序；本地索引、浏览记录与 Dropzone 文件会保留。继续吗？',
    'ModTrace 卸载', [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question)
  if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) {
    $uninstall = Join-Path $PSScriptRoot 'uninstall.ps1'
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$uninstall`"") -WindowStyle Hidden
    $notify.Visible = $false
    [System.Windows.Forms.Application]::ExitThread()
  }
})

$notify.ContextMenuStrip = $menu
$notify.Add_MouseClick({
  if ($_.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Start-Process ("http://127.0.0.1:$Port/")
  }
})

[System.Windows.Forms.Application]::Run()
$notify.Dispose()
