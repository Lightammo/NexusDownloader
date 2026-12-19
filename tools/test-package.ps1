param([Parameter(Mandatory=$true)][string]$Zip,[string]$Upgrade)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$dir=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot ('..\tmp\package-test-'+[Guid]::NewGuid().ToString('N'))))
$install=Join-Path $dir 'Installed'
$shortcuts=Join-Path $dir 'Start Menu'
$profile=Join-Path $install 'ModTraceData'
$parameters=@{HomeDir=$install;ShortcutDir=$shortcuts}
$shell=New-Object -ComObject WScript.Shell
$link=Join-Path $shortcuts 'ModTrace.lnk'
function Expand-TestBuild([string]$Path,[string]$Name){
  $folder=Join-Path $dir $Name
  [IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path $Path).Path,$folder)
  $app=(Get-ChildItem -LiteralPath $folder -Directory -Filter 'ModTrace-*')[0].FullName
  foreach ($file in 'ModTrace.exe','coreclr.dll','ui\desktop.js','ui\desktop.css','extension\manifest.json','portable.flag','Microsoft.AspNetCore.Server.Kestrel.Core.dll') {
    if (!(Test-Path -LiteralPath (Join-Path $app $file))) {throw "Missing $file"}
  }
  if(Get-ChildItem -LiteralPath $app -Recurse -File | Where-Object {$_.Name -in 'node.exe','server.js','modtrace.db','app.js'}){throw 'Unexpected package contents'}
  return @{Installer=(Join-Path $folder 'Install.ps1');Version=(Get-Content (Join-Path $app 'portable.flag') -Raw)}
}
function Test-InstalledVersion($Build,[bool]$Existing){
  $exe=$shell.CreateShortcut($link).TargetPath
  $expected=Join-Path $install ('ModTrace-'+$Build.Version+'\ModTrace.exe')
  if($exe -ne $expected){throw "Unexpected shortcut: $exe"}
  & "$PSScriptRoot\test-native.ps1" -Exe $exe -Profile $profile -Existing:$Existing -ExpectedVersion ('2.0.0-'+$Build.Version)
}
$first=Expand-TestBuild $Zip 'First'
& $first.Installer @parameters
Test-InstalledVersion $first $false
$null=New-Item -ItemType Directory -Force -Path "$profile\downloads"
$fixture=Join-Path $profile 'downloads\fake-archive.zip'
[IO.File]::WriteAllText($fixture,'modtrace test')
$hash=(Get-FileHash -LiteralPath $fixture).Hash
$configHash=(Get-FileHash -LiteralPath "$profile\bridge.json").Hash
if($Upgrade){
  $next=Expand-TestBuild $Upgrade 'Next'
  if($first.Version -eq $next.Version){throw 'Use two distinct builds'}
  & $next.Installer @parameters
  Test-InstalledVersion $next $true
  & $next.Installer @parameters -Rollback
  Test-InstalledVersion $first $true
}
& $first.Installer @parameters -Uninstall
if((Test-Path $link) -or !(Test-Path "$profile\modtrace.db") -or (Get-FileHash -LiteralPath $fixture).Hash -ne $hash -or (Get-FileHash -LiteralPath "$profile\bridge.json").Hash -ne $configHash){throw 'Data or shortcut check failed'}
Write-Host "Package checks passed in $dir"
