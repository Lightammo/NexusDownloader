#Requires -Version 5.1
<#
.SYNOPSIS
    Adds a Startup shortcut so the local bridge runs at login, then starts it.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$server = Join-Path $PSScriptRoot 'server.js'
$node = (Get-Command node -ErrorAction Stop).Source
$startup = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startup 'ModTrace Bridge.lnk'
$legacyShortcutPath = Join-Path $startup 'Nexus Downloader Bridge.lnk'

# Renamed product: remove the old shortcut so login does not start two bridges.
if (Test-Path -LiteralPath $legacyShortcutPath) {
  Remove-Item -LiteralPath $legacyShortcutPath -Force
}

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $node
$shortcut.Arguments = '"' + $server + '"'
$shortcut.WorkingDirectory = $PSScriptRoot
$shortcut.WindowStyle = 0
$shortcut.Description = 'ModTrace local bridge'
$shortcut.Save()

Write-Host "Created startup shortcut: $shortcutPath"
& (Join-Path $PSScriptRoot 'start.ps1')
