param([string]$HomeDir = (Join-Path $env:LOCALAPPDATA 'ModTrace'), [switch]$Unlink)
$ErrorActionPreference = 'Stop'
$link = Join-Path ([Environment]::GetFolderPath('Programs')) 'ModTrace.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($link)
if ($Unlink) {
  if ((Test-Path -LiteralPath $link) -and (Split-Path (Split-Path $shortcut.TargetPath)) -eq $HomeDir) {
    Remove-Item -LiteralPath $link
  }
  return
}
$apps = @(Get-ChildItem -LiteralPath $PSScriptRoot -Directory -Filter 'ModTrace-*')
if ($apps.Count -ne 1 -or !(Test-Path -LiteralPath (Join-Path $apps[0].FullName 'ModTrace.exe'))) { throw 'Invalid package' }
$dest = Join-Path $HomeDir $apps[0].Name
if (!(Test-Path -LiteralPath $dest)) {
  New-Item -ItemType Directory -Path $HomeDir -Force | Out-Null
  Copy-Item -LiteralPath $apps[0].FullName -Destination $dest -Recurse
}
$target = Join-Path $dest 'ModTrace.exe'
if (!(Test-Path -LiteralPath $target)) { throw 'Incomplete installation' }
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = $dest
$shortcut.Save()
Write-Host "Installed $target"
