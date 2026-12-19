param(
  [string]$HomeDir=(Join-Path $env:LOCALAPPDATA 'ModTrace'),
  [string]$ShortcutDir=[Environment]::GetFolderPath('Programs'),
  [switch]$Rollback,[Alias('Unlink')][switch]$Uninstall
)
$ErrorActionPreference='Stop'
$HomeDir=[IO.Path]::GetFullPath($HomeDir)
$stateFile=Join-Path $HomeDir 'versions.json'
$link=Join-Path $ShortcutDir 'ModTrace.lnk'
$shell=New-Object -ComObject WScript.Shell
$state=if(Test-Path -LiteralPath $stateFile){Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8|ConvertFrom-Json}else{@{current='';previous=''}}
function Get-BuildPath([string]$Name){
  if ($Name -notmatch '^ModTrace-[a-zA-Z0-9_-]+$') {throw 'Invalid or missing build version'}
  return Join-Path $HomeDir $Name
}
function Test-BuildFiles([string]$Root,[string]$Hash){
  $file=Join-Path $Root 'files.json'
  if ((Get-FileHash -LiteralPath $file).Hash -ne $Hash) {throw 'Manifest differs from installed build'}
  foreach($entry in (Get-Content -LiteralPath $file -Encoding UTF8 -Raw | ConvertFrom-Json)){
    $path=[IO.Path]::GetFullPath((Join-Path $Root $entry.path))
    if (!$path.StartsWith($Root+'\',[StringComparison]::OrdinalIgnoreCase) -or (Get-FileHash -LiteralPath $path).Hash -ne $entry.hash) {
      throw "Package file missing or changed: $path"
    }
  }
}
if ($Rollback -and $Uninstall){throw 'Choose one operation'}
if (Test-Path -LiteralPath $link){
  $old=$shell.CreateShortcut($link)
  if (!$state.current -or $old.TargetPath -ne (Join-Path (Get-BuildPath $state.current) 'ModTrace.exe')) {throw 'Shortcut belongs to a different installation'}
}
if ($Uninstall){
  if(Test-Path -LiteralPath $link){Remove-Item -LiteralPath $link}
  Write-Host 'Shortcut removed. Application versions and user data retained.'
  return
}
if ($Rollback){
  $name=$state.previous
  $dest=Get-BuildPath $name
  $hash=$state.previousHash
}else{
  $apps=@(Get-ChildItem -LiteralPath $PSScriptRoot -Directory -Filter 'ModTrace-*')
  if($apps.Count -ne 1){throw 'Expected one application folder'}
  $name=$apps[0].Name
  $dest=Get-BuildPath $name
  $hash=(Get-FileHash -LiteralPath (Join-Path $apps[0].FullName 'files.json')).Hash
  if(!(Test-Path -LiteralPath $dest)){
    $null=New-Item -ItemType Directory -Path $HomeDir -Force
    $stage=Join-Path $HomeDir ('.install-'+[Guid]::NewGuid().ToString('N'))
    Copy-Item -LiteralPath $apps[0].FullName -Destination $stage -Recurse
    Test-BuildFiles $stage $hash
    [IO.Directory]::Move($stage,$dest)
  }
}
Test-BuildFiles $dest $hash
$target=Join-Path $dest 'ModTrace.exe'
if(!(Test-Path -LiteralPath $target)){throw 'Missing entry point'}
$null=New-Item -ItemType Directory -Path $ShortcutDir -Force
$shortcut=$shell.CreateShortcut($link)
$shortcut.TargetPath=$target
$shortcut.WorkingDirectory=$dest
$shortcut.Save()
if($name -ne $state.current){
  $next=[ordered]@{current=$name;currentHash=$hash;previous=$state.current;previousHash=$state.currentHash}
  [IO.File]::WriteAllText($stateFile,($next|ConvertTo-Json))
}
Write-Host "Active version: $target"
