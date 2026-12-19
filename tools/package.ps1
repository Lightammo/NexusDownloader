param([string]$Version = (git rev-parse --short HEAD))
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
if ($Version -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Invalid build name' }
$folder = Join-Path $PWD "tmp\package-$Version"
if (Test-Path $folder) { throw 'Choose a new build name. Destination already exists.' }
$app = Join-Path $folder "ModTrace-$Version"
dotnet publish router/desktop/ModTrace.csproj -c Release -r win-x64 --self-contained true -o $app "-p:InformationalVersion=2.0.0-$Version"
if ($LASTEXITCODE) { throw 'Publish failed' }
[IO.File]::WriteAllText("$app\portable.flag",$Version)
foreach ($file in (git ls-files -- 'extension/*')) {
  if ($file -like '*.ts') { continue }
  $dest = Join-Path $app $file
  New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
  Copy-Item -LiteralPath $file -Destination $dest
}
foreach ($lib in 'vue','pinia','@vue\runtime-core','@vue\runtime-dom','@vue\reactivity','@vue\shared') {
  Copy-Item -LiteralPath "node_modules\$lib\LICENSE" -Destination (Join-Path $app ('LICENSE-' + ($lib -replace '[\\@]','-')))
}
$manifest = @(Get-ChildItem -LiteralPath $app -File -Recurse | ForEach-Object {
  [ordered]@{path=$_.FullName.Substring($app.Length+1);hash=(Get-FileHash -LiteralPath $_.FullName).Hash}
})
[IO.File]::WriteAllText("$app\files.json",($manifest|ConvertTo-Json))
Copy-Item -LiteralPath tools\install-package.ps1 -Destination "$folder\Install.ps1"
Copy-Item -LiteralPath docs\PORTABLE.md -Destination "$folder\README.md"
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($folder, "$folder.zip", [IO.Compression.CompressionLevel]::Fastest, $false)
Get-FileHash "$folder.zip"
