param([string]$Exe,[string]$Profile,[int]$Port=49214,[string]$Snapshot,[switch]$Existing,[string]$ExpectedVersion)
$ErrorActionPreference='Stop'
Set-Location (Join-Path $PSScriptRoot '..')
if (!$Profile) { $Profile=Join-Path $PWD ('tmp\native-'+[Guid]::NewGuid().ToString('N')) }
$Profile=[IO.Path]::GetFullPath($Profile)
if (!$Profile.StartsWith((Join-Path $PWD 'tmp\'),[StringComparison]::OrdinalIgnoreCase)) {throw 'Expected isolated profile'}
$null=New-Item -ItemType Directory -Path $Profile -Force
if ($Snapshot) { Copy-Item -LiteralPath (Join-Path $Snapshot 'modtrace.db') -Destination (Join-Path $Profile 'modtrace.db') }
$bridge=$Port+1
foreach($p in $Port,$bridge){
  $listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,$p)
  try{$listener.Start()}finally{$listener.Stop()}
}
$start=[Diagnostics.ProcessStartInfo]::new()
if($Exe){$start.FileName=(Resolve-Path $Exe).Path;$start.Arguments="$Port"}
else{$start.FileName=(Get-Command dotnet.exe).Source;$start.Arguments="tmp/core-check/ModTrace.dll $Port"}
$start.UseShellExecute=$false
$start.CreateNoWindow=$true
$start.WindowStyle='Hidden'
$start.WorkingDirectory=$PWD.Path
$config=Join-Path $Profile 'bridge.json'
if(!$Existing){[IO.File]::WriteAllText($config,(@{downloadDir=(Join-Path $Profile 'downloads');collectionRoot=(Join-Path $Profile 'collections');idmPath=(Join-Path $Profile 'missing.exe');dryRun=$true}|ConvertTo-Json))}
$vars=@{MODTRACE_TEST='1';MODTRACE_HEADLESS='1';NEXUS_BRIDGE_DRY_RUN='1';NEXUS_BRIDGE_PORT="$bridge";MODTRACE_DATA_DIR=$Profile;MODTRACE_DB_PATH=(Join-Path $Profile 'modtrace.db');NEXUS_BRIDGE_CONFIG=$config;NEXUS_BRIDGE_COLLECTION_ROOT=(Join-Path $Profile 'collections');PATH="$env:SystemRoot\System32;$env:SystemRoot"}
foreach($pair in $vars.GetEnumerator()){$start.EnvironmentVariables[$pair.Key]=$pair.Value}
if($ExpectedVersion){
  foreach($key in 'MODTRACE_DATA_DIR','MODTRACE_DB_PATH','NEXUS_BRIDGE_CONFIG','NEXUS_BRIDGE_COLLECTION_ROOT'){
    $start.EnvironmentVariables.Remove($key)
  }
}
$process=[Diagnostics.Process]::Start($start)
function Invoke-TestRoute($route,$data=$null,$headers=@{}) {
  $target=if($route.StartsWith('/api/')){$Port}else{$bridge}
  $params=@{Uri="http://127.0.0.1:$target$route";TimeoutSec=10;Headers=$headers}
  if($null -ne $data){$params.Method='POST';$params.ContentType='application/json';$params.Body=($data|ConvertTo-Json -Depth 8 -Compress)}
  try{$reply=Invoke-RestMethod @params}catch{throw "$route $_"}
  if(!$reply.ok){throw "$route $($reply.error)"}
  return $reply
}
$owned=$false
try{
  for($i=0;$i -lt 40;$i++){
    if($process.HasExited){throw "Early exit $($process.ExitCode)"}
    try{$status=Invoke-TestRoute '/api/status';break}catch{Start-Sleep -Milliseconds 250}
  }
  if($status.pid -ne $process.Id){throw 'Wrong host'}
  $owned=$true
  $ping=Invoke-TestRoute '/ping'
  if($ping.pid -ne $process.Id -or !$ping.dryRun -or $ping.downloadDir -ne (Join-Path $Profile 'downloads')){throw 'Wrong profile'}
  foreach($route in 'index','queue','tasks','visits','collections','dropzone','tasks/stats','games'){
    $null=Invoke-TestRoute "/api/$route"
  }
  if($ExpectedVersion -and $status.version -ne $ExpectedVersion){throw "Wrong version: $($status.version)"}
  if($Existing){
    if(!$status.paused -or $status.indexCount -ne 1 -or $status.taskCount -ne 1 -or (Invoke-TestRoute '/api/queue').jobs[0].state -ne 'skipped'){throw 'Existing data missing'}
    Write-Host "Verified $($status.version) with persisted index, queue and tasks"
    return
  }
  if($Snapshot){if($status.indexCount -lt 339){throw 'Missing data'};Write-Host "Snapshot read $($status.indexCount) rows";return}
  $item=@{key='1:101:202';gameDomain='test';modId='101';fileId='202';uri='demo.zip'}
  $batch=@{name='Demo';gameDomain='test';gameId=1;slug='demo';items=@($item)}
  $null=Invoke-TestRoute '/api/queue/submit' $batch
  $job=(Invoke-TestRoute '/api/queue').jobs[0]
  $null=Invoke-TestRoute '/api/queue/control' @{id=$job.id;action='pause'}
  if((Invoke-TestRoute '/api/queue').jobs[0].state -ne 'paused'){throw 'Pause failed'}
  $null=Invoke-TestRoute '/api/queue/control' @{id=$job.id;action='resume'}
  $lease=(Invoke-TestRoute '/api/queue/claim' @{}).job
  if(!$ExpectedVersion){
    $null=Invoke-TestRoute '/api/queue/result' @{id=$lease.id;lease=$lease.lease;code='requires_login'}
    $waiting=(Invoke-TestRoute '/api/queue').jobs[0]
    if($waiting.state -ne 'verification' -or $waiting.retries -ne 0){throw 'Login consumed retry or dispatched'}
    $null=Invoke-TestRoute '/api/queue/control' @{id=$waiting.id;action='resume'}
    Start-Sleep -Seconds 5
    $again=(Invoke-TestRoute '/api/queue/claim' @{}).job
    if(!$again.lease -or $again.id -ne $lease.id -or $again.lease -eq $lease.lease){throw 'Cannot reclaim'}
    $lease=$again
  }
  $null=Invoke-TestRoute '/api/queue/result' @{id=$lease.id;lease=$lease.lease;url='https://cdn.nexusmods.com/demo.zip'}
  if((Invoke-TestRoute '/api/queue').jobs[0].state -ne 'skipped'){throw 'Dry run failed'}
  $null=Invoke-TestRoute '/api/collections/import' $batch
  $null=Invoke-TestRoute '/api/visits' $item
  $null=Invoke-TestRoute '/api/pause' @{paused=$true}
  if(!(Invoke-TestRoute '/api/status').paused){throw 'Pause flag missing'}
  $null=Invoke-TestRoute '/api/index/note-dispatched' $item
  $null=Invoke-TestRoute '/api/index/verify' @{}
  $null=Invoke-TestRoute '/preflight' @{items=@($item)}
  $code=(Invoke-TestRoute '/api/pair/issue' @{}).code
  $h=@{Origin='chrome-extension://hmbgeaflhfjfabnbllcbnicelnbamooh'}
  $token=(Invoke-TestRoute '/api/pair/exchange' @{code=$code} $h).token
  $h['X-ModTrace-Token']=$token
  $null=Invoke-TestRoute '/ping' $null $h
  $null=Invoke-TestRoute '/api/pair/revoke' @{}
  if(!$ExpectedVersion){
    $logs=Join-Path $Profile 'fixture-idm\DwnlData\test'
    $null=New-Item -ItemType Directory -Force -Path $logs
    [IO.File]::WriteAllText((Join-Path $logs 'test.log'),'Url https://cdn.nexusmods.com/test-archive.zip?token=PRIVATE')
    [IO.File]::WriteAllText((Join-Path $Profile 'fixture-idm\UrlHistory.txt'),'https://cdn.nexusmods.com/history.zip?token=PRIVATE')
    $records=(Invoke-TestRoute '/idmHistory' @{}).records
    if($records.Count -ne 2 -or (($records|ConvertTo-Json) -match 'PRIVATE')){throw 'History mismatch'}
    $stage=Join-Path $Profile 'fake-archive'
    $null=New-Item -ItemType Directory -Force -Path $stage,(Join-Path $Profile 'downloads')
    [IO.File]::WriteAllText((Join-Path $stage 'modinfo.ini'),"name=TestArchive")
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($stage,(Join-Path $Profile 'downloads\mock.zip'))
    $expected=1
    $seven=Join-Path $env:ProgramFiles '7-Zip\7z.exe'
    if(Test-Path $seven){
      & $seven a (Join-Path $Profile 'downloads\fake.7z') (Join-Path $stage 'modinfo.ini') | Out-Null
      if($LASTEXITCODE){throw 'Archive fixture failed'}
      $expected++
    }
    $null=Invoke-TestRoute '/api/index/import-local' @{}
    $preview=Invoke-TestRoute '/api/health'
    if($preview.rows.Count -ne $expected -or (Invoke-TestRoute '/api/index').files.Count -ne 1){throw 'Untrusted import'}
    $null=Invoke-TestRoute '/api/health/run' @{online=$false}
    for($i=0;$i -lt 80;$i++){
      Start-Sleep -Milliseconds 150
      $report=Invoke-TestRoute '/api/health'
      if(!$report.caring){break}
    }
    if(@($report.rows | Where-Object {$_.title -eq 'TestArchive' -and $_.decision -eq 'unknown'}).Count -ne $expected){throw "Archive metadata not persisted $($report.lastError)"}
    $first=$report.rows[0]
    $null=Invoke-TestRoute '/api/health/confirm' @{path=$first.path;gameDomain='test';modId='11';fileId='22'}
    if((Invoke-TestRoute '/api/index').files.Count -ne 2){throw 'Confirmation failed'}
    $null=Invoke-TestRoute '/api/health/undo' @{}
    if((Invoke-TestRoute '/api/index').files.Count -ne 1){throw 'Undo failed'}
    $null=Invoke-TestRoute '/api/health/undo' @{}
    if((Invoke-TestRoute '/api/health').rows[0].title -or !(Test-Path -LiteralPath $first.path)){throw 'Batch undo failed'}
    $items=@($report.rows | ForEach-Object { @{path=$_.path;gameDomain='test';modId='55';fileId='66';stamp=$_.stamp} })
    $null=Invoke-TestRoute '/api/health/confirm' @{items=$items}
    $copies=@((Invoke-TestRoute '/api/index').files | Where-Object {$_.file_id -eq '66'})
    if($copies.Count -ne 1 -or $copies[0].copies -ne $expected){throw 'Batch confirmation failed'}
    $null=Invoke-TestRoute '/api/health/undo' @{}
    if((Invoke-TestRoute '/api/index').files.Count -ne 1){throw 'Batch identity undo failed'}
    Write-Host "Archive checks passed: $expected"
  }
  Write-Host 'Native API checks passed'
}finally{
  if($owned){$null=Invoke-TestRoute '/api/exit' @{};if(!$process.WaitForExit(8000)){throw 'Exit timeout'}}
}
