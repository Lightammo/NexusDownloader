param([Parameter(Mandatory=$true)][string]$Zip)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$dir = Join-Path $PSScriptRoot ('..\tmp\package-test-' + [Guid]::NewGuid().ToString('N'))
$dir = [IO.Path]::GetFullPath($dir)
[IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path $Zip).Path, $dir)
$app = (Get-ChildItem -LiteralPath $dir -Directory -Filter 'ModTrace-*')[0].FullName
foreach ($file in 'ModTrace.exe','coreclr.dll','ui\desktop.js','ui\desktop.css','extension\manifest.json','node_modules\ws\index.js','runtime\node.exe') {
  if (!(Test-Path -LiteralPath (Join-Path $app $file))) { throw "Missing $file" }
}
$env:MODTRACE_PACKAGE_TEST = $app
& (Join-Path $app 'runtime\node.exe') (Join-Path $PSScriptRoot 'test-integrated.js')
if ($LASTEXITCODE) { throw 'Packaged service integration failed' }
