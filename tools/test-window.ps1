$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$test = Join-Path $PWD ('tmp\window-' + [Guid]::NewGuid().ToString('N'))
$bin = Join-Path $test 'bin'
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
node -e "require('./router/services/queue').enqueue({name:'Demo',gameDomain:'test',gameId:1,slug:'demo',items:[{modId:1,fileId:2,uri:'demo.zip'}]})"
if ($LASTEXITCODE) { throw 'Fixture failed' }
$start = [Diagnostics.ProcessStartInfo]::new('dotnet', ('"' + (Join-Path $bin 'ModTrace.dll') + '" 49174'))
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.WindowStyle = 'Hidden'
$start.WorkingDirectory = $PWD.Path
$process = [Diagnostics.Process]::Start($start)
if (!$process.WaitForExit(35000)) { $process.Kill(); throw 'Window timed out' }
if (!(Test-Path (Join-Path $env:MODTRACE_DATA_DIR 'ui.ok'))) { throw "Window test failed in $test" }
Write-Host 'WebView2 smoke passed'
