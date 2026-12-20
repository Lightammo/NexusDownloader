$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$test = Join-Path $PWD ('tmp\window-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $test | Out-Null
$bin = Join-Path $env:LOCALAPPDATA 'ModTrace\dev\smoke'
foreach ($port in 49174,49175) {
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,$port)
  try { $listener.Start() } finally { $listener.Stop() }
}
dotnet build router/desktop/ModTrace.csproj -c Release -o $bin -p:DefineConstants=UI_SMOKE --no-restore
if ($LASTEXITCODE) { throw 'Build failed' }
$env:MODTRACE_TEST = '1'
$env:MODTRACE_UI_SMOKE = '1'
$env:MODTRACE_DATA_DIR = Join-Path $test 'data'
$env:MODTRACE_DB_PATH = Join-Path $test 'data\modtrace.db'
$env:MODTRACE_BRIDGE_URL = ''
$env:NEXUS_BRIDGE_PORT = '49175'
$env:NEXUS_BRIDGE_DRY_RUN = '1'
$env:NEXUS_BRIDGE_CONFIG = Join-Path $test 'config.json'
$env:NEXUS_BRIDGE_LOG = Join-Path $test 'bridge.log'
$env:NEXUS_BRIDGE_COLLECTION_ROOT = Join-Path $test 'collections'
$config = @{downloadDir=(Join-Path $test 'downloads');collectionRoot=$env:NEXUS_BRIDGE_COLLECTION_ROOT;idmPath=(Join-Path $test 'missing.exe');dryRun=$true}
[IO.File]::WriteAllText($env:NEXUS_BRIDGE_CONFIG,($config|ConvertTo-Json))
$exe = Join-Path $bin 'ModTrace.exe'
Write-Host "Testing ModTrace.exe, signature: $((Get-AuthenticodeSignature -LiteralPath $exe).Status)"
$start = [Diagnostics.ProcessStartInfo]::new($exe, '49174')
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.WorkingDirectory = $PWD.Path
$process = [Diagnostics.Process]::Start($start)
if (!$process.WaitForExit(35000)) { $process.Kill(); throw 'Window timed out' }
if (!(Test-Path (Join-Path $env:MODTRACE_DATA_DIR 'ui.ok'))) { throw "Window test failed in $test" }
Write-Host 'WebView2 smoke passed'
