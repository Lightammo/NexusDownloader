param([int]$Port = 38766)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$routerJs = Join-Path $PSScriptRoot 'server.js'
$trayPs1 = Join-Path $PSScriptRoot 'tray.ps1'

$env:MODTRACE_PORT = [string]$Port
$env:NODE_NO_WARNINGS = '1'

$node = (Get-Command node -ErrorAction Stop).Source
$router = Start-Process -FilePath $node -ArgumentList @($routerJs) -WorkingDirectory $root -WindowStyle Hidden -PassThru
Start-Sleep -Milliseconds 700
$tray = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$trayPs1`"", '-Port', [string]$Port) -WindowStyle Hidden -PassThru

Write-Host "ModTrace router started (pid $($router.Id)), tray pid $($tray.Id)."
Write-Host "Panel: http://127.0.0.1:$Port/"
