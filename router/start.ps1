param(
  [ValidateRange(1025,65535)][int]$Port = 38766,
  [string]$DevDirectory = (Join-Path $env:LOCALAPPDATA 'ModTrace\dev'),
  [switch]$OfferUpgrade
)

$ErrorActionPreference = 'Stop'
$desktop = Join-Path $PSScriptRoot 'desktop'
$legacy = $null
$wake = $null
if ([System.Threading.EventWaitHandle]::TryOpenExisting("Local\ModTrace-$Port", [ref]$wake)) {
  try {
    if ($OfferUpgrade -and $Port -eq 38766) {
      $oldPath = Join-Path $desktop 'bin\Release\net8.0-windows\ModTrace.exe'
      $legacy = Get-Process -Name ModTrace -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $oldPath }
    }
    if (@($legacy).Count -ne 1 -or !$legacy) { [void]$wake.Set(); return }
    Add-Type -AssemblyName System.Windows.Forms
    $message = '检测到旧版 ModTrace 正在运行。切换到新版会短暂中断后台服务。是否现在切换？选择“否”将打开旧版窗口。'
    if ([Windows.Forms.MessageBox]::Show($message, 'ModTrace', 'YesNo', 'Question', 'Button2') -ne 'Yes') {
      [void]$wake.Set()
      return
    }
  } finally { $wake.Dispose() }
}

# Explorer can reject tray icons for executables under the source checkout.
$hash = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($desktop))
$bin = Join-Path $DevDirectory ([BitConverter]::ToString($hash,0,8).Replace('-',''))
$exe = Join-Path $bin 'ModTrace.exe'
$stamp = Join-Path $bin '.built'
$inputs = Get-ChildItem -Path "$desktop\*.cs", "$desktop\*.csproj", "$desktop\*.ico", "$PSScriptRoot\ui\*", "$PSScriptRoot\frontend\*", "$PSScriptRoot\*.sql", "$PSScriptRoot\..\package-lock.json"
if (!(Test-Path -LiteralPath $exe) -or !(Test-Path -LiteralPath $stamp) -or ($inputs | Where-Object { $_.LastWriteTime -gt (Get-Item -LiteralPath $stamp).LastWriteTime })) {
  if (!(Test-Path "$PSScriptRoot\..\node_modules\.bin\vue-tsc.cmd")) {
    npm.cmd ci --prefix "$PSScriptRoot\.." --ignore-scripts
    if ($LASTEXITCODE) { throw 'Frontend install failed.' }
  }
  dotnet build "$desktop\ModTrace.csproj" -c Release -o $bin
  if ($LASTEXITCODE) { throw 'ModTrace build failed.' }
  New-Item -Path $stamp -ItemType File -Force | Out-Null
}
if ($legacy -and !$legacy.HasExited) {
  $api = "http://127.0.0.1:$Port/api"
  $status = Invoke-RestMethod "$api/status" -TimeoutSec 3
  $service = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$status.pid)"
  if ($status.product -ne 'ModTrace' -or !$service -or
      ($service.ProcessId -ne $legacy.Id -and $service.ParentProcessId -ne $legacy.Id)) {
    throw 'Cannot verify the old ModTrace service. No process was stopped.'
  }
  Invoke-RestMethod "$api/exit" -Method Post -Body '{}' -ContentType 'application/json' -TimeoutSec 3 | Out-Null
  if (!$legacy.WaitForExit(15000)) { throw 'Old ModTrace is still shutting down. Please retry.' }
}
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $exe
$start.UseShellExecute = $false
$start.EnvironmentVariables['MODTRACE_DEV_ROOT'] = $PSScriptRoot
$start.Arguments = [string]$Port
[System.Diagnostics.Process]::Start($start) | Out-Null
